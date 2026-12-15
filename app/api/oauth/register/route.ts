import { registerClient } from "@/lib/oauth";
import { clientIp, guarded, oauthJson, preflight, readBody, respond } from "@/lib/oauthHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Dynamic Client Registration (RFC 7591): how an MCP client gets a client_id
// here without anyone setting one up. lib/oauth.ts → registerClient.
export async function POST(req: Request) {
  return guarded("register", async () => {
    const text = await readBody(req);
    if (text === null) return oauthJson(413, { error: "invalid_client_metadata", error_description: "That body is too large." });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return oauthJson(400, { error: "invalid_client_metadata", error_description: "Send the client's metadata as JSON." });
    }
    return respond(await registerClient(body, clientIp(req)));
  });
}

export const OPTIONS = preflight;
