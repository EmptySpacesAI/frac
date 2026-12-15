import { createAuthClient } from "better-auth/client";

/** Better Auth's browser client, for /login's buttons and forms. */
export const authClient = createAuthClient();

/** What Better Auth answered, as something to show under a form. */
export function authErrorMessage(error: { code?: string; status?: number; message?: string }, messages: Record<string, string>): string {
  if (error.code && Object.hasOwn(messages, error.code)) return messages[error.code];
  // Better Auth's per-IP limit, whose window is seconds; the per-address hold
  // on wrong passwords has its own code and message (R-L2).
  if (error.status === 429) return "Too many tries. Wait a minute, then try again.";
  return error.message || "Something went wrong. Try again.";
}
