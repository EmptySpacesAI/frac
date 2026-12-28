import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { companyToday } from "@/lib/companyClock";
import { ENTITY_TYPES, isEntityType } from "@/lib/companyProfile";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import {
  COSTS,
  homeOfficeFigure,
  homeOfficeProblem,
  NO_COSTS,
  type CostKey,
  type Costs,
  type HomeOfficeFigure,
  type HomeOfficeMethod,
  type HomeOfficeTerms,
} from "@/lib/homeOfficeMath";
import { likeText } from "@/lib/likeText";
import { oneAtATime } from "@/lib/lock";
import { mileageNotBooked } from "@/lib/mileage";
import { DISPOSAL_PREFIX } from "@/lib/ownEntries";
import { endOfDay, startOfDay } from "@/lib/period";
import { profitAndLoss } from "@/lib/reports";
import { fail, Refused, type Result } from "@/lib/result";
import { isTaxCategory, taxLineOn } from "@/lib/taxForms";

// The home office deduction, by calendar year: what was used, what the home
// cost, and what it comes to (lib/homeOfficeMath.ts).
// docs/loans-and-deductions.md → "Home office".
//
// Nothing here is booked. It is a line on a person's own return, worked out
// from the business's profit, not a cost of the business; homeOfficeDeduction
// gives the figure to whatever prepares that return.

const Cents = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const CostsShape = z.object(Object.fromEntries(Object.keys(COSTS).map((k) => [k, Cents.default(0)])) as Record<CostKey, z.ZodDefault<typeof Cents>>);

export const HomeOfficeInput = z.object({
  year: z.number().int().min(2013).max(2100),
  /** Whose home, in a partnership, where each partner has their own. Empty otherwise. */
  person: z.string().trim().max(80),
  method: z.enum(["SIMPLIFIED", "ACTUAL"]),
  officeSqft: z.number().int().positive().max(100_000),
  homeSqft: z.number().int().positive().max(1_000_000).nullable(),
  startedOn: z.date().nullable(),
  endedOn: z.date().nullable(),
  costs: CostsShape,
  itemizes: z.boolean(),
  carriedInCents: Cents,
  /** A partner's income from the partnership, less their own expenses for it. The books don't have it. */
  incomeCents: Cents.nullable(),
});
export type HomeOfficeInput = z.infer<typeof HomeOfficeInput>;

const SELECT = {
  id: true,
  year: true,
  basis: true,
  person: true,
  method: true,
  officeSqft: true,
  homeSqft: true,
  startedOn: true,
  endedOn: true,
  costs: true,
  itemizes: true,
  carriedInCents: true,
  incomeCents: true,
} satisfies Prisma.HomeOfficeSelect;

type HomeOfficeRow = HomeOfficeTerms & { id: string; basis: RowBasis; person: string; incomeCents: number | null };

const asRow = (r: Omit<HomeOfficeRow, "method" | "costs" | "basis"> & { method: string; basis: string; costs: unknown }): HomeOfficeRow => ({
  id: r.id,
  year: r.year,
  basis: r.basis as RowBasis,
  person: r.person,
  method: r.method as HomeOfficeMethod,
  officeSqft: r.officeSqft,
  homeSqft: r.homeSqft,
  startedOn: r.startedOn,
  endedOn: r.endedOn,
  costs: CostsShape.catch(NO_COSTS).parse(r.costs) as Costs,
  itemizes: r.itemizes,
  carriedInCents: r.carriedInCents,
  incomeCents: r.incomeCents,
});

/**
 * Whose deduction it is. SCHEDULE_C: the owner's, on their Form 1040.
 * PARTNER: each partner's, on their own. REIMBURSE: nobody's, as a corporation
 * or a nonprofit can only pay the person back. Null until the type is set.
 */
type HomeOfficeBasis = RowBasis | "REIMBURSE";
/** The two that a deduction can be worked out for. */
type RowBasis = "SCHEDULE_C" | "PARTNER";

export async function homeOfficeBasis(db: TenantDb): Promise<HomeOfficeBasis | null> {
  const entityType = (await db.workspaceSettings.findFirst({ select: { entityType: true } }))?.entityType;
  if (!isEntityType(entityType)) return null;
  const { form } = ENTITY_TYPES[entityType];
  return form === "SCHEDULE_C" ? "SCHEDULE_C" : form === "FORM_1065" ? "PARTNER" : "REIMBURSE";
}

const CANT: Record<"REIMBURSE" | "none", string> = {
  REIMBURSE: "A corporation or a nonprofit can't take this deduction. It can pay the person back for the office instead.",
  none: "Set the business type in Settings first: it decides whose deduction this is.",
};

/** Adds a year's home office, or rewrites the one named. */
export async function saveHomeOffice(db: WorkspaceDb, input: HomeOfficeInput, id?: string): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const actual = input.method === "ACTUAL";
  const terms = {
    ...input,
    homeSqft: actual ? input.homeSqft : null,
    startedOn: input.startedOn && startOfDay(input.startedOn),
    endedOn: input.endedOn && startOfDay(input.endedOn),
    costs: actual ? (input.costs as Costs) : NO_COSTS,
    itemizes: actual && input.itemizes,
    carriedInCents: actual ? input.carriedInCents : 0,
  };
  const problem = homeOfficeProblem(terms);
  if (problem) return { ok: false, error: problem };
  try {
    // One saved before the business type changed stays what it was.
    const before = id ? await db.homeOffice.findUnique({ where: { id }, select: { basis: true } }) : null;
    if (id && !before) throw new Refused("That home office is no longer here.");
    const basis = before ? (before.basis as RowBasis) : await homeOfficeBasis(db);
    if (basis === null || basis === "REIMBURSE") throw new Refused(CANT[basis ?? "none"]);
    if (basis === "PARTNER" && !terms.person) throw new Refused("Say which partner's home it is: each takes their own deduction.");
    const data = { ...terms, basis, person: basis === "PARTNER" ? terms.person : "", incomeCents: basis === "PARTNER" ? terms.incomeCents : null };
    if (data.year > (await companyToday(db)).getUTCFullYear()) throw new Refused(`${data.year} hasn't come yet.`);
    return await db.$tx(async (tx) => {
      await oneAtATime(tx);
      const same = await tx.homeOffice.findFirst({ where: { year: data.year, person: { equals: likeText(data.person), mode: "insensitive" }, ...(id ? { NOT: { id } } : {}) }, select: { id: true } });
      if (same) throw new Refused(`${data.person ? `${data.person}'s home office` : "The home office"} for ${data.year} is here already. Edit that one.`);
      if (id && (await tx.homeOffice.updateMany({ where: { id }, data: { ...data } })).count === 0) throw new Refused("That home office is no longer here.");
      return { ok: true as const, id: id ?? (await tx.homeOffice.create({ data, select: { id: true } })).id };
    });
  } catch (e) {
    return fail(e);
  }
}

export async function removeHomeOffice(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    const r = await db.homeOffice.deleteMany({ where: { id } });
    return r.count > 0 ? { ok: true } : { ok: false, error: "That home office is no longer here." };
  } catch (e) {
    return fail(e);
  }
}

export type HomeOfficeYear = {
  year: number;
  /** Whose deduction it is that year: as its rows were saved, or for this kind of business. */
  basis: HomeOfficeBasis | null;
  /** The business's profit for the calendar year, before this, which the owner's deduction is limited to. Null but on Schedule C. */
  profitCents: number | null;
  /** Of that, costs in the books that Schedule C doesn't deduct: half of meals, gifts to charity, and what is marked not deductible. */
  addedBackCents: number;
  /** Gains on equipment sold, left out of it: they go on Form 4797, not Schedule C. */
  assetGainsCents: number;
  offices: Array<{ office: HomeOfficeRow; figure: HomeOfficeFigure }>;
  /** All of them together. */
  deductionCents: number;
};

/**
 * A calendar year's home office deduction, for the page and for a tax report:
 * Schedule C's line for business use of the home, or each partner's own. It
 * isn't in the books, so a report adds it to what they say. `profitCents` is
 * the books' profit as Schedule C would have it; a report that has worked out
 * the line the IRS limits this to can pass its own. A caller that has read
 * homeOfficeBasis, or the year's mileage still to be booked, passes those too,
 * and they aren't read again.
 */
export async function homeOfficeDeduction(
  db: TenantDb,
  year: number,
  opts: { profitCents?: number; basis?: HomeOfficeBasis | null; mileageNotBookedCents?: number } = {}
): Promise<HomeOfficeYear> {
  const now = opts.basis !== undefined ? opts.basis : await homeOfficeBasis(db);
  const all = (await db.homeOffice.findMany({ where: { year }, select: SELECT, orderBy: { person: "asc" } })).map(asRow);
  const basis = all.length === 0 || all.some((o) => o.basis === now) ? now : all[0].basis;
  const rows = all.filter((o) => o.basis === basis);
  const worked = basis === "SCHEDULE_C" && opts.profitCents === undefined ? await scheduleCProfit(db, year, opts.mileageNotBookedCents) : { profitCents: null, addedBackCents: 0, assetGainsCents: 0 };
  const profitCents = basis === "SCHEDULE_C" ? opts.profitCents ?? worked.profitCents : null;
  const offices = rows.map((office) => ({ office, figure: homeOfficeFigure(office, basis === "PARTNER" ? office.incomeCents : profitCents) }));
  return { year, basis, profitCents, addedBackCents: worked.addedBackCents, assetGainsCents: worked.assetGainsCents, offices, deductionCents: offices.reduce((s, o) => s + o.figure.deductionCents, 0) };
}

/**
 * The books' profit, less mileage nobody has booked and gains on equipment
 * sold, with what Schedule C doesn't deduct put back. A loss on equipment
 * stays in: Form 8829 takes it off the limit too.
 */
async function scheduleCProfit(db: TenantDb, year: number, mileageNotBookedCents?: number): Promise<{ profitCents: number; addedBackCents: number; assetGainsCents: number }> {
  const [from, to] = [new Date(Date.UTC(year, 0, 1)), endOfDay(new Date(Date.UTC(year, 11, 31)))];
  const [pnl, gains, notBooked, accounts] = await Promise.all([
    profitAndLoss(db, from, to),
    db.journalLine.aggregate({
      where: { account: { type: "INCOME" }, journalEntry: { date: { gte: from, lte: to }, clientReference: { startsWith: DISPOSAL_PREFIX } } },
      _sum: { creditCents: true },
    }),
    mileageNotBookedCents ?? mileageNotBooked(db, year),
    db.account.findMany({ where: { type: "EXPENSE", taxLine: { not: null } }, select: { id: true, taxLine: true } }),
  ]);
  const lines = new Map(accounts.map((a) => [a.id, a.taxLine]));
  const addedBackCents = pnl.expense.reduce((s, e) => {
    const line = lines.get(e.id);
    if (line === "meals") return s + Math.round(e.amountCents / 2);
    return isTaxCategory(line) && taxLineOn("SCHEDULE_C", line) === null ? s + e.amountCents : s;
  }, 0);
  const assetGainsCents = Number(gains._sum.creditCents ?? 0);
  return { profitCents: pnl.netIncome - notBooked + addedBackCents - assetGainsCents, addedBackCents, assetGainsCents };
}

/** Names are matched whatever their capitals, here and in saveHomeOffice. */
const personKey = (person: string) => person.trim().toLowerCase();

/**
 * What an earlier year kept back, by personKey, for a new year's form: the
 * last year on actual costs, as a year on the simplified method in between
 * leaves it waiting. `basis` is homeOfficeBasis, when the caller has read it.
 */
export async function carriedInto(db: TenantDb, year: number, basis?: HomeOfficeBasis | null): Promise<Record<string, number>> {
  const earlier = await db.homeOffice.findMany({ where: { year: { lt: year }, method: "ACTUAL" }, select: { year: true, person: true }, orderBy: { year: "desc" } });
  const last = new Map<string, number>();
  for (const r of earlier) if (!last.has(personKey(r.person))) last.set(personKey(r.person), r.year);
  const out: Record<string, number> = {};
  // A year at a time: each is a profit and loss of its own, and together they
  // would take most of the connections there are.
  for (const earlierYear of new Set(last.values())) {
    const y = await homeOfficeDeduction(db, earlierYear, { basis });
    for (const { office, figure } of y.offices) {
      const key = personKey(office.person);
      if (last.get(key) === y.year && figure.carriedOutCents > 0) out[key] = figure.carriedOutCents;
    }
  }
  return out;
}

/** The years there is a home office in, newest first, with this one and the last. */
export async function homeOfficeYears(db: TenantDb, today: Date): Promise<number[]> {
  const current = today.getUTCFullYear();
  const rows = await db.homeOffice.findMany({ select: { year: true }, distinct: ["year"] });
  return [...new Set([current, current - 1, ...rows.map((r) => r.year)])].sort((a, b) => b - a);
}
