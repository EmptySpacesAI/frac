import { appOrigin } from "@/lib/auth/constants";
import { tokenRequest } from "@/lib/oauth";
import { guarded, limitRefusals, oauthJson, parseParams, preflight, readBody, respond } from "@/lib/oauthHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The token endpoint: an authorization code or a refresh token in, an access
// and refresh token out. lib/oauth.ts → tokenRequest.
export async function POST(req: Request) {
  return guarded("token", () => limitRefusals(req, async () => {
    const text = await readBody(req);
    if (text === null) return oauthJson(413, { error: "invalid_request", error_description: "That body is too large." });
    const params = parseParams(text, req.headers.get("content-type"));
    return respond(await tokenRequest(params, req.headers.get("authorization"), appOrigin(req.url)));
  }));
}

export const OPTIONS = preflight;
