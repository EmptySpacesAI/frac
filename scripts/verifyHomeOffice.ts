/**
 * Verifies the home office deduction (docs/loans-and-deductions.md): the
 * simplified method with part years and its cap, actual costs by floor area,
 * the income limit and what it carries over, and whose deduction it is for
 * each kind of business. The first half is pure; the second writes to
 * throwaway companies and runs only against a local database.
 *
 * Run: pnpm run verify:homeoffice
 */
import "dotenv/config";
import { homeOfficeFigure, homeOfficeProblem, monthsCounted, NO_COSTS, type HomeOfficeTerms } from "@/lib/homeOfficeMath";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ""}`);
  }
}

const on = (s: string) => new Date(`${s}T00:00:00.000Z`);
const terms = (over: Partial<HomeOfficeTerms> = {}): HomeOfficeTerms => ({ year: 2025, method: "SIMPLIFIED", officeSqft: 200, homeSqft: null, startedOn: null, endedOn: null, costs: NO_COSTS, itemizes: false, carriedInCents: 0, ...over });
const PLENTY = 10_000_000;

function pure() {
  console.log("\n— the simplified method (Publication 587) —");
  check("$5 a square foot, and no more than 300 of them", homeOfficeFigure(terms(), PLENTY).deductionCents === 100_000 && homeOfficeFigure(terms({ officeSqft: 420 }), PLENTY).deductionCents === 150_000);
  // The publication's Example 1: from July 20, 420 square feet, an average of 125.
  const jay = homeOfficeFigure(terms({ officeSqft: 420, startedOn: on("2025-07-20") }), PLENTY);
  check("from July 20, August to December count: 125 square feet on average", jay.months === 5 && jay.deductionCents === 125 * 500, JSON.stringify(jay));
  const months = (startedOn: string | null, endedOn: string | null) => monthsCounted({ year: 2025, startedOn: startedOn ? on(startedOn) : null, endedOn: endedOn ? on(endedOn) : null });
  check("a month counts from 15 days' use", months("2025-07-17", null) === 6 && months("2025-07-18", null) === 5 && months(null, "2025-03-15") === 3 && months(null, "2025-03-14") === 2 && months("2025-06-10", "2025-06-20") === 0);
  const short = homeOfficeFigure(terms(), 30_000);
  check("held to the income, and the rest is lost", short.deductionCents === 30_000 && short.carriedOutCents === 0 && homeOfficeFigure(terms(), -5_000).deductionCents === 0);

  console.log("\n— actual costs —");
  const costs = { ...NO_COSTS, rent: 2_400_000, utilities: 240_000, insurance: 30_000, direct: 20_000 };
  const actual = terms({ method: "ACTUAL", officeSqft: 150, homeSqft: 1_500, costs });
  const full = homeOfficeFigure(actual, PLENTY);
  check("the home's costs by floor area, and the office's own whole", full.share === 0.1 && full.deductionCents === 267_000 + 20_000 && full.carriedOutCents === 0, JSON.stringify(full));
  const held = homeOfficeFigure(actual, 100_000);
  check("held to the income, with the rest carried over", held.deductionCents === 100_000 && held.carriedOutCents === 187_000);
  check("what was carried in counts, under the same limit", homeOfficeFigure({ ...actual, carriedInCents: 50_000 }, PLENTY).deductionCents === 337_000 && homeOfficeFigure({ ...actual, carriedInCents: 50_000 }, 100_000).carriedOutCents === 237_000);
  const owner = { ...actual, costs: { ...NO_COSTS, mortgageInterest: 1_000_000, propertyTax: 200_000, utilities: 300_000 } };
  const itemized = homeOfficeFigure({ ...owner, itemizes: true }, 130_000);
  const standard = homeOfficeFigure(owner, 130_000);
  check("for someone who itemizes, mortgage interest and property tax come first, outside the limit", itemized.deductionCents === 130_000 && itemized.carriedOutCents === 20_000 && homeOfficeFigure({ ...owner, itemizes: true }, 50_000).deductionCents === 120_000, JSON.stringify(itemized));
  check("…and for someone who doesn't, inside it", standard.deductionCents === 130_000 && homeOfficeFigure(owner, 50_000).deductionCents === 50_000 && homeOfficeFigure(owner, 50_000).carriedOutCents === 100_000);
  check("with the income not known, it is the figure before the limit", homeOfficeFigure(actual, null).deductionCents === 287_000 && homeOfficeFigure(actual, null).limitCents === null);
  check(
    "refused: no area, an office larger than the home, days in another year or the wrong way round, a negative cost",
    [terms({ officeSqft: 0 }), { ...actual, homeSqft: 100 }, { ...actual, homeSqft: null }, terms({ startedOn: on("2024-12-31") }), terms({ startedOn: on("2025-06-02"), endedOn: on("2025-06-01") }), { ...actual, costs: { ...costs, rent: -1 } }].every((t) => homeOfficeProblem(t) !== null) && homeOfficeProblem(actual) === null
  );
}

const local = () => /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.APP_DATABASE_URL ?? "");
const SLUG = "zz-homeoffice-verify";
const OWNER = "zz-homeoffice-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:homeoffice");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, setCompanyProfile } = await import("@/lib/workspaces");
  const { saveHomeOffice, removeHomeOffice, homeOfficeDeduction, homeOfficeYears, carriedInto } = await import("@/lib/homeOffice");
  const { saveTrip, bookMileage } = await import("@/lib/mileage");
  const { saveAsset, disposeAsset } = await import("@/lib/assets");
  const { addTransaction } = await import("@/lib/manual");
  type Input = Parameters<typeof saveHomeOffice>[1];
  type Profile = Parameters<typeof setCompanyProfile>[1];

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: SLUG } } })) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    const company = async (tag: string, entityType: Profile["entityType"] | null) =>
      workspaceDb((await createWorkspace({ slug: `${SLUG}-${tag}`, name: `Verify Home Office ${tag}`, ownerEmail: OWNER, ...(entityType ? { profile: { entityType, industry: "SERVICES" as const } } : {}) })).id);
    const db = await company("sole", "SOLE_PROP");
    const input = (over: Partial<Input> = {}): Input => ({ ...terms(), person: "", incomeCents: null, ...over });
    const actual = (over: Partial<Input> = {}) => input({ method: "ACTUAL", officeSqft: 150, homeSqft: 1_500, costs: { ...NO_COSTS, rent: 2_400_000 }, ...over });

    console.log("\n— database: a sole proprietor's —");
    const bank = await db.account.create({ data: { code: "1100", name: "First Example Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const sales = await db.account.findFirstOrThrow({ where: { code: "4000" } });
    const earn = async (date: string, amountCents: number) => {
      const r = await addTransaction(db, { direction: "IN", date: on(date), description: "Example Customer", amountCents, fundsAccountId: bank.id, categoryAccountId: sales.id });
      if (!r.ok) throw new Error(r.error);
    };
    await earn("2025-12-31", 200_000);
    await earn("2026-01-01", 5_000_000);
    const first = await saveHomeOffice(db, actual());
    if (!first.ok) throw new Error(first.error);
    const y2025 = await homeOfficeDeduction(db, 2025);
    check("limited to the calendar year's profit in the books", y2025.basis === "SCHEDULE_C" && y2025.profitCents === 200_000 && y2025.deductionCents === 200_000 && y2025.offices[0].figure.carriedOutCents === 40_000, JSON.stringify(y2025));
    await saveTrip(db, { date: on("2025-05-01"), purpose: "x", fromPlace: "a", toPlace: "b", milesTenths: 1_000 });
    check("less mileage nobody has booked", (await homeOfficeDeduction(db, 2025)).profitCents === 193_000);
    await bookMileage(db, 2025);
    check("…and the same once it is booked", (await homeOfficeDeduction(db, 2025)).profitCents === 193_000);
    check("a tax report can give the limit it worked out", (await homeOfficeDeduction(db, 2025, { profitCents: 10_000 })).deductionCents === 10_000);
    check("nothing is booked for it", (await db.journalEntry.count()) === 3);
    const meals = await db.account.findFirstOrThrow({ where: { taxLine: "meals" } });
    const gift = await db.account.create({ data: { code: "6990", name: "Example Gifts", type: "EXPENSE", normalBalance: "DEBIT", taxLine: "charitable" } });
    const spent = [];
    for (const [a, cents] of [[meals, 20_000], [gift, 7_000]] as const) spent.push(await addTransaction(db, { direction: "OUT", date: on("2025-06-01"), description: "Example", amountCents: cents, fundsAccountId: bank.id, categoryAccountId: a.id }));
    const withMeals = await homeOfficeDeduction(db, 2025);
    check("half of meals, and gifts, don't lower the limit, as Schedule C doesn't deduct them", withMeals.profitCents === 183_000 && withMeals.addedBackCents === 17_000, JSON.stringify([withMeals.profitCents, withMeals.addedBackCents]));
    for (const t of spent) if (t.ok) await db.journalEntry.deleteMany({ where: { transaction: { is: { id: t.id } } } });
    const sell = async (name: string, proceedsCents: number) => {
      const r = await saveAsset(db, { name, kind: "VEHICLE", costCents: 100_000, salvageCents: 0, method: "NONE", lifeMonths: null, inServiceOn: on("2025-01-02"), openingDepreciationCents: 0, depreciateFrom: null, assetAccountId: null, accumulatedAccountId: null, expenseAccountId: null });
      if (!r.ok) throw new Error(r.error);
      const sold = await disposeAsset(db, r.id, { on: on("2025-06-01"), proceedsCents });
      if (!sold.ok) throw new Error(sold.error);
    };
    await sell("Example Van", 150_000);
    const withGain = await homeOfficeDeduction(db, 2025);
    check("a gain on a van sold doesn't raise the limit: it isn't on Schedule C", withGain.profitCents === 193_000 && withGain.assetGainsCents === 50_000, JSON.stringify([withGain.profitCents, withGain.assetGainsCents]));
    await sell("Example Trailer", 90_000);
    check("…and a loss on one lowers it", (await homeOfficeDeduction(db, 2025)).profitCents === 183_000);
    await db.journalEntry.deleteMany({ where: { clientReference: { startsWith: "disposal:" } } });
    const again = await saveHomeOffice(db, input());
    check("one a year: a second is refused, and a year to come", !again.ok && /already/.test(again.error) && !(await saveHomeOffice(db, input({ year: new Date().getUTCFullYear() + 2 }))).ok);
    check("the next year is offered what this one kept back", (await carriedInto(db, 2026))[""] === 47_000 && (await carriedInto(db, 2025))[""] === undefined, JSON.stringify(await carriedInto(db, 2026)));
    const second = await saveHomeOffice(db, input({ year: 2026 }));
    check("a year on the simplified method in between leaves it waiting", second.ok && (await homeOfficeDeduction(db, 2026)).deductionCents === 100_000 && (await carriedInto(db, 2027))[""] === 47_000);
    check("the years are offered, with this one and the last", (await homeOfficeYears(db, on("2027-02-01"))).join() === "2027,2026,2025");
    const changed = await saveHomeOffice(db, actual({ officeSqft: 300 }), first.id);
    check("it can be edited", changed.ok && (await homeOfficeDeduction(db, 2025)).offices[0].figure.beforeLimitCents === 480_000);
    check("the simplified method keeps none of what was typed for the other", (await saveHomeOffice(db, actual({ method: "SIMPLIFIED", carriedInCents: 5, itemizes: true }), first.id)).ok && (await db.homeOffice.findUniqueOrThrow({ where: { id: first.id } })).carriedInCents === 0);

    console.log("\n— database: the other kinds of business —");
    const partners = await company("partners", "PARTNERSHIP");
    const nameless = await saveHomeOffice(partners, actual());
    const a = await saveHomeOffice(partners, actual({ person: "Partner A", incomeCents: 100_000 }));
    const b = await saveHomeOffice(partners, input({ person: "Partner B" }));
    const p = await homeOfficeDeduction(partners, 2025);
    check("each partner has their own, limited to their own income", !nameless.ok && a.ok && b.ok && p.basis === "PARTNER" && p.profitCents === null && p.offices.map((o) => o.figure.deductionCents).join() === "100000,100000" && p.offices[1].figure.limitCents === null, JSON.stringify(p));
    check("one each, whatever the capitals", !(await saveHomeOffice(partners, input({ person: "partner a" }))).ok && (await carriedInto(partners, 2026))["partner a"] === 140_000);
    await saveHomeOffice(partners, actual({ year: 2026, person: "PARTNER A", carriedInCents: 140_000, incomeCents: PLENTY }));
    check("…so a carryover that was used isn't offered again", (await carriedInto(partners, 2027))["partner a"] === undefined);
    check("another company sees none of it, nor can remove it", (await homeOfficeDeduction(db, 2025)).offices.length === 1 && a.ok && !(await removeHomeOffice(db, a.id)).ok);
    for (const type of ["S_CORP", "C_CORP", "NONPROFIT"] as const) {
      const corp = await company(type.toLowerCase().replace("_", "-"), type);
      const r = await saveHomeOffice(corp, input());
      const y = await homeOfficeDeduction(corp, 2025);
      check(`${type}: no deduction, and it says to pay the person back`, !r.ok && /pay the person back/.test(r.error) && y.basis === "REIMBURSE" && y.deductionCents === 0);
    }
    const none = await company("none", null);
    const unset = await saveHomeOffice(none, input());
    check("with no business type set, it asks for one", !unset.ok && /business type/.test(unset.error) && (await homeOfficeDeduction(none, 2025)).basis === null);
    await setCompanyProfile(db, { entityType: "S_CORP", industry: "SERVICES" });
    const kept = await homeOfficeDeduction(db, 2025);
    check("a company that became a corporation keeps the years before, and can correct them", kept.basis === "SCHEDULE_C" && kept.deductionCents === 75_000 && (await saveHomeOffice(db, input({ officeSqft: 210 }), first.id)).ok, JSON.stringify(kept));
    check("…and has none in a new one", (await homeOfficeDeduction(db, 2024)).basis === "REIMBURSE" && !(await saveHomeOffice(db, input({ year: 2024 }))).ok);
    check("removed, it is gone", (await removeHomeOffice(db, first.id)).ok && !(await removeHomeOffice(db, first.id)).ok);
  } finally {
    await cleanup();
  }
}

Promise.resolve()
  .then(pure)
  .then(withDatabase)
  .catch((e) => {
    console.error(e);
    fail++;
  })
  .finally(async () => {
    console.log(`\n${pass} passed, ${fail} failed`);
    if (local()) await (await import("@/lib/db")).systemDb.$disconnect().catch(() => {});
    process.exit(fail ? 1 : 0);
  });
