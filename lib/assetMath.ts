// An asset's depreciation in the books: straight-line, a whole month at a
// time, from its cost, what it will be worth at the end, and how long it
// lasts. Pure, and safe in a client component. Dates are ledger days, UTC
// midnight, read with the UTC getters; a month is its number, counted from
// year 0, so the arithmetic is on whole numbers.
//
// These are the books' own figures. What a tax return may deduct (MACRS,
// Section 179, bonus depreciation) is worked out on Form 4562 from the same
// cost and date, and isn't computed here.

export type DepreciationMethod = "STRAIGHT_LINE" | "NONE";

export type AssetTerms = {
  costCents: number;
  salvageCents: number;
  method: DepreciationMethod;
  lifeMonths: number | null;
  inServiceOn: Date;
  /** Taken before these books, or before the year they were closed through. */
  openingDepreciationCents: number;
  /** The first month booked here, when it isn't the one it went into service. */
  depreciateFrom: Date | null;
};

export const monthNo = (d: Date) => d.getUTCFullYear() * 12 + d.getUTCMonth();
/** The last day of a month: the day its depreciation is dated. */
export const monthEnd = (no: number) => new Date(Date.UTC(Math.floor(no / 12), (no % 12) + 1, 0));
/** "2026-03", in a depreciation entry's reference. */
export const monthTag = (no: number) => `${Math.floor(no / 12)}-${String((no % 12) + 1).padStart(2, "0")}`;

/** The last whole month by the end of `today`. */
export function lastWholeMonth(today: Date): number {
  const no = monthNo(today);
  return monthEnd(no).getTime() <= today.getTime() ? no : no - 1;
}

/** The first month booked here: the whole month it went into service, whatever the day. */
export const firstMonth = (t: AssetTerms) => monthNo(t.depreciateFrom ?? t.inServiceOn);

/** Why these can't be depreciated as given, or null. */
export function assetProblem(t: AssetTerms): string | null {
  if (!Number.isSafeInteger(t.costCents) || t.costCents <= 0) return "Type what it cost, like 12,000.";
  if (t.salvageCents < 0 || t.salvageCents > t.costCents) return "What it will be worth at the end can't be more than it cost.";
  if (t.method === "NONE") return t.openingDepreciationCents > 0 ? "Something that isn't depreciated can't have depreciation already taken." : null;
  if (!t.lifeMonths || !Number.isInteger(t.lifeMonths) || t.lifeMonths < 1 || t.lifeMonths > 1_200) return "How long it lasts is 1 month to 100 years.";
  if (t.openingDepreciationCents < 0 || t.openingDepreciationCents > t.costCents - t.salvageCents) {
    return "More depreciation can't have been taken than its cost less what it will be worth at the end.";
  }
  if (t.depreciateFrom && monthNo(t.depreciateFrom) < monthNo(t.inServiceOn)) return "Depreciation can't start before it went into service.";
  if (t.openingDepreciationCents > 0 && firstMonth(t) === monthNo(t.inServiceOn)) {
    return "With depreciation already taken, say which month to go on from.";
  }
  return null;
}

/** All that will be booked here by the end of month `no`: rounded on the running total, so it ends exactly on cost less salvage. */
export function depreciationBy(t: AssetTerms, no: number): number {
  if (t.method === "NONE" || !t.lifeMonths) return 0;
  const first = firstMonth(t);
  const months = Math.max(1, t.lifeMonths - (first - monthNo(t.inServiceOn)));
  const base = t.costCents - t.salvageCents - t.openingDepreciationCents;
  const done = Math.min(Math.max(no - first + 1, 0), months);
  return Math.round((base * done) / months);
}

/** The month its depreciation ends. */
export function finalMonth(t: AssetTerms): number | null {
  if (t.method === "NONE" || !t.lifeMonths) return null;
  return Math.max(firstMonth(t), monthNo(t.inServiceOn) + t.lifeMonths - 1);
}

/**
 * What each open month's entry should be, through month `through`, given what
 * the closed ones already hold. Usually a month's share each. A month that was
 * closed without its entry, or whose asset was corrected since, is caught up
 * in the first open month: a closed month is never written to, and the total
 * still comes out right. That catch-up can be a credit.
 */
export function depreciationPlan(
  t: AssetTerms,
  opts: { through: number; closedCents: number; isClosed: (no: number) => boolean }
): Map<number, number> {
  const plan = new Map<number, number>();
  if (t.method === "NONE" && opts.closedCents === 0) return plan;
  let before = opts.closedCents;
  for (let no = firstMonth(t); no <= opts.through; no++) {
    if (opts.isClosed(no)) continue;
    const by = depreciationBy(t, no);
    if (by !== before) plan.set(no, by - before);
    before = by;
  }
  return plan;
}

export type AssetYear = { year: number; depreciationCents: number; accumulatedCents: number; bookValueCents: number };

/** Depreciation by calendar year, as planned: to its end, or through month `until` for one that is gone. */
export function depreciationByYear(t: AssetTerms, until: number | null = null): AssetYear[] {
  const last = finalMonth(t);
  if (last === null) return [];
  const end = until === null ? last : Math.min(last, until);
  const rows: AssetYear[] = [];
  for (let year = Math.floor(firstMonth(t) / 12); year <= Math.floor(end / 12); year++) {
    const by = depreciationBy(t, Math.min(year * 12 + 11, end));
    const before = depreciationBy(t, year * 12 - 1);
    const accumulated = t.openingDepreciationCents + by;
    rows.push({ year, depreciationCents: by - before, accumulatedCents: accumulated, bookValueCents: t.costCents - accumulated });
  }
  return rows;
}

/**
 * What a disposal books. The asset's cost and its depreciation both come off;
 * what it sold for stays on the asset's account, where the deposit from the
 * bank is filed and clears it; the difference is the gain, or a loss when
 * negative.
 */
export function disposalAmounts(a: { costCents: number; accumulatedCents: number; proceedsCents: number }) {
  return {
    offAssetCents: a.costCents - a.proceedsCents,
    offAccumulatedCents: a.accumulatedCents,
    gainCents: a.proceedsCents - (a.costCents - a.accumulatedCents),
  };
}
