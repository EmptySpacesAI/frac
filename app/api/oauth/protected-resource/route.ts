import { appOrigin } from "@/lib/auth/constants";
import { protectedResourceMetadata } from "@/lib/oauth";
import { oauthJson, preflight } from "@/lib/oauthHttp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Served at /.well-known/oauth-protected-resource and
// /.well-known/oauth-protected-resource/api/mcp (RFC 9728) by the rewrite in
// next.config.ts. There is one protected resource, /api/mcp, so both answer alike.
export function GET(req: Request) {
  return oauthJson(200, protectedResourceMetadata(appOrigin(req.url)), { "cache-control": "public, max-age=3600" });
}

export const OPTIONS = preflight;
