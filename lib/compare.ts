import type { Basis } from "@/lib/accrual";
import type { TenantDb } from "@/lib/db";
import { windowedBalances } from "@/lib/balances";
import { endOfDay, FAR_PAST, PRESET_IDS, startOfDay, type Period, type PresetId } from "@/lib/period";

// The P&L beside itself: a period next to the one before it and next to the
// same days a year earlier. Which days those are is decided here, for the
// page, the CSV and the assistant's tool alike.

export type Span = { from: Date; to: Date };

const daysInMonth = (year: number, month: number) => new Date(year, month + 1, 0).getDate();

/**
 * `d` moved by whole months. A month's last day lands on a month's last day
 * when `sticky` (Feb 28 → Jan 31), so a whole month compares with a whole
 * month; otherwise the day is only kept inside the month it lands in.
 */
function shiftMonths(d: Date, months: number, sticky: boolean): Date {
  const first = new Date(d.getFullYear(), d.getMonth() + months, 1);
  const last = daysInMonth(first.getFullYear(), first.getMonth());
  const atEnd = sticky && d.getDate() === daysInMonth(d.getFullYear(), d.getMonth());
  return new Date(first.getFullYear(), first.getMonth(), atEnd ? last : Math.min(d.getDate(), last));
}

// Only a span that starts a month can be whole months: Feb 22–28 is seven days
// in any year, and must not become eight in a leap one.
const shiftSpan = (p: Span, months: number): Span => ({
  from: startOfDay(shiftMonths(p.from, months, false)),
  to: endOfDay(shiftMonths(p.to, months, p.from.getDate() === 1)),
});

/**
 * The period before `p`, like for like: the same days of last month for a
 * month to date, of the last fiscal quarter for QTD, of the last fiscal year
 * for YTD. A custom period starting on the first of a month steps back by the
 * months it touches; any other, by its own number of days.
 */
function spanBefore(p: Span, preset: PresetId | null): Span {
  if (preset === "ytd") return shiftSpan(p, -12);
  if (preset === "qtd") return shiftSpan(p, -3);
  if (p.from.getDate() === 1) {
    const touched = (p.to.getFullYear() - p.from.getFullYear()) * 12 + p.to.getMonth() - p.from.getMonth() + 1;
    return shiftSpan(p, -touched);
  }
  const days = Math.round((startOfDay(p.to).getTime() - startOfDay(p.from).getTime()) / 86_400_000) + 1;
  return {
    from: startOfDay(new Date(p.from.getFullYear(), p.from.getMonth(), p.from.getDate() - days)),
    to: endOfDay(new Date(p.from.getFullYear(), p.from.getMonth(), p.from.getDate() - 1)),
  };
}

const sameSpan = (a: Span, b: Span) => a.from.getTime() === b.from.getTime() && a.to.getTime() === b.to.getTime();

export type Comparison = { id: "previous" | "last-year"; label: string; span: Span };

/**
 * What to set `period` beside: the period before and the same days last year,
 * or last year alone when the two are the same days (a year to date). Empty
 * for "All time", which has nothing before it.
 */
export function comparisonsFor(period: Pick<Period, "from" | "to" | "presetId">): Comparison[] {
  if (period.from.getTime() <= FAR_PAST.getTime()) return [];
  const p = { from: period.from, to: period.to };
  const previous = spanBefore(p, period.presetId);
  const lastYear = shiftSpan(p, -12);
  const out: Comparison[] = [];
  if (!sameSpan(previous, lastYear)) out.push({ id: "previous", label: "Previous period", span: previous });
  out.push({ id: "last-year", label: "Last year", span: lastYear });
  return out;
}

/**
 * The preset a link or a download says its dates came from. Dates alone can't
 * say: on October 5 "this month" and "quarter to date" are the same five
 * days, and each has a different period before it.
 */
export function comparedAs(period: Period, said: string | undefined): Period {
  return said && (PRESET_IDS as readonly string[]).includes(said) ? { ...period, presetId: said as PresetId } : period;
}

/** Change as a fraction of what it was; null where a percentage says nothing: from zero, or from a loss. */
export function changeRatio(now: number, was: number): number | null {
  return was > 0 ? (now - was) / was : null;
}

export type ComparedRow = { id: string; code: string; name: string; amountCents: number; was: number[] };
export type ComparedProfitAndLoss = {
  comparisons: Comparison[];
  income: ComparedRow[];
  expense: ComparedRow[];
  totalIncome: { amountCents: number; was: number[] };
  totalExpense: { amountCents: number; was: number[] };
  netIncome: { amountCents: number; was: number[] };
};

/** The P&L for `period` with each comparison's figures beside it, in one query. An account with a figure in any of them is a row. */
export async function profitAndLossCompared(
  db: TenantDb,
  period: Pick<Period, "from" | "to" | "presetId">,
  basis?: Basis
): Promise<ComparedProfitAndLoss> {
  const comparisons = comparisonsFor(period);
  const windows = [{ key: "now", from: period.from, to: period.to }, ...comparisons.map((c) => ({ key: c.id, ...c.span }))];
  const balances = await windowedBalances(db, windows, basis);
  const was = comparisons.map((c) => new Map(balances[c.id].map((b) => [b.id, b.signedCents])));
  const rowsOf = (type: "INCOME" | "EXPENSE"): ComparedRow[] =>
    balances.now
      .filter((b) => b.type === type)
      .map((b) => ({ id: b.id, code: b.code, name: b.name, amountCents: b.signedCents, was: was.map((w) => w.get(b.id) ?? 0) }))
      .filter((r) => r.amountCents !== 0 || r.was.some((c) => c !== 0));
  const total = (rows: ComparedRow[]) => ({
    amountCents: rows.reduce((s, r) => s + r.amountCents, 0),
    was: comparisons.map((_, i) => rows.reduce((s, r) => s + r.was[i], 0)),
  });
  const income = rowsOf("INCOME");
  const expense = rowsOf("EXPENSE");
  const totalIncome = total(income);
  const totalExpense = total(expense);
  return {
    comparisons,
    income,
    expense,
    totalIncome,
    totalExpense,
    netIncome: {
      amountCents: totalIncome.amountCents - totalExpense.amountCents,
      was: totalIncome.was.map((v, i) => v - totalExpense.was[i]),
    },
  };
}
