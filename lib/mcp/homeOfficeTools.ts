import { z } from "zod";
import { companyToday } from "@/lib/companyClock";
import { homeOfficeBasis, homeOfficeDeduction, saveHomeOffice } from "@/lib/homeOffice";
import { COSTS, type CostKey, type Costs } from "@/lib/homeOfficeMath";
import { toCents } from "@/lib/money";
import { Refused } from "@/lib/result";
import { Day, day, parseDay, unwrap, usd, type McpContext, type Registrar } from "./shared";

// The home office deduction over MCP: the lib/homeOffice.ts the Home office page calls.

const Year = () => z.number().int().min(2013).max(2100);
const ZeroUp = () => z.number().min(0).max(1e10);
/** The costs as tool arguments: mortgage_interest for mortgageInterest. */
const COST_ARGS = { rent: "rent", mortgage_interest: "mortgageInterest", property_tax: "propertyTax", insurance: "insurance", utilities: "utilities", repairs: "repairs", other: "other", only_for_the_office: "direct" } as const satisfies Record<string, CostKey>;
type CostArg = keyof typeof COST_ARGS;
const COST_NAMES = Object.keys(COST_ARGS) as CostArg[];

const BASIS = {
  SCHEDULE_C: "The owner's, on Schedule C.",
  PARTNER: "Each partner's, on their own return.",
  REIMBURSE: "None: a corporation or a nonprofit can't take it. It can pay the person back under an accountable plan, and file that to the expense it is for.",
} as const;

export function registerHomeOfficeTools(tool: Registrar, { db }: McpContext) {
  tool(
    "get_home_office",
    {
      title: "Home office deduction",
      status: ["Working out the home office…", "Home office ready"],
      description:
        "The home office deduction for a calendar year, by the IRS's simplified method or by actual costs, with the limit " +
        "it is held to and what carries over. It is on the owner's or a partner's own return and isn't in the books, so it " +
        "comes on top of what the reports say. Depreciation of the home isn't in it.",
      input: { year: Year().optional().describe("Defaults to this year.") },
      kind: "read",
    },
    async ({ year }) => {
      const h = await homeOfficeDeduction(db, year ?? (await companyToday(db)).getUTCFullYear());
      return {
        year: h.year,
        whose: h.basis ? BASIS[h.basis] : "Not known until the business type is set in Settings.",
        deduction: usd(h.deductionCents),
        ...(h.profitCents === null ? {} : { profit_before_it: usd(h.profitCents) }),
        home_offices: h.offices.map(({ office: o, figure: f }) => ({
          ...(o.person ? { person: o.person } : {}),
          method: o.method,
          office_square_feet: o.officeSqft,
          home_square_feet: o.homeSqft,
          first_day: o.startedOn && day(o.startedOn),
          last_day: o.endedOn && day(o.endedOn),
          costs: Object.fromEntries(COST_NAMES.filter((k) => o.costs[COST_ARGS[k]] > 0).map((k) => [k, usd(o.costs[COST_ARGS[k]])])),
          itemizes: o.itemizes,
          carried_over: usd(o.carriedInCents),
          ...(h.basis === "PARTNER" ? { partner_income: o.incomeCents === null ? null : usd(o.incomeCents) } : {}),
          before_the_limit: usd(f.beforeLimitCents),
          limit: f.limitCents === null ? null : usd(f.limitCents),
          deduction: usd(f.deductionCents),
          carried_to_a_later_year: usd(f.carriedOutCents),
        })),
      };
    }
  );

  tool(
    "set_home_office",
    {
      title: "Set a year's home office",
      status: ["Saving the home office…", "Home office saved"],
      description:
        "Writes down a year's home office, replacing all that was there for that year (and that partner): to correct one " +
        "figure, send the rest again as get_home_office has it. SIMPLIFIED needs only " +
        "the office's floor area; ACTUAL also the home's, and what the home cost while the office was in use. Nothing is " +
        "booked. Don't give costs that are already filed as business expenses in the books.",
      input: {
        year: Year(),
        method: z.enum(["SIMPLIFIED", "ACTUAL"]),
        office_square_feet: z.number().int().min(1).max(100_000),
        home_square_feet: z.number().int().min(1).max(1_000_000).optional(),
        person: z.string().min(1).max(80).optional().describe("Which partner's home. Only for a partnership, and needed there."),
        first_day: Day().optional().describe("If it wasn't the office from January 1."),
        last_day: Day().optional().describe("If it stopped before December 31."),
        ...(Object.fromEntries(COST_NAMES.map((k) => [k, ZeroUp().optional().describe(`US dollars. ${COSTS[COST_ARGS[k]]}.`)])) as Record<CostArg, z.ZodOptional<z.ZodNumber>>),
        itemizes: z.boolean().optional().describe("Whether their tax return itemizes deductions."),
        carried_over: ZeroUp().optional().describe("What an earlier year's limit kept back, from its Form 8829."),
        partner_income: ZeroUp().optional().describe("That partner's income from the partnership less their own expenses for it: the limit."),
      },
      kind: "write",
      destructive: true,
      idempotent: true,
    },
    async (a) => {
      const basis = await homeOfficeBasis(db);
      if (basis === "SCHEDULE_C" && a.person) throw new Refused("Leave person out: the owner of this business has one home office. Only partners each have their own.");
      const there = await db.homeOffice.findFirst({ where: { year: a.year, person: { equals: a.person?.trim() ?? "", mode: "insensitive" } }, select: { id: true } });
      const saved = unwrap(
        await saveHomeOffice(
          db,
          {
            year: a.year,
            person: a.person ?? "",
            method: a.method,
            officeSqft: a.office_square_feet,
            homeSqft: a.home_square_feet ?? null,
            startedOn: a.first_day ? parseDay(a.first_day) : null,
            endedOn: a.last_day ? parseDay(a.last_day) : null,
            costs: Object.fromEntries(COST_NAMES.map((k) => [COST_ARGS[k], toCents(a[k] ?? 0)])) as Costs,
            itemizes: a.itemizes ?? false,
            carriedInCents: toCents(a.carried_over ?? 0),
            incomeCents: a.partner_income === undefined ? null : toCents(a.partner_income),
          },
          there?.id
        )
      );
      // It is saved by now. A failure working out the figure must not say it
      // isn't: get_home_office has the figure.
      try {
        const figure = (await homeOfficeDeduction(db, a.year)).offices.find((o) => o.office.id === saved.id)?.figure;
        return { year: a.year, deduction: usd(figure?.deductionCents ?? 0), carried_to_a_later_year: usd(figure?.carriedOutCents ?? 0), replaced: !!there };
      } catch (e) {
        console.error("[mcp] set_home_office: working out the deduction:", e);
        return { year: a.year, saved: true, replaced: !!there, note: "Saved. The deduction couldn't be worked out just now: get_home_office has it." };
      }
    }
  );
}
