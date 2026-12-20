import type { z } from "zod/v4";
import { describeArgs, recordActivity } from "@/lib/activity";
import { ApiError } from "@/lib/api/errors";
import { openApiDocument } from "@/lib/api/openapi";
import { OPERATIONS, type Operation } from "@/lib/api/operations";
import { authenticateApiToken } from "@/lib/apiTokens";
import { clientIp } from "@/lib/oauthHttp";
import { appOrigin } from "@/lib/auth/constants";
import { BRAND } from "@/lib/brand";
import { isTransientError } from "@/lib/errors";
import { isUnchanged } from "@/lib/mcp/shared";
import { readBodyBytes } from "@/lib/requestBody";
import { BUSY_MESSAGE, Refused, UNEXPECTED_MESSAGE } from "@/lib/result";
import { slidingWindow } from "@/lib/slidingWindow";

// The REST API over HTTP: the token, the limit, the operation, its arguments,
// its answer. See docs/api.md. Takes and returns web-standard Request and
// Response, so scripts/verifyApi.ts drives it without a server;
// app/api/v1/[[...path]]/route.ts is the wrapper.
//
// The credentials are MCP's (lib/apiTokens.ts): one token, one person, one
// company, read or write, with the membership re-read on every request. No
// cookie is ever looked at, so being signed in, or in the demo, opens nothing.

export const API_PREFIX = "/api/v1";

/** A journal entry of 500 lines with a memo on each is under this. */
const MAX_BODY_BYTES = 512 * 1024;

// Per token, in this one process, as the in-app chat's limit is. Generous for
// a nightly export or a form that books what it is sent, and short of what
// would keep the books from everyone else.
export const REQUESTS_PER_MINUTE = 120;
const perToken = slidingWindow(REQUESTS_PER_MINUTE, 60_000);

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

const errorResponse = (e: ApiError) =>
  json(
    e.status,
    { error: { code: e.code, message: e.message, ...(e.param ? { param: e.param } : {}) } },
    { ...(e.code === "unavailable" ? { "retry-after": "5" } : {}), ...e.headers }
  );

export async function handleApiRequest(
  req: Request,
  opts: {
    /** Called when an operation changed the books (the route revalidates the pages). */
    onWrite?: () => void;
  } = {}
): Promise<Response> {
  try {
    return await answer(req, opts);
  } catch (e) {
    if (e instanceof ApiError) return errorResponse(e);
    // A rule of the books said no: its own words, as a toast would have them.
    if (e instanceof Refused) return errorResponse(new ApiError("refused", e.message));
    console.error("[api]", e);
    return errorResponse(isTransientError(e) ? new ApiError("unavailable", BUSY_MESSAGE) : new ApiError("internal", UNEXPECTED_MESSAGE));
  }
}

async function answer(req: Request, opts: { onWrite?: () => void }): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.slice(API_PREFIX.length).replace(/\/+$/, "") || "/";
  // Answered without its body; what it would have said is the same.
  const method = req.method === "HEAD" ? "GET" : req.method;

  // The one thing here that isn't anybody's: what the API is. From any
  // origin, so a documentation page can show it.
  if (path === "/openapi.json" && method === "GET") {
    return json(200, openApiDocument(appOrigin(req.url) + API_PREFIX), { "access-control-allow-origin": "*", "cache-control": "public, max-age=300" });
  }

  // Before anything else is said: a caller with no token learns only that it
  // needs one, not which paths or ids exist.
  const secret = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!secret) {
    throw new ApiError("unauthorized", `Send an API token: Authorization: Bearer rbk_… An owner or a member makes one on ${BRAND.name}'s MCP page.`, undefined, {
      "www-authenticate": 'Bearer realm="frac"',
    });
  }
  const auth = await authenticateApiToken(secret, clientIp(req));
  if (!auth.ok && auth.limited) throw new ApiError("rate_limited", auth.error, undefined, { "retry-after": "60" });
  if (!auth.ok) throw new ApiError("unauthorized", auth.error, undefined, { "www-authenticate": 'Bearer realm="frac", error="invalid_token"' });
  const { ctx } = auth;
  if (!perToken.take(ctx.tokenId)) {
    throw new ApiError("rate_limited", `That's more than ${REQUESTS_PER_MINUTE} requests in a minute with this token. Wait a minute and carry on.`, undefined, {
      "retry-after": "60",
    });
  }

  const { operation, params } = find(method, path);
  // By what the token is, before what was sent is read: a token that only
  // reads is told so, not that its amount was wrong.
  if (operation.access === "write" && ctx.access !== "WRITE") {
    throw new ApiError("read_only", "This token can only read. Make one with Read & write, as someone who can change the books.");
  }
  const input = {
    params: operation.params ? parse(operation.params, params) : undefined,
    query: parseQuery(operation, url.searchParams),
    body: operation.body ? parse(operation.body, await readJson(req)) : undefined,
  };

  const out = await operation.run(ctx, input as never);
  const changed = operation.access === "write" && !isUnchanged(out);
  if (changed) {
    // It has committed. recordActivity never throws, and a page that wouldn't
    // refresh must not tell the caller the write failed: it would send it again.
    await recordActivity(
      ctx.db,
      { userId: ctx.userId, who: ctx.userName.trim() || ctx.email, via: "api", client: ctx.tokenName },
      operation.activity ?? operation.summary,
      describeArgs({ ...(input.params as object | undefined), ...(input.body as object | undefined) })
    );
    try {
      opts.onWrite?.();
    } catch (e) {
      console.error("[api] revalidating after a write:", e);
    }
  }
  return json(changed ? (operation.status ?? 200) : 200, out);
}

// ── Which operation ──────────────────────────────────────────────────────────

function match(pattern: string, path: string): Record<string, string> | null {
  const want = pattern.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const name = /^\{(\w+)\}$/.exec(want[i])?.[1];
    if (!name) {
      if (want[i] !== got[i]) return null;
      continue;
    }
    try {
      params[name] = decodeURIComponent(got[i]);
    } catch {
      return null;
    }
  }
  return params;
}

function find(method: string, path: string): { operation: Operation; params: Record<string, string> } {
  const here = OPERATIONS.flatMap((operation) => {
    const params = match(operation.path, path);
    return params ? [{ operation, params }] : [];
  });
  const found = here.find((h) => h.operation.method === method);
  if (found) return found;
  if (here.length === 0) throw new ApiError("not_found", `Nothing is at ${API_PREFIX}${path}. ${API_PREFIX}/openapi.json lists what there is.`);
  const allow = [...new Set(here.map((h) => h.operation.method))].join(", ");
  throw new ApiError("method_not_allowed", `${method} isn't something ${API_PREFIX}${path} does. It takes ${allow}.`, undefined, { allow });
}

// ── What was sent ────────────────────────────────────────────────────────────

/** Text Postgres can't keep: a NUL, or half of a surrogate pair. It would fail as a server error. */
const UNSTORABLE = /\0|\p{Surrogate}/u;

function unstorable(v: unknown, at: string[] = []): string[] | null {
  if (typeof v === "string") return UNSTORABLE.test(v) ? at : null;
  if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      const bad = unstorable(x, [...at, k]);
      if (bad) return bad;
    }
  }
  return null;
}

function parse(schema: z.ZodObject, value: unknown): unknown {
  const r = schema.safeParse(value);
  if (!r.success) {
    const issue = r.error.issues[0];
    // An unknown name is refused rather than ignored: a filter misspelled
    // would otherwise come back as everything.
    const unknown = issue.code === "unrecognized_keys" ? issue.keys[0] : undefined;
    const param = [...issue.path, ...(unknown ? [unknown] : [])].join(".");
    throw new ApiError("invalid_request", unknown ? `There is no "${unknown.slice(0, 100)}" here.` : `${param ? `${param}: ` : ""}${issue.message}`, param.slice(0, 200) || undefined);
  }
  const bad = unstorable(r.data);
  if (bad) throw new ApiError("invalid_request", "That holds a character that can't be kept.", bad.join("."));
  return r.data;
}

function parseQuery(operation: Operation, search: URLSearchParams): unknown {
  const names = [...search.keys()];
  if (!operation.query) {
    if (names.length) throw new ApiError("invalid_request", "This takes nothing after the ?.", names[0].slice(0, 200));
    return undefined;
  }
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice !== undefined) throw new ApiError("invalid_request", "That is there twice.", twice.slice(0, 200));
  return parse(operation.query, Object.fromEntries(search));
}

async function readJson(req: Request): Promise<unknown> {
  const bytes = await readBodyBytes(req, MAX_BODY_BYTES);
  if (!bytes) throw new ApiError("too_large", `A request can be up to ${MAX_BODY_BYTES / 1024} KB.`);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ApiError("invalid_json", "The body isn't JSON.");
  }
}
