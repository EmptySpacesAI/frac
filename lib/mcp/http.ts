import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authenticateApiToken } from "@/lib/apiTokens";
import { clientIp } from "@/lib/oauthHttp";
import { appOrigin } from "@/lib/auth/constants";
import { oauthUrls } from "@/lib/oauth";
import { buildMcpServer } from "./server";
import { BRAND } from "@/lib/brand";

// MCP over Streamable HTTP, stateless: every POST is authenticated on its own,
// answered with one JSON body, and forgotten. No sessions and no SSE stream,
// so nothing is held open through the load balancer and a deploy drops no conversation —
// the client simply sends its next request to the new container.
//
// Takes and returns web-standard Request/Response so scripts/verifyMcp.ts can
// drive it without a server; app/api/mcp/route.ts is the one-line wrapper.

// Bearer-only, no cookies: any origin may call it, as the OAuth endpoints
// already let them (lib/oauthHttp.ts). Without this a browser-based MCP client
// finished OAuth and then couldn't make one call (A2-16).
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "access-control-expose-headers": "www-authenticate, mcp-session-id",
  "access-control-max-age": "86400",
};

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function json(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

// The 401 carries where to start OAuth (RFC 9728 §5.1): an MCP client given
// only this URL reads resource_metadata, finds lib/oauth.ts's endpoints and
// sends the person to the consent page. invalid_token tells a client holding
// an expired or revoked one to refresh or reconnect rather than give up.
function unauthorized(req: Request, message: string, presented: boolean): Response {
  const meta = oauthUrls(appOrigin(req.url)).resourceMetadata;
  return json(401, message, {
    "www-authenticate": `Bearer realm="frac", resource_metadata="${meta}"${presented ? ', error="invalid_token"' : ""}`,
  });
}

export async function handleMcpRequest(
  req: Request,
  opts: {
    /** Called when a tool changed the books (the route revalidates the pages). */
    onWrite?: () => void;
  } = {}
): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    return withCors(await answer(req, opts));
  } catch (e) {
    // The database behind the token check, say: a JSON-RPC error a client
    // can show and retry, not Next's bare HTML 500 (A2-15).
    console.error("[mcp]", e);
    return withCors(json(503, `${BRAND.name} couldn't answer just now — try again in a moment.`));
  }
}

async function answer(req: Request, opts: { onWrite?: () => void }): Promise<Response> {
  // Authenticate before anything else, whatever the method: an unauthenticated
  // caller learns nothing about the endpoint but that it wants a token.
  const header = req.headers.get("authorization") ?? "";
  const secret = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  if (!secret) {
    return unauthorized(
      req,
      `Connect with OAuth, or send an API token: Authorization: Bearer rbk_… — create one on ${BRAND.name}'s MCP page.`,
      false
    );
  }
  const auth = await authenticateApiToken(secret, clientIp(req));
  if (!auth.ok && auth.limited) return json(429, auth.error, { "retry-after": "60" });
  if (!auth.ok) return unauthorized(req, auth.error, true);

  // GET would open a server-to-client stream and DELETE would end a session;
  // this server has neither, which the spec answers with 405.
  if (req.method !== "POST") return json(405, "Method not allowed.", { allow: "POST" });

  const server = buildMcpServer({ ...auth.ctx, onWrite: opts.onWrite, origin: appOrigin(req.url) });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    // attach_document carries a file of up to 10 MB as base64 (≈13.4 MB);
    // the SDK's default stops at 4 MB.
    maxRequestBodySize: 16 * 1024 * 1024,
  });
  try {
    await server.connect(transport);
    // In JSON mode this resolves once the whole answer is built, so closing
    // in `finally` cuts nothing short.
    return await transport.handleRequest(req);
  } finally {
    await server.close().catch(() => {});
  }
}
