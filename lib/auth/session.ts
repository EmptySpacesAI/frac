import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "./server";
import { systemDb } from "@/lib/db";
import { devAuthBypassEnabled, DEV_BYPASS_CLAIMS } from "./constants";

export type SessionClaims = { userId: string; email: string; name?: string };

/**
 * The signed-in user, from Better Auth's session: the cookie's token looked up
 * in the Session table, so a signed-out or expired session is gone at once.
 */
export async function getSession(): Promise<SessionClaims | null> {
  const found = await auth.api.getSession({ headers: await headers() });
  if (found) {
    return {
      userId: found.user.id,
      email: found.user.email,
      name: found.user.name || undefined,
    };
  }
  // The middleware lets the request through when the bypass is on, so this has
  // to hand back an identity too — otherwise the app layout's own
  // `if (!session) redirect("/login")` would bounce every page anyway.
  // A real session still wins, so a genuine sign-in can be tested with the
  // bypass left on.
  return devAuthBypassEnabled() ? warnOnceAndReturnDevSession() : null;
}

/**
 * Call first in every exported server action.
 *
 * Each export of a "use server" file is a public POST endpoint, reachable by
 * action ID without rendering the page — so the (app) layout's redirect never
 * runs for it, and the middleware is the only other gate. Middleware has been
 * bypassed before (CVE-2025-29927), so the action checks for itself.
 */
export async function requireSession(): Promise<SessionClaims> {
  const session = await getSession();
  if (!session) redirect("/login");
  // Disabling deletes the user's sessions (lib/workspaces.ts), so this is
  // belt and braces for a flag flipped by hand in SQL: the pages outside a
  // workspace (/welcome, createCompany) re-read it like requireWorkspace does (L9).
  if (session.userId !== DEV_BYPASS_CLAIMS.userId) {
    const user = await systemDb.user.findUnique({ where: { id: session.userId }, select: { isDisabled: true } });
    if (!user || user.isDisabled) redirect("/login");
  }
  return session;
}

let warned = false;
function warnOnceAndReturnDevSession(): SessionClaims {
  if (!warned) {
    warned = true;
    console.warn(
      "\n  ⚠  DEV_AUTH_BYPASS=1 — auth is DISABLED. Every request is " +
        `${DEV_BYPASS_CLAIMS.email}. Never set this outside local dev.\n`
    );
  }
  return DEV_BYPASS_CLAIMS;
}
