// Verifies OAuth for the MCP endpoint the way an assistant meets it: the MCP
// SDK's own client, given nothing but the /api/mcp URL, discovers the
// metadata, registers itself, is "sent to" the consent page, swaps the code
// and connects — then everything that must be refused is tried.
//
//   pnpm run verify:oauth
//
// Needs a local Postgres with migrations applied, reached through
// APP_DATABASE_URL (docs/development.md → "Local dev"). No server is started: the client's
// fetch is routed straight to the route handlers. The consent page is stood in
// for by lib/oauth.ts — parseAuthorizeRequest and issueCode for connecting,
// consentDecision (its action's rules) for Allow and Deny themselves; the page
// itself is a click in a browser.
//
// Run it after touching lib/oauth.ts, lib/oauthHttp.ts, app/api/oauth/,
// lib/apiTokens.ts, lib/uploadLinks.ts or the 401 in lib/mcp/http.ts.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { systemDb } from "@/lib/db";
import { addMember, COMPANIES_PER_CREATOR, CompanyLimitReached, createWorkspace, removeMember, setMemberRole, soleOwnerOf } from "@/lib/workspaces";
import { hashToken, listApiTokens } from "@/lib/apiTokens";
import { handleMcpRequest } from "@/lib/mcp/http";
import { consentDecision, isKnownAppScheme, issueCode, parseAuthorizeRequest, redirectUriProblem, registerClient, resetRefreshSweep } from "@/lib/oauth";
import { makeUploadToken, readUploadToken, spendUploadLink, unspendUploadLink } from "@/lib/uploadLinks";
import * as register from "@/app/api/oauth/register/route";
import * as token from "@/app/api/oauth/token/route";
import * as revoke from "@/app/api/oauth/revoke/route";
import * as asMeta from "@/app/api/oauth/authorization-server/route";
import * as prMeta from "@/app/api/oauth/protected-resource/route";
import { assertLocalDatabase } from "./localOnly";

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
}

const ORIGIN = "http://books.test";
const MCP_URL = `${ORIGIN}/api/mcp`;
const SLUG = "oauth-test";
const OWNER = "oauth-owner@example.invalid";
const MEMBER = "oauth-member@example.invalid";
const VIEWER = "oauth-viewer@example.invalid";
const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";

// The app, as the browser and the network would deliver to it.
async function route(req: Request): Promise<Response> {
  const { pathname } = new URL(req.url);
  const m = req.method;
  if (pathname.startsWith("/.well-known/oauth-protected-resource")) return prMeta.GET(req);
  if (pathname.startsWith("/.well-known/oauth-authorization-server")) return asMeta.GET(req);
  if (pathname === "/api/oauth/register") return m === "OPTIONS" ? register.OPTIONS() : register.POST(req);
  if (pathname === "/api/oauth/token") return m === "OPTIONS" ? token.OPTIONS() : token.POST(req);
  if (pathname === "/api/oauth/revoke") return revoke.POST(req);
  if (pathname === "/api/mcp") return handleMcpRequest(req);
  return new Response("not found", { status: 404 });
}
const fetchFn = (url: string | URL, init?: RequestInit) => route(new Request(url, init));

/** An MCP client's OAuth state, kept in memory, as Claude keeps it on its side. */
class Provider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = "";
  authorizationUrl?: URL;
  constructor(private readonly redirect: string, private readonly method: "none" | "client_secret_basic" = "none") {}
  get redirectUrl() { return this.redirect; }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: "[verify] Claude", redirect_uris: [this.redirect], token_endpoint_auth_method: this.method, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };
  }
  clientInformation() { return this.info; }
  saveClientInformation(i: OAuthClientInformationMixed) { this.info = i; }
  tokens() { return this.saved; }
  saveTokens(t: OAuthTokens) { this.saved = t; }
  redirectToAuthorization(u: URL) { this.authorizationUrl = u; }
  saveCodeVerifier(v: string) { this.verifier = v; }
  codeVerifier() { return this.verifier; }
}

function transport(provider: Provider) {
  return new StreamableHTTPClientTransport(new URL(MCP_URL), { authProvider: provider, fetch: fetchFn });
}

/** The consent page's Allow, for `userId` in `workspaceId`: the code, or why not. */
async function consent(authorizationUrl: URL, userId: string, workspaceId: string, access: "READ" | "WRITE") {
  const parsed = await parseAuthorizeRequest(authorizationUrl.searchParams, ORIGIN);
  if (!parsed.ok) throw new Error(parsed.redirect ?? parsed.error);
  const back = new URL(await issueCode(parsed.request, { userId, workspaceId, access }, ORIGIN));
  return { back, code: back.searchParams.get("code")! };
}

const form = (params: Record<string, string>, headers: Record<string, string> = {}) =>
  route(new Request(`${ORIGIN}/api/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(params).toString(),
  }));
const json = async (r: Promise<Response> | Response) => {
  const res = await r;
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
};
const listTools = (accessToken: string) =>
  handleMcpRequest(new Request(MCP_URL, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json", authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }));
const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function cleanup() {
  const w = await systemDb.workspace.findUnique({ where: { slug: SLUG } });
  if (w) await systemDb.workspace.delete({ where: { id: w.id } });
  const ownerRow = await systemDb.user.findUnique({ where: { email: OWNER }, select: { id: true } });
  if (ownerRow) await systemDb.workspace.deleteMany({ where: { name: "Cap Test", createdByUserId: ownerRow.id } });
  await systemDb.user.deleteMany({ where: { email: { in: [OWNER, MEMBER, VIEWER] } } });
  // Only the clients this script registers — every name it gives starts so.
  // A real "Claude" a developer connected locally is left alone (S79).
  await systemDb.oAuthClient.deleteMany({ where: { name: { startsWith: "[verify] " } } });
}

async function main() {
  await assertLocalDatabase("verify:oauth");
  // A racing retry's pair is kept only under a data key (R-L108); a
  // throwaway one when .env has none, before anything reads it.
  process.env.BOOKS_DATA_KEY ||= randomBytes(32).toString("base64");
  await cleanup();
  const user = (email: string) => systemDb.user.create({ data: { email, name: email, emailVerified: true }, select: { id: true } });
  const [owner, member] = await Promise.all([user(OWNER), user(MEMBER)]);
  const ws = await createWorkspace({ slug: SLUG, name: "OAuth Test Inc", ownerEmail: OWNER, ownerUserId: owner.id });
  await systemDb.membership.create({ data: { userId: member.id, workspaceId: ws.id, role: "MEMBER" } });

  console.log("\n— discovery: from nothing but the URL —");
  const bare = await handleMcpRequest(new Request(MCP_URL, { method: "POST", body: "{}" }));
  const www = bare.headers.get("www-authenticate") ?? "";
  check("a tokenless request is 401 with resource_metadata", bare.status === 401 && www.includes(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`), www);
  check("…and no invalid_token (nothing was presented)", !www.includes("invalid_token"));
  const pr = await json(fetchFn(`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp`));
  check("protected-resource metadata names /api/mcp and this issuer", pr.body?.resource === MCP_URL && pr.body?.authorization_servers?.[0] === ORIGIN, pr.body);
  const as = await json(fetchFn(`${ORIGIN}/.well-known/oauth-authorization-server`));
  check("authorization-server metadata: S256, code, registration", as.body?.issuer === ORIGIN && as.body?.code_challenge_methods_supported?.join() === "S256" && as.body?.registration_endpoint === `${ORIGIN}/api/oauth/register`, as.body);
  check("metadata is readable cross-origin", as.headers.get("access-control-allow-origin") === "*");
  const pre = await fetchFn(`${ORIGIN}/api/oauth/token`, { method: "OPTIONS" });
  check("the token endpoint answers a CORS preflight", pre.status === 204);

  console.log("\n— the SDK client connects, end to end —");
  const claude = new Provider(CLAUDE_REDIRECT);
  const t1 = transport(claude);
  let redirected = false;
  try {
    await new Client({ name: "verify-oauth", version: "1" }).connect(t1);
  } catch (e) {
    redirected = e instanceof UnauthorizedError;
  }
  check("the first connect stops to send the person to consent", redirected && !!claude.authorizationUrl);
  const authUrl = claude.authorizationUrl!;
  check("…at /oauth/authorize, with PKCE S256 and the resource", authUrl.pathname === "/oauth/authorize" && authUrl.searchParams.get("code_challenge_method") === "S256" && authUrl.searchParams.get("resource") === MCP_URL, authUrl.toString());
  check("the client registered itself (public, no secret)", !!claude.info?.client_id && !("client_secret" in (claude.info ?? {})));
  const { back, code } = await consent(authUrl, owner.id, ws.id, "WRITE");
  check("Allow sends it back to its redirect URI with code, state and iss", back.origin + back.pathname === CLAUDE_REDIRECT && !!code && back.searchParams.get("state") === authUrl.searchParams.get("state") && back.searchParams.get("iss") === ORIGIN);
  await t1.finishAuth(code);
  check("the code is swapped for an access and a refresh token", !!claude.saved?.access_token && !!claude.saved?.refresh_token && claude.saved?.token_type === "Bearer");
  check("…scoped as granted", claude.saved?.scope === "read write", claude.saved?.scope);
  const c = new Client({ name: "verify-oauth", version: "1" });
  await c.connect(transport(claude));
  const tools = new Set((await c.listTools()).tools.map((t) => t.name));
  check("connected: it sees the company's tools, write ones included", tools.has("get_company_overview") && tools.has("categorize_transaction"));
  const overview = await c.callTool({ name: "get_company_overview", arguments: {} });
  check("…and calls them", !overview.isError);
  await c.close();

  console.log("\n— The MCP page lists the connection —");
  const listed = await listApiTokens(ws.id, { userId: owner.id, role: "OWNER" });
  const conn = listed.find((t) => t.oauth);
  check("one connection, named for the app, with when it lapses", listed.length === 1 && conn?.name === "[verify] Claude" && conn.oauth?.lapsesAt instanceof Date, listed);

  console.log("\n— codes —");
  const replay = await json(form({ grant_type: "authorization_code", code, code_verifier: claude.verifier, client_id: claude.info!.client_id, redirect_uri: CLAUDE_REDIRECT }));
  check("a code works once", replay.status === 400 && replay.body?.error === "invalid_grant");
  check("…and replaying it revokes the connection it bought", (await listTools(claude.saved!.access_token)).status === 401);

  // A fresh connection for the rest, by hand.
  const p2 = pkce();
  const authorize = (params: Record<string, string>) =>
    parseAuthorizeRequest(new URLSearchParams({ response_type: "code", client_id: claude.info!.client_id, redirect_uri: CLAUDE_REDIRECT, code_challenge: p2.challenge, code_challenge_method: "S256", state: "s1", ...params }), ORIGIN);
  const ok = await authorize({ scope: "read" });
  check("asking for read offers read", ok.ok && ok.request.requestedAccess === "READ");
  const wrongVerifier = await (async () => {
    if (!ok.ok) return null;
    const back2 = new URL(await issueCode(ok.request, { userId: owner.id, workspaceId: ws.id, access: "READ" }, ORIGIN));
    return json(form({ grant_type: "authorization_code", code: back2.searchParams.get("code")!, code_verifier: pkce().verifier, client_id: claude.info!.client_id }));
  })();
  check("a wrong PKCE verifier is refused", wrongVerifier?.status === 400 && wrongVerifier.body?.error === "invalid_grant");
  const noPkce = await authorize({ code_challenge: "" });
  check("no PKCE: sent back to the app with invalid_request", !noPkce.ok && noPkce.redirect?.includes("error=invalid_request") === true);
  const plain = await authorize({ code_challenge_method: "plain" });
  check("PKCE plain is refused", !plain.ok && plain.redirect?.includes("error=invalid_request") === true);
  const otherResource = await authorize({ resource: "https://evil.example/api/mcp" });
  check("a resource that isn't /api/mcp is invalid_target", !otherResource.ok && otherResource.redirect?.includes("error=invalid_target") === true);
  const badRedirect = await authorize({ redirect_uri: "https://evil.example/cb" });
  check("an unregistered redirect URI is refused without redirecting", !badRedirect.ok && badRedirect.redirect === null);
  const unknownClient = await authorize({ client_id: "nope" });
  check("an unknown client is refused without redirecting", !unknownClient.ok && unknownClient.redirect === null);
  if (ok.ok) {
    const expiring = new URL(await issueCode(ok.request, { userId: owner.id, workspaceId: ws.id, access: "READ" }, ORIGIN)).searchParams.get("code")!;
    await systemDb.oAuthCode.updateMany({ where: { usedAt: null, clientId: claude.info!.client_id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const late = await json(form({ grant_type: "authorization_code", code: expiring, code_verifier: p2.verifier, client_id: claude.info!.client_id }));
    check("an expired code is refused", late.status === 400 && late.body?.error === "invalid_grant");

    // One code, tried every wrong way before the right one: each refusal leaves
    // it unspent, so the last step shows the rule refused, not a dead code.
    const mint = async () => new URL(await issueCode(ok.request, { userId: owner.id, workspaceId: ws.id, access: "READ" }, ORIGIN)).searchParams.get("code")!;
    const mine = { grant_type: "authorization_code", code_verifier: p2.verifier, client_id: claude.info!.client_id, redirect_uri: CLAUDE_REDIRECT };
    const second = await json(fetchFn(`${ORIGIN}/api/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...new Provider("http://127.0.0.1:33419/callback").clientMetadata, client_name: "[verify] Second" }) }));
    const guarded = await mint();
    const byAnother = await json(form({ ...mine, code: guarded, client_id: second.body?.client_id ?? "" }));
    check("a code is refused to a client it wasn't issued to, verifier and all", !!second.body?.client_id && byAnother.status === 400 && byAnother.body?.error === "invalid_grant", byAnother.body);
    const elsewhere = await json(form({ ...mine, code: guarded, redirect_uri: "https://claude.ai/api/mcp/other_callback" }));
    check("…and with a redirect_uri that isn't the one it was issued for", elsewhere.status === 400 && elsewhere.body?.error === "invalid_grant", elsewhere.body);
    const { code_verifier: _left, ...unproven } = mine;
    const noVerifier = await json(form({ ...unproven, code: guarded }));
    check("…and with no code_verifier at all", noVerifier.status === 400 && noVerifier.body?.error === "invalid_request", noVerifier.body);
    const rightful = await json(form({ ...mine, code: guarded }));
    check("…none of which spent it: the app it was issued to still redeems it", rightful.status === 200 && !!rightful.body?.access_token, rightful.body);
    const raced = await mint();
    const both = await Promise.all([json(form({ ...mine, code: raced })), json(form({ ...mine, code: raced }))]);
    check(
      "two redemptions at once: one connection, and the other is told invalid_grant",
      both.filter((r) => r.status === 200).length === 1 &&
        both.filter((r) => r.status === 400 && r.body?.error === "invalid_grant").length === 1 &&
        (await systemDb.apiToken.count({ where: { clientId: claude.info!.client_id } })) <= 1,
      both.map((r) => [r.status, r.body?.error])
    );
  }

  console.log("\n— access and refresh tokens —");
  const fresh = async (access: "READ" | "WRITE", userId = owner.id, provider = claude) => {
    const p = pkce();
    const parsed = await parseAuthorizeRequest(new URLSearchParams({ response_type: "code", client_id: provider.info!.client_id, redirect_uri: provider.redirectUrl, code_challenge: p.challenge, code_challenge_method: "S256" }), ORIGIN);
    if (!parsed.ok) throw new Error("authorize failed");
    const c2 = new URL(await issueCode(parsed.request, { userId, workspaceId: ws.id, access }, ORIGIN)).searchParams.get("code")!;
    return json(form({ grant_type: "authorization_code", code: c2, code_verifier: p.verifier, client_id: provider.info!.client_id, resource: MCP_URL }));
  };
  const readConn = await fresh("READ");
  check("a read connection's token is scoped read", readConn.body?.scope === "read" && readConn.body?.expires_in === 3600);
  const readTools = await (await listTools(readConn.body.access_token)).json();
  check("…and is shown no tool that changes the books", !readTools.result.tools.some((t: { name: string }) => t.name === "categorize_transaction"));
  check("connecting the same app again replaced the earlier connection", (await systemDb.apiToken.count({ where: { clientId: claude.info!.client_id } })) === 1);

  const r1 = await json(form({ grant_type: "refresh_token", refresh_token: readConn.body.refresh_token, client_id: claude.info!.client_id }));
  check("a refresh token gets a new pair", r1.status === 200 && r1.body.access_token !== readConn.body.access_token && r1.body.refresh_token !== readConn.body.refresh_token);
  check("…the new access token works", (await listTools(r1.body.access_token)).status === 200);
  check("…the old access token doesn't", (await listTools(readConn.body.access_token)).status === 401);
  const reused = await json(form({ grant_type: "refresh_token", refresh_token: readConn.body.refresh_token, client_id: claude.info!.client_id }));
  // Two parallel tool calls after the hourly expiry both refresh with the same
  // token; the loser used to get invalid_grant, which MCP clients answer by
  // asking the person to sign in again (S23).
  check("the old refresh token, again within the grace window, gets the same new pair", reused.status === 200 && reused.body?.access_token === r1.body.access_token && reused.body?.refresh_token === r1.body.refresh_token, JSON.stringify(reused.body));
  const otherApp = new Provider("http://127.0.0.1:33418/callback");
  const reg = await json(fetchFn(`${ORIGIN}/api/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...otherApp.clientMetadata, client_name: "[verify] Local" }) }));
  otherApp.info = reg.body;
  const stolen = await json(form({ grant_type: "refresh_token", refresh_token: r1.body.refresh_token, client_id: otherApp.info!.client_id }));
  check("another app can't use this app's refresh token", stolen.status === 400 && stolen.body?.error === "invalid_grant");

  await systemDb.apiToken.updateMany({ where: { clientId: claude.info!.client_id }, data: { expiresAt: new Date(Date.now() - 1000) } });
  const expiredRes = await listTools(r1.body.access_token);
  check("an expired access token is 401 invalid_token, pointing at refresh", expiredRes.status === 401 && (expiredRes.headers.get("www-authenticate") ?? "").includes('error="invalid_token"') && /refresh/.test(await expiredRes.text()));
  const r2 = await json(form({ grant_type: "refresh_token", refresh_token: r1.body.refresh_token, client_id: claude.info!.client_id }));
  check("…and refreshing brings it back", r2.status === 200 && (await listTools(r2.body.access_token)).status === 200);
  await systemDb.apiToken.updateMany({ where: { clientId: claude.info!.client_id }, data: { refreshExpiresAt: new Date(Date.now() - 1000) } });
  const lapsed = await json(form({ grant_type: "refresh_token", refresh_token: r2.body.refresh_token, client_id: claude.info!.client_id }));
  check("a lapsed connection can't refresh, and is cleared", lapsed.status === 400 && (await systemDb.apiToken.count({ where: { clientId: claude.info!.client_id } })) === 0);
  const rx = await fresh("READ");
  const ry = await json(form({ grant_type: "refresh_token", refresh_token: rx.body.refresh_token, client_id: claude.info!.client_id }));
  await systemDb.apiToken.updateMany({ where: { clientId: claude.info!.client_id }, data: { rotatedAt: new Date(Date.now() - 3 * 60 * 1000) } });
  const replayedLate = await json(form({ grant_type: "refresh_token", refresh_token: rx.body.refresh_token, client_id: claude.info!.client_id }));
  check("an old refresh token replayed after the grace window is refused…", replayedLate.status === 400 && replayedLate.body?.error === "invalid_grant");
  check("…and revokes the connection it was rotated out of (reuse detection)", (await listTools(ry.body.access_token)).status === 401);
  const deep0 = await fresh("READ");
  const deep1 = await json(form({ grant_type: "refresh_token", refresh_token: deep0.body.refresh_token, client_id: claude.info!.client_id }));
  const sealed = await systemDb.apiToken.findFirst({ where: { clientId: claude.info!.client_id }, select: { lastRefresh: true } });
  check("the pair kept for a racing retry is sealed to its row (R-M7)", sealed?.lastRefresh?.startsWith("enc:v2:") === true, sealed?.lastRefresh?.slice(0, 7));
  const deep2 = await json(form({ grant_type: "refresh_token", refresh_token: deep1.body.refresh_token, client_id: claude.info!.client_id }));
  await systemDb.apiToken.updateMany({ where: { clientId: claude.info!.client_id }, data: { rotatedAt: new Date(Date.now() - 3 * 60 * 1000) } });
  // The sweep runs at most once a minute; this is "the next one that sweeps".
  resetRefreshSweep();
  await json(form({ grant_type: "refresh_token", refresh_token: "rbkr_nothing", client_id: claude.info!.client_id }));
  check("…and cleared by the next token request once its window has passed (R-M7)", (await systemDb.apiToken.count({ where: { clientId: claude.info!.client_id, lastRefresh: { not: null } } })) === 0);
  const twoDeep = await json(form({ grant_type: "refresh_token", refresh_token: deep0.body.refresh_token, client_id: claude.info!.client_id }));
  check("a refresh token rotated away twice is refused…", twoDeep.status === 400 && twoDeep.body?.error === "invalid_grant");
  check("…and still revokes the connection, however many rotations ago (R-M6)", deep2.status === 200 && (await listTools(deep2.body.access_token)).status === 401);
  const rv0 = await fresh("READ");
  const rv1 = await json(form({ grant_type: "refresh_token", refresh_token: rv0.body.refresh_token, client_id: claude.info!.client_id }));
  await fetchFn(`${ORIGIN}/api/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: rv0.body.refresh_token, client_id: claude.info!.client_id }).toString() });
  check("revoking with the refresh token just rotated away disconnects too (R-L16)", rv1.status === 200 && (await listTools(rv1.body.access_token)).status === 401);

  console.log("\n— upload links: one file, and only while the connection lasts (R-L15) —");
  await fresh("WRITE");
  const upConn = await systemDb.apiToken.findFirstOrThrow({ where: { clientId: claude.info!.client_id }, select: { id: true } });
  const upLink = makeUploadToken({ workspaceId: ws.id, transactionId: "txn-upload-test", userId: owner.id, tokenId: upConn.id });
  const up1 = await readUploadToken(upLink);
  check("an assistant's upload link is good while its connection is", up1.ok, up1);
  check("…spent by the upload it was made for", up1.ok && (await spendUploadLink(upLink, up1.expiresAt)) && !(await readUploadToken(upLink)).ok);
  check("…which a second upload can't share", up1.ok && !(await spendUploadLink(upLink, up1.expiresAt)));
  await unspendUploadLink(upLink);
  check("…given back when the file doesn't go in", (await readUploadToken(upLink)).ok);
  await systemDb.apiToken.deleteMany({ where: { id: upConn.id } });
  check("…and dead once the connection is revoked", !(await readUploadToken(upLink)).ok);
  // Signed as the app signs, but naming no connection: nothing could revoke it.
  const noConn = Buffer.from(JSON.stringify({ w: ws.id, t: "txn-upload-test", u: owner.id, e: Math.floor(Date.now() / 1000) + 600 })).toString("base64url");
  const bareSig = createHmac("sha256", process.env.BETTER_AUTH_SECRET!).update(`upload:${noConn}`).digest("base64url");
  check("a link that names no connection isn't one of ours", !(await readUploadToken(`${noConn}.${bareSig}`)).ok);

  console.log("\n— revocation and membership —");
  const r3 = await fresh("WRITE");
  const rv = await fetchFn(`${ORIGIN}/api/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: r3.body.refresh_token, client_id: claude.info!.client_id }).toString() });
  check("revoking the refresh token answers 200…", rv.status === 200);
  check("…and disconnects: the access token is 401", (await listTools(r3.body.access_token)).status === 401);
  const memberConn = await fresh("WRITE", member.id);
  check("a member can connect", memberConn.status === 200);
  check("removing the member…", (await removeMember(ws.id, MEMBER)) === "removed");
  check("…ends their connection", (await listTools(memberConn.body.access_token)).status === 401);
  const afterRemoval = await json(form({ grant_type: "refresh_token", refresh_token: memberConn.body.refresh_token, client_id: claude.info!.client_id }));
  check("…and its refresh token", afterRemoval.status === 400);

  console.log("\n— consent-page errors and registration limits (S22, S71) —");
  const badType = await parseAuthorizeRequest(new URLSearchParams({ client_id: claude.info!.client_id, response_type: "token" }), ORIGIN);
  check("a bad request for a registered app carries its way back AND the words to show, so the page needn't redirect", !badType.ok && badType.redirect !== null && "error" in badType && /response_type/.test(badType.error));
  let lastStatus = 0;
  for (let i = 0; i < 21; i++) {
    lastStatus = (await registerClient({ redirect_uris: ["https://example.com/rl"], token_endpoint_auth_method: "none", client_name: "[verify] Local" }, "203.0.113.9")).status;
  }
  check("one address can't register more than 20 apps in ten minutes", lastStatus === 429);
  check("…while another address still can", (await registerClient({ redirect_uris: ["https://example.com/rl"], token_endpoint_auth_method: "none", client_name: "[verify] Local" }, "198.51.100.7")).status === 201);
  for (let i = 0; i < 21; i++) {
    lastStatus = (await registerClient({ redirect_uris: ["https://example.com/rl"], token_endpoint_auth_method: "none", client_name: "[verify] Local" }, `2001:db8:1:2::${(i + 1).toString(16)}`)).status;
  }
  check("an IPv6 client is counted by its /64, not each of its addresses (R-M8)", lastStatus === 429);
  check("…while the next /64 still can", (await registerClient({ redirect_uris: ["https://example.com/rl"], token_endpoint_auth_method: "none", client_name: "[verify] Local" }, "2001:db8:1:3::1")).status === 201);
  await systemDb.oAuthClient.deleteMany({ where: { redirectUris: { has: "https://example.com/rl" } } });

  console.log("\n— registrations —");
  const pastNinetyDays = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
  await systemDb.apiToken.deleteMany({ where: { clientId: claude.info!.client_id } });
  await systemDb.oAuthClient.updateMany({ where: { id: { in: [claude.info!.client_id, otherApp.info!.client_id] } }, data: { createdAt: pastNinetyDays } });
  await json(fetchFn(`${ORIGIN}/api/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://example.com/gc"], token_endpoint_auth_method: "none", client_name: "[verify] Local" }) }));
  check("a registration that never connected is dropped after 90 days", (await systemDb.oAuthClient.count({ where: { id: otherApp.info!.client_id } })) === 0);
  check("…but one that connected, then was disconnected, is kept", (await systemDb.oAuthClient.count({ where: { id: claude.info!.client_id } })) === 1);

  console.log("\n— confidential clients —");
  const conf = new Provider("https://example.com/cb", "client_secret_basic");
  const confReg = await json(fetchFn(`${ORIGIN}/api/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...conf.clientMetadata, client_name: "[verify] Claude (confidential)" }) }));
  conf.info = confReg.body;
  check("asking for client_secret_basic gets a secret", confReg.status === 201 && typeof confReg.body?.client_secret === "string");
  const noSecret = await fresh("READ", owner.id, conf);
  check("…which the token endpoint then requires", noSecret.status === 401 && noSecret.body?.error === "invalid_client");
  const pc = pkce();
  const parsedConf = await parseAuthorizeRequest(new URLSearchParams({ response_type: "code", client_id: conf.info!.client_id, code_challenge: pc.challenge, code_challenge_method: "S256" }), ORIGIN);
  check("with one registered redirect URI, redirect_uri may be left out", parsedConf.ok);
  if (parsedConf.ok) {
    const cc = new URL(await issueCode(parsedConf.request, { userId: owner.id, workspaceId: ws.id, access: "READ" }, ORIGIN)).searchParams.get("code")!;
    const basic = Buffer.from(`${encodeURIComponent(conf.info!.client_id)}:${encodeURIComponent(confReg.body.client_secret)}`).toString("base64");
    const withSecret = await json(form({ grant_type: "authorization_code", code: cc, code_verifier: pc.verifier }, { authorization: `Basic ${basic}` }));
    check("…and accepts it by HTTP Basic", withSecret.status === 200, withSecret.body);
  }

  console.log("\n— registration —");
  const regWith = (body: unknown) => json(fetchFn(`${ORIGIN}/api/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  check("http to a non-loopback host is refused", (await regWith({ redirect_uris: ["http://evil.example/cb"], token_endpoint_auth_method: "none" })).body?.error === "invalid_redirect_uri");
  check("javascript: is refused", redirectUriProblem("javascript:alert(1)") !== null);
  check("a native app's own scheme is allowed", redirectUriProblem("cursor://anysphere.cursor-retrieval/oauth/callback") === null);
  check("no redirect URIs is refused", (await regWith({ client_name: "x" })).body?.error === "invalid_redirect_uri");
  check("six redirect URIs are refused (R-M8)", (await regWith({ redirect_uris: [1, 2, 3, 4, 5, 6].map((n) => `https://example.com/cb${n}`), token_endpoint_auth_method: "none" })).body?.error === "invalid_redirect_uri");
  check("…and one over 512 characters (R-M8)", (await regWith({ redirect_uris: [`https://example.com/${"x".repeat(500)}`], token_endpoint_auth_method: "none" })).body?.error === "invalid_redirect_uri");
  check("a body that isn't JSON is refused", (await json(fetchFn(`${ORIGIN}/api/oauth/register`, { method: "POST", body: "nope" }))).status === 400);
  const desktop = new Provider("http://127.0.0.1:33418/callback");
  desktop.info = (await regWith({ ...desktop.clientMetadata, client_name: "[verify] Local" })).body;
  const loopback = await authorizeLoopback(desktop);
  check("a loopback redirect may come back on another port (RFC 8252)", loopback.ok);
  check("…but not to another host", !(await authorizeLoopback(desktop, "http://localhost.evil.example:5555/callback")).ok);
  check("search-ms: is refused, an OS handler (R-L17)", redirectUriProblem("search-ms:query=x&crumb=location:\\\\evil\\share") !== null);
  check("…and every ms- handler (R-L17)", redirectUriProblem("ms-msdt:/id PCWDiagnostic") !== null && redirectUriProblem("ms-settings:") !== null);
  check("…while an unknown app's own scheme may still register", redirectUriProblem("com.example.app:/oauth") === null);
  check("claudeevil: isn't Claude's scheme, as a prefix test said (R-L17)", !isKnownAppScheme("claudeevil://cb") && isKnownAppScheme("claude://cb"));
  const stale = await systemDb.oAuthClient.create({ data: { id: `verify-stale-${randomBytes(4).toString("hex")}`, name: "[verify] Stale", redirectUris: ["search-ms:query=x"] } });
  const staleReq = await parseAuthorizeRequest(new URLSearchParams({ response_type: "code", client_id: stale.id, code_challenge: pkce().challenge, code_challenge_method: "S256" }), ORIGIN);
  check("a URI registered before its scheme was refused is stopped, not sent back to (R-L17)", !staleReq.ok && staleReq.redirect === null);

  console.log("\n— the consent page's Allow and Deny (R-L25) —");
  const viewer = await user(VIEWER);
  await systemDb.membership.create({ data: { userId: viewer.id, workspaceId: ws.id, role: "VIEWER" } });
  const ask = (clientId: string, redirectUri: string) =>
    new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: pkce().challenge, code_challenge_method: "S256", scope: "read write", state: "st-1" });
  const allowed = await consentDecision(ask(claude.info!.client_id, CLAUDE_REDIRECT), owner.id, { allow: true, workspaceId: ws.id, access: "WRITE" }, ORIGIN);
  const allowedTo = allowed.ok && allowed.redirect ? new URL(allowed.redirect) : null;
  check("Allow sends the person back with a code and the state", !!allowedTo?.searchParams.get("code") && allowedTo.searchParams.get("state") === "st-1", allowed);
  check("…for the access chosen", allowed.ok && allowed.allowed?.access === "WRITE");
  const viewerAllow = await consentDecision(ask(claude.info!.client_id, CLAUDE_REDIRECT), viewer.id, { allow: true, workspaceId: ws.id, access: "WRITE" }, ORIGIN);
  const viewerCode = viewerAllow.ok && viewerAllow.redirect ? new URL(viewerAllow.redirect).searchParams.get("code") : null;
  const viewerRow = viewerCode ? await systemDb.oAuthCode.findUnique({ where: { codeHash: hashToken(viewerCode) }, select: { access: true } }) : null;
  check("a viewer who ticks read & write gets read (S88)", viewerAllow.ok && viewerAllow.allowed?.access === "READ" && viewerRow?.access === "READ", viewerRow);
  const outsider = await consentDecision(ask(claude.info!.client_id, CLAUDE_REDIRECT), owner.id, { allow: true, workspaceId: "not-a-company", access: "READ" }, ORIGIN);
  check("Allow for a company you aren't in is refused", !outsider.ok);
  const denied = await consentDecision(ask(claude.info!.client_id, CLAUDE_REDIRECT), owner.id, { allow: false, workspaceId: ws.id, access: "READ" }, ORIGIN);
  const deniedTo = denied.ok && denied.redirect ? new URL(denied.redirect) : null;
  check("Deny sends a website back with access_denied and the state", deniedTo?.searchParams.get("error") === "access_denied" && deniedTo.searchParams.get("state") === "st-1" && denied.ok && denied.allowed === null, denied);
  const oddApp = ((await registerClient({ redirect_uris: ["frac-verify-odd://cb"], token_endpoint_auth_method: "none", client_name: "[verify] Local" }, "192.0.2.60")).body as { client_id: string }).client_id;
  const oddDeny = await consentDecision(ask(oddApp, "frac-verify-odd://cb"), owner.id, { allow: false, workspaceId: ws.id, access: "READ" }, ORIGIN);
  check("Deny doesn't start an app by a scheme Frac doesn't know (R-L17)", oddDeny.ok && oddDeny.redirect === null, oddDeny);
  const oddAllow = await consentDecision(ask(oddApp, "frac-verify-odd://cb"), owner.id, { allow: true, workspaceId: ws.id, access: "READ" }, ORIGIN);
  check("…which Allow, past the page's warning, still does", oddAllow.ok && oddAllow.redirect?.startsWith("frac-verify-odd://cb?code=") === true, oddAllow);
  const cursorApp = ((await registerClient({ redirect_uris: ["cursor://anysphere.cursor-retrieval/oauth/callback"], token_endpoint_auth_method: "none", client_name: "[verify] Local" }, "192.0.2.60")).body as { client_id: string }).client_id;
  const cursorDeny = await consentDecision(ask(cursorApp, "cursor://anysphere.cursor-retrieval/oauth/callback"), owner.id, { allow: false, workspaceId: ws.id, access: "READ" }, ORIGIN);
  check("…while a known assistant's scheme hears the Deny", cursorDeny.ok && cursorDeny.redirect?.includes("error=access_denied") === true, cursorDeny);
  const badAsk = ask(claude.info!.client_id, CLAUDE_REDIRECT);
  badAsk.set("response_type", "token");
  const bad = await consentDecision(badAsk, owner.id, { allow: true, workspaceId: ws.id, access: "READ" }, ORIGIN);
  check("a request gone bad is said on the page, not sent back on its own (S22)", !bad.ok && /response_type/.test(bad.error), bad);

  console.log("\n— an owner who can't sign in doesn't count (R-L4) —");
  await systemDb.membership.update({ where: { userId_workspaceId: { userId: viewer.id, workspaceId: ws.id } }, data: { role: "OWNER" } });
  await systemDb.user.update({ where: { id: viewer.id }, data: { isDisabled: true } });
  check("a disabled co-owner doesn't let the last active owner step down", (await setMemberRole(ws.id, owner.id, "MEMBER")) === "last owner");
  check("disabling the active owner warns that the company is left with nobody", (await soleOwnerOf(OWNER)).includes("OAuth Test Inc"));
  check("…but not for the disabled one, whose company still has an owner", !(await soleOwnerOf(VIEWER)).includes("OAuth Test Inc"));
  // The Team page's invite form, given a member's address: nothing changes (no demotion, no role change logged).
  const reinvite = await addMember(ws.id, VIEWER, "MEMBER", owner.id, "leave");
  const stillOwner = await systemDb.membership.findUnique({ where: { userId_workspaceId: { userId: viewer.id, workspaceId: ws.id } }, select: { role: true } });
  check("inviting a member again from the Team page says so and changes nothing", reinvite === "already a member" && stillOwner?.role === "OWNER", { reinvite, stillOwner });
  check("…and writes no invitation", (await systemDb.invitation.count({ where: { workspaceId: ws.id, email: VIEWER } })) === 0);
  check("…or be removed", (await removeMember(ws.id, OWNER)) === "last owner");
  check("…while the disabled owner can be", (await removeMember(ws.id, VIEWER)) === "removed");

  console.log("\n— companies created at once (R-L9) —");
  const made = await Promise.allSettled(
    Array.from({ length: COMPANIES_PER_CREATOR }, () => createWorkspace({ name: "Cap Test", ownerEmail: OWNER, ownerUserId: owner.id }))
  );
  const capped = made.filter((m) => m.status === "rejected");
  check(`${COMPANIES_PER_CREATOR} at once, on top of one, make ${COMPANIES_PER_CREATOR - 1}: the cap holds`, capped.length === 1 && capped[0].status === "rejected" && capped[0].reason instanceof CompanyLimitReached, capped.map((c) => c.status === "rejected" && String(c.reason)));
  const slugs = made.flatMap((m) => (m.status === "fulfilled" ? [m.value.slug] : []));
  check("…each with a random suffix, so none says another Cap Test uses Frac", slugs.every((s) => /^cap-test-[0-9a-f]{6}$/.test(s)), slugs);
  await systemDb.workspace.deleteMany({ where: { createdByUserId: owner.id, slug: { not: SLUG } } });

  async function authorizeLoopback(p: Provider, uri = "http://127.0.0.1:50123/callback") {
    return parseAuthorizeRequest(new URLSearchParams({ response_type: "code", client_id: p.info!.client_id, redirect_uri: uri, code_challenge: pkce().challenge, code_challenge_method: "S256" }), ORIGIN);
  }
}

main()
  .catch((e) => {
    fail++;
    console.error(e);
  })
  .finally(async () => {
    await cleanup().catch((e) => console.error("cleanup failed:", e));
    await systemDb.$disconnect();
    console.log(`\n${pass} passed, ${fail} failed\n`);
    process.exit(fail ? 1 : 0);
  });
