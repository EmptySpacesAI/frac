import type { Prisma } from "@prisma/client";
import { UNCATEGORIZED_CODES } from "@/lib/accounts";

/**
 * The transactions a listing shows. Hidden: ignored (soft-deleted) rows, kept
 * only so the sync's dedupe keeps them out, and the "mirror" half of a matched
 * transfer — it has transferPairId set but no journalEntry, because the pair's
 * one entry hangs off the other half (lib/transfers.ts).
 */
export const VISIBLE_TRANSACTIONS = {
  isIgnored: false,
  OR: [{ transferPairId: null }, { journalEntryId: { not: null } }],
} satisfies Prisma.TransactionWhereInput;

/**
 * What a person still has to categorize: a listed transaction booked to
 * either Uncategorized account (6900 money out, 4990 money in) that can still
 * be re-categorised — not reversed, and not in a closed period, both of which
 * the server refuses (lib/lock.ts). The Overview's "To review", the
 * Transactions view of that name and the MCP tool all count with this.
 */
export function needsReview(lockedThrough: Date | null): Prisma.TransactionWhereInput {
  return {
    AND: [
      VISIBLE_TRANSACTIONS,
      {
        journalEntry: {
          reversedBy: { is: null },
          lines: { some: { account: { code: { in: [...UNCATEGORIZED_CODES] } } } },
        },
      },
      lockedThrough ? { date: { gt: lockedThrough } } : {},
    ],
  };
}
