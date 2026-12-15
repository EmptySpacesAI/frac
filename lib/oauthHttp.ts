import { readBodyBytes } from "@/lib/requestBody";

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

/** The client's address as the load balancer saw it: the last X-Forwarded-For hop, which it appends. */
export function clientIp(req: Pick<Request, "headers">): string | null {
  const xff = req.headers.get("x-forwarded-for");
  if (!xff) return null;
  const hops = xff.split(",").map((h) => h.trim()).filter(Boolean);
  return hops[hops.length - 1] ?? null;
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
