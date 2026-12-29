// When something recurring falls due: plain date arithmetic with no database,
// so the form shows the same days the server books (lib/recurring.ts). Every
// day here is a ledger day, UTC midnight (lib/period.ts).

import { DAY_MS } from "@/lib/period";

export const FREQUENCIES = {
  WEEKLY: "Every week",
  BIWEEKLY: "Every two weeks",
  MONTHLY: "Every month",
  QUARTERLY: "Every three months",
  YEARLY: "Every year",
} as const;
export type Frequency = keyof typeof FREQUENCIES;

export type Schedule = {
  frequency: Frequency;
  firstOn: Date;
  lastOn: Date | null;
  /** Always the month's last day, when the first day is one. */
  monthEnd: boolean;
};

/** How far a schedule has got: lib/recurring.ts moves it, the schema explains it. */
export type Progress = { handledThrough: Date | null; waiting: Date[] };

const STEP: Record<Frequency, { days: number } | { months: number }> = {
  WEEKLY: { days: 7 },
  BIWEEKLY: { days: 14 },
  MONTHLY: { months: 1 },
  QUARTERLY: { months: 3 },
  YEARLY: { months: 12 },
};

const lastDayOf = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
const isLastDay = (d: Date) => d.getUTCDate() === lastDayOf(d.getUTCFullYear(), d.getUTCMonth());

/** Whether "the last day of the month" is a choice to offer: the 31st is it anyway. */
export function canBeMonthEnd(s: Pick<Schedule, "frequency" | "firstOn">): boolean {
  return "months" in STEP[s.frequency] && isLastDay(s.firstOn) && s.firstOn.getUTCDate() < 31;
}

/**
 * The nth time it falls due, from 0. Counted from the first day each time and
 * never from the one before: the 31st is Feb 28 and then Mar 31 again, where
 * a month added to Feb 28 would stay on the 28th for good.
 */
export function occurrence(s: Schedule, n: number): Date {
  const step = STEP[s.frequency];
  if ("days" in step) return new Date(s.firstOn.getTime() + n * step.days * DAY_MS);
  const month = s.firstOn.getUTCMonth() + n * step.months;
  const last = lastDayOf(s.firstOn.getUTCFullYear(), month);
  const day = s.monthEnd && canBeMonthEnd(s) ? last : Math.min(s.firstOn.getUTCDate(), last);
  return new Date(Date.UTC(s.firstOn.getUTCFullYear(), month, day));
}

/** The first day due after `after`, or null once it has ended. */
export function nextAfter(s: Schedule, after: Date | null): Date | null {
  let n = 0;
  let d = occurrence(s, n);
  while (after && d <= after) d = occurrence(s, ++n);
  return s.lastOn && d > s.lastOn ? null : d;
}

/**
 * How far a changed schedule has got. Rent booked on Dec 1 and then moved to
 * the 5th, or to the month's last day, is booked for December already: the new
 * day in that month isn't a second one. Only while it is as often as before.
 *
 * Every three months or every year, a calendar month is not the measure: one
 * booked on Jan 1 and moved to Feb 1 would be due again a month later. There
 * the new day is no second one while it comes sooner than the next was due
 * before the change: a quarter, or a year, on from the one booked.
 */
export function carriedOver(before: Pick<Schedule, "frequency"> & Progress, s: Schedule): Date | null {
  const done = before.handledThrough;
  const step = STEP[s.frequency];
  if (!done || before.frequency !== s.frequency || !("months" in step)) return done;
  const next = nextAfter({ ...s, lastOn: null }, done)!;
  if (step.months === 1) return next.getUTCFullYear() === done.getUTCFullYear() && next.getUTCMonth() === done.getUTCMonth() ? next : done;
  const dueBefore = occurrence({ frequency: s.frequency, firstOn: done, lastOn: null, monthEnd: false }, 1);
  return next < dueBefore ? next : done;
}

/** Every day that has fallen due by `today` and is neither booked nor skipped, oldest first. */
export function outstanding(s: Schedule & Progress, today: Date): Date[] {
  // One passed over before the schedule's dates were changed counts only while it is still inside them.
  const due = s.waiting.filter((d) => d >= s.firstOn && (!s.lastOn || d <= s.lastOn));
  for (let n = 0, d = occurrence(s, n); d <= today && !(s.lastOn && d > s.lastOn); d = occurrence(s, ++n)) {
    if (!s.handledThrough || d > s.handledThrough) due.push(d);
  }
  return due.sort((a, b) => a.getTime() - b.getTime());
}

/** The progress once `date` is booked or skipped: what was due before it stays waiting. */
export function handled(s: Schedule & Progress, today: Date, date: Date): Progress {
  const through = s.handledThrough && s.handledThrough > date ? s.handledThrough : date;
  return { handledThrough: through, waiting: outstanding(s, today).filter((d) => d < through && d.getTime() !== date.getTime()) };
}

/** "Every month", with the day where the months differ: "Every month, on the last day". */
export function scheduleLabel(s: Schedule): string {
  const last = "months" in STEP[s.frequency] && (s.firstOn.getUTCDate() === 31 || (s.monthEnd && canBeMonthEnd(s)));
  return last ? `${FREQUENCIES[s.frequency]}, on the month's last day` : FREQUENCIES[s.frequency];
}
