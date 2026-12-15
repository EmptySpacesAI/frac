import { Prisma } from "@prisma/client";
import type { WorkspaceDb, TenantDb } from "@/lib/db";
import { isCashAccount } from "@/lib/accounts";
import { createJournalEntry } from "@/lib/journal";
import { lockError } from "@/lib/lock";
import { endOfDay, formatDate } from "@/lib/period";
import { formatMoney } from "@/lib/currency";
import { Refused, fail } from "@/lib/result";
import { manualDateError } from "@/lib/manual";

// Do the books match the bank? The one control a company with no bookkeeper
// most needs (sweep S9): a truncated pull, a row that never booked, a
// history that starts after the account did, a transfer categorised twice —
// each shows up first as a bank balance the books disagree with. Brex, Mercury and Wise
// report their balances on every sync (lib/syncWorkspace.ts stores them); for
// a bank without one (Meow, SVB), a person types the statement's.
//
// And the fix for the commonest cause, history that starts late (S8): an
// opening balance, booked once against 3950 Opening Balance Equity, dated so
// the books agree with the bank from that day on.

export const OPENING_BALANCE_CODE = "3950";

export type ReconciliationRow = {
  accountId: string;
  code: string;
  name: string;
  /** The account's own currency; balances below are in its minor units. */
  currency: string;
  /** What the bank last reported, and when; null when it reports none. */
  bankCents: number | null;
  bankAsOf: Date | null;
  /** The books' balance in the account's own currency. */
  booksCents: number;
  /** bank − books; null when the bank reports none. */
  differenceCents: number | null;
  /** The account's first entry: an opening balance goes the day before. */
  firstLineDate: Date | null;
};

type Reported = Record<string, { cents?: unknown; currency?: unknown; asOf?: unknown }>;

/** Every bank account with activity or a reported balance, books beside bank. */
export async function reconciliation(db: TenantDb): Promise<ReconciliationRow[]> {
  const [assets, settings] = await Promise.all([
    db.account.findMany({
      where: { type: "ASSET" },
      select: { id: true, code: true, name: true, currency: true, isCash: true },
      orderBy: { code: "asc" },
    }),
    db.workspaceSettings.findFirst({ select: { reportedBalances: true } }),
  ]);
  const accounts = assets.filter(isCashAccount);
  if (accounts.length === 0) return [];
  // The banks' lines only: these three ran over the whole ledger, on every
  // Overview, Integrations and close checklist (R-M63).
  const ids = accounts.map((a) => a.id);
  const [usd, native, firsts] = await Promise.all([
    db.journalLine.groupBy({ by: ["accountId"], where: { accountId: { in: ids } }, _sum: { debitCents: true, creditCents: true } }),
    db.journalLine.groupBy({
      by: ["accountId", "nativeCurrency"],
      where: { accountId: { in: ids }, nativeCurrency: { not: null } },
      _sum: { nativeDebitCents: true, nativeCreditCents: true },
    }),
    db.$queryRaw<Array<{ accountId: string; first: Date }>>`
      SELECT jl."accountId" AS "accountId", MIN(je."date") AS "first"
      FROM "JournalLine" jl JOIN "JournalEntry" je ON je."id" = jl."journalEntryId"
      WHERE jl."accountId" IN (${Prisma.join(ids)})
      GROUP BY jl."accountId"
    `,
  ]);
  const reported = (settings?.reportedBalances ?? {}) as Reported;
  const usdById = new Map(usd.map((u) => [u.accountId, Number(u._sum.debitCents ?? 0) - Number(u._sum.creditCents ?? 0)]));
  const firstById = new Map(firsts.map((f) => [f.accountId, f.first]));

  const rows: ReconciliationRow[] = [];
  for (const a of accounts) {
    const currency = (a.currency || "USD").toUpperCase();
    // A foreign balance is compared in its own currency: the USD figure drifts
    // with every rate, the bank's never does.
    const booksCents =
      currency === "USD"
        ? usdById.get(a.id) ?? 0
        : native
            .filter((n) => n.accountId === a.id && n.nativeCurrency?.toUpperCase() === currency)
            .reduce((s, n) => s + Number(n._sum.nativeDebitCents ?? 0) - Number(n._sum.nativeCreditCents ?? 0), 0);
    const r = reported[a.id];
    const bankCents = r && typeof r.cents === "number" && String(r.currency ?? "").toUpperCase() === currency ? r.cents : null;
    const bankAsOf = bankCents !== null && typeof r?.asOf === "string" ? new Date(r.asOf) : null;
    const active = usdById.has(a.id) || bankCents !== null;
    if (!active) continue;
    rows.push({
      accountId: a.id,
      code: a.code,
      name: a.name,
      currency,
      bankCents,
      bankAsOf,
      booksCents,
      differenceCents: bankCents === null ? null : bankCents - booksCents,
      firstLineDate: firstById.get(a.id) ?? null,
    });
  }
  return rows;
}

/**
 * Books the difference between what the bank's statement said on `date` and
 * what the books say at the end of that day, against 3950 Opening Balance
 * Equity, dated that day — so from then on the books start where the bank
 * did. For a bank account in USD (a foreign Wise balance arrives with its
 * whole history). Refused in the closed period, and when the two already agree.
 */
export async function bookOpeningBalance(
  db: WorkspaceDb,
  input: { accountId: string; date: Date; statementCents: number }
): Promise<{ ok: true; entryId: string; differenceCents: number } | { ok: false; error: string }> {
  const badDate = manualDateError(input.date);
  if (badDate) return { ok: false, error: badDate };
  if (!Number.isInteger(input.statementCents)) return { ok: false, error: "The balance needs to be in cents." };
  try {
    return await db.$tx(async (tx) => {
      // The account's row locked before the books are summed: a second click
      // waits for the first to commit, then finds nothing left to book, where
      // both used to find the same difference and book it twice.
      await tx.$queryRaw`SELECT 1 FROM "Account" WHERE "id" = ${input.accountId} FOR UPDATE`;
      const [account, equity] = await Promise.all([
        tx.account.findUnique({
          where: { id: input.accountId },
          select: { id: true, code: true, name: true, type: true, currency: true, isCash: true, isArchived: true },
        }),
        tx.account.findFirst({ where: { code: OPENING_BALANCE_CODE }, select: { id: true } }),
      ]);
      if (!account) throw new Refused("Account not found.");
      if (account.type !== "ASSET" || !isCashAccount(account)) {
        throw new Refused("An opening balance is for a bank account.");
      }
      if (account.isArchived) throw new Refused("That account is archived.");
      if ((account.currency || "USD").toUpperCase() !== "USD") {
        throw new Refused("A foreign-currency Wise balance arrives with its whole history; it needs no opening balance.");
      }
      if (!equity) throw new Refused(`Account ${OPENING_BALANCE_CODE} Opening Balance Equity is missing — the next deploy's seed adds it.`);
      const day = endOfDay(input.date);
      const locked = await lockError(tx, day);
      if (locked) throw new Refused(locked);
      const sums = await tx.journalLine.aggregate({
        where: { accountId: account.id, journalEntry: { date: { lte: day } } },
        _sum: { debitCents: true, creditCents: true },
      });
      const books = Number(sums._sum.debitCents ?? 0) - Number(sums._sum.creditCents ?? 0);
      const difference = input.statementCents - books;
      if (difference === 0) {
        throw new Refused(`The books already say ${formatMoney(books, "USD")} for ${account.name} on ${formatDate(input.date)}.`);
      }
      const abs = Math.abs(difference);
      const je = await createJournalEntry(
        {
          date: input.date,
          memo: `Opening balance: ${account.name} per the bank, ${formatDate(input.date)}`,
          lines:
            difference > 0
              ? [
                  { accountId: account.id, debitCents: abs },
                  { accountId: equity.id, creditCents: abs },
                ]
              : [
                  { accountId: equity.id, debitCents: abs },
                  { accountId: account.id, creditCents: abs },
                ],
        },
        tx
      );
      return { ok: true as const, entryId: je.id, differenceCents: difference };
    });
  } catch (e) {
    return fail(e);
  }
}

/**
 * The commonest gap: the bank reported its balance on a sync, and the books
 * are short by history from before the first imported row. Books the
 * difference as an opening balance the day before that row — every row since
 * is in the books, so the bank's balance now less what they moved is what it
 * held then.
 */
export async function bookOpeningFromReported(
  db: WorkspaceDb,
  accountId: string
): Promise<{ ok: true; entryId: string; differenceCents: number } | { ok: false; error: string }> {
  const row = (await reconciliation(db)).find((r) => r.accountId === accountId);
  if (!row || row.bankCents === null) return { ok: false, error: "The bank hasn't reported a balance for that account." };
  if (row.currency !== "USD") {
    return { ok: false, error: "A foreign-currency Wise balance arrives with its whole history; it needs no opening balance." };
  }
  if (row.differenceCents === 0) return { ok: false, error: "The books already match the bank." };
  const base = row.firstLineDate ?? new Date();
  const dayBefore = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() - 1));
  // What the bank held the day before the first row = its balance now less
  // every row since, which is exactly the books' gap plus the books' own
  // opening (zero, before the first row).
  return bookOpeningBalance(db, { accountId, date: dayBefore, statementCents: row.differenceCents! });
}
