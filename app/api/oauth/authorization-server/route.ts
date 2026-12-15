import { appOrigin } from "@/lib/auth/constants";
import { authorizationServerMetadata } from "@/lib/oauth";
import { oauthJson, preflight } from "@/lib/oauthHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Served at /.well-known/oauth-authorization-server (RFC 8414) by the rewrite
// in next.config.ts, which keeps every OAuth route under app/api/oauth/.
export function GET(req: Request) {
  return oauthJson(200, authorizationServerMetadata(appOrigin(req.url)), { "cache-control": "public, max-age=3600" });
}

export const OPTIONS = preflight;
