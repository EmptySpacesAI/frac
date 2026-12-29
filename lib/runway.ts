import { Prisma } from "@prisma/client";
import type { TenantDb } from "@/lib/db";
import { fiscalYearStart } from "@/lib/fiscalYear";
import { fiscalStartMonth } from "@/lib/settings";
import { windowedBalances, type AccountBalance } from "@/lib/balances";
import { isCardCode, isCashAccount, isRevenueCode } from "@/lib/accounts";
import { SPENDS_NOTHING_SQL } from "@/lib/ownEntries";
import { RECLASS_PREFIX } from "@/lib/reclassify";
import { BASELINES, type BaselineId } from "@/lib/runwayBaselines";
import { DAY_MS } from "@/lib/period";

export { BASELINE_LABEL, isBaselineId, type BaselineId } from "@/lib/runwayBaselines";

// Runway: how long the cash lasts at a burn rate. Shared by the dashboard tile
// and /reports/runway so the two never disagree (M7).

/**
 * The window of complete calendar months ending with the most recent complete
 * month, and how many months it spans. YTD is the fiscal year's first day
 * through the end of last month; in the year's first month that is empty, so
 * it falls back to all of last year rather than dividing nothing by nothing (M6).
 */
export function baselineWindow(
  id: BaselineId,
  now = new Date(),
  fiscalStart = 1
): { from: Date; to: Date; months: number } {
  const startOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const endOfLastMonth = new Date(startOfThisMonth.getTime() - 1);

  if (id === "ytd") {
    // Last month's fiscal year: this one, or in its first month the one before.
    const first = fiscalYearStart(endOfLastMonth, fiscalStart);
    const months = (endOfLastMonth.getFullYear() - first.getFullYear()) * 12 + endOfLastMonth.getMonth() - first.getMonth() + 1;
    return { from: first, to: endOfLastMonth, months: Math.max(1, months) };
  }

  const monthsBack = id === "lastMonth" ? 1 : id === "3mo" ? 3 : id === "6mo" ? 6 : 12;
  const from = new Date(endOfLastMonth.getFullYear(), endOfLastMonth.getMonth() - monthsBack + 1, 1);
  return { from, to: endOfLastMonth, months: monthsBack };
}

/**
 * Four honest states: no burn is "∞"; cash gone with burn still going is "out
 * of cash", not "∞" — the old `0 / burn = 0 → ∞` read as profitable at the
 * worst possible moment (H3); and books younger than the burn window can't
 * say yet — dividing two weeks of spending by a month, or by three, made a
 * company's first runway figure several times too long (sweep S5). Nor can
 * books with no bank in them: a company on Ramp alone has no cash the books
 * can see, and the card owed made its runway read "Out of cash" (R-M26).
 */
export type Runway =
  | { kind: "infinite" }
  | { kind: "out" }
  | { kind: "unknown"; noBank?: true }
  | { kind: "months"; months: number; outDate: Date | null };

/**
 * The longest runway given a figure or a date. Past it the answer is "120+":
 * a burn of a cent a month puts the day cash runs out millions of months
 * away, further than a Date can hold, and formatting that one throws.
 */
export const RUNWAY_CAP_MONTHS = 120;

/** Runway when no bank has had money in the books: nothing to divide. */
export const NO_BANK: Runway = { kind: "unknown", noBank: true };

export function runwayFor(cashCents: number, burnPerMonthCents: number | null, now = new Date()): Runway {
  if (burnPerMonthCents === null) return { kind: "unknown" };
  // Overdrawn is out of cash whatever the rate: "∞ · Profitable" beside a
  // negative balance read as fine (A6-23).
  if (cashCents < 0) return { kind: "out" };
  if (burnPerMonthCents <= 0) return { kind: "infinite" };
  if (cashCents === 0) return { kind: "out" };
  const months = cashCents / burnPerMonthCents;
  // Out-of-cash date = today + months × ~30 days. An approximation; the exact
  // day depends on when in the month burn actually happens. None past the cap.
  const outDate = months > RUNWAY_CAP_MONTHS ? null : new Date(now.getTime() + months * 30 * DAY_MS);
  return { kind: "months", months, outDate };
}

export function formatRunway(r: Runway): string {
  if (r.kind === "infinite") return "∞";
  if (r.kind === "out") return "Out of cash";
  if (r.kind === "unknown") return "—";
  if (r.months > RUNWAY_CAP_MONTHS) return `${RUNWAY_CAP_MONTHS}+ mo`;
  return `${r.months.toFixed(1)} mo`;
}

const MONTH_MS = 30.4375 * DAY_MS;

/**
 * How many months of `window` the books actually cover, given the date of
 * their first entry: all of it once the books began before it, the fraction
 * from that date otherwise, none when they began after it.
 */
export function coveredMonths(window: { from: Date; to: Date; months: number }, booksStart: Date | null): number {
  if (!booksStart || booksStart > window.to) return 0;
  if (booksStart <= window.from) return window.months;
  return Math.min(window.months, (window.to.getTime() - booksStart.getTime()) / MONTH_MS);
}

/**
 * Spending per month over a window the books cover `covered` months of, or
 * null under half a month — too little to call a rate.
 */
export function perMonth(cents: number, covered: number): number | null {
  return covered < 0.5 ? null : Math.round(cents / covered);
}

/**
 * The banks the books have seen money in. The chart seeds an account per
 * supported provider and Wise adds one per currency it sees, so an unconnected
 * provider or a currency that came and went would otherwise count as a bank.
 */
export function activeBanks(balances: AccountBalance[]): AccountBalance[] {
  return balances.filter((b) => b.type === "ASSET" && isCashAccount(b) && (b.debitCents !== 0 || b.creditCents !== 0));
}

function cashOnHandCents(balances: AccountBalance[]): number {
  return balances.filter((b) => b.type === "ASSET" && isCashAccount(b)).reduce((s, b) => s + b.signedCents, 0);
}

/**
 * What is owed on the company's cards (2000 Brex Card, and any 2000s-range
 * card someone added). Burn counts a card purchase the day it is charged, but
 * cash only drops when the card is paid — so this is spending already counted
 * in burn that still has to leave the bank (sweep S5).
 */
export function cardOwedCents(balances: AccountBalance[]): number {
  return balances
    .filter((b) => b.type === "LIABILITY" && isCardCode(b.code) && b.signedCents > 0)
    .reduce((s, b) => s + b.signedCents, 0);
}

export function expenseCents(balances: AccountBalance[]): number {
  return balances.filter((b) => b.type === "EXPENSE").reduce((s, b) => s + b.signedCents, 0);
}

/**
 * What a window's expenses say was spent over what was, for burn to leave out,
 * and where the books begin. Out go the expenses that took no cash and never
 * will (SPENDS_NOTHING_SQL). In comes what was paid for goods to sell: they
 * wait on Inventory, and their cost is an expense the day they sell, but the
 * money left the day they were bought. Only what a bank row brought there, or a
 * correction of one, or the reversal of either, so a shop that keeps its stock here is counted by what it
 * pays for and one whose history was imported by what it sold. Depreciation goes back to
 * when the asset was bought, which can be years before the first bank line:
 * counted, it stretched the months burn is divided by.
 */
export async function nonCash(
  db: TenantDb,
  windows: Array<{ key: string; from: Date; to: Date }>
): Promise<{ expense: Record<string, number>; booksStart: Date | null }> {
  // Every window is bounded, so the scan is too: only the lines dated inside
  // the earliest and the latest are read, not the whole ledger (as
  // lib/balances.ts → windowedBalances).
  const bounds =
    windows.length > 0
      ? Prisma.sql`je."date" >= ${new Date(Math.min(...windows.map((w) => w.from.getTime())))} AND je."date" <= ${new Date(Math.max(...windows.map((w) => w.to.getTime())))} AND`
      : Prisma.empty;
  const sums = windows.map(
    (w, i) =>
      Prisma.sql`COALESCE(SUM((jl."debitCents" - jl."creditCents") * CASE WHEN a."type" = 'EXPENSE' THEN 1 ELSE -1 END) FILTER (WHERE je."date" >= ${w.from} AND je."date" <= ${w.to}), 0)::float8 AS ${Prisma.raw(`w${i}`)}`
  );
  const [spent, first] = await Promise.all([
    db.$queryRaw<Array<Record<string, number>>>`
      SELECT ${Prisma.join(sums, ", ")}
      FROM "JournalEntry" je
      JOIN "JournalLine" jl ON jl."workspaceId" = current_workspace_id() AND jl."journalEntryId" = je."id"
      JOIN "Account" a ON a."workspaceId" = current_workspace_id() AND a."id" = jl."accountId"
      WHERE je."workspaceId" = current_workspace_id() AND ${bounds} (
            (a."type" = 'EXPENSE' AND ${SPENDS_NOTHING_SQL})
         OR (a."type" = 'ASSET' AND ${SPENDS_NOTHING_SQL} IS NOT TRUE
             AND a."id" IN (SELECT "inventoryAccountId" FROM "Item" WHERE "Item"."workspaceId" = current_workspace_id())
             AND (je."clientReference" LIKE ${`${RECLASS_PREFIX}%`}
               OR EXISTS (SELECT 1 FROM "Transaction" t WHERE t."workspaceId" = current_workspace_id() AND t."journalEntryId" IN (je."id", je."reversesId"))
               OR EXISTS (SELECT 1 FROM "JournalEntry" c WHERE c."workspaceId" = current_workspace_id() AND c."id" = je."reversesId" AND c."clientReference" LIKE ${`${RECLASS_PREFIX}%`}))))
    `,
    db.$queryRaw<Array<{ date: Date | null }>>`SELECT MIN(je."date") AS "date" FROM "JournalEntry" je WHERE je."workspaceId" = current_workspace_id() AND ${SPENDS_NOTHING_SQL} IS NOT TRUE`,
  ]);
  return { expense: Object.fromEntries(windows.map((w, i) => [w.key, Number(spent[0]?.[`w${i}`] ?? 0)])), booksStart: first[0]?.date ?? null };
}

/** Sales in a window: 4000–4099, as the Overview's revenue figure counts it. */
export function revenueCents(balances: AccountBalance[]): number {
  return balances.filter((b) => b.type === "INCOME" && isRevenueCode(b.code)).reduce((s, b) => s + b.signedCents, 0);
}

type Scenario = {
  id: BaselineId;
  /**
   * Gross burn: what was spent ÷ the months the books cover. Depreciation
   * isn't spending, and goods for stock are, the day they are bought (nonCash). Null under half
   * a month of history. Income is not netted off: a lumpy customer invoice is
   * already in cash on hand and may not repeat.
   */
  burnPerMonth: number | null;
  /** Net burn: spending less sales revenue over the same months — what investors call burn. */
  netBurnPerMonth: number | null;
  runway: Runway;
  netRunway: Runway;
};

type RunwayScenarios = {
  allBalances: AccountBalance[];
  cashOnHand: number;
  cardOwed: number;
  /** Cash on hand less what is owed on the cards: what runway divides. */
  spendable: number;
  /** Whether a bank has had money in the books; without one every runway is NO_BANK. */
  hasBank: boolean;
  booksStart: Date | null;
  scenarios: Scenario[];
};

/**
 * Cash, what is owed on the cards, and every baseline's gross and net burn and
 * runway, in two queries. `now`: the company's wall clock (companyNow), and
 * required — a default of the server's UTC clock put the months in the wrong
 * place for whoever forgot to pass it.
 */
export async function runwayScenarios(db: TenantDb, now: Date): Promise<RunwayScenarios> {
  const fiscalStart = await fiscalStartMonth(db);
  const windows = BASELINES.map((id) => ({ key: id, ...baselineWindow(id, now, fiscalStart) }));
  const [byKey, { expense: unspent, booksStart }] = await Promise.all([
    windowedBalances(db, [{ key: "all" }, ...windows.map((w) => ({ key: w.key, from: w.from, to: w.to }))]),
    nonCash(db, windows),
  ]);
  const allBalances = byKey.all;
  const cashOnHand = cashOnHandCents(allBalances);
  const cardOwed = cardOwedCents(allBalances);
  const spendable = cashOnHand - cardOwed;
  const hasBank = activeBanks(allBalances).length > 0;
  const scenarios = windows.map((w): Scenario => {
    const covered = coveredMonths(w, booksStart);
    const spent = expenseCents(byKey[w.key]) - unspent[w.key];
    const burnPerMonth = perMonth(spent, covered);
    const netBurnPerMonth = perMonth(spent - revenueCents(byKey[w.key]), covered);
    return {
      id: w.key as BaselineId,
      burnPerMonth,
      netBurnPerMonth,
      runway: hasBank ? runwayFor(spendable, burnPerMonth, now) : NO_BANK,
      netRunway: hasBank ? runwayFor(spendable, netBurnPerMonth, now) : NO_BANK,
    };
  });
  return { allBalances, cashOnHand, cardOwed, spendable, hasBank, booksStart, scenarios };
}
