import { isTransientError } from "@/lib/errors";

// The shape every ledger operation in lib/ hands back to a server action, and
// the one way it says no. `Refused` is thrown inside a $tx to roll it back
// with a message fit for a toast; `fail` turns any throw into the result.
export type Result = { ok: true } | { ok: false; error: string };

/** A rule saying no, in a sentence for the person (or their assistant) — the only error whose words leave the server. */
export class Refused extends Error {}

export const BUSY_MESSAGE = "The books are waking up or busy — nothing was saved. Try again in a few seconds.";
export const UNEXPECTED_MESSAGE = "That didn't go through — nothing was saved. Try again; if it keeps happening, tell us.";

/**
 * Any throw as a result. A refusal keeps its words; anything else — a Prisma
 * error naming tables and the database host, a bug — is logged here and
 * reported without its internals (sweep S58), to a toast or to a customer's
 * AI assistant alike.
 */
export function fail(e: unknown): { ok: false; error: string } {
  return { ok: false, error: publicMessage(e) };
}

/** What may be said about `e` outside the server: a refusal's own words, else a fixed sentence (and the error logged). */
export function publicMessage(e: unknown, label = "[ledger]"): string {
  if (e instanceof Refused) return e.message;
  console.error(label, e);
  return isTransientError(e) ? BUSY_MESSAGE : UNEXPECTED_MESSAGE;
}
