import { onAmplify } from "@/lib/amplify";
import { appOrigin } from "@/lib/auth/constants";
import { readBodyBytes } from "@/lib/requestBody";
import { slidingWindow } from "@/lib/slidingWindow";

// The HTTP side of lib/oauth.ts, shared by the app/api/oauth/* routes.
//
// These endpoints take no cookie and act on nothing but what they're sent, so
// any origin may call them: a browser-based MCP client (the MCP Inspector) has
// to, and the consent page — the one step that rides on a session — is a
// page, not one of these.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
  "access-control-max-age": "86400",
};

export function oauthJson(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    // Tokens and client secrets travel in these bodies (RFC 6749 §5.1).
    headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache", ...CORS, ...headers },
  });
}

export function respond(r: { status: number; body: unknown; headers?: Record<string, string> }): Response {
  return oauthJson(r.status, r.body, r.headers);
}

export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

// Plenty for a registration or a token request; a ceiling on the rest.
const MAX_BODY = 32 * 1024;

/**
 * The request body as text, or null when it's over the ceiling — refused from
 * Content-Length before anything is read, and counted in bytes as it streams
 * when there is none (A2-14): these routes take no session, and a 1 GB task
 * shouldn't buffer whatever a stranger posts.
 */
export async function readBody(req: Request): Promise<string | null> {
  const bytes = await readBodyBytes(req, MAX_BODY);
  return bytes && new TextDecoder().decode(bytes);
}

/**
 * The client's address as the load balancer saw it: the last X-Forwarded-For
 * hop, which it appends. On Amplify that hop is Amplify's own; CloudFront puts
 * the client, with its port, in a header of its own and overwrites whatever
 * the client sent there.
 */
export function clientIp(req: Pick<Request, "headers">): string | null {
  if (onAmplify()) return req.headers.get("cloudfront-viewer-address")?.replace(/:\d+$/, "") || null;
  const xff = req.headers.get("x-forwarded-for");
  if (!xff) return null;
  const hops = xff.split(",").map((h) => h.trim()).filter(Boolean);
  return hops[hops.length - 1] ?? null;
}

/**
 * The key a per-address limiter counts `ip` under. An IPv6 client is its /64:
 * a host is handed a whole one, and counted by full address each of its
 * addresses was a fresh allowance (R-M8). Every limiter keyed on an address
 * uses this, so none of them is the one a rotating host walks around.
 */
export function addressBucket(ip: string): string {
  const addr = ip.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (!addr.includes(":")) return addr;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (mapped) return mapped[1];
  const [head, tail] = addr.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `${groups.slice(0, 4).map((g) => parseInt(g || "0", 16).toString(16)).join(":")}::/64`;
}

/**
 * Whether a request says it comes from another site: it carries an Origin
 * header, and that is not the app's. Every POST route that acts on the
 * session cookie refuses one. The cookie is SameSite=Lax, which already keeps
 * a cross-site POST from carrying it; this says the same thing out loud, in
 * one place, so a new route can't leave it out by copying it wrong. No Origin
 * at all is allowed: a non-browser client sends none, and has no cookie to ride.
 */
export function crossOrigin(req: Pick<Request, "headers" | "url">): boolean {
  const origin = req.headers.get("origin");
  return origin !== null && origin !== "" && origin !== appOrigin(req.url);
}

// Refused token and revocation requests an address may make in a minute.
// These endpoints are open (anyone may register a client), and each request
// costs a client lookup and a code or token lookup on the app's small pool.
// Only refusals are counted, as lib/apiTokens.ts counts only unknown tokens:
// a hosted assistant refreshes many customers' tokens from a few addresses,
// and none of that is a refusal.
const REFUSALS_PER_MINUTE = 120;
const refusals = slidingWindow(REFUSALS_PER_MINUTE, 60_000);

/**
 * Runs a token or revocation request unless its address has been refused too
 * often this minute, and counts it if it is refused (a 4xx) in turn.
 */
export async function limitRefusals(req: Pick<Request, "headers">, run: () => Promise<Response>): Promise<Response> {
  const ip = clientIp(req);
  const bucket = ip ? addressBucket(ip) : null;
  if (bucket) {
    // Is there room, counting nothing yet.
    if (!refusals.take(bucket)) {
      return oauthJson(
        429,
        { error: "temporarily_unavailable", error_description: "Too many refused requests from here. Wait a minute and try again." },
        { "retry-after": "60" }
      );
    }
    refusals.refund(bucket);
  }
  const res = await run();
  if (bucket && res.status >= 400 && res.status < 500) refusals.take(bucket);
  return res;
}

/**
 * A route that never answers with Next's bare HTML 500: an OAuth client reads
 * JSON, and `server_error` is what it knows to retry (A2-15).
 */
export async function guarded(name: string, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (e) {
    console.error(`[oauth] ${name}:`, e);
    return oauthJson(500, { error: "server_error", error_description: "Something went wrong here. Try again." });
  }
}

/**
 * A token or revocation request's parameters. The spec says form-encoded;
 * JSON is accepted too, since some clients send it.
 */
export function parseParams(text: string, contentType: string | null): URLSearchParams {
  if (contentType?.includes("application/json")) {
    try {
      const o = JSON.parse(text);
      if (o && typeof o === "object" && !Array.isArray(o)) {
        return new URLSearchParams(
          Object.entries(o).flatMap(([k, v]) => (typeof v === "string" || typeof v === "number" ? [[k, String(v)]] : []))
        );
      }
    } catch {
      // falls through to an empty set: the endpoint then says what's missing
    }
    return new URLSearchParams();
  }
  return new URLSearchParams(text);
}
