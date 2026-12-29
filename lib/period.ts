import { fiscalQuarterStart, fiscalYearLastDay, fiscalYearStart } from "@/lib/fiscalYear";
export type Period = { from: Date; to: Date; presetId: PresetId | null; label: string };

export const PRESET_IDS = ["month", "lastMonth", "qtd", "ytd", "all", "custom"] as const;
export type PresetId = (typeof PRESET_IDS)[number];
export type AsOfPresetId = "today" | "monthEnd" | "yearEnd" | null;

function isPresetId(s: string | undefined): s is PresetId {
  return (PRESET_IDS as readonly string[]).includes(s ?? "");
}

export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}
export function endOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}
export function startOfMonth(d: Date, monthOffset = 0): Date {
  return new Date(d.getFullYear(), d.getMonth() + monthOffset, 1);
}
/** "YYYY-MM" — matches `to_char(date, 'YYYY-MM')` in lib/timeseries.ts. */
export function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** One day in milliseconds. Ledger dates are UTC midnights, so whole days apart are whole multiples of it. */
export const DAY_MS = 86_400_000;

/** `date` moved by `n` whole days (back, when negative). */
export function addDays(date: Date, n: number): Date {
  return new Date(date.getTime() + n * DAY_MS);
}

/** Where "All time" begins; nothing can be dated before it (lib/manual.ts). */
export const FAR_PAST = new Date(2000, 0, 1);

// The company's own day (sweep S36). Ledger dates are calendar days stored at
// UTC midnight; a bank that reports an instant (Meow, Wise, a pending Brex
// charge) is turned into the day it was *there*, not in Greenwich — or a
// payment at 7 pm in New York on Dec 31 lands in next year's books. US banks
// date statements on Eastern business days, hence the default; an owner can
// change it in Settings (WorkspaceSettings.timeZone).
export const DEFAULT_TIME_ZONE = "America/New_York";

/** The zones Settings offers: the US ones, UTC, and a few where founders often sit. */
export const TIME_ZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
  "UTC",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Kolkata",
  "Asia/Karachi",
  "Asia/Singapore",
  "Australia/Sydney",
] as const;

export function isTimeZone(s: unknown): s is string {
  if (typeof s !== "string" || !s) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: s });
    return true;
  } catch {
    return false;
  }
}

const zonedParts = new Map<string, Intl.DateTimeFormat>();
function partsIn(instant: Date, timeZone: string): Record<string, number> {
  let fmt = zonedParts.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    });
    zonedParts.set(timeZone, fmt);
  }
  const out: Record<string, number> = {};
  for (const p of fmt.formatToParts(instant)) if (p.type !== "literal") out[p.type] = Number(p.value);
  return out;
}

/**
 * The calendar day `instant` falls on in `timeZone`, as UTC midnight — how
 * every ledger date is stored. A bare "YYYY-MM-DD" is already a day and is
 * taken as is. Throws on an unreadable date.
 */
export function bankDay(instant: Date | string, timeZone: string): Date {
  if (typeof instant === "string" && /^\d{4}-\d{2}-\d{2}$/.test(instant)) return new Date(`${instant}T00:00:00.000Z`);
  const d = typeof instant === "string" ? new Date(instant) : instant;
  if (Number.isNaN(d.getTime())) throw new Error(`Unreadable date: ${String(instant)}`);
  const p = partsIn(d, timeZone);
  return new Date(Date.UTC(p.year, p.month - 1, p.day));
}

/**
 * "Now" as the company's wall clock, in a Date whose UTC fields read that
 * clock — what the date math here (all UTC-pinned) needs to put "today" and
 * "this month" where the company is (A6-19).
 */
export function zonedNow(timeZone: string, now = new Date()): Date {
  const p = partsIn(now, timeZone);
  return new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, now.getUTCMilliseconds()));
}

// Every formatter is pinned to UTC. Dates are stored at UTC midnight — a
// calendar day: typed by hand, given by Brex, or a bank's timestamp turned into
// the company's day (bankDay above; rows synced before S36 kept the instant) —
// the server runs in UTC (ENV TZ in
// the Dockerfile, process.env.TZ in next.config.ts), and the same strings render in client components — so a
// browser west of Greenwich must not turn "Mar 1" into "Feb 28", nor throw a
// hydration error doing it (H11). The formatters are built once (M40).
const TZ = "UTC";
const DATE_FMT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: TZ });
const MONTH_YEAR_FMT = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: TZ });
const MONTH_LONG_FMT = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: TZ });
const DATE_TIME_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: TZ, timeZoneName: "short",
});

export function formatDate(d: Date): string {
  return DATE_FMT.format(d);
}
/** "Apr 2026" */
export function formatMonthYear(d: Date): string {
  return MONTH_YEAR_FMT.format(d);
}
/** "April 2026" */
export function formatMonthLong(d: Date): string {
  return MONTH_LONG_FMT.format(d);
}
const MONTH_SHORT_FMT = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: TZ });

/** "Sep" — a chart's axis. */
export function formatMonthShort(d: Date): string {
  return MONTH_SHORT_FMT.format(d);
}
const DAY_OF_MONTH_FMT = new Intl.DateTimeFormat("en-US", { day: "numeric", timeZone: TZ });
/** "Sep 1–15": the 1st of `end`'s month through `end`. "Sep 1" when `end` is the 1st. */
export function formatMonthThrough(end: Date): string {
  const day = DAY_OF_MONTH_FMT.format(end);
  return `${MONTH_SHORT_FMT.format(end)} 1${day === "1" ? "" : `–${day}`}`;
}
/** "Apr 3, 2026, 9:14 AM UTC" — for timestamps such as "last sync". */
export function formatDateTime(d: Date): string {
  return DATE_TIME_FMT.format(d);
}
/** "just now", "12 min ago", "5 h ago", "3 days ago", then the date — for "synced …". */
export function formatAgo(d: Date, now = new Date()): string {
  const min = Math.floor((now.getTime() - d.getTime()) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.floor(h / 24);
  if (days < 7) return `${days} ${days === 1 ? "day" : "days"} ago`;
  return formatDate(d);
}

function presetRange(id: PresetId, now = new Date(), fiscalStart = 1): { from: Date; to: Date } {
  const today = endOfDay(now);
  switch (id) {
    case "month": {
      const from = new Date(now.getFullYear(), now.getMonth(), 1);
      return { from: startOfDay(from), to: today };
    }
    case "lastMonth": {
      const from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const to = new Date(now.getFullYear(), now.getMonth(), 0);
      return { from: startOfDay(from), to: endOfDay(to) };
    }
    case "qtd": {
      return { from: startOfDay(fiscalQuarterStart(now, fiscalStart)), to: today };
    }
    case "ytd": {
      return { from: startOfDay(fiscalYearStart(now, fiscalStart)), to: today };
    }
    case "all":
      // Through tomorrow: a founder east of Greenwich enters today's date
      // before UTC reaches it, and "All time" must still list it (A5-9). Hand
      // entries can't be dated later than that (lib/manual.ts).
      return { from: FAR_PAST, to: endOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)) };
    case "custom":
      return { from: startOfDay(now), to: today };
  }
}

/**
 * The period a report page shows, from its query string. Anything that isn't
 * a real "YYYY-MM-DD" pair or a known preset falls back to the default preset
 * rather than reaching `new Date("garbage")` and a RangeError in the
 * formatter (M3). Dates parse through parseInputDate, never the Date
 * constructor, so they mean the same day whatever the server's zone (M4).
 */
export function resolvePeriod(
  from?: string,
  to?: string,
  presetParam?: string,
  fallback: PresetId = "ytd",
  /** The company's wall clock (lib/companyClock.ts → companyNow), for the presets (R-M17). */
  now = new Date(),
  /** The month its fiscal year starts in (lib/settings.ts → fiscalStartMonth), for QTD and YTD. */
  fiscalStart = 1
): Period {

  const f = parseInputDate(from);
  const t0 = parseInputDate(to);
  if (f && t0 && f.getTime() <= t0.getTime()) {
    const t = endOfDay(t0);
    const id = matchPreset(f, t, now, fiscalStart);
    return { from: startOfDay(f), to: t, presetId: id ?? "custom", label: formatRange(f, t) };
  }

  const id: PresetId = isPresetId(presetParam) && presetParam !== "custom" ? presetParam : fallback;
  const r = presetRange(id, now, fiscalStart);
  return { from: r.from, to: r.to, presetId: id, label: formatRange(r.from, r.to) };
}

function matchPreset(from: Date, to: Date, now: Date, fiscalStart: number): PresetId | null {
  for (const id of ["month", "lastMonth", "qtd", "ytd", "all"] as PresetId[]) {
    const r = presetRange(id, now, fiscalStart);
    if (sameDay(r.from, from) && sameDay(r.to, to)) return id;
  }
  return null;
}

function sameDay(a: Date, b: Date) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function formatRange(from: Date, to: Date): string {
  if (from.getFullYear() < 2001) return `Through ${formatDate(to)}`;
  return `${formatDate(from)} – ${formatDate(to)}`;
}

/**
 * "YYYY-MM-DD" (local) → Date at local midnight, or undefined if unparseable
 * or impossible (2026-02-31 is refused rather than rolled into March).
 */
export function parseInputDate(value: string | undefined): Date | undefined {
  const m = value?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return undefined;
  return date;
}

/**
 * "YYYY-MM-DD" → the ledger's own Date for that day, UTC midnight, whatever
 * the zone: for a client component that works out dates with the UTC getters
 * (lib/loanMath.ts). On the server, which runs in UTC, it is parseInputDate.
 */
export function ledgerDay(value: string): Date | undefined {
  const local = parseInputDate(value);
  return local && new Date(Date.UTC(local.getFullYear(), local.getMonth(), local.getDate()));
}

/**
 * "YYYY-MM-DD" → "Mar 1, 2026", with no Date in between that a browser's
 * zone could shift: the picker's value is a calendar day, and formatDate is
 * pinned to UTC while parseInputDate builds a local midnight.
 */
export function formatInputDate(value: string): string | null {
  const day = ledgerDay(value);
  return day ? formatDate(day) : null;
}

/**
 * A stored or server-made date as "YYYY-MM-DD", pinned to UTC like every
 * formatter here: a server Date is UTC midnight or end of day, and read with
 * a browser's local getters east of Greenwich, Dec 31 23:59:59Z was Jan 1 —
 * the year-end close defaulted to the next fiscal year (sweep S15).
 */
export function toInputDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * A day the person picked or lives in, as "YYYY-MM-DD", in the browser's own
 * zone: what a react-day-picker selection (local midnight) or "today" means
 * to them. Never for a Date the server made — that is toInputDate.
 */
export function calendarDay(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** The search params that select `period` again: its preset, or its dates when custom. */
export function periodParams(period: Period): URLSearchParams {
  const p = new URLSearchParams();
  if (period.presetId && period.presetId !== "custom") p.set("period", period.presetId);
  else {
    p.set("from", toInputDate(period.from));
    p.set("to", toInputDate(period.to));
  }
  return p;
}

type AsOf = { date: Date; preset: AsOfPresetId; label: string };

export function asOfPresetDate(id: Exclude<AsOfPresetId, null>, now = new Date(), fiscalStart = 1): Date {
  if (id === "today") return endOfDay(now);
  if (id === "monthEnd") return endOfDay(new Date(now.getFullYear(), now.getMonth() + 1, 0));
  return endOfDay(fiscalYearLastDay(now, fiscalStart));
}

/** `now`: the company's wall clock (lib/companyClock.ts → companyNow), for "today" (R-M17). */
export function resolveAsOf(s?: string, now = new Date(), fiscalStart = 1): AsOf {
  const date = endOfDay(parseInputDate(s) ?? now);
  let preset: AsOfPresetId = null;
  for (const id of ["today", "monthEnd", "yearEnd"] as const) {
    if (date.toDateString() === asOfPresetDate(id, now, fiscalStart).toDateString()) {
      preset = id;
      break;
    }
  }
  return { date, preset, label: `As of ${formatDate(date)}` };
}
