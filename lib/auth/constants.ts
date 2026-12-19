// Edge-runtime safe: no Node-only imports. Used by both middleware.ts
// (Edge) and lib/auth/server.ts (Node) so they agree on the cookie name.
//
// Better Auth's session cookie is `<prefix>.session_token`, `__Secure-`-prefixed
// when the app is served over https.
export const SESSION_COOKIE_PREFIX = "rbk";
export const SESSION_COOKIE_NAMES = [
  `__Secure-${SESSION_COOKIE_PREFIX}.session_token`,
  `${SESSION_COOKIE_PREFIX}.session_token`,
];

/**
 * Set by /demo for a visitor looking at the demo company without an account
 * (lib/auth/workspace.ts → requireWorkspace). It says only "show me the demo":
 * anyone may set it, and all it ever opens is that one company, read-only.
 */
export const DEMO_COOKIE = "rbk_demo";

/** Password sign-in's rules, shared by lib/auth/ and the /login forms. */
export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;
/** The longest an address can be (RFC 5321); longer is refused before it's counted or looked up (R-C1). */
export const EMAIL_MAX_LENGTH = 254;
/** How long a create-your-account or set-a-password link works. */
export const LINK_MINUTES = 60;
/** Where a create-your-account link lands, with ?token= (app/login/create). */
export const CREATE_PAGE = "/login/create";
/** Where a set-password link lands, with ?token= (app/login/reset). */
export const RESET_PAGE = "/login/reset";

/**
 * `path` carrying where they were going (an in-app path, already through
 * safeNextPath) as `next`, so it survives a trip through /login or a
 * create-account link — an assistant's OAuth connect is one (S66). Home is
 * left off.
 */
export function withNext(path: string, next: string): string {
  return next === "/" ? path : `${path}${path.includes("?") ? "&" : "?"}next=${encodeURIComponent(next)}`;
}

/**
 * Resolve the app's external origin for building redirect URLs.
 *
 * Behind a proxy (the load balancer, in production), `req.url` may carry the
 * upstream's internal host (e.g. `http://localhost:3000`) instead of the
 * public host the browser sees. APP_BASE_URL — in production Parameter Store
 * `/factor/APP_BASE_URL`, https://my.usefrac.app — makes server-side
 * redirects land on the right URL regardless of what header the proxy passed
 * through. Better Auth builds its OAuth redirect URIs from it too, so in
 * production it must be the exact public origin.
 *
 * Falls back to `req.url` for local dev, where it stays unset.
 */
export function appOrigin(reqUrl: string): string {
  const env = process.env.APP_BASE_URL;
  if (env) return env.replace(/\/+$/, "");
  return new URL(reqUrl).origin;
}

/**
 * The same, for a page or a server action, which have the request's headers
 * but not its URL. Throws on a Host header that won't parse.
 */
export function originFromHeaders(h: Headers): string {
  const proto = (h.get("x-forwarded-proto") ?? "http").split(",")[0].trim();
  return appOrigin(`${proto}://${h.get("host") ?? "localhost:3000"}`);
}

/**
 * Returns `value` as an in-app path if it resolves to this origin, otherwise
 * "/". Guards against open redirects via attacker-controlled
 * RelayState / `?next=` / form fields, where `//evil.com` (or a variant the
 * browser normalizes into it) would otherwise leave the site.
 */
export function safeNextPath(value: unknown): string {
  const fallback = "/";
  if (typeof value !== "string" || !value.startsWith("/")) return fallback;
  // Let the WHATWG URL parser decide, as the browser will: it reads `/\evil.com`
  // and `/<tab>/evil.com` as `//evil.com`, which a `//` prefix check misses.
  const base = "http://in-app.invalid";
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return fallback;
  }
  if (url.origin !== base) return fallback;
  // Same origin isn't enough: dot segments resolve away, so "/.//evil.com"
  // comes back as the path "//evil.com" — which a link or a redirect then
  // reads as another host (re-sweep #3).
  if (url.pathname.startsWith("//")) return fallback;
  return url.pathname + url.search + url.hash;
}

/**
 * Local-only auth bypass, for running the app without an IdP.
 *
 * Signing in for real needs a Google or GitHub OAuth app registered with a
 * localhost redirect URI, and its credentials in .env — docs/sign-in.md.
 * The bypass runs the app with none.
 *
 * Both conditions must hold, and the one that does the work is the first:
 *
 *  1. `NODE_ENV !== "production"`. The container runs the production server,
 *     which forces NODE_ENV=production, so the bypass is dead code in the container
 *     whatever is in its `.env`. Verified against a real production build with
 *     DEV_AUTH_BYPASS=1 set: every route still redirects to /login.
 *  2. `DEV_AUTH_BYPASS=1` must be set explicitly. (Next's Edge sandbox copies
 *     the runtime process.env, so a value set in production *would* reach the
 *     middleware — this line is a switch, not a second guarantee. The
 *     guarantee is NODE_ENV.)
 *
 * Never add this variable to the factor-web task definition.
 */
export function devAuthBypassEnabled(): boolean {
  return process.env.NODE_ENV !== "production" && process.env.DEV_AUTH_BYPASS === "1";
}

/** The identity requests are treated as when the bypass is on. */
export const DEV_BYPASS_CLAIMS = {
  userId: "dev-bypass",
  email: "dev@rebase.run",
  name: "Local Dev",
};
