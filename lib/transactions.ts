import type { Prisma } from "@prisma/client";
import { UNCATEGORIZED_CODES, isBalanceSheetType, pickBankLine } from "@/lib/accounts";
import { MONEY_OUT } from "@/lib/feedSigns";
import { likeText } from "@/lib/likeText";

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

export type TransactionFilter = {
  from: Date;
  to: Date;
  /** Text in the description or the entry's memo. */
  search?: string;
  /** Only ones with a line on this account: a category or a bank. */
  accountCode?: string;
  uncategorizedOnly?: boolean;
  /** A matched transfer between the company's own banks is neither. */
  direction?: "in" | "out";
  source?: string;
  /** Exactly this much, at least, at most: in cents, whichever way it went. */
  amountCents?: number;
  minAmountCents?: number;
  maxAmountCents?: number;
  hasDocuments?: boolean;
};

/** The listed transactions a caller asked for: list_transactions (MCP) and GET /api/v1/transactions. */
export function transactionFilter(f: TransactionFilter, lockedThrough: Date | null): Prisma.TransactionWhereInput {
  const and: Prisma.TransactionWhereInput[] = [VISIBLE_TRANSACTIONS, { date: { gte: f.from, lte: f.to } }];
  if (f.search) {
    and.push({
      OR: [
        // `%` and `_` as typed, not wildcards (R-L78).
        { description: { contains: likeText(f.search), mode: "insensitive" } },
        { journalEntry: { memo: { contains: likeText(f.search), mode: "insensitive" } } },
      ],
    });
  }
  if (f.accountCode) and.push({ journalEntry: { lines: { some: { account: { code: f.accountCode } } } } });
  // What "To review" means everywhere (S68): reversed rows and the closed
  // period are not waiting for anything.
  if (f.uncategorizedOnly) and.push(needsReview(lockedThrough));
  if (f.source) and.push({ source: f.source });
  // Amounts either way: money out is negative on every feed but the card (S73).
  if (f.amountCents !== undefined) and.push({ amountCents: { in: [f.amountCents, -f.amountCents] } });
  if (f.minAmountCents !== undefined || f.maxAmountCents !== undefined) {
    const lo = f.minAmountCents ?? 0;
    const hi = f.maxAmountCents ?? Number.MAX_SAFE_INTEGER;
    and.push({ OR: [{ amountCents: { gte: lo, lte: hi } }, { amountCents: { gte: -hi, lte: -lo } }] });
  }
  if (f.hasDocuments !== undefined) and.push({ documents: f.hasDocuments ? { some: {} } : { none: {} } });
  // The card feed is signed the other way round (lib/feedBooking.ts). Money
  // between the company's own banks is neither in nor out, as on the
  // Transactions page (R-M24).
  if (f.direction) and.push({ transferPairId: null, ...(f.direction === "out" ? MONEY_OUT : { NOT: MONEY_OUT }) });
  return { AND: and };
}

/**
 * The lines of a transaction's entry that are its bank side: the one the feed
 * reported, or both banks of a matched transfer. The rest say what it was for.
 */
export function bankLineIds(t: {
  source: string;
  amountCents?: number;
  transferPairId: string | null;
  journalEntry: {
    lines: Array<{ id: string; debitCents?: number; creditCents?: number; account: { code: string; type: string } }>;
  } | null;
}): Set<string> {
  const lines = t.journalEntry?.lines ?? [];
  if (t.transferPairId) {
    return new Set(lines.filter((l) => isBalanceSheetType(l.account.type)).map((l) => l.id));
  }
  const bank = pickBankLine(t.source, lines, t.amountCents);
  return new Set(bank ? [bank.id] : []);
}
