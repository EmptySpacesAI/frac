import type { TenantDb } from "@/lib/db";
import { windowedBalances, type AccountBalance } from "@/lib/balances";
import {
  DUE_TO_FOUNDERS_CODE,
  isLongTermLiability,
  foreignCashNote,
  UNCATEGORIZED_CODE,
  UNCATEGORIZED_INCOME_CODE,
  UNCATEGORIZED_CODES,
} from "@/lib/accounts";
import {
  activeBanks,
  baselineWindow,
  cardOwedCents,
  coveredMonths,
  expenseCents,
  NO_BANK,
  perMonth,
  revenueCents,
  runwayFor,
  type Runway,
  nonCash,
} from "@/lib/runway";
import { booksLockedThrough } from "@/lib/lock";
import { DAY_MS, resolvePeriod } from "@/lib/period";
import { needsReview } from "@/lib/transactions";

// The headline figures: cash, burn, runway, revenue. Shared by the Overview
// page and the MCP tool, so an assistant asked "what's our runway" gives the
// number on the screen (M7 — one computation per figure).


/** A card on autopay is paid at least monthly; this long with none booked means the payments are missing. */
const UNPAID_CARD_DAYS = 45;

type OverviewFigures = {
  /** Every account's all-time balance, for anything else a caller wants from it. */
  allBalances: AccountBalance[];
  /** Cash accounts that have ever had a transaction, largest first. */
  banks: AccountBalance[];
  cashOnHand: number;
  /** Says so when a foreign balance is in the cash total; null otherwise. */
  fxNote: string | null;
  currentLiabilities: number;
  /** Owed on the cards: spending already in burn that hasn't left the bank yet (lib/runway.ts). */
  cardOwed: number;
  /**
   * Set when the Brex card shows a balance owed but no payment onto it has
   * been booked for UNPAID_CARD_DAYS: almost always a card paid from a bank
   * Frac doesn't sync, whose payments never reach the books (sweep S35).
   */
  unpaidCard: { owedCents: number; lastPaidAt: Date | null } | null;
  /**
   * Set when 2600 Due to Founders has a debit balance: the founders were paid
   * back more than they were owed (R-H7) — a loan to them, on the balance
   * sheet as an asset, almost never what was meant.
   */
  foundersOverpaid: { accountId: string; cents: number } | null;
  /** First day of the last complete calendar month — the burn baseline. */
  lastMonthStart: Date;
  /** Last complete month's spending (gross burn), as booked. */
  lastMonthBurn: number;
  /** The same less last month's sales revenue (4000–4099): net burn, what investors call burn. */
  lastMonthNetBurn: number;
  /**
   * The burn runway divides by: last month's, or — when the books began
   * partway through it — what they cover of it scaled to a month; null under
   * half a month, when runway reads "—" (sweep S5). What the Overview shows
   * as "/mo", so the figure and the runway beside it agree (L60).
   */
  burnRate: number | null;
  /** The same for net burn. */
  netBurnRate: number | null;
  /** Every income account this calendar month to date: the month's P&L, so cashback and uncategorized deposits count. */
  monthIncomeTotal: number;
  /** How much of the month's money in, and of its money out, is still in the two Uncategorized accounts: a loan or a transfer may be in there. */
  monthUncategorized: { in: number; out: number };
  /** Expense this calendar month to date. */
  monthExpenseTotal: number;
  monthBurn: number;
  /**
   * Expense over the same days of last month — the 1st through today's day of
   * the month (its last day, if it is shorter) — so month-to-date compares
   * like with like rather than a few days against a whole month.
   */
  lastMonthToDateBurn: number;
  /** The last day of that window, for its label ("Sep 1–15"). */
  lastMonthToDateEnd: Date;
  topExpensesThisMonth: AccountBalance[];
  /** Cash less what's owed on the cards, at last month's gross burn. */
  runway: Runway;
  /** The same at last month's net burn. */
  netRunway: Runway;
  /**
   * Runway at the last three complete months' average gross burn — a second opinion
   * when last month was lumpy. Null until the books reach back over all three
   * months: dividing a month of spending by three would triple the runway.
   */
  runwayAverage: Runway | null;
  /** Sales revenue (4000–4099) over the trailing 30 days. */
  revenue30: number;
};

/** `now`: the company's wall clock (companyNow); required, so the server's UTC can't slip in. */
export async function overviewFigures(db: TenantDb, now: Date): Promise<OverviewFigures> {
  // Burn windows: last complete calendar month (burnFrom/burnTo) is the runway
  // basis and the burn tile's comparison baseline; the current calendar month
  // to date (`month`, below) is the live figure shown against it. Longer
  // windows live on /reports/runway.
  const burnFrom = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const burnTo = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
  // The same days of last month, for comparing month-to-date like with like:
  // on the 15th, Sep 1–15; on Mar 31, all of February.
  const sameDaysTo = new Date(
    now.getFullYear(),
    now.getMonth() - 1,
    Math.min(now.getDate(), burnTo.getDate()),
    23, 59, 59, 999
  );
  // Revenue window: trailing 30 days (rolling, not calendar month).
  const revFrom = new Date(now.getTime() - 30 * DAY_MS);

  // The 3-month average's window, as /reports/runway draws it.
  const threeMonths = baselineWindow("3mo", now);

  // One aggregate for all six windows (M39), and where the books begin.
  const [windows, { expense: unspent, booksStart }, cardActivity] = await Promise.all([
    windowedBalances(db, [
      { key: "all" },
      { key: "lastMonth", from: burnFrom, to: burnTo },
      { key: "lastMonthToDate", from: burnFrom, to: sameDaysTo },
      { key: "rev30", from: revFrom, to: now },
      { key: "month", from: new Date(now.getFullYear(), now.getMonth(), 1), to: now },
      { key: "threeMonths", from: threeMonths.from, to: threeMonths.to },
    ]),
    nonCash(db, [
      { key: "lastMonth", from: burnFrom, to: burnTo },
      { key: "lastMonthToDate", from: burnFrom, to: sameDaysTo },
      { key: "month", from: new Date(now.getFullYear(), now.getMonth(), 1), to: now },
      { key: "threeMonths", from: threeMonths.from, to: threeMonths.to },
    ]),
    // The Brex card's first charge, and its last payment — a debit to 2000
    // that isn't the card feed's own refund or credit.
    db.$queryRaw<Array<{ firstCharge: Date | null; lastPaid: Date | null }>>`
      SELECT MIN(je."date") FILTER (WHERE jl."creditCents" > 0) AS "firstCharge",
             MAX(je."date") FILTER (WHERE jl."debitCents" > 0 AND (t."source" IS NULL OR t."source" <> 'BREX_CARD')) AS "lastPaid"
      FROM "JournalLine" jl
      JOIN "JournalEntry" je ON je."workspaceId" = current_workspace_id() AND je."id" = jl."journalEntryId"
      JOIN "Account" a ON a."workspaceId" = current_workspace_id() AND a."id" = jl."accountId"
      LEFT JOIN "Transaction" t ON t."workspaceId" = current_workspace_id() AND t."journalEntryId" = je."id"
      WHERE jl."workspaceId" = current_workspace_id() AND a."code" = '2000'
    `,
  ]);
  const allBalances = windows.all;
  const monthBalances = windows.month;
  const monthOn = (code: string) => monthBalances.find((b) => b.code === code)?.signedCents ?? 0;

  // Cash on hand — sum of all bank-like asset accounts (see isCashAccount in
  // lib/accounts). Add a fixed code there when you wire up another bank; Wise's
  // per-currency accounts are picked up automatically by the band check, and
  // so is 1090 Wise Transfers Clearing — money in transit is still cash.
  // Only banks that have ever had a transaction (activeBanks, lib/runway.ts).
  const banks = activeBanks(allBalances).sort((a, b) => b.signedCents - a.signedCents);
  const cashOnHand = banks.reduce((s, b) => s + b.signedCents, 0);

  // Current liabilities — what's owed in the near term and paid out of cash
  // (the Brex Card, money due back to founders). Long-term ones are excluded;
  // see lib/accounts.
  const currentLiabilities = allBalances
    .filter((b) => b.type === "LIABILITY" && !isLongTermLiability(b.code))
    .reduce((s, b) => s + b.signedCents, 0);

  // Last month's expense — gross burn, no income offset: lumpy customer
  // invoices already sit in cash on hand, and shouldn't make the runway read
  // ∞ just because a big invoice landed in Feb. Net burn sits beside it.
  const lastMonthBurn = expenseCents(windows.lastMonth) - unspent.lastMonth;
  const lastMonthNetBurn = lastMonthBurn - revenueCents(windows.lastMonth);
  // Runway divides what the cash can still pay for — cash less the card
  // balance, spending burn has already counted — by a month's burn, once the
  // books cover a month (sweep S5).
  const cardOwed = cardOwedCents(allBalances);
  const spendable = cashOnHand - cardOwed;
  const brexOwed = allBalances.find((b) => b.code === "2000")?.signedCents ?? 0;
  const { firstCharge = null, lastPaid = null } = cardActivity[0] ?? {};
  const stale = now.getTime() - UNPAID_CARD_DAYS * DAY_MS;
  const unpaidCard =
    brexOwed > 0 && firstCharge && firstCharge.getTime() < stale && (!lastPaid || lastPaid.getTime() < stale)
      ? { owedCents: brexOwed, lastPaidAt: lastPaid }
      : null;
  const dueToFounders = allBalances.find((b) => b.code === DUE_TO_FOUNDERS_CODE);
  const foundersOverpaid =
    dueToFounders && dueToFounders.signedCents < 0 ? { accountId: dueToFounders.id, cents: -dueToFounders.signedCents } : null;
  const lastMonthWindow = { from: burnFrom, to: burnTo, months: 1 };
  const covered = coveredMonths(lastMonthWindow, booksStart);
  const burnRate = covered >= 1 ? lastMonthBurn : perMonth(lastMonthBurn, covered);
  const netBurnRate = covered >= 1 ? lastMonthNetBurn : perMonth(lastMonthNetBurn, covered);

  // Trailing-30-day revenue: 4000–4099 only. Cashback, other income and
  // uncategorised deposits are income on the P&L but not revenue here (M6).
  // Money raised — SAFEs, founder top-ups — is on the balance sheet.
  const revenue30 = revenueCents(windows.rev30);

  return {
    allBalances,
    banks,
    cashOnHand,
    fxNote: foreignCashNote(allBalances),
    currentLiabilities,
    cardOwed,
    unpaidCard,
    foundersOverpaid,
    lastMonthStart: burnFrom,
    lastMonthBurn,
    lastMonthNetBurn,
    burnRate,
    netBurnRate,
    monthIncomeTotal: monthBalances.filter((b) => b.type === "INCOME").reduce((s, b) => s + b.signedCents, 0),
    monthUncategorized: { in: monthOn(UNCATEGORIZED_INCOME_CODE), out: monthOn(UNCATEGORIZED_CODE) },
    monthExpenseTotal: expenseCents(monthBalances),
    // Spent so far, as last month's burn counts it: not the P&L's expenses, where those differ (nonCash).
    monthBurn: expenseCents(monthBalances) - unspent.month,
    lastMonthToDateBurn: expenseCents(windows.lastMonthToDate) - unspent.lastMonthToDate,
    lastMonthToDateEnd: sameDaysTo,
    // Top expense categories this calendar month.
    topExpensesThisMonth: monthBalances
      .filter((b) => b.type === "EXPENSE" && b.signedCents > 0)
      .sort((a, b) => b.signedCents - a.signedCents)
      .slice(0, 5),
    // Runway at last month's burn rate: ∞ with no burn, "Out of cash" when the
    // cash is gone, "—" under a month of books, else the month it runs out
    // (H3, S5). lib/runway.ts.
    // With no bank in the books there is no cash to divide (R-M26).
    runway:
      banks.length === 0
        ? NO_BANK
        : runwayFor(spendable, burnRate, now),
    netRunway:
      banks.length === 0
        ? NO_BANK
        : runwayFor(spendable, netBurnRate, now),
    runwayAverage:
      banks.length > 0 && booksStart && booksStart <= threeMonths.from
        ? runwayFor(spendable, Math.round((expenseCents(windows.threeMonths) - unspent.threeMonths) / threeMonths.months), now)
        : null,
    revenue30,
  };
}

type UncategorizedBucket = { accountId: string; lines: number };

/**
 * Lines on the two Uncategorized accounts, money out (6900) and money in
 * (4990), for the MCP tool's per-bucket detail beside their balances. The
 * count a person works through is transactionsToReview, below.
 */
export async function uncategorizedBuckets(
  db: TenantDb
): Promise<{ expense: UncategorizedBucket | null; income: UncategorizedBucket | null }> {
  const rows = await db.account.findMany({
    where: { code: { in: [...UNCATEGORIZED_CODES] } },
    select: { id: true, code: true, _count: { select: { lines: true } } },
  });
  const bucket = (code: string): UncategorizedBucket | null => {
    const row = rows.find((r) => r.code === code);
    return row ? { accountId: row.id, lines: row._count.lines } : null;
  };
  return { expense: bucket(UNCATEGORIZED_CODE), income: bucket(UNCATEGORIZED_INCOME_CODE) };
}

/**
 * Transactions waiting for a category (needsReview in lib/transactions.ts),
 * dated through the end of the Transactions list's "All time" — the Overview's
 * "To review" figure, its link's count and the MCP tool's, all one number.
 * "All time" runs through tomorrow (lib/period.ts), so the bound is taken
 * from there rather than restated. `now`: the company's wall clock, required.
 */
export async function transactionsToReview(db: TenantDb, now: Date): Promise<number> {
  const through = resolvePeriod(undefined, undefined, "all", "all", now).to;
  const lockedThrough = await booksLockedThrough(db, { view: true });
  return db.transaction.count({ where: { AND: [needsReview(lockedThrough), { date: { lte: through } }] } });
}
