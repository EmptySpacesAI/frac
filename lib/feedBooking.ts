import { Prisma } from "@prisma/client";
import { isTransientError, lostConnection } from "@/lib/errors";
import { publicMessage } from "@/lib/result";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { createJournalEntry, type JournalLineInput } from "@/lib/journal";
import { booksLockedThrough, isLocked } from "@/lib/lock";

// How a bank-feed row becomes a Transaction plus its JournalEntry — the
// idempotency key and the atomic write. The sign convention every reader of
// `Transaction.amountCents` has to know about is lib/feedSigns.ts.
import type { FeedSource } from "@/lib/feedSigns";

export type FeedBooking = {
  externalId: string;
  source: FeedSource;
  date: Date;
  description: string;
  /** Signed USD cents — the sign convention is lib/feedSigns.ts's. */
  amountCents: number;
  /** The native currency of the feed row; "USD" unless it is a Wise balance. */
  currency?: string;
  fxRateToUsd?: number | null;
  rawPayload: unknown;
  /** The bank's own account the row came from, when it has several (lib/transfers.ts, S12). */
  providerAccountId?: string | null;
  isPending?: boolean;
  lines: JournalLineInput[];
};

async function bookOne(tx: TenantDb, b: FeedBooking): Promise<string> {
  const je = await createJournalEntry({ date: b.date, memo: b.description, lines: b.lines }, tx);
  const t = await tx.transaction.create({
    data: {
      externalId: b.externalId,
      source: b.source,
      date: b.date,
      description: b.description,
      amountCents: b.amountCents,
      currency: b.currency ?? "USD",
      fxRateToUsd: b.fxRateToUsd ?? null,
      rawPayload: JSON.stringify(b.rawPayload),
      providerAccountId: b.providerAccountId ?? null,
      isPending: b.isPending ?? false,
      journalEntryId: je.id,
    },
    select: { id: true },
  });
  return t.id;
}

// Longer than Prisma's 2 s / 5 s defaults: a row on its own is the retry of a
// chunk that already failed, often because the database was busy or waking.
const ROW_WAIT = { maxWait: 10_000, timeout: 15_000 };

/** One feed row, atomically: the entry and the transaction commit together. */
export async function bookFeedTransaction(db: WorkspaceDb, b: FeedBooking): Promise<string> {
  return db.$tx((tx) => bookOne(tx, b), ROW_WAIT);
}

/**
 * Whether a write failed for want of a database connection: the pool had none
 * to give in time, or the server couldn't be reached. Not a transaction that
 * ran and then expired or failed on a row: that one is worth trying in
 * smaller pieces.
 */
export function noConnection(e: unknown): boolean {
  if (lostConnection(e)) return true;
  if (!(e instanceof Prisma.PrismaClientKnownRequestError)) return e instanceof Prisma.PrismaClientInitializationError;
  if (["P1001", "P1002", "P1017", "P2024"].includes(e.code)) return true;
  return e.code === "P2028" && /unable to start a transaction/i.test(e.message);
}

const CHUNK = 100;
// A chunk waits as long as a row does for a connection: with Prisma's 2 s a
// busy pool failed the chunk, and its hundred rows were then tried one by
// one, a hundred more transactions asked of the pool that had none to give.
const CHUNK_WAIT = { maxWait: 10_000, timeout: 30_000 };

type FeedBookingOptions = {
  /**
   * Skip, and count as `closed`, rows dated in the closed period. A bank feed
   * books them anyway — a late posting is a fact (lib/lock.ts) — but a
   * statement the user imports is an edit, and refuses like one. The close is
   * read inside each write's own transaction, FOR SHARE as every edit reads
   * it, so a close committing mid-import waits for the chunk that read "open"
   * and the next chunk sees it: a check made before the writes would let rows
   * land just inside a period closed while they were written (L12).
   */
  refuseClosed?: boolean;
};

/**
 * Many feed rows. Written in chunks of one transaction each — a first sync of
 * a thousand rows is ten round-trip groups rather than a thousand — and a
 * chunk that fails on one of its rows is retried row by row, so one
 * unbookable row costs itself, not its ninety-nine neighbours. A chunk that
 * never got a connection (noConnection) is not: its rows are said and left
 * for the next sync, which the caller's held cursor (`retry`) pulls again.
 * Errors are keyed by externalId.
 */
export async function bookFeedTransactions(
  db: WorkspaceDb,
  bookings: FeedBooking[],
  opts: FeedBookingOptions = {}
): Promise<{
  created: number;
  /** Rows skipped because the books are closed on their date; always 0 without `refuseClosed`. */
  closed: number;
  errors: Array<{ externalId: string; error: string }>;
  /** A row failed for a reason that may pass (lib/errors.ts): the caller holds its cursor so the next sync retries it. */
  retry: boolean;
}> {
  let created = 0;
  let closed = 0;
  let retry = false;
  const errors: Array<{ externalId: string; error: string }> = [];
  const closedThrough = (tx: TenantDb) => (opts.refuseClosed ? booksLockedThrough(tx) : null);
  for (let i = 0; i < bookings.length; i += CHUNK) {
    const chunk = bookings.slice(i, i + CHUNK);
    try {
      const wrote = await db.$tx(
        async (tx) => {
          const through = await closedThrough(tx);
          let booked = 0;
          for (const b of chunk) {
            if (isLocked(b.date, through)) continue;
            await bookOne(tx, b);
            booked++;
          }
          return booked;
        },
        CHUNK_WAIT
      );
      created += wrote;
      closed += chunk.length - wrote;
    } catch (failure) {
      if (noConnection(failure)) {
        retry = true;
        const error = publicMessage(failure, `[sync] ${chunk.length} rows from ${chunk[0].externalId}`);
        errors.push(...chunk.map((b) => ({ externalId: b.externalId, error })));
        continue;
      }
      for (const b of chunk) {
        try {
          const booked = await db.$tx(async (tx) => {
            if (isLocked(b.date, await closedThrough(tx))) return false;
            await bookOne(tx, b);
            return true;
          }, ROW_WAIT);
          if (booked) created++;
          else closed++;
        } catch (e) {
          if (isTransientError(e)) retry = true;
          // The row's own refusal (an unbookable line) in its words; a database
          // error is logged and said plainly, not shown as Prisma's text (S58).
          errors.push({ externalId: b.externalId, error: publicMessage(e, `[sync] ${b.externalId}`) });
        }
      }
    }
  }
  return { created, closed, errors, retry };
}
