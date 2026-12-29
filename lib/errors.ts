import { Prisma } from "@prisma/client";
import { HttpError } from "@/lib/http";

// Errors that say "not now" rather than "not ever": the database waking from
// its pause or out of pooled connections, a transaction that ran out of time,
// a bank rate-limiting or down. Retrying later can succeed, so a sync holds
// its cursor for them (sweep S11), and nobody is told a rule refused them.
// A bank client's error says what went wrong in words and keeps the
// HttpError as its cause, so the cause is what's looked at.

const TRANSIENT_PRISMA_CODES = new Set([
  "P1001", // can't reach the database server
  "P1002", // the server was reached but timed out
  "P1008", // operation timed out
  "P1017", // the server closed the connection
  "P2024", // timed out fetching a connection from the pool
  "P2028", // interactive transaction error (expired, already closed)
  "P2034", // write conflict or deadlock — retry
]);

// A Postgres error Prisma has no code for comes back "unknown", with its
// SQLSTATE in the message. A data or integrity error (classes 22 and 23) or a
// row-level security refusal (42501) is the row's, and fails the same way on
// every retry: held for, it would stop the feed's cursor for good.
const ROW_SQLSTATE = /\bcode: "(2[23][0-9A-Z]{3}|42501)"/;

// node-postgres (lib/db.ts → driver) says some of the same in words alone:
// a plain Error with no code, or, from raw SQL, a P2010 whatever happened.
const LOST_CONNECTION = /Connection terminated|timeout exceeded when trying to connect|Server has closed the connection|terminating connection due to/i;

/** Whether the database's connection was lost, or never made, as node-postgres tells it. */
export function lostConnection(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code !== "P2010") return false;
  return e instanceof Error && LOST_CONNECTION.test(e.message);
}

export function isTransientError(e: unknown): boolean {
  if (lostConnection(e)) return true;
  if (e instanceof HttpError) return e.status === 429 || e.status >= 500;
  if (e instanceof Error && e.cause instanceof HttpError) return isTransientError(e.cause);
  if (e instanceof Prisma.PrismaClientKnownRequestError) return TRANSIENT_PRISMA_CODES.has(e.code);
  if (e instanceof Prisma.PrismaClientUnknownRequestError) return !ROW_SQLSTATE.test(e.message);
  if (e instanceof Prisma.PrismaClientInitializationError || e instanceof Prisma.PrismaClientRustPanicError) {
    return true;
  }
  if (e instanceof Error) {
    return /timed? ?out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|AbortError|TimeoutError/i.test(
      `${e.name} ${e.message}`
    );
  }
  return false;
}
