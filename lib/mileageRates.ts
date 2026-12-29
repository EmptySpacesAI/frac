// The IRS's standard mileage rates for business driving. Pure, and safe in a
// client component. From irs.gov/tax-professionals/standard-mileage-rates
// (read 2026-12-20) and the news releases it lists, named beside each. The IRS
// sets a year's rate in the December before it, and has changed one midway
// through a year, as it did in July 2026.
//
// A new rate is a new line here: until it is added, trips from that day are
// kept without an amount, and nothing is booked for them.

type MileageRate = {
  from: Date;
  /** The last day it is for. */
  to: Date;
  /** Tenths of a cent a mile: 725 is 72.5¢. */
  tenthCents: number;
  source: string;
};

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

const MILEAGE_RATES: MileageRate[] = [
  { from: day("2024-01-01"), to: day("2024-12-31"), tenthCents: 670, source: "IR-2023-239" },
  { from: day("2025-01-01"), to: day("2025-12-31"), tenthCents: 700, source: "IR-2024-312" },
  { from: day("2026-01-01"), to: day("2026-06-30"), tenthCents: 725, source: "IR-2025-128" },
  { from: day("2026-07-01"), to: day("2026-12-31"), tenthCents: 760, source: "IR-2026-29" },
];

/** The first day there is a rate for. */
export const FIRST_RATE_DAY = MILEAGE_RATES[0].from;

/** The rate on a ledger day, or null when none is published here for it. */
export function rateOn(date: Date): MileageRate | null {
  const t = date.getTime();
  return MILEAGE_RATES.find((r) => t >= r.from.getTime() && t <= r.to.getTime()) ?? null;
}

export const ratesIn = (year: number) => MILEAGE_RATES.filter((r) => r.from.getUTCFullYear() === year);

/** "72.5¢" */
export const formatMileageRate = (tenthCents: number) => `${tenthCents / 10}¢`;

/** What a trip comes to, in cents, or null without a rate. Each is rounded by itself, so a list of trips adds up to its total. */
export function tripCents(trip: { date: Date; milesTenths: number }): number | null {
  const rate = rateOn(trip.date);
  return rate && Math.round((trip.milesTenths * rate.tenthCents) / 100);
}

/**
 * "1,234.5" miles as tenths, or null: a number over 0 with at most one decimal.
 * A comma is read only where it groups thousands, as parseMoneyInput has it:
 * "12,4" is somebody's decimal comma, and taking the comma out would make it
 * 124 miles.
 */
export function parseMiles(raw: string): number | null {
  const typed = raw.trim();
  if (typed.includes(",") && !/^\d,\d{3}(\.\d?)?$/.test(typed)) return null;
  const s = typed.replace(/,/g, "");
  if (!/^\d{1,4}(\.\d?)?$|^\.\d$/.test(s)) return null;
  const tenths = Math.round(Number(s) * 10);
  return tenths > 0 ? tenths : null;
}

export const formatMiles = (tenths: number) => (tenths / 10).toLocaleString("en-US", { maximumFractionDigits: 1 });
