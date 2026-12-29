import { z } from "zod";
import { UNCATEGORIZED_CODES } from "@/lib/accounts";
import { windowedBalances } from "@/lib/balances";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { fiscalYearDays, fiscalYearOf } from "@/lib/fiscalYear";
import { endOfDay } from "@/lib/period";
import { Refused } from "@/lib/result";

// A budget: one amount a month for each income and expense account, for a
// fiscal year. The same amount every month — a plan a person can hold in their
// head, not a forecast. A line is always above zero; no budget is no line.
//
// Actuals are the P&L's (lib/balances.ts), and an account with actuals and no
// budget is still a row, so the actual totals are the P&L's own.

/** One account may be budgeted at most this a month: past it is a slip of the keyboard. */
export const MAX_MONTHLY_CENTS = 100_000_000_000;

export const BudgetLinesInput = z
  .array(
    z.object({
      accountId: z.string().min(1).max(64),
      /** Cents a month; 0 takes the line away. */
      monthlyCents: z.number().int().min(0, "A budget can't be negative.").max(MAX_MONTHLY_CENTS, "That is more than a budget line can hold."),
    })
  )
  .max(2000);

/** The fiscal years a budget may be written for: last year's, to look back on, through the next. */
export function budgetYears(now: Date, fiscalStart: number): number[] {
  const current = fiscalYearOf(now, fiscalStart);
  return [current + 1, current, current - 1];
}

/**
 * Writes the given accounts' lines for a year and leaves the year's others
 * alone, all of them or none. Returns how many accounts changed.
 */
export async function setBudget(db: WorkspaceDb, year: number, lines: z.infer<typeof BudgetLinesInput>): Promise<number> {
  const ids = lines.map((l) => l.accountId);
  if (new Set(ids).size !== ids.length) throw new Refused("An account is in the list twice.");
  if (ids.length === 0) return 0;
  return db.$tx(async (tx) => {
    // One save of a company's budget at a time: the later one reads what the
    // earlier one wrote, instead of both inserting the same line.
    await tx.$queryRaw`SELECT 1 FROM "WorkspaceSettings" WHERE "WorkspaceSettings"."workspaceId" = current_workspace_id() FOR UPDATE`;
    const [accounts, existing] = await Promise.all([
      tx.account.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true, type: true, isArchived: true } }),
      tx.budgetLine.findMany({ where: { year, accountId: { in: ids } }, select: { accountId: true, monthlyCents: true } }),
    ]);
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const had = new Map(existing.map((l) => [l.accountId, l.monthlyCents]));
    const changed = lines.filter((l) => (had.get(l.accountId) ?? 0) !== l.monthlyCents);
    for (const l of changed) {
      const a = byId.get(l.accountId);
      if (!a) throw new Refused("One of those accounts is no longer on the chart. Reload the page and try again.");
      if (a.type !== "INCOME" && a.type !== "EXPENSE") throw new Refused(`${a.code} ${a.name} is neither income nor an expense, so it has no budget.`);
      if (l.monthlyCents > 0 && UNCATEGORIZED_CODES.has(a.code)) {
        throw new Refused(`${a.code} ${a.name} is where money waits for a category, so it has no budget.`);
      }
      if (l.monthlyCents > 0 && a.isArchived) throw new Refused(`${a.code} ${a.name} is archived. Restore it on the Chart of accounts to budget for it.`);
    }
    if (changed.length === 0) return 0;
    await tx.budgetLine.deleteMany({ where: { year, accountId: { in: changed.map((l) => l.accountId) } } });
    await tx.budgetLine.createMany({
      data: changed.filter((l) => l.monthlyCents > 0).map((l) => ({ year, accountId: l.accountId, monthlyCents: l.monthlyCents })),
    });
    return changed.length;
  });
}

export type BudgetAccount = {
  id: string;
  code: string;
  name: string;
  type: "INCOME" | "EXPENSE";
  /** What the year has now; 0 for none. */
  monthlyCents: number;
  /** A month of it last fiscal year, to the dollar; null when the books have no whole month of it. */
  lastYearCents: number | null;
  /** Off the chart: here only so its budget can be taken away. */
  isArchived: boolean;
};

/** Books that begin by this day of a month cover the month: the rent on the 1st was the first thing booked, not the last thing missed. */
const WHOLE_MONTH_BY = 7;

/**
 * The whole months of a fiscal year to average over, for next year's budget:
 * from the month the books begin in (the one after, when they began late in
 * it) through the last month that has ended. Counted in calendar months, not
 * days: four rents over four months are the rent, over 3.9 of them they aren't.
 */
export function budgetBasis(year: { first: Date; last: Date }, firstEntry: Date | null, now: Date): { from: Date; to: Date; months: number } | null {
  if (!firstEntry) return null;
  const began = new Date(firstEntry.getFullYear(), firstEntry.getMonth() + (firstEntry.getDate() <= WHOLE_MONTH_BY ? 0 : 1), 1);
  const from = began.getTime() > year.first.getTime() ? began : year.first;
  const ended = new Date(now.getFullYear(), now.getMonth(), 0);
  const to = endOfDay(year.last.getTime() < ended.getTime() ? year.last : ended);
  const months = (to.getFullYear() - from.getFullYear()) * 12 + to.getMonth() - from.getMonth() + 1;
  return months > 0 ? { from, to, months } : null;
}

/** The accounts a year's budget is written on, each with last year's actual monthly average beside it (budgetBasis). */
export async function budgetAccounts(db: TenantDb, year: number, fiscalStart: number, now: Date): Promise<BudgetAccount[]> {
  const last = fiscalYearDays(year - 1, fiscalStart);
  const first = await db.journalEntry.findFirst({ orderBy: { date: "asc" }, select: { date: true } });
  const basis = budgetBasis(last, first?.date ?? null, now);
  const [{ lastYear }, lines] = await Promise.all([
    windowedBalances(db, [{ key: "lastYear", from: basis?.from ?? last.first, to: basis?.to ?? last.last }]),
    db.budgetLine.findMany({ where: { year }, select: { accountId: true, monthlyCents: true } }),
  ]);
  const budget = new Map(lines.map((l) => [l.accountId, l.monthlyCents]));
  return lastYear
    .filter((b) => b.type === "INCOME" || b.type === "EXPENSE")
    .filter((b) => !UNCATEGORIZED_CODES.has(b.code))
    // An archived account is offered only to take its budget away.
    .filter((b) => !b.isArchived || budget.has(b.id))
    .map((b) => {
      return {
        id: b.id,
        code: b.code,
        name: b.name,
        type: b.type as "INCOME" | "EXPENSE",
        monthlyCents: budget.get(b.id) ?? 0,
        // To the dollar: a plan isn't made in cents. Net refunds are no plan at all.
        lastYearCents: basis === null ? null : Math.max(0, Math.round(b.signedCents / basis.months / 100) * 100),
        isArchived: b.isArchived,
      };
    });
}

export type BudgetFigures = { monthBudget: number; monthActual: number; yearBudget: number; yearActual: number };
export type BudgetRow = BudgetFigures & { id: string; code: string; name: string };
export type BudgetReport = {
  /** The fiscal year the month is in. */
  year: number;
  month: { from: Date; to: Date };
  /** The fiscal year through that month. */
  yearToDate: { from: Date; to: Date; months: number };
  /** Whether the year has any budget at all. */
  hasBudget: boolean;
  income: BudgetRow[];
  expense: BudgetRow[];
  totalIncome: BudgetFigures;
  totalExpense: BudgetFigures;
  net: BudgetFigures;
};

/**
 * Budget beside actual for the month `month` falls in and for its fiscal year
 * through that month. The budget is whole months of it, the running month's
 * included, so partway through a month the actual is expected to be behind.
 */
export async function budgetReport(db: TenantDb, month: Date, fiscalStart: number): Promise<BudgetReport> {
  const from = new Date(month.getFullYear(), month.getMonth(), 1);
  const to = endOfDay(new Date(month.getFullYear(), month.getMonth() + 1, 0));
  const year = fiscalYearOf(from, fiscalStart);
  const { first } = fiscalYearDays(year, fiscalStart);
  const months = (from.getFullYear() - first.getFullYear()) * 12 + from.getMonth() - first.getMonth() + 1;
  const [balances, lines] = await Promise.all([
    windowedBalances(db, [
      { key: "month", from, to },
      { key: "year", from: first, to },
    ]),
    db.budgetLine.findMany({ where: { year }, select: { accountId: true, monthlyCents: true } }),
  ]);
  const budget = new Map(lines.map((l) => [l.accountId, l.monthlyCents]));
  const inMonth = new Map(balances.month.map((b) => [b.id, b.signedCents]));
  const rowsOf = (type: "INCOME" | "EXPENSE"): BudgetRow[] =>
    balances.year
      .filter((b) => b.type === type)
      .map((b) => {
        const monthly = budget.get(b.id) ?? 0;
        return { id: b.id, code: b.code, name: b.name, monthBudget: monthly, monthActual: inMonth.get(b.id) ?? 0, yearBudget: monthly * months, yearActual: b.signedCents };
      })
      .filter((r) => r.monthBudget !== 0 || r.monthActual !== 0 || r.yearActual !== 0);
  const total = (rows: BudgetRow[]): BudgetFigures => ({
    monthBudget: rows.reduce((s, r) => s + r.monthBudget, 0),
    monthActual: rows.reduce((s, r) => s + r.monthActual, 0),
    yearBudget: rows.reduce((s, r) => s + r.yearBudget, 0),
    yearActual: rows.reduce((s, r) => s + r.yearActual, 0),
  });
  const income = rowsOf("INCOME");
  const expense = rowsOf("EXPENSE");
  const totalIncome = total(income);
  const totalExpense = total(expense);
  return {
    year,
    month: { from, to },
    yearToDate: { from: first, to, months },
    hasBudget: lines.length > 0,
    income,
    expense,
    totalIncome,
    totalExpense,
    net: {
      monthBudget: totalIncome.monthBudget - totalExpense.monthBudget,
      monthActual: totalIncome.monthActual - totalExpense.monthActual,
      yearBudget: totalIncome.yearBudget - totalExpense.yearBudget,
      yearActual: totalIncome.yearActual - totalExpense.yearActual,
    },
  };
}

/** The month in the address ("2026-12"), or the company's current one. Kept to the years a budget can be written for and those the books reach. */
export function budgetMonth(asked: string | undefined, now: Date, fiscalStart: number, firstEntry: Date | null): { month: Date; previous: Date | null; next: Date | null } {
  const [latest] = budgetYears(now, fiscalStart);
  const lastMonth = fiscalYearDays(latest, fiscalStart).last;
  const oldest = fiscalYearDays(latest - 2, fiscalStart).first;
  const start = firstEntry && firstEntry.getTime() < oldest.getTime() ? firstEntry : oldest;
  const m = asked?.match(/^(\d{4})-(0[1-9]|1[0-2])$/);
  const want = m ? new Date(Number(m[1]), Number(m[2]) - 1, 1) : null;
  const floor = new Date(start.getFullYear(), start.getMonth(), 1);
  const month = want && want >= floor && want <= lastMonth ? want : new Date(now.getFullYear(), now.getMonth(), 1);
  const previous = new Date(month.getFullYear(), month.getMonth() - 1, 1);
  const next = new Date(month.getFullYear(), month.getMonth() + 1, 1);
  return { month, previous: previous >= floor ? previous : null, next: next <= lastMonth ? next : null };
}
