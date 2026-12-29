import { NextResponse, type NextRequest } from "next/server";
import { DEMO_COOKIE, SESSION_COOKIE_NAMES, appOrigin, devAuthBypassEnabled } from "@/lib/auth/constants";
import { REFERRAL_COOKIE, referralPage } from "@/lib/auth/referral";

// /api/auth/* is Better Auth's (sign-in, OAuth callbacks) plus our logout.
// /api/cron/* has its own bearer-token auth (CRON_SECRET) and must be reachable
// without a session cookie so the scheduled sync (EventBridge → factor-sync)
// can hit it.
// /api/mcp is the same for AI assistants: a bearer API token per request
// (lib/apiTokens.ts), never a cookie. /api/oauth/* is how an assistant gets
// one (lib/oauth.ts): registration, the token endpoint and the metadata take
// no cookie. Neither is listed below because neither gets here: the matcher
// at the foot of this file leaves both out. The consent page,
// /oauth/authorize, is not public — signing in is the point of it.
// /api/v1/* is the REST API (docs/api.md): the same bearer tokens, and no cookie.
// /api/warm only starts the database waking for the sign-in page (no data);
// /api/version says which commit is serving, for the deploy's smoke test.
// /upload/<token> is an upload link an assistant handed out: the signed
// token is the authority (lib/uploadLinks.ts).
// /i/<token> is an invoice's public page, for the customer it was sent to: its
// random token is the authority (lib/invoiceLinks.ts).
// /api/openai-apps-challenge is the ChatGPT plugin portal's domain check: a
// public token, served under /.well-known/ by a rewrite (next.config.ts).
const PUBLIC_PREFIXES = [
  "/login",
  "/demo",
  "/api/auth/",
  "/api/cron/",
  "/api/v1",
  "/api/openai-apps-challenge",
  "/api/warm",
  "/api/version",
  "/upload/",
  "/i/",
];

function isPublic(pathname: string): boolean {
  return PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(p));
}

// Only whether a session cookie is present: this runs before every request,
// so it makes no database call. (Named here rather than via
// better-auth/cookies, which would pull Better Auth's JWT code in for a
// cookie lookup.)
// That is enough to send the signed-out to /login; it is not the check. Every
// page and server action validates the session against the database itself
// (requireSession / requireWorkspace), so a forged or revoked cookie gets no
// further than the first of those.
export async function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;

  if (pathname === "/login" && req.method === "GET" && appOrigin(req.url) === "https://my.usefrac.app") {
    const response = NextResponse.next();
    const page = referralPage(req.nextUrl.searchParams, req.headers.get("referer"));
    if (page || (req.nextUrl.searchParams.has("utm_source") && req.cookies.has(REFERRAL_COOKIE))) {
      response.cookies.set(REFERRAL_COOKIE, page ?? "", {
        path: "/", secure: true, httpOnly: true, sameSite: "lax", maxAge: page ? 3600 : 0,
      });
    }
    return response;
  }

  if (isPublic(pathname)) return NextResponse.next();

  // Local dev without OAuth credentials. See devAuthBypassEnabled() for why
  // this cannot be enabled in production.
  if (devAuthBypassEnabled()) return NextResponse.next();

  if (SESSION_COOKIE_NAMES.some((name) => req.cookies.has(name))) return NextResponse.next();

  // A visitor in the demo company (/demo): no session, and requireWorkspace
  // gives them that one company to read, or sends them to /login.
  if (req.cookies.get(DEMO_COOKIE)?.value === "1") return NextResponse.next();

  // A server action or an API call isn't a page to bounce to /login: the
  // fetch would follow the redirect to the login page's HTML, which no
  // caller can read ("Check your connection", on every click, forever —
  // sweep S16). An action is let through, and its own requireWorkspace
  // answers with a redirect the client router does follow; an API route gets
  // a 401 it can say something about.
  if (req.headers.has("next-action")) return NextResponse.next();
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ ok: false, error: "You've been signed out — sign in again." }, { status: 401 });
  }
  // Only a page a GET can come back to is worth remembering as `next`.
  const loginUrl = new URL("/login", appOrigin(req.url));
  const next = pathname + search;
  if (req.method === "GET" && next && next !== "/") loginUrl.searchParams.set("next", next);
  return NextResponse.redirect(loginUrl);
}

// Skips static files and the routes that authenticate every request
// themselves and carry big bodies: Next copies a request's body for
// the proxy and cuts it at 10 MB, which truncated a 10 MB receipt or an MCP
// attach_document near it (sweep S69).
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon\\.ico|api/documents|api/receipts|api/bills/|api/statements|api/quickbooks|api/imports|api/mcp|api/oauth/|.*\\..*).*)"],
};
