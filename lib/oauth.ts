import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { systemDb } from "@/lib/db";
import { hashToken, newTokenSecret, type ApiTokenAccess } from "@/lib/apiTokens";
import { BRAND } from "@/lib/brand";
import { dataKey, decryptSecret, encryptSecret } from "@/lib/crypto";
import { slidingWindow } from "@/lib/slidingWindow";

// OAuth 2.1 for the MCP endpoint, as the MCP authorization spec asks of a
// server: an assistant (Claude, ChatGPT, Cursor) is given only the address,
// /api/mcp. Its first request is refused with a pointer to this server's
// metadata; it registers itself, sends the person to the consent page, and
// swaps the code it gets back for tokens. See docs/mcp.md.
//
//   GET  /.well-known/oauth-protected-resource[/api/mcp]   RFC 9728  protectedResourceMetadata
//   GET  /.well-known/oauth-authorization-server           RFC 8414  authorizationServerMetadata
//   POST /api/oauth/register                               RFC 7591  registerClient
//   GET  /oauth/authorize                                  the consent page: parseAuthorizeRequest, issueCode
//   POST /api/oauth/token                                  tokenRequest
//   POST /api/oauth/revoke                                 RFC 7009  revokeRequest
//
// What it grants is an ApiToken row (lib/apiTokens.ts): one member, one
// company, READ or WRITE — chosen by the person on the consent page, not by
// the app. So an OAuth connection is checked on every request exactly as a
// pasted token is, and is listed and revoked on the MCP page beside them.
//
// The choices:
//  - Public clients with PKCE (S256 only) are the norm; an app that asks for
//    a client secret gets one and must then present it.
//  - Registration is open, as MCP clients expect, and grants nothing on its
//    own. The consent page shows the app's name as the app's own claim and
//    says where the person will be sent back to.
//  - Access tokens live an hour, refresh tokens 60 days from their last use,
//    rotated on every refresh. Codes live ten minutes, once.
//  - The one resource is the MCP endpoint; a `resource` (RFC 8707) naming
//    anything else is refused.

const OAUTH_SCOPES = ["read", "write"] as const;

const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
// A registration nobody ever connected with is dropped after this. Long: an
// app keeps its client_id, and one that comes back after the registration
// lapsed loops on an error it can't recover from (A2-13).
const UNUSED_CLIENT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
// …or once this many newer ones are waiting, oldest first. Registration is
// open, and at the ceilings below ninety days of it was millions of rows
// (R-M8); a few thousand is years of real connecting.
const MAX_UNUSED_CLIENTS = 20_000;
// Registration is unauthenticated. Per client address first, so one script
// can't use up everyone's allowance (it was one global counter: ten requests
// a minute blocked every new connection — S71); then a ceiling on the whole.
const MAX_REGISTRATIONS_PER_IP_10_MIN = 20;
const MAX_REGISTRATIONS_PER_10_MIN = 1000;
// Room for an app's real callbacks, not for storage (R-M8).
const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_URI_LENGTH = 512;
// A refresh repeated this soon after it rotated gets the same new pair (S23).
const REFRESH_GRACE_MS = 2 * 60 * 1000;

const REFRESH_PREFIX = "rbkr_";
const CODE_PREFIX = "rbkc_";

export function oauthUrls(origin: string) {
  return {
    issuer: origin,
    resource: `${origin}/api/mcp`,
    resourceMetadata: `${origin}/.well-known/oauth-protected-resource/api/mcp`,
    authorize: `${origin}/oauth/authorize`,
    token: `${origin}/api/oauth/token`,
    register: `${origin}/api/oauth/register`,
    revoke: `${origin}/api/oauth/revoke`,
  };
}

/** RFC 9728: what an MCP client fetches to find out who issues tokens for /api/mcp. */
export function protectedResourceMetadata(origin: string) {
  const u = oauthUrls(origin);
  return {
    resource: u.resource,
    authorization_servers: [u.issuer],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: BRAND.name,
  };
}

/** RFC 8414: the endpoints, and what they accept. */
export function authorizationServerMetadata(origin: string) {
  const u = oauthUrls(origin);
  const authMethods = ["none", "client_secret_basic", "client_secret_post"];
  return {
    issuer: u.issuer,
    authorization_endpoint: u.authorize,
    token_endpoint: u.token,
    registration_endpoint: u.register,
    revocation_endpoint: u.revoke,
    scopes_supported: [...OAUTH_SCOPES],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: authMethods,
    revocation_endpoint_auth_methods_supported: authMethods,
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();

function sameSecret(secret: string, hashHex: string): boolean {
  return timingSafeEqual(sha256(secret), Buffer.from(hashHex, "hex"));
}

/** A `resource` (RFC 8707) is either absent or the MCP endpoint itself. */
function resourceAccepted(resource: string | null, origin: string): boolean {
  if (resource === null) return true;
  const trimmed = resource.replace(/\/+$/, "");
  return trimmed === oauthUrls(origin).resource || trimmed === origin;
}

// ── Redirect URIs ────────────────────────────────────────────────────────────

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Schemes a redirect may never use: they would run or read something in the
// browser instead of handing the code to an app — or hand the browser to the
// operating system, which opens a file share, a search or a help viewer with
// whatever the app put in the address (R-L17).
const REFUSED_SCHEMES = new Set([
  "javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ws:", "wss:", "ftp:",
  "view-source:", "jar:", "intent:", "mhtml:", "mk:", "res:", "its:", "hcp:", "shell:", "search:", "search-ms:",
  "smb:", "afp:", "nfs:", "ldap:", "ldaps:", "itms-services:", "x-apple.systempreferences:",
]);
// Windows' own handlers (ms-msdt:, ms-officecmd:, ms-settings:…) are many, and
// the next dangerous one isn't listed yet: all of them.
const REFUSED_SCHEME_PREFIXES = ["ms-", "microsoft-"];

// The desktop assistants this is built for, each with its own scheme
// (RFC 8252 §7.1). Exact names: `claudeevil:` is not `claude:` (R-L17).
const KNOWN_APP_SCHEMES = new Set(["claude:", "cursor:", "vscode:", "vscode-insiders:"]);

/** Whether `uri` opens one of the assistants Frac knows by its own scheme. */
export function isKnownAppScheme(uri: string): boolean {
  return KNOWN_APP_SCHEMES.has(new URL(uri).protocol);
}

/**
 * Whether the person may be sent to `uri` without choosing to: a website, an
 * app listening on this computer, or a known assistant's scheme. Any other
 * scheme starts whatever program claims it, which Allow — with the page's
 * warning — may do, and Deny must not (R-L17).
 */
export function opensWithoutAsking(uri: string): boolean {
  const u = new URL(uri);
  return u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.has(u.hostname)) || KNOWN_APP_SCHEMES.has(u.protocol);
}

/** Why `raw` can't be registered as a redirect URI, or null when it can. */
export function redirectUriProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `${raw} is not a URL.`;
  }
  if (u.hash) return `${raw} has a fragment; a redirect URI can't.`;
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname) ? null : `${raw}: plain http is allowed for localhost only.`;
  if (REFUSED_SCHEMES.has(u.protocol) || REFUSED_SCHEME_PREFIXES.some((p) => u.protocol.startsWith(p))) {
    return `${raw}: the ${u.protocol} scheme can't be a redirect URI.`;
  }
  // A native app's own scheme, e.g. cursor:// (RFC 8252 §7.1).
  return null;
}

/**
 * The registered URI `requested` stands for, or null. Exact match, except
 * that a loopback URI may come back on another port (RFC 8252 §7.3): a
 * desktop app listens on whatever port is free. With none requested, an app
 * with exactly one registered URI means that one.
 */
function matchRedirectUri(registered: string[], requested: string | null): string | null {
  if (requested === null) return registered.length === 1 ? registered[0] : null;
  if (registered.includes(requested)) return requested;
  let r: URL;
  try {
    r = new URL(requested);
  } catch {
    return null;
  }
  if (r.protocol !== "http:" || !LOOPBACK.has(r.hostname) || r.hash) return null;
  const portless = registered.some((reg) => {
    const g = new URL(reg);
    return g.protocol === "http:" && g.hostname === r.hostname && g.pathname === r.pathname && g.search === r.search;
  });
  return portless ? requested : null;
}

/** `uri` with `params` added to its query, as the authorization response goes back. */
function withParams(uri: string, params: Record<string, string | null>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
  return u.toString();
}

// ── Registration (RFC 7591) ──────────────────────────────────────────────────

type OAuthError = { status: number; body: { error: string; error_description?: string }; headers?: Record<string, string> };
type OAuthResult = { status: number; body: Record<string, unknown>; headers?: Record<string, string> } | OAuthError;

const err = (status: number, error: string, description?: string, headers?: Record<string, string>): OAuthError => ({
  status,
  body: description ? { error, error_description: description } : { error },
  headers,
});

const AUTH_METHODS = ["none", "client_secret_basic", "client_secret_post"] as const;
type AuthMethod = (typeof AUTH_METHODS)[number];

/** A name fit to show on the consent page: printable, one line, short. */
function cleanName(raw: unknown): string {
  const s = typeof raw === "string" ? raw.replace(/[\p{C}]/gu, " ").replace(/\s+/g, " ").trim() : "";
  return s.slice(0, 60) || "An unnamed app";
}

// Registrations per client address, in this process: the task is single, and
// a restart forgets — the global ceiling below still holds.
const registrationsByIp = slidingWindow(MAX_REGISTRATIONS_PER_IP_10_MIN, 10 * 60 * 1000);

/**
 * The address registrations are counted by. An IPv6 client is its /64: a
 * host is handed a whole one, and each of its addresses was a fresh
 * allowance until the global ceiling — everyone's — was spent (R-M8).
 */
function registrationBucket(ip: string): string {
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

export async function registerClient(body: unknown, clientIp: string | null): Promise<OAuthResult> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return err(400, "invalid_client_metadata", "Send the client's metadata as a JSON object.");
  }
  const m = body as Record<string, unknown>;
  const now = new Date();

  const uris = m.redirect_uris;
  if (
    !Array.isArray(uris) ||
    uris.length === 0 ||
    uris.length > MAX_REDIRECT_URIS ||
    !uris.every((u) => typeof u === "string" && u.length <= MAX_REDIRECT_URI_LENGTH)
  ) {
    return err(
      400,
      "invalid_redirect_uri",
      `redirect_uris must be a list of one to ${MAX_REDIRECT_URIS} URIs of up to ${MAX_REDIRECT_URI_LENGTH} characters.`
    );
  }
  for (const u of uris as string[]) {
    const problem = redirectUriProblem(u);
    if (problem) return err(400, "invalid_redirect_uri", problem);
  }

  // RFC 7591 §2: client_secret_basic when unspecified.
  const method = (m.token_endpoint_auth_method ?? "client_secret_basic") as AuthMethod;
  if (!AUTH_METHODS.includes(method)) {
    return err(400, "invalid_client_metadata", `token_endpoint_auth_method must be one of ${AUTH_METHODS.join(", ")}.`);
  }
  const grantTypes = m.grant_types ?? ["authorization_code"];
  if (
    !Array.isArray(grantTypes) ||
    !grantTypes.includes("authorization_code") ||
    !grantTypes.every((g) => g === "authorization_code" || g === "refresh_token")
  ) {
    return err(400, "invalid_client_metadata", "grant_types may be authorization_code and refresh_token only.");
  }
  const responseTypes = m.response_types ?? ["code"];
  if (!Array.isArray(responseTypes) || !responseTypes.every((r) => r === "code")) {
    return err(400, "invalid_client_metadata", "response_types may be code only.");
  }

  const bucket = clientIp ? registrationBucket(clientIp) : null;
  if (bucket && !registrationsByIp.take(bucket)) {
    return err(429, "temporarily_unavailable", "Too many registrations from this address. Try again in a few minutes.");
  }
  const since = new Date(now.getTime() - 10 * 60 * 1000);
  if ((await systemDb.oAuthClient.count({ where: { createdAt: { gt: since } } })) >= MAX_REGISTRATIONS_PER_10_MIN) {
    if (bucket) registrationsByIp.refund(bucket);
    return err(429, "temporarily_unavailable", "Too many registrations just now. Try again in a few minutes.");
  }
  // Registrations nobody ever connected with. One that connected stays, so
  // the app can come back with its client_id after being disconnected.
  await systemDb.oAuthClient.deleteMany({
    where: { connectedAt: null, createdAt: { lt: new Date(now.getTime() - UNUSED_CLIENT_TTL_MS) } },
  });

  const id = randomBytes(18).toString("base64url");
  const secret = method === "none" ? null : randomBytes(32).toString("base64url");
  const name = cleanName(m.client_name);
  await systemDb.oAuthClient.create({
    data: { id, name, redirectUris: uris as string[], secretHash: secret ? sha256(secret).toString("hex") : null, createdAt: now },
  });
  const beyond = await systemDb.oAuthClient.findMany({
    where: { connectedAt: null },
    orderBy: { createdAt: "desc" },
    skip: MAX_UNUSED_CLIENTS,
    take: 1000,
    select: { id: true },
  });
  if (beyond.length) await systemDb.oAuthClient.deleteMany({ where: { id: { in: beyond.map((c) => c.id) }, connectedAt: null } });
  return {
    status: 201,
    body: {
      client_id: id,
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    },
  };
}

// ── Authorization (the consent page) ─────────────────────────────────────────

export type AuthorizeRequest = {
  client: { id: string; name: string };
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  /** What the app asked for, which the consent page offers first. */
  requestedAccess: ApiTokenAccess;
};

export type ParsedAuthorize =
  | { ok: true; request: AuthorizeRequest }
  // The app or its redirect URI couldn't be confirmed: nowhere safe to send
  // the person, so the page says what's wrong.
  | { ok: false; redirect: null; error: string }
  // Anything else is the app's to hear about at its own redirect URI — but
  // registration is open, so that URI is whatever the registrant chose: the
  // page says what's wrong and offers the way back as a link the person
  // follows, never a redirect on its own (sweep S22, RFC 9700 §4.11.2).
  | { ok: false; redirect: string; error: string };

const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** Checks an authorization request: the consent page's query, as the app sent it. */
export async function parseAuthorizeRequest(query: URLSearchParams, origin: string): Promise<ParsedAuthorize> {
  const get = (k: string) => query.get(k);
  const clientId = get("client_id");
  if (!clientId) return { ok: false, redirect: null, error: "The link has no client_id, so there's no app to connect." };
  const client = await systemDb.oAuthClient.findUnique({ where: { id: clientId }, select: { id: true, name: true, redirectUris: true } });
  if (!client) {
    return {
      ok: false,
      redirect: null,
      error: `That app isn't registered here, or its registration lapsed. Remove ${BRAND.name} from the app, then add it again.`,
    };
  }
  const redirectUri = matchRedirectUri(client.redirectUris, get("redirect_uri"));
  if (!redirectUri) {
    return { ok: false, redirect: null, error: "The link sends you back to an address the app didn't register, so it was stopped here." };
  }
  // Checked again: a URI registered before a scheme was refused is still in
  // the table (R-L17).
  if (redirectUriProblem(redirectUri)) {
    return { ok: false, redirect: null, error: `The app returns to an address ${BRAND.name} no longer accepts. Remove ${BRAND.name} from the app, then add it again.` };
  }

  const state = get("state");
  const back = (error: string, description: string) => ({
    ok: false as const,
    redirect: withParams(redirectUri, { error, error_description: description, state, iss: oauthUrls(origin).issuer }),
    error: description,
  });
  if (get("response_type") !== "code") return back("unsupported_response_type", "Only response_type=code is supported.");
  const codeChallenge = get("code_challenge");
  if (!codeChallenge || get("code_challenge_method") !== "S256" || !PKCE_CHALLENGE.test(codeChallenge)) {
    return back("invalid_request", "PKCE is required: send code_challenge with code_challenge_method=S256.");
  }
  if (!resourceAccepted(get("resource"), origin)) {
    return back("invalid_target", `The only resource here is ${oauthUrls(origin).resource}.`);
  }
  // Unknown scopes are ignored rather than refused: clients add their own
  // (offline_access, openid), and the person chooses the access regardless.
  const scopes = (get("scope") ?? "").split(" ");
  return {
    ok: true,
    request: {
      client: { id: client.id, name: client.name },
      redirectUri,
      state,
      codeChallenge,
      requestedAccess: scopes.includes("write") ? "WRITE" : "READ",
    },
  };
}

/** Where the person goes after clicking Allow: back to the app, with a code. */
export async function issueCode(
  request: AuthorizeRequest,
  grant: { userId: string; workspaceId: string; access: ApiTokenAccess },
  origin: string
): Promise<string> {
  const now = new Date();
  const code = newTokenSecret(CODE_PREFIX);
  // Codes that can no longer be used; one row per consent otherwise lingers.
  await systemDb.oAuthCode.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) } } });
  await systemDb.oAuthCode.create({
    data: {
      codeHash: hashToken(code),
      clientId: request.client.id,
      userId: grant.userId,
      workspaceId: grant.workspaceId,
      access: grant.access,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      expiresAt: new Date(now.getTime() + CODE_TTL_MS),
    },
  });
  return withParams(request.redirectUri, { code, state: request.state, iss: oauthUrls(origin).issuer });
}

/** Where the person goes after clicking Deny. */
function denyRedirect(request: AuthorizeRequest, origin: string): string {
  return withParams(request.redirectUri, {
    error: "access_denied",
    error_description: "The person declined to connect.",
    state: request.state,
    iss: oauthUrls(origin).issuer,
  });
}

/**
 * What Allow or Deny on the consent page comes to for `userId`, signed in and
 * not disabled: where to send them, or what to say. The page's action adds the
 * session and the activity line; the rules are here, where verify:oauth
 * reaches them (R-L25). Everything the page showed is checked again from the
 * original query — an action is a public endpoint, callable without the page.
 *
 * `redirect` is null when Deny would start a program the person never chose:
 * an app's unknown scheme is followed only on Allow, past the page's warning
 * (R-L17). A request gone bad is said, not sent back on its own (S22).
 */
export async function consentDecision(
  query: URLSearchParams,
  userId: string,
  choice: { allow: boolean; workspaceId: string; access: ApiTokenAccess },
  origin: string
): Promise<
  | { ok: true; redirect: string | null; allowed: { clientName: string; access: ApiTokenAccess } | null }
  | { ok: false; error: string }
> {
  const parsed = await parseAuthorizeRequest(query, origin);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (!choice.allow) {
    const back = denyRedirect(parsed.request, origin);
    return { ok: true, redirect: opensWithoutAsking(back) ? back : null, allowed: null };
  }

  const member = await systemDb.membership.findUnique({
    where: { userId_workspaceId: { userId, workspaceId: choice.workspaceId } },
    select: { role: true },
  });
  if (!member) return { ok: false, error: "You're not a member of that company." };
  // A viewer's assistant reads, whichever box was ticked (S88).
  const access = member.role === "VIEWER" ? "READ" : choice.access;
  const redirect = await issueCode(parsed.request, { userId, workspaceId: choice.workspaceId, access }, origin);
  return { ok: true, redirect, allowed: { clientName: parsed.request.client.name, access } };
}

// ── Token endpoint ───────────────────────────────────────────────────────────

type Client = { id: string; name: string };

/**
 * The client a token or revocation request comes from: a client secret by
 * HTTP Basic or in the form when it has one, the bare client_id when it is
 * public. RFC 6749 §2.3.
 */
async function authenticateClient(form: URLSearchParams, authorization: string | null): Promise<{ ok: true; client: Client } | OAuthError> {
  let id = form.get("client_id");
  let secret = form.get("client_secret");
  let basic = false;
  const m = /^Basic\s+(\S+)$/i.exec(authorization ?? "");
  if (m) {
    basic = true;
    const decoded = Buffer.from(m[1], "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon < 0) return err(401, "invalid_client", "Malformed Basic credentials.", { "www-authenticate": 'Basic realm="oauth"' });
    // Each half is form-urlencoded (RFC 6749 §2.3.1).
    const dec = (s: string) => decodeURIComponent(s.replace(/\+/g, " "));
    let basicId: string;
    try {
      basicId = dec(decoded.slice(0, colon));
      secret = dec(decoded.slice(colon + 1));
    } catch {
      // "%zz" isn't form-encoding: refused as a client error, not a 500 (A2-15).
      return err(401, "invalid_client", "Malformed Basic credentials.", { "www-authenticate": 'Basic realm="oauth"' });
    }
    if (id && id !== basicId) return err(400, "invalid_request", "client_id differs between the header and the form.");
    id = basicId;
  }
  const unknown = () =>
    err(401, "invalid_client", "Unknown client, or wrong secret. Register again.", basic ? { "www-authenticate": 'Basic realm="oauth"' } : {});
  if (!id) return err(401, "invalid_client", "Send client_id.");
  const client = await systemDb.oAuthClient.findUnique({ where: { id }, select: { id: true, name: true, secretHash: true } });
  if (!client) return unknown();
  if (client.secretHash && (!secret || !sameSecret(secret, client.secretHash))) return unknown();
  return { ok: true, client: { id: client.id, name: client.name } };
}

/** Whether `userId` may still hold a key to `workspaceId`'s books. */
async function stillMember(userId: string, workspaceId: string): Promise<boolean> {
  const m = await systemDb.membership.findUnique({
    where: { userId_workspaceId: { userId, workspaceId } },
    select: { user: { select: { isDisabled: true } } },
  });
  return !!m && !m.user.isDisabled;
}

function tokenResponse(access: ApiTokenAccess, accessToken: string, refreshToken: string): OAuthResult {
  return {
    status: 200,
    body: {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token: refreshToken,
      scope: access === "WRITE" ? "read write" : "read",
    },
  };
}

// A connection's refresh tokens all carry one secret of its own, the family,
// and the row keeps its hash: a refresh token rotated away any number of
// times ago still names the connection it came from, so presenting it revokes
// that connection — reuse detection that a thief who has rotated twice can't
// outrun (R-M6). Secret, not the row's id, which the MCP page shows: knowing
// the family means having held one of its tokens.
//
//   rbkr_<family>.<secret>      a token from before families: rbkr_<secret>
const FAMILY = /^rbkr_([A-Za-z0-9_-]{22})\.[A-Za-z0-9_-]{43}$/;

const familyOf = (refreshToken: string): string | null => FAMILY.exec(refreshToken)?.[1] ?? null;

function freshTokens(now: Date, family: string) {
  const accessToken = newTokenSecret();
  const refreshToken = `${REFRESH_PREFIX}${family}.${randomBytes(32).toString("base64url")}`;
  return {
    accessToken,
    refreshToken,
    data: {
      tokenHash: hashToken(accessToken),
      lastFour: accessToken.slice(-4),
      expiresAt: new Date(now.getTime() + ACCESS_TTL_S * 1000),
      refreshTokenHash: hashToken(refreshToken),
      refreshExpiresAt: new Date(now.getTime() + REFRESH_TTL_MS),
      refreshFamilyHash: hashToken(family),
    },
  };
}

const newFamily = () => randomBytes(16).toString("base64url");

// The pair a rotation issued, kept for a racing retry: sealed to its row, and
// only for the grace window (R-M7).
const lastRefreshContext = (tokenId: string) => `apiToken:${tokenId}:lastRefresh`;

/** POST /api/oauth/token: a code or a refresh token in, a fresh pair out. */
export async function tokenRequest(form: URLSearchParams, authorization: string | null, origin: string): Promise<OAuthResult> {
  const grantType = form.get("grant_type");
  if (grantType !== "authorization_code" && grantType !== "refresh_token") {
    return err(400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token.");
  }
  const authed = await authenticateClient(form, authorization);
  if (!("ok" in authed)) return authed;
  const { client } = authed;
  if (!resourceAccepted(form.get("resource"), origin)) {
    return err(400, "invalid_target", `The only resource here is ${oauthUrls(origin).resource}.`);
  }
  const now = new Date();
  // Pairs kept for a racing retry whose window has closed: any connection's,
  // so one that refreshed once and went quiet doesn't keep its pair at rest
  // until it next refreshes (R-M7).
  await systemDb.apiToken.updateMany({
    where: { lastRefresh: { not: null }, rotatedAt: { lt: new Date(now.getTime() - REFRESH_GRACE_MS) } },
    data: { lastRefresh: null },
  });
  return grantType === "authorization_code" ? exchangeCode(form, client, now) : refresh(form, client, now);
}

async function exchangeCode(form: URLSearchParams, client: Client, now: Date): Promise<OAuthResult> {
  const code = form.get("code");
  const verifier = form.get("code_verifier");
  if (!code) return err(400, "invalid_request", "Send the code.");
  if (!verifier || !PKCE_VERIFIER.test(verifier)) return err(400, "invalid_request", "Send the PKCE code_verifier.");

  const codeHash = hashToken(code);
  const row = await systemDb.oAuthCode.findUnique({ where: { codeHash } });
  const invalid = err(400, "invalid_grant", "The code is unknown, expired or already used. Connect again.");
  if (!row || row.clientId !== client.id) return invalid;
  if (row.usedAt) {
    // Presented twice: whoever has it now may not be the app, so the
    // connection it was swapped for goes too (RFC 6749 §4.1.2).
    if (row.tokenId) await systemDb.apiToken.deleteMany({ where: { id: row.tokenId } });
    return invalid;
  }
  if (row.expiresAt.getTime() <= now.getTime()) return invalid;
  const redirectUri = form.get("redirect_uri");
  if (redirectUri !== null && redirectUri !== row.redirectUri) return invalid;
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  if (challenge !== row.codeChallenge) return err(400, "invalid_grant", "The code_verifier doesn't match the code_challenge.");

  if (!(await stillMember(row.userId, row.workspaceId))) return invalid;

  const t = freshTokens(now, newFamily());
  // Claimed in the same transaction that makes the connection: of two racing
  // requests one wins, and a failure after the claim no longer burns the code
  // the app will retry with (A2-15).
  const won = await systemDb.$transaction(async (tx) => {
    const claimed = await tx.oAuthCode.updateMany({ where: { codeHash, usedAt: null }, data: { usedAt: now } });
    if (claimed.count !== 1) return false;
    // Connecting the same app again replaces its earlier connection, and
    // connections left to lapse are cleared, so the MCP page lists what's live.
    await tx.apiToken.deleteMany({
      where: {
        OR: [
          { userId: row.userId, workspaceId: row.workspaceId, clientId: client.id },
          { clientId: { not: null }, refreshExpiresAt: { lt: now } },
        ],
      },
    });
    const created = await tx.apiToken.create({
      data: { userId: row.userId, workspaceId: row.workspaceId, name: client.name, access: row.access, clientId: client.id, ...t.data },
      select: { id: true },
    });
    await tx.oAuthCode.update({ where: { codeHash }, data: { tokenId: created.id } });
    await tx.oAuthClient.updateMany({ where: { id: client.id, connectedAt: null }, data: { connectedAt: now } });
    return true;
  });
  if (!won) return invalid;
  return tokenResponse(row.access as ApiTokenAccess, t.accessToken, t.refreshToken);
}

async function refresh(form: URLSearchParams, client: Client, now: Date): Promise<OAuthResult> {
  const refreshToken = form.get("refresh_token");
  if (!refreshToken) return err(400, "invalid_request", "Send the refresh_token.");
  const refreshTokenHash = hashToken(refreshToken);
  const invalid = err(400, "invalid_grant", "The refresh token is unknown, expired or revoked. Connect again.");
  const row = await systemDb.apiToken.findUnique({
    where: { refreshTokenHash },
    select: { id: true, clientId: true, userId: true, workspaceId: true, access: true, refreshExpiresAt: true },
  });
  if (!row) return replayedRefresh(refreshToken, client, now, invalid);
  if (row.clientId !== client.id) return invalid;
  if (!row.refreshExpiresAt || row.refreshExpiresAt.getTime() <= now.getTime()) {
    await systemDb.apiToken.deleteMany({ where: { id: row.id } });
    return invalid;
  }
  if (!(await stillMember(row.userId, row.workspaceId))) return invalid;

  // Rotation: the old refresh token is replaced, and of two racing refreshes
  // with it, one wins. The loser — or the same app retrying after a lost
  // response — gets the winner's pair for REFRESH_GRACE_MS (replayedRefresh),
  // rather than the invalid_grant MCP clients treat as "sign in again" (S23).
  // A token from before families gets one at its first rotation.
  const t = freshTokens(now, familyOf(refreshToken) ?? newFamily());
  const rotated = await systemDb.apiToken.updateMany({
    where: { id: row.id, refreshTokenHash },
    data: {
      ...t.data,
      prevRefreshTokenHash: refreshTokenHash,
      rotatedAt: now,
      // The live pair, for a racing retry. Not without a key: tokens are
      // otherwise kept only as hashes, and a racing retry is then revoked —
      // replayedRefresh's safe path (re-sweep #4). Not by NODE_ENV either: a
      // dev server pointed at production's database is production's (R-L108).
      lastRefresh: dataKey()
        ? encryptSecret(JSON.stringify({ a: t.accessToken, r: t.refreshToken }), lastRefreshContext(row.id))
        : null,
    },
  });
  if (rotated.count !== 1) return replayedRefresh(refreshToken, client, now, invalid);
  return tokenResponse(row.access as ApiTokenAccess, t.accessToken, t.refreshToken);
}

/**
 * A refresh token that was already rotated away. Within the grace window it is
 * a concurrent or retried refresh by the app itself: it gets the same pair the
 * rotation issued. After it — or for a token rotated away more than once —
 * someone is replaying a token that should be dead: it may have been stolen,
 * and the thief may hold the live one, so the connection is revoked (RFC 9700
 * §4.14.2: reuse detection). The family finds it however long ago (R-M6).
 */
async function replayedRefresh(refreshToken: string, client: Client, now: Date, invalid: OAuthError): Promise<OAuthResult> {
  const prev = await systemDb.apiToken.findUnique({
    where: { prevRefreshTokenHash: hashToken(refreshToken) },
    select: { id: true, clientId: true, access: true, rotatedAt: true, lastRefresh: true },
  });
  if (prev && prev.clientId === client.id) {
    if (prev.rotatedAt && now.getTime() - prev.rotatedAt.getTime() <= REFRESH_GRACE_MS && prev.lastRefresh) {
      try {
        const pair = JSON.parse(decryptSecret(prev.lastRefresh, lastRefreshContext(prev.id))) as { a: string; r: string };
        return tokenResponse(prev.access as ApiTokenAccess, pair.a, pair.r);
      } catch {
        // Unreadable: fall through to revoking, the safe side.
      }
    }
    await systemDb.apiToken.deleteMany({ where: { id: prev.id } });
    return invalid;
  }
  const family = familyOf(refreshToken);
  if (family) await systemDb.apiToken.deleteMany({ where: { refreshFamilyHash: hashToken(family), clientId: client.id } });
  return invalid;
}

/**
 * POST /api/oauth/revoke (RFC 7009): disconnects, whichever of the pair is
 * sent — or a refresh token since rotated away, which still names the
 * connection: an app revoking with the token it last saw, a moment after a
 * rotation it never heard back from, did nothing (R-L16).
 */
export async function revokeRequest(form: URLSearchParams, authorization: string | null): Promise<OAuthResult> {
  const authed = await authenticateClient(form, authorization);
  if (!("ok" in authed)) return authed;
  const token = form.get("token");
  if (!token) return err(400, "invalid_request", "Send the token to revoke.");
  const hash = hashToken(token);
  const family = familyOf(token);
  await systemDb.apiToken.deleteMany({
    where: {
      clientId: authed.client.id,
      OR: [
        { tokenHash: hash },
        { refreshTokenHash: hash },
        { prevRefreshTokenHash: hash },
        ...(family ? [{ refreshFamilyHash: hashToken(family) }] : []),
      ],
    },
  });
  // 200 whether or not there was anything to revoke (RFC 7009 §2.2).
  return { status: 200, body: {} };
}
