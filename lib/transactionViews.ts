import { Prisma } from "@prisma/client";
import type { TenantDb } from "@/lib/db";
import { UNCATEGORIZED_CODES } from "@/lib/accounts";
import { MONEY_OUT, POSITIVE_IS_OUT } from "@/lib/feedSigns";
import { labelFilter } from "@/lib/labels";
import { NO_LABEL } from "@/lib/labelKinds";
import { likeText } from "@/lib/likeText";
import { parseMoneyInput } from "@/lib/money";
import { needsReview, VISIBLE_TRANSACTIONS } from "@/lib/transactions";

// The Transactions page's list and the counts on its views, from one
// description of what the page is narrowed to. The list is a Prisma filter;
// the counts are one statement (COUNT(*) FILTER per view) rather than a count
// query per view, each of which scanned the same rows on its own connection.
// The two say the same thing twice, in Prisma's words and in SQL: change one
// and change the other, and scripts/verifyLedger.ts holds them to each other.

/** The views above the list (?status=, all of them when absent). */
export const VIEWS = ["review", "in", "out", "pending"] as const;
export type View = (typeof VIEWS)[number];

export type ListFilter = {
  from: Date;
  to: Date;
  /** Only transactions whose entry touches this account. */
  accountId?: string;
  /**
   * Set when that account is a bank, a card or another balance-sheet account:
   * a matched transfer then counts as money in or out of it, read from its
   * own line. Without it a transfer between the company's banks is neither.
   */
  bankView?: boolean;
  /** A label's id, or NO_LABEL for "has none" (class and location only). */
  classId?: string;
  locationId?: string;
  tagId?: string;
  /** Text in the description or the memo, or an amount either way round. */
  q?: string;
  /** "To review" leaves out what the lock won't let anyone change. */
  lockedThrough: Date | null;
};

/** `q` as an amount, for a search that finds "1,234.50" or "-49" as well as words. Null for words, and for zero. */
function searchCents(q: string): number | null {
  return parseMoneyInput(q, { allowNegative: true }) || null;
}

/** The list's filter for one view, or for all of them (null). */
export function listWhere(f: ListFilter, view: View | null): Prisma.TransactionWhereInput {
  const base: Prisma.TransactionWhereInput = {
    date: { gte: f.from, lte: f.to },
    ...VISIBLE_TRANSACTIONS,
    ...(f.accountId ? { journalEntry: { lines: { some: { accountId: f.accountId } } } } : {}),
    ...labelFilter({ classId: f.classId, locationId: f.locationId, tagId: f.tagId }),
  };
  // "1,234.50" or "-49" also finds the amount, either way round — how a
  // founder looks for a charge (D7-14). Card rows store a purchase positive.
  const cents = f.q ? searchCents(f.q) : null;
  const search: Prisma.TransactionWhereInput = f.q
    ? {
        OR: [
          { description: { contains: likeText(f.q), mode: "insensitive" } },
          { journalEntry: { memo: { contains: likeText(f.q), mode: "insensitive" } } },
          ...(cents ? [{ amountCents: { in: [cents, -cents] } }] : []),
        ],
      }
    : {};
  // Which way the money went, as the row shows it: by the feed's own sign
  // (MONEY_OUT), except a matched transfer on a list filtered to one of its
  // banks, which reads from that bank's line (TransactionRow's viewLine) — a
  // debit is money into it.
  const bank = f.bankView ? f.accountId : undefined;
  const moneyOut: Prisma.TransactionWhereInput = bank
    ? {
        OR: [
          { transferPairId: null, ...MONEY_OUT },
          { transferPairId: { not: null }, journalEntry: { lines: { some: { accountId: bank, creditCents: { gt: 0 } } } } },
        ],
      }
    : // Money between the company's own banks is neither in nor out of the
      // company (A5-20); on one bank's list it is, and reads from its line.
      { transferPairId: null, ...MONEY_OUT };
  const moneyIn: Prisma.TransactionWhereInput = bank
    ? {
        OR: [
          { transferPairId: null, NOT: MONEY_OUT },
          { transferPairId: { not: null }, journalEntry: { lines: { some: { accountId: bank, debitCents: { gt: 0 } } } } },
        ],
      }
    : { transferPairId: null, NOT: MONEY_OUT };
  const views: Record<View, Prisma.TransactionWhereInput> = {
    review: needsReview(f.lockedThrough),
    in: moneyIn,
    out: moneyOut,
    pending: { isPending: true },
  };
  // Period, account, labels and search, then one of the views: each tab
  // counts what it would show with everything else as it is.
  return { AND: [base, search, view ? views[view] : {}] };
}

/**
 * How many transactions each view would list, and all of them together: what
 * `db.transaction.count({ where: listWhere(f, view) })` gives for each, in one
 * pass over the period's rows.
 */
export async function viewCounts(db: TenantDb, f: ListFilter): Promise<Record<View | "all", number>> {
  const and: Prisma.Sql[] = [
    Prisma.sql`t."date" >= ${f.from} AND t."date" <= ${f.to}`,
    // VISIBLE_TRANSACTIONS.
    Prisma.sql`t."isIgnored" = false AND (t."transferPairId" IS NULL OR t."journalEntryId" IS NOT NULL)`,
  ];
  const lineOn = (accountId: string, more: Prisma.Sql = Prisma.empty) =>
    Prisma.sql`EXISTS (SELECT 1 FROM "JournalLine" l WHERE l."workspaceId" = current_workspace_id() AND l."journalEntryId" = t."journalEntryId" AND l."accountId" = ${accountId} ${more})`;
  if (f.accountId) and.push(lineOn(f.accountId));
  // labelFilter.
  const label = (column: string, id: string) =>
    id === NO_LABEL ? Prisma.sql`t.${Prisma.raw(`"${column}"`)} IS NULL` : Prisma.sql`t.${Prisma.raw(`"${column}"`)} = ${id}`;
  if (f.classId) and.push(label("classId", f.classId));
  if (f.locationId) and.push(label("locationId", f.locationId));
  if (f.tagId) and.push(Prisma.sql`EXISTS (SELECT 1 FROM "TransactionTag" tt WHERE tt."workspaceId" = current_workspace_id() AND tt."transactionId" = t."id" AND tt."labelId" = ${f.tagId})`);
  if (f.q) {
    // Prisma's `contains`, insensitive: ILIKE with the text between wildcards,
    // its own "%" and "_" escaped (lib/likeText.ts).
    const like = `%${likeText(f.q)}%`;
    const cents = searchCents(f.q);
    and.push(Prisma.sql`(
      t."description" ILIKE ${like}
      OR EXISTS (SELECT 1 FROM "JournalEntry" m WHERE m."workspaceId" = current_workspace_id() AND m."id" = t."journalEntryId" AND m."memo" ILIKE ${like})
      ${cents ? Prisma.sql`OR t."amountCents" IN (${cents}::bigint, ${-cents}::bigint)` : Prisma.empty}
    )`);
  }

  // MONEY_OUT as SQL, from the same list of sources. Neither column is null,
  // so its NOT is money in.
  const out = Prisma.sql`(
    (t."source" IN (${Prisma.join(POSITIVE_IS_OUT)}) AND t."amountCents" > 0)
    OR (t."source" NOT IN (${Prisma.join(POSITIVE_IS_OUT)}) AND t."amountCents" < 0)
  )`;
  const bank = f.bankView ? f.accountId : undefined;
  const moneyOut = bank
    ? Prisma.sql`((t."transferPairId" IS NULL AND ${out}) OR (t."transferPairId" IS NOT NULL AND ${lineOn(bank, Prisma.sql`AND l."creditCents" > 0`)}))`
    : Prisma.sql`(t."transferPairId" IS NULL AND ${out})`;
  const moneyIn = bank
    ? Prisma.sql`((t."transferPairId" IS NULL AND NOT ${out}) OR (t."transferPairId" IS NOT NULL AND ${lineOn(bank, Prisma.sql`AND l."debitCents" > 0`)}))`
    : Prisma.sql`(t."transferPairId" IS NULL AND NOT ${out})`;
  // needsReview: on an entry nothing has reversed, with a line still in an
  // Uncategorized account, and dated after the close.
  const review = Prisma.sql`(
    EXISTS (
      SELECT 1 FROM "JournalEntry" je
      WHERE je."workspaceId" = current_workspace_id() AND je."id" = t."journalEntryId"
        AND NOT EXISTS (SELECT 1 FROM "JournalEntry" r WHERE r."workspaceId" = current_workspace_id() AND r."workspaceId" = je."workspaceId" AND r."reversesId" = je."id")
        AND EXISTS (
          SELECT 1 FROM "JournalLine" ul
          JOIN "Account" ua ON ua."workspaceId" = current_workspace_id() AND ua."id" = ul."accountId"
          WHERE ul."workspaceId" = current_workspace_id() AND ul."journalEntryId" = je."id" AND ua."code" IN (${Prisma.join([...UNCATEGORIZED_CODES])})
        )
    )
    ${f.lockedThrough ? Prisma.sql`AND t."date" > ${f.lockedThrough}` : Prisma.empty}
  )`;

  const rows = await db.$queryRaw<Array<Record<View | "all", number>>>`
    SELECT
      COUNT(*)::int AS "all",
      (COUNT(*) FILTER (WHERE ${review}))::int AS "review",
      (COUNT(*) FILTER (WHERE ${moneyIn}))::int AS "in",
      (COUNT(*) FILTER (WHERE ${moneyOut}))::int AS "out",
      (COUNT(*) FILTER (WHERE t."isPending"))::int AS "pending"
    FROM "Transaction" t
    WHERE t."workspaceId" = current_workspace_id() AND ${Prisma.join(and, " AND ")}
  `;
  const r = rows[0];
  return { all: r?.all ?? 0, review: r?.review ?? 0, in: r?.in ?? 0, out: r?.out ?? 0, pending: r?.pending ?? 0 };
}
