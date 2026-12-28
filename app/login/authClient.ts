import { createAuthClient } from "better-auth/client";
import { ACTION_FAILED } from "@/lib/runAction";

/** Better Auth's browser client, for /login's buttons and forms. */
export const authClient = createAuthClient();

/**
 * A call on the client above, with a request that never got an answer turned
 * into an error like any other. The client hands back `{ error }` only for an
 * answer the server gave; a dropped connection rejects instead, and the form
 * that awaited it kept its spinner and ignored every later press, with
 * nothing said. Same rule as lib/runAction.ts keeps for server actions.
 */
export async function answered<T extends { error: unknown }>(
  call: () => Promise<T>
): Promise<T | { error: { message: string; code?: undefined; status?: undefined } }> {
  try {
    return await call();
  } catch (e) {
    console.error("[auth]", e);
    return { error: { message: ACTION_FAILED } };
  }
}

/** What Better Auth answered, as something to show under a form. */
export function authErrorMessage(error: { code?: string; status?: number; message?: string }, messages: Record<string, string>): string {
  if (error.code && Object.hasOwn(messages, error.code)) return messages[error.code];
  // Better Auth's per-IP limit, whose window is seconds; the per-address hold
  // on wrong passwords has its own code and message (R-L2).
  if (error.status === 429) return "Too many tries. Wait a minute, then try again.";
  return error.message || "Something went wrong. Try again.";
}
