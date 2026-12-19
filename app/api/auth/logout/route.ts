import { NextResponse } from "next/server";
import { auth } from "@/lib/auth/server";
import { appOrigin, DEMO_COOKIE, safeNextPath, SESSION_COOKIE_NAMES } from "@/lib/auth/constants";
import { WORKSPACE_COOKIE } from "@/lib/auth/workspace";
import { readFormData } from "@/lib/requestBody";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The Sign out forms POST here. Better Auth's own /api/auth/sign-out answers
// with JSON; this deletes the session the same way, then redirects to /login.
export async function POST(req: Request) {
  const origin = appOrigin(req.url);
  // Another site's form can't sign you out (auth.api skips Better Auth's own
  // origin check). Browsers send Origin on every cross-site POST.
  const from = req.headers.get("origin");
  if (from && from !== origin) return new NextResponse("Forbidden", { status: 403 });

  // Where to go once signed in again — the consent page's "Not you?" sends
  // its own URL, so the connection carries on as the right account (A2-18).
  // Read up to 4 KB, as everything posted from outside (R-M1); signing out
  // happens whatever the body was.
  const next = safeNextPath(await readFormData(req, 4096).then((f) => f?.get("next") ?? null, () => null));
  const login = new URL("/login", origin);
  if (next !== "/") login.searchParams.set("next", next);
  const res = NextResponse.redirect(login, { status: 303 });
  // Belt and braces (L6): expire every session cookie name and the last-used
  // workspace, whatever Better Auth manages — on a shared browser the next
  // person starts from nothing. Set first: res.cookies.set rewrites the
  // Set-Cookie headers from its own list, which dropped every cookie Better
  // Auth had appended before it (A1-15).
  const secure = origin.startsWith("https://");
  for (const name of [...SESSION_COOKIE_NAMES, WORKSPACE_COOKIE, DEMO_COOKIE]) {
    if (name.startsWith("__Secure-") && !secure) continue;
    res.cookies.set(name, "", { httpOnly: true, sameSite: "lax", path: "/", secure, maxAge: 0 });
  }
  try {
    const { headers } = await auth.api.signOut({ headers: req.headers, returnHeaders: true });
    for (const cookie of headers.getSetCookie()) res.headers.append("set-cookie", cookie);
  } catch (e) {
    // signOut doesn't throw on a missing session, so this is something else
    // (the database, say) — worth a log line, and the browser is still
    // signed out by the expiries above.
    console.error("[auth] sign-out:", e);
  }
  return res;
}
