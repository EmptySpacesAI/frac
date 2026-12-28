import { revokeRequest } from "@/lib/oauth";
import { guarded, limitRefusals, oauthJson, parseParams, preflight, readBody, respond } from "@/lib/oauthHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Token revocation (RFC 7009): an app disconnecting itself. lib/oauth.ts → revokeRequest.
export async function POST(req: Request) {
  return guarded("revoke", () => limitRefusals(req, async () => {
    const text = await readBody(req);
    if (text === null) return oauthJson(413, { error: "invalid_request", error_description: "That body is too large." });
    const params = parseParams(text, req.headers.get("content-type"));
    return respond(await revokeRequest(params, req.headers.get("authorization")));
  }));
}

export const OPTIONS = preflight;
