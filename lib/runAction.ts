"use client";

import { toast } from "sonner";

// A server action that throws — the network dropped, the action's own code
// hit a bug — rejects on the client, and in React 19 an unhandled rejection
// inside a transition reaches the nearest error boundary: the whole page
// becomes "Something went wrong" over a toast-sized problem (M13). Every
// client caller goes through this instead, so a throw is a toast and the
// page stays.
export const ACTION_FAILED = "That didn't go through. Check your connection and try again.";

/** An error toast that stays until dismissed (M48). Use instead of toast.error. */
export function toastError(message: string): void {
  toast.error(message, { duration: Infinity });
}

/**
 * Next's own navigation, thrown as an error: a server action that calls
 * redirect() (the session lapsed → /login, the company left → /welcome,
 * a workspace switch) rejects with one, and the router acts on it only if it
 * keeps propagating. Swallowing it turned every click after a session expired
 * into "Check your connection", forever (sweep S16).
 */
function isNextNavigation(e: unknown): boolean {
  const digest = e && typeof e === "object" && "digest" in e ? String((e as { digest?: unknown }).digest) : "";
  return digest.startsWith("NEXT_REDIRECT") || digest.startsWith("NEXT_HTTP_ERROR_FALLBACK") || digest === "NEXT_NOT_FOUND";
}

/**
 * Runs `fn` and turns a throw into `{ ok: false, error }` — except Next's
 * navigation, which is rethrown so the redirect happens. Failures — thrown or
 * returned — are toasted unless `quiet`, so a caller that renders the error
 * inline passes `quiet: true` and shows `error` itself.
 */
export async function runAction<T extends { ok: boolean }>(
  fn: () => Promise<T>,
  opts: { quiet?: boolean } = {}
): Promise<T | { ok: false; error: string }> {
  let r: T | { ok: false; error: string };
  try {
    r = await fn();
  } catch (e) {
    if (isNextNavigation(e)) throw e;
    console.error("[action]", e);
    r = { ok: false, error: ACTION_FAILED };
  }
  if (!r.ok && !opts.quiet && "error" in r) toastError(r.error);
  return r;
}
