// The home office deduction for one year, both ways the IRS allows. Pure, and
// safe in a client component. From Publication 587 (2025) and the IRS's page on
// the simplified option (updated 2026-12-09), read 2026-12-20.
//
// Depreciation of the home itself isn't here: it needs the home's basis and the
// year it was first used, and changes the tax when the home is sold.

/** Simplified: dollars a square foot, in cents, and the most square feet. */
export const SIMPLIFIED_CENTS_PER_SQFT = 500;
export const SIMPLIFIED_MAX_SQFT = 300;

export type HomeOfficeMethod = "SIMPLIFIED" | "ACTUAL";

/** What the home cost for the time the office was in use. The home's own costs count by floor area; `direct` is the office's alone, and counts whole. */
export const COSTS = {
  rent: "Rent",
  mortgageInterest: "Mortgage interest",
  propertyTax: "Property tax",
  insurance: "Insurance",
  utilities: "Utilities",
  repairs: "Repairs to the whole home",
  other: "Other, for the whole home",
  direct: "Only for the office",
} as const;
export type CostKey = keyof typeof COSTS;
export type Costs = Record<CostKey, number>;
export const NO_COSTS = Object.fromEntries(Object.keys(COSTS).map((k) => [k, 0])) as Costs;

export type HomeOfficeTerms = {
  year: number;
  method: HomeOfficeMethod;
  officeSqft: number;
  homeSqft: number | null;
  /** The first and last day it was the office, when that wasn't the whole year. */
  startedOn: Date | null;
  endedOn: Date | null;
  costs: Costs;
  /** On the owner's own return: mortgage interest and property tax are deducted there either way. */
  itemizes: boolean;
  /** From an earlier year, when the costs came to more than the limit. */
  carriedInCents: number;
};

/** Why these can't be worked out as given, or null. */
export function homeOfficeProblem(t: HomeOfficeTerms): string | null {
  if (!Number.isInteger(t.officeSqft) || t.officeSqft < 1) return "Type the office's floor area in whole square feet.";
  if (t.method === "ACTUAL") {
    if (!t.homeSqft || !Number.isInteger(t.homeSqft)) return "Type the home's floor area in whole square feet.";
    if (t.officeSqft > t.homeSqft) return "The office can't be larger than the home.";
  }
  for (const d of [t.startedOn, t.endedOn]) {
    if (d && d.getUTCFullYear() !== t.year) return `The days have to be in ${t.year}. Leave them empty for the whole year.`;
  }
  if (t.startedOn && t.endedOn && t.endedOn < t.startedOn) return "The last day can't be before the first.";
  if (t.carriedInCents < 0 || Object.values(t.costs).some((c) => !Number.isSafeInteger(c) || c < 0)) return "A cost can't be negative.";
  return null;
}

const DAY_MS = 86_400_000;

/** The months that count for the simplified method: those with 15 days' use or more. */
export function monthsCounted(t: Pick<HomeOfficeTerms, "year" | "startedOn" | "endedOn">): number {
  const start = t.startedOn?.getTime() ?? Date.UTC(t.year, 0, 1);
  const end = t.endedOn?.getTime() ?? Date.UTC(t.year, 11, 31);
  let n = 0;
  for (let m = 0; m < 12; m++) {
    const days = (Math.min(end, Date.UTC(t.year, m + 1, 0)) - Math.max(start, Date.UTC(t.year, m, 1))) / DAY_MS + 1;
    if (days >= 15) n++;
  }
  return n;
}

export type HomeOfficeFigure = {
  /** Simplified: the months that count. Actual: null. */
  months: number | null;
  /** Actual: the office's share of the home, 0 to 1. Simplified: null. */
  share: number | null;
  /** What it comes to before the limit. */
  beforeLimitCents: number;
  /** Null when the income it is limited to isn't known. */
  limitCents: number | null;
  deductionCents: number;
  /** Actual: what the limit kept back, for the next year the actual method is used. */
  carriedOutCents: number;
};

/**
 * The year's deduction. `incomeCents` is what the business made from the use
 * of the home, less its other expenses: the deduction can't be more. Under
 * actual costs the rest is carried to a later year; under the simplified
 * method it is lost, and an earlier year's carryover waits.
 */
export function homeOfficeFigure(t: HomeOfficeTerms, incomeCents: number | null): HomeOfficeFigure {
  const limitCents = incomeCents === null ? null : Math.max(0, incomeCents);
  if (t.method === "SIMPLIFIED") {
    const months = monthsCounted(t);
    const beforeLimitCents = Math.round((Math.min(t.officeSqft, SIMPLIFIED_MAX_SQFT) * months * SIMPLIFIED_CENTS_PER_SQFT) / 12);
    return { months, share: null, beforeLimitCents, limitCents, deductionCents: Math.min(beforeLimitCents, limitCents ?? Infinity), carriedOutCents: 0 };
  }
  const share = t.officeSqft / t.homeSqft!;
  const { mortgageInterest, propertyTax, direct, ...home } = t.costs;
  const ofHome = (cents: number) => Math.round((cents * t.officeSqft) / t.homeSqft!);
  // What an itemized return deducts in any case is taken first, outside the
  // limit, and leaves that much less room for the rest.
  const anyway = ofHome(mortgageInterest + propertyTax);
  const first = t.itemizes ? anyway : 0;
  const limited = ofHome(Object.values(home).reduce((s, c) => s + c, 0)) + direct + t.carriedInCents + (anyway - first);
  const allowed = limitCents === null ? limited : Math.min(limited, Math.max(0, limitCents - first));
  return { months: null, share, beforeLimitCents: first + limited, limitCents, deductionCents: first + allowed, carriedOutCents: limited - allowed };
}
