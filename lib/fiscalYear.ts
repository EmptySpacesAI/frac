// The company's fiscal year: twelve months starting on the first of a month an
// owner chose (Settings), January unless they did. A year is named for the
// calendar year it ends in, as the IRS and every accountant name it: a year
// from July 2025 through June 2026 is fiscal 2026.
//
// Pure, and safe in a client component. Dates are read with the local getters,
// like the rest of the reports (the server's zone is UTC).

/** 1 (January) to 12. Anything else reads as January. */
export function fiscalMonth(startMonth: number | null | undefined): number {
  return Number.isInteger(startMonth) && startMonth! >= 1 && startMonth! <= 12 ? startMonth! : 1;
}

/** The first day of the fiscal year `d` falls in. */
export function fiscalYearStart(d: Date, startMonth = 1): Date {
  const m = fiscalMonth(startMonth) - 1;
  return new Date(d.getMonth() >= m ? d.getFullYear() : d.getFullYear() - 1, m, 1);
}

/** The name of the fiscal year `d` falls in: the calendar year of its last day. */
export function fiscalYearOf(d: Date, startMonth = 1): number {
  return fiscalYearLastDay(d, startMonth).getFullYear();
}

/** The last day (at midnight) of the fiscal year `d` falls in. */
export function fiscalYearLastDay(d: Date, startMonth = 1): Date {
  const start = fiscalYearStart(d, startMonth);
  return new Date(start.getFullYear() + 1, start.getMonth(), 0);
}

/** The first and last day (both at midnight) of the fiscal year named `year`. */
export function fiscalYearDays(year: number, startMonth = 1): { first: Date; last: Date } {
  const m = fiscalMonth(startMonth) - 1;
  // A January year starts in the year it is named for; any other, the year before.
  const first = new Date(m === 0 ? year : year - 1, m, 1);
  return { first, last: new Date(first.getFullYear() + 1, m, 0) };
}

/** The first day of the fiscal quarter `d` falls in. */
export function fiscalQuarterStart(d: Date, startMonth = 1): Date {
  const start = fiscalYearStart(d, startMonth);
  const monthsIn = (d.getFullYear() - start.getFullYear()) * 12 + d.getMonth() - start.getMonth();
  return new Date(start.getFullYear(), start.getMonth() + Math.floor(monthsIn / 3) * 3, 1);
}

/**
 * The calendar year whose 1099s a fiscal year's close prepares: the forms go
 * by calendar year whatever the fiscal year, so it is the last calendar year
 * to end inside it — the year it starts in, or itself when it is one.
 */
export function form1099Year(year: number, startMonth = 1): number {
  return fiscalYearDays(year, startMonth).first.getFullYear();
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export const FISCAL_MONTHS = MONTHS.map((name, i) => ({ value: i + 1, name }));

/** "2026" for a calendar year; "FY 2026" for any other, which runs into 2026 from the year before. */
export function fiscalYearLabel(year: number, startMonth = 1): string {
  return fiscalMonth(startMonth) === 1 ? String(year) : `FY ${year}`;
}

/**
 * The first fiscal year the books cover: the first entry's, never before 2000
 * (where "All time" begins) nor after the current one; last year's for a
 * company with nothing booked yet. One rule for every year picker.
 */
export function firstFiscalYear(firstEntry: Date | null, current: number, startMonth = 1): number {
  return Math.min(Math.max(firstEntry ? fiscalYearOf(firstEntry, startMonth) : current - 1, 2000), current);
}

/**
 * The fiscal years a report can be opened for, newest first and six at most,
 * and the one to show: the year in the address when the books cover it, else
 * the last full year — or this one, for a company that began in it (A6-27).
 */
export function fiscalYearChoice(
  asked: string | undefined,
  now: Date,
  firstEntry: Date | null,
  startMonth = 1
): { year: number; years: number[]; current: number } {
  const current = fiscalYearOf(now, startMonth);
  const firstYear = firstFiscalYear(firstEntry, current, startMonth);
  // "2025.5" from the address bar was a year of its own, with dates no calendar has.
  const n = Number(asked);
  return {
    year: Number.isInteger(n) && n >= firstYear && n <= current ? n : Math.max(current - 1, firstYear),
    years: Array.from({ length: current - firstYear + 1 }, (_, i) => current - i).slice(0, 6),
    current,
  };
}
