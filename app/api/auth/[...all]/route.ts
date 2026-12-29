import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/lib/auth/server";
import { onAmplify } from "@/lib/amplify";
import { clientIp } from "@/lib/oauthHttp";
import { readBodyBytes } from "@/lib/requestBody";

// Better Auth's endpoints: /api/auth/sign-in/social, /api/auth/callback/<provider>, ...
// /api/auth/logout is ours (a plain form POST that redirects); a static route
// takes precedence over this catch-all.
const handler = toNextJsHandler(auth);

// An address, a password, a name: a few hundred bytes. Better Auth reads
// whatever it's sent, and these endpoints answer anyone (R-C1).
const MAX_BODY = 64 * 1024;

// Better Auth reads the client's address from X-Forwarded-For (lib/auth/server.ts
// → ipAddress), whose last public hop on Amplify is Amplify's.
function headersOf(req: Request): Headers {
  const headers = new Headers(req.headers);
  const ip = onAmplify() ? clientIp(req) : null;
  if (ip) headers.set("x-forwarded-for", ip);
  return headers;
}

export function GET(req: Request): Promise<Response> {
  return handler.GET(new Request(req.url, { headers: headersOf(req), signal: req.signal }));
}

export async function POST(req: Request): Promise<Response> {
  const body = await readBodyBytes(req, MAX_BODY);
  if (!body) return Response.json({ code: "BODY_TOO_LARGE", message: "That request is too large." }, { status: 413 });
  // Rebuilt from its parts: `new Request(req, …)` reads private fields Next's
  // own request class doesn't have, and throws.
  return handler.POST(new Request(req.url, { method: "POST", headers: headersOf(req), body, signal: req.signal }));
}
