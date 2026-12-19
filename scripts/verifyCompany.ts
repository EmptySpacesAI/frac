// What a company is: its business type and industry, the chart they pick,
// where an owner's money books, and the tax line on each account.
//
//   pnpm run verify:company
//
// The charts, the tax lines and the categoriser's owner rules are pure and run
// in CI's `check`. Creating a company of a kind, changing what one is and
// editing a tax line need a local database (CI's db-check has one). Workspaces
// are deleted afterwards.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ENTITY_TYPES,
  ENTITY_TYPE_KEYS,
  INDUSTRIES,
  INDUSTRY_KEYS,
  profileLabel,
  taxFormOf,
  type CompanyProfile,
} from "@/lib/companyProfile";
import { DEFAULT_TAX_CATEGORY, TAX_CATEGORIES, TAX_CATEGORY_KEYS, taxCategoriesFor, taxCategoryLabel, taxLineOn } from "@/lib/taxForms";
import { chartFor, DEFAULT_ACCOUNTS, profileOf } from "@/lib/workspaces";
import { isLongTermLiability, isWiseAccountCode } from "@/lib/accounts";
import { makeCategorizer, ownerCodesOf } from "@/lib/categorize";
import { ownerDecidedCodes } from "@/lib/categorize/decide";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `\n       ${detail}`}`);
}

const TYPE_BY_FIRST_DIGIT: Record<string, string> = { "1": "ASSET", "2": "LIABILITY", "3": "EQUITY", "4": "INCOME", "5": "EXPENSE", "6": "EXPENSE" };
// What the categoriser, the transfer matcher and the reports look up by code on every company.
const EVERY_CHART_HAS = ["1080", "2600", "3900", "3950", "4000", "4100", "4900", "4950", "4990", "5900", "6900"];
const FEED_CODES = ["1010", "1020", "1030", "1070", "1090", "1095", "2000", "2010", "2020"];
const MIGRATION = readFileSync(join(__dirname, "../prisma/migrations/20261219180000_company_profile/migration.sql"), "utf8");

function pure() {
  console.log("\n— the charts —");
  const legacy = chartFor(null);
  check("a company that hasn't said what it is keeps the chart it had", legacy.length === DEFAULT_ACCOUNTS.length && legacy.every((a, i) => a.code === DEFAULT_ACCOUNTS[i].code && a.name === DEFAULT_ACCOUNTS[i].name));
  const problems: string[] = [];
  for (const entityType of ENTITY_TYPE_KEYS) {
    for (const industry of INDUSTRY_KEYS) {
      const where = `${entityType}/${industry}`;
      const chart = chartFor({ entityType, industry });
      const codes = chart.map((a) => a.code);
      if (new Set(codes).size !== codes.length) problems.push(`${where}: a code twice`);
      for (const a of chart) {
        if (!/^\d{4}$/.test(a.code)) problems.push(`${where}: ${a.code} isn't four digits`);
        if (TYPE_BY_FIRST_DIGIT[a.code[0]] !== a.type) problems.push(`${where}: ${a.code} ${a.name} is ${a.type} outside its range`);
        if (isWiseAccountCode(a.code) || (a.code >= "1100" && a.code <= "1199")) problems.push(`${where}: ${a.code} is in a band the banks use`);
        if (a.taxLine && TAX_CATEGORIES[a.taxLine].kind !== a.type) problems.push(`${where}: ${a.code} ${a.name} carries ${a.taxLine}, a line of the other kind`);
        if ((a.type === "INCOME" || a.type === "EXPENSE") && !a.taxLine && !["4990", "6900"].includes(a.code)) problems.push(`${where}: ${a.code} ${a.name} has no tax line`);
        if (a.type !== "INCOME" && a.type !== "EXPENSE" && a.taxLine) problems.push(`${where}: ${a.code} is a balance-sheet account with a tax line`);
      }
      for (const code of EVERY_CHART_HAS) if (!codes.includes(code)) problems.push(`${where}: no ${code}`);
      for (const code of FEED_CODES) if (codes.includes(code)) problems.push(`${where}: a bank's own ${code} before the bank is connected`);
      const { ownerIn, ownerOut } = ENTITY_TYPES[entityType];
      if (!codes.includes(ownerIn) || !codes.includes(ownerOut)) problems.push(`${where}: no account for an owner's money (${ownerIn}, ${ownerOut})`);
    }
  }
  check("every business type and industry makes a sound chart", problems.length === 0, problems.slice(0, 8).join("\n       "));

  const names = (p: CompanyProfile) => new Map(chartFor(p).map((a) => [a.code, a.name]));
  const sole = names({ entityType: "SOLE_PROP", industry: "RESTAURANT" });
  check("a sole proprietor has contributions and draws, and no stock, SAFEs or owner's salary", sole.get("3000") === "Owner's Contributions" && sole.get("3050") === "Owner's Draws" && !sole.has("3100") && !sole.has("3200") && !sole.has("5210") && sole.get("2600") === "Due to Owner");
  check("…and a restaurant's sales, costs and what it holds for others", sole.get("4000") === "Food Sales" && sole.get("4010") === "Beverage Sales" && sole.get("6000") === "Food Cost" && sole.get("2100") === "Sales Tax Payable" && sole.get("2110") === "Tips Payable");
  const scorp = names({ entityType: "S_CORP", industry: "TRADES" });
  check("an S corporation has stock, distributions and officer pay", scorp.get("3000") === "Common Stock" && scorp.get("3050") === "Shareholder Distributions" && scorp.get("5210") === "Officer Compensation" && !scorp.has("3200") && scorp.get("6000") === "Job Materials");
  const partners = names({ entityType: "PARTNERSHIP", industry: "SERVICES" });
  check("a partnership has partner capital, distributions and guaranteed payments", partners.get("3000") === "Partner Contributions" && partners.get("3050") === "Partner Distributions" && partners.get("5210") === "Guaranteed Payments to Partners");
  const ccorp = names({ entityType: "C_CORP", industry: "RETAIL" });
  check("a C corporation keeps SAFE notes; a shop has inventory", ccorp.get("3200") === "SAFE Notes" && ccorp.get("1300") === "Inventory" && !ccorp.has("3050"));
  const charity = names({ entityType: "NONPROFIT", industry: "RETAIL" });
  check("a nonprofit is its own chart, whatever industry came with it", charity.get("4000") === "Contributions & Donations" && charity.get("3900") === "Net Assets Without Donor Restrictions" && charity.get("3010") === "Net Assets With Donor Restrictions" && !charity.has("1300"));
  check("a loan is long-term, not set against this year's cash; what an owner is owed back and sales tax held are current", chartFor({ entityType: "SOLE_PROP", industry: "REAL_ESTATE" }).some((a) => a.code === "2500" && a.name === "Loans Payable") && isLongTermLiability("2500") && !isLongTermLiability("2600") && !isLongTermLiability("2100") && !isLongTermLiability("2300"));
  check("a profile reads back from what is stored, and junk reads as none", profileOf({ entityType: "S_CORP", industry: "CLINIC" })?.industry === "CLINIC" && profileOf({ entityType: "S_CORP", industry: "nope" })?.industry === "OTHER" && profileOf({ entityType: "LLP", industry: "CLINIC" }) === null && profileOf(null) === null);
  check("…and says itself in a line", profileLabel({ entityType: "S_CORP", industry: "RESTAURANT" }) === "S corporation · Restaurant, café or bar" && profileLabel({ entityType: "NONPROFIT", industry: "OTHER" }) === "Nonprofit");

  console.log("\n— the tax lines —");
  check("each business type names its form", taxFormOf("SOLE_PROP") === "SCHEDULE_C" && taxFormOf("LLC_SINGLE") === "SCHEDULE_C" && taxFormOf("LLC_MULTI") === "FORM_1065" && taxFormOf("PARTNERSHIP") === "FORM_1065" && taxFormOf("S_CORP") === "FORM_1120S" && taxFormOf("C_CORP") === "FORM_1120" && taxFormOf("NONPROFIT") === null && taxFormOf(null) === null);
  // Read off the forms themselves (lib/taxForms.ts): a few of each, so a slip in the table shows.
  const spot: Array<[Parameters<typeof taxLineOn>[1], string | null, string | null, string | null, string | null]> = [
    ["sales", "line 1", "line 1a", "line 1a", "line 1a"],
    ["cogs", "line 4", "line 2", "line 2", "line 2"],
    ["advertising", "line 8", "line 21", "line 16", "line 22"],
    ["interest_other", "line 16c", "line 15", "line 13", "line 18"],
    ["meals", "line 24b", "line 21", "line 20", "line 26"],
    ["wages", "line 26", "line 9", "line 8", "line 13"],
    ["other", "line 27b", "line 21", "line 20", "line 26"],
    ["owner_pay", null, "line 10", "line 7", "line 12"],
    ["charitable", null, "Schedule K, line 13a", "Schedule K, line 12a", "line 19"],
    ["depreciation", "line 13", "line 16a", "line 14", "line 20"],
  ];
  const wrong = spot.filter(([k, c, p, s, corp]) => taxLineOn("SCHEDULE_C", k) !== c || taxLineOn("FORM_1065", k) !== p || taxLineOn("FORM_1120S", k) !== s || taxLineOn("FORM_1120", k) !== corp);
  check("a category lands on each form's own line", wrong.length === 0, JSON.stringify(wrong.map((w) => w[0])));
  check("a category reads with its line, without a form, and where the form has no place for it", taxCategoryLabel("advertising", "SCHEDULE_C") === "Advertising · Schedule C, line 8" && taxCategoryLabel("advertising", null) === "Advertising" && taxCategoryLabel("owner_pay", "SCHEDULE_C") === "Owner or officer pay · not on Schedule C");
  check("income accounts are offered income lines, expense accounts expense lines, the rest none", taxCategoriesFor("INCOME").includes("sales") && !taxCategoriesFor("INCOME").includes("meals") && taxCategoriesFor("EXPENSE").length + taxCategoriesFor("INCOME").length === TAX_CATEGORY_KEYS.length && taxCategoriesFor("ASSET").length === 0);
  const inMigration = new Map([...MIGRATION.matchAll(/\('(\d{4})', '(?:INCOME|EXPENSE)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]));
  check("existing companies' accounts were given the same lines new ones start with", inMigration.size === Object.keys(DEFAULT_TAX_CATEGORY).length && Object.entries(DEFAULT_TAX_CATEGORY).every(([code, k]) => inMigration.get(code) === k), JSON.stringify([...inMigration]));
  const allowed = /"entityType" IN \(([^)]+)\)/.exec(MIGRATION)?.[1].replace(/[' ]/g, "").split(",") ?? [];
  check("the database allows exactly the business types the code knows", allowed.length === ENTITY_TYPE_KEYS.length && ENTITY_TYPE_KEYS.every((k) => allowed.includes(k)), allowed.join(","));
  check("every industry has a name and a hint", INDUSTRY_KEYS.every((k) => INDUSTRIES[k].label && INDUSTRIES[k].hint));

  console.log("\n— an owner's money —");
  const chart = new Map([["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "pay"], ["3000", "capital"], ["3050", "draws"]]);
  const people = { rules: new Map<string, string>(), people: ["Jane Doe"] };
  const corp = makeCategorizer(chart, people);
  check("a company that hasn't said what it is: an owner's money in is a loan, out is pay", corp.inflow("JANE DOE", undefined, 10_000) === "due" && makeCategorizer(chart, people).outflow("JANE DOE", undefined, 10_000) === "pay");
  check("a C corporation books them the same way", JSON.stringify(ownerCodesOf("C_CORP")) === JSON.stringify({ in: "2600", out: "5210" }) && ownerCodesOf(null) === undefined);
  const soleProp = makeCategorizer(chart, { ...people, ownerCodes: ownerCodesOf("SOLE_PROP") });
  check("a sole proprietor's money in is capital and money out is a draw, never an expense", soleProp.inflow("JANE DOE", undefined, 10_000) === "capital" && soleProp.outflow("JANE DOE", undefined, 4_000) === "draws");
  check("…and capital isn't a debt the next draw repays", soleProp.outflow("JANE DOE", undefined, 4_000) === "draws");
  const owedSole = makeCategorizer(chart, { ...people, ownerCodes: ownerCodesOf("SOLE_PROP"), owedToFoundersCents: 5_000 });
  check("…but what the owner paid personally is repaid first", owedSole.outflow("JANE DOE", undefined, 5_000) === "due" && owedSole.outflow("JANE DOE", undefined, 5_000) === "draws");
  const sCorp = makeCategorizer(chart, { ...people, ownerCodes: ownerCodesOf("S_CORP") });
  check("an S corporation's shareholder lends in, is repaid, then takes distributions", sCorp.inflow("JANE DOE", undefined, 10_000) === "due" && sCorp.outflow("JANE DOE", undefined, 10_000) === "due" && sCorp.outflow("JANE DOE", undefined, 10_000) === "draws");
  const ruled = makeCategorizer(chart, { ...people, rules: new Map([["OUT:jane doe", "draws"]]), founderAccountIds: new Set(["draws"]), ownerCodes: ownerCodesOf("S_CORP"), owedToFoundersCents: 3_000 });
  check("no rule decides an owner's pay either, where it is filed by hand", ["S_CORP", "LLC_MULTI", "PARTNERSHIP", "SOLE_PROP", "C_CORP"].every((t) => ownerDecidedCodes(ownerCodesOf(t)).includes("5210")) && ownerDecidedCodes(undefined).join() === "2600,5210");
  check("a rule onto the draws account doesn't decide an owner's payment: what they are owed still comes first", ruled.outflow("JANE DOE", undefined, 3_000) === "due");
  const withVendors = new Map([...chart, ["4000", "sales"], ["5200", "payroll"]]);
  const soleVendors = makeCategorizer(withVendors, { ...people, ownerCodes: ownerCodesOf("SOLE_PROP") });
  check(
    "a sole proprietor's own name on a Stripe payout or a Gusto debit doesn't make it the owner's money",
    soleVendors.inflow("ORIG CO NAME:STRIPE IND NAME:JANE DOE", undefined, 90_000) === "sales" && soleVendors.outflow("ORIG CO NAME:GUSTO IND NAME:JANE DOE", undefined, 50_000) === "payroll"
  );
  check("…while a corporation's stays as it was: the name first", makeCategorizer(withVendors, people).outflow("ORIG CO NAME:GUSTO IND NAME:JANE DOE", undefined, 50_000) === "pay");

}

const local = () => /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.APP_DATABASE_URL ?? "");
const SLUG = "zz-company-verify";
const OWNER = "zz-company-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:company");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, ensureDefaultAccounts, setCompanyProfile } = await import("@/lib/workspaces");
  const { createAccount, updateAccount } = await import("@/lib/accountEdits");
  const { importStatement } = await import("@/lib/csvImport");
  const { createJournalEntry } = await import("@/lib/journal");
  const { syncOne } = await import("@/lib/syncWorkspace");
  const { updateWorkspaceSettings } = await import("@/lib/settings");
  const { rebuildJournalEntries } = await import("@/lib/rebuild");
  const { teachRule } = await import("@/lib/categorize/rules");

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: SLUG } } })) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    console.log("\n— database: a company of a kind —");
    const jane = await systemDb.user.create({ data: { email: OWNER, name: "Jane Doe", emailVerified: true } });
    const profile: CompanyProfile = { entityType: "SOLE_PROP", industry: "RESTAURANT" };
    const ws = await createWorkspace({ slug: SLUG, name: "Verify Diner", ownerEmail: OWNER, ownerUserId: jane.id, profile });
    const db = workspaceDb(ws.id);
    const chart = chartFor(profile);
    const made = await db.account.findMany({ orderBy: { code: "asc" } });
    check("it starts with its own chart, each account with its tax line", made.length === chart.length && made.every((a, i) => a.code === chart[i].code && a.name === chart[i].name && a.taxLine === (chart[i].taxLine ?? null)), `${made.length} of ${chart.length}`);
    const settings = await db.workspaceSettings.findFirstOrThrow();
    check("…and remembers what it is", settings.entityType === "SOLE_PROP" && settings.industry === "RESTAURANT");
    check("cash on hand is a bank account there too", made.find((a) => a.code === "1080")?.isCash === true);
    await ensureDefaultAccounts(db);
    check("the deploy's top-up adds no bank's accounts and no owner's salary to it", (await db.account.count()) === chart.length);

    console.log("\n— database: an owner's money —");
    const bank = await db.account.create({ data: { code: "1100", name: "Chase Checking", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const imported = await importStatement(db, {
      accountId: bank.id,
      text: "Date,Description,Amount\n2026-03-02,ZELLE FROM JANE DOE,5000.00\n2026-03-10,TRANSFER TO JANE DOE,-1200.00\n2026-03-11,SYSCO FOODS,-800.00\n",
    });
    const sideOf = async (description: string) =>
      (await db.transaction.findFirstOrThrow({ where: { description }, select: { journalEntry: { select: { lines: { select: { account: { select: { code: true } } } } } } } })).journalEntry!.lines.map((l) => l.account.code).find((c) => c !== "1100");
    check("the owner's money in is capital, and money out is a draw", imported.ok && (await sideOf("ZELLE FROM JANE DOE")) === "3000" && (await sideOf("TRANSFER TO JANE DOE")) === "3050", JSON.stringify(imported));
    const rebuilt = await rebuildJournalEntries(db);
    check("…and a rebuild books them the same", rebuilt.errors.length === 0 && (await sideOf("ZELLE FROM JANE DOE")) === "3000" && (await sideOf("TRANSFER TO JANE DOE")) === "3050", JSON.stringify(rebuilt.errors));

    console.log("\n— database: connecting a bank —");
    await updateWorkspaceSettings(db, { brexUserToken: "not-a-token" });
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401, statusText: "Unauthorized" })) as typeof fetch;
    try {
      await syncOne(db, "brex");
    } finally {
      globalThis.fetch = real;
    }
    const brex = await db.account.findMany({ where: { code: { in: ["1010", "2000"] } }, select: { code: true, name: true, isCash: true } });
    check("a bank's own accounts arrive with its first sync", brex.length === 2 && brex.find((a) => a.code === "1010")?.name === "Brex Checking" && brex.find((a) => a.code === "1010")?.isCash === true, JSON.stringify(brex));

    console.log("\n— database: a tax line —");
    const food = await db.account.findFirstOrThrow({ where: { code: "6000" } });
    const asIncome = await updateAccount(db, { id: food.id, code: food.code, name: food.name, tax_line: "sales" });
    check("an expense account can't carry an income line", !asIncome.ok && /income line/.test(asIncome.error), JSON.stringify(asIncome));
    const onBank = await updateAccount(db, { id: bank.id, code: bank.code, name: bank.name, tax_line: "other" });
    check("a balance-sheet account can't carry one at all", !onBank.ok && /Only income and expense/.test(onBank.error));
    const moved = await updateAccount(db, { id: food.id, code: food.code, name: food.name, tax_line: "supplies" });
    check("a person can move an account to another line", moved.ok && (await db.account.findUniqueOrThrow({ where: { id: food.id } })).taxLine === "supplies");
    await updateAccount(db, { id: food.id, code: food.code, name: "Food & Produce" });
    check("…which an edit that doesn't mention it leaves alone", (await db.account.findUniqueOrThrow({ where: { id: food.id } })).taxLine === "supplies");
    await updateAccount(db, { id: food.id, code: food.code, name: "Food & Produce", tax_line: null });
    check("…and can clear it", (await db.account.findUniqueOrThrow({ where: { id: food.id } })).taxLine === null);
    const added = await createAccount(db, { code: "6300", name: "Music Licensing", type: "EXPENSE", tax_line: "taxes_licenses" });
    const refused = await createAccount(db, { code: "4060", name: "Gift Cards", type: "INCOME", tax_line: "meals" });
    check("a new account takes a line of its own kind only", added.ok && (await db.account.findFirstOrThrow({ where: { code: "6300" } })).taxLine === "taxes_licenses" && !refused.ok);

    console.log("\n— database: changing what a company is —");
    // "Food & Produce" is a person's name for 6000 now, and 6200 has history.
    const fees = await db.account.findFirstOrThrow({ where: { code: "6200" } });
    await createJournalEntry({ date: new Date("2026-03-12"), memo: "DoorDash", lines: [{ accountId: fees.id, debitCents: 5_000 }, { accountId: bank.id, creditCents: 5_000 }] }, db);
    // A person moved 4000 to another tax line, and a rule files to 6210 before any charge has.
    const sales = await db.account.findFirstOrThrow({ where: { code: "4000" } });
    await updateAccount(db, { id: sales.id, code: sales.code, name: sales.name, tax_line: "other_income" });
    const smallwares = await db.account.findFirstOrThrow({ where: { code: "6210" } });
    const taught = await db.$tx((tx) => teachRule(tx, { counterparty: "WEBSTAURANT STORE", direction: "OUT", accountId: smallwares.id }, null));
    const before = await db.account.count();
    const changed = await setCompanyProfile(db, { entityType: "S_CORP", industry: "RETAIL" });
    const after = new Map((await db.account.findMany()).map((a) => [a.code, a]));
    check("the owner's accounts take the new type's names, with their history", after.get("3000")?.name === "Common Stock" && after.get("3050")?.name === "Shareholder Distributions" && after.get("2600")?.name === "Due to Shareholders" && after.get("4000")?.name === "Product Sales");
    check("the new kind's accounts are added", after.get("5210")?.name === "Officer Compensation" && after.get("3100")?.name === "Additional Paid-In Capital" && after.get("1300")?.name === "Inventory" && after.get("6010")?.name === "Shipping & Freight");
    check("an account a person named keeps its name", after.get("6000")?.name === "Food & Produce");
    check("an account with history keeps what it was, though the new chart uses its code for something else", after.get("6200")?.name === "Delivery App Fees");
    check("an account a rule files to keeps what it was too, though no charge has reached it", taught.ok && after.get("6210")?.name === "Kitchen Supplies & Smallwares" && (await db.categoryRule.count({ where: { accountId: smallwares.id } })) === 1, JSON.stringify(taught));
    check("a renamed account keeps the tax line a person gave it", after.get("4000")?.taxLine === "other_income" && after.get("6010")?.taxLine === "cogs");
    check("nothing is removed, and the count of what changed is told", after.size >= before && after.has("2110") && changed.added === after.size - before && changed.renamed >= 4, JSON.stringify(changed));
    const s2 = await db.workspaceSettings.findFirstOrThrow();
    check("the company is the new kind from here on", s2.entityType === "S_CORP" && s2.industry === "RETAIL");
    const again = await setCompanyProfile(db, { entityType: "S_CORP", industry: "RETAIL" });
    check("saying the same again changes nothing", again.added === 0 && again.renamed === 0, JSON.stringify(again));
    const sums = await db.journalLine.aggregate({ _sum: { debitCents: true, creditCents: true } });
    check("the books still balance", sums._sum.debitCents === sums._sum.creditCents);

    console.log("\n— database: an owner's pay, filed by hand —");
    // An S corporation now: a transfer to the owner is a distribution, and her salary outside payroll is filed to 5210 by hand.
    const { recategorizeLine } = await import("@/lib/journalEdits");
    const officerPay = await db.account.findFirstOrThrow({ where: { code: "5210" } });
    const draw = await db.journalLine.findFirstOrThrow({ where: { account: { code: "3050" }, journalEntry: { transaction: { description: "TRANSFER TO JANE DOE" } } } });
    const filed = await recategorizeLine(db, draw.id, officerPay.id);
    check("filing one transfer to an owner as their pay teaches no rule", filed.ok && !filed.learned && (await db.categoryRule.count({ where: { accountId: officerPay.id } })) === 0, JSON.stringify(filed));
    await importStatement(db, { accountId: bank.id, text: "Date,Description,Amount\n2026-04-02,TRANSFER TO JANE DOE,-700.00\n" });
    const next = await db.transaction.findFirstOrThrow({ where: { description: "TRANSFER TO JANE DOE", amountCents: -70_000 }, select: { journalEntry: { select: { lines: { select: { account: { select: { code: true } } } } } } } });
    check("…so the next one is still a distribution", next.journalEntry!.lines.some((l) => l.account.code === "3050"), JSON.stringify(next));

    console.log("\n— database: a company from before business types —");
    const old = await createWorkspace({ slug: `${SLUG}-old`, name: "Verify Startup", ownerEmail: OWNER });
    const oldDb = workspaceDb(old.id);
    const oldChart = await oldDb.account.findMany({ orderBy: { code: "asc" } });
    check("it has the chart it always had, now with tax lines", oldChart.length === DEFAULT_ACCOUNTS.length && oldChart.find((a) => a.code === "5700")?.taxLine === "advertising" && oldChart.find((a) => a.code === "1010")?.name === "Brex Checking" && (await oldDb.workspaceSettings.findFirstOrThrow()).entityType === null);
    const set = await setCompanyProfile(oldDb, { entityType: "LLC_MULTI", industry: "SERVICES" });
    const oldAfter = new Map((await oldDb.account.findMany()).map((a) => [a.code, a.name]));
    check("saying what it is renames the owner's accounts and keeps its banks and the rest", oldAfter.get("3000") === "Member Contributions" && oldAfter.get("3050") === "Member Distributions" && oldAfter.get("5210") === "Guaranteed Payments to Members" && oldAfter.get("4000") === "Service Revenue" && oldAfter.get("1010") === "Brex Checking" && oldAfter.get("3200") === "SAFE Notes" && set.added > 0, JSON.stringify(set));
    await ensureDefaultAccounts(oldDb);
    check("…and the next deploy's top-up leaves it so", (await oldDb.account.count()) === oldAfter.size);

    console.log("\n— database: an account of the company's own where an owner's money would book —");
    const own = await createWorkspace({ slug: `${SLUG}-own`, name: "Verify Own", ownerEmail: OWNER });
    const ownDb = workspaceDb(own.id);
    await ownDb.account.create({ data: { code: "3050", name: "Preferred Stock", type: "EQUITY", normalBalance: "CREDIT" } });
    const refusal = await setCompanyProfile(ownDb, { entityType: "S_CORP", industry: "OTHER" }).then(() => null, (e: Error) => e);
    check("the change is refused, naming the account, and nothing of it is saved", !!refusal && /3050 is “Preferred Stock”/.test(refusal.message) && (await ownDb.workspaceSettings.findFirstOrThrow()).entityType === null && (await ownDb.account.findFirstOrThrow({ where: { code: "3000" } })).name === "Common Stock", refusal?.message);
    check("…a type that doesn't use that code is fine", (await setCompanyProfile(ownDb, { entityType: "C_CORP", industry: "OTHER" })).added > 0);

    console.log("\n— database: who may need a 1099 —");
    const { paymentsByPayee } = await import("@/lib/reports");
    const trade = await createWorkspace({ slug: `${SLUG}-trade`, name: "Verify Plumbing", ownerEmail: OWNER, profile: { entityType: "LLC_SINGLE", industry: "TRADES" } });
    const tradeDb = workspaceDb(trade.id);
    const tradeBank = await tradeDb.account.create({ data: { code: "1100", name: "Chase", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    await importStatement(tradeDb, { accountId: tradeBank.id, text: "Date,Description,Amount\n2026-04-02,ACH BOB TILE WORKS,-8000.00\n" });
    const subs = await tradeDb.account.findFirstOrThrow({ where: { code: "6010" } });
    const paid = await tradeDb.transaction.findFirstOrThrow({ where: { description: "ACH BOB TILE WORKS" }, select: { journalEntry: { select: { lines: { select: { id: true, accountId: true } } } } } });
    await recategorizeLine(tradeDb, paid.journalEntry!.lines.find((l) => l.accountId !== tradeBank.id)!.id, subs.id);
    const payees = await paymentsByPayee(tradeDb, new Date("2026-01-01"), new Date("2026-12-31T23:59:59Z"));
    check("a subcontractor paid from a trade's own account is on the list", subs.taxLine === "contract_labor" && payees.length === 1 && payees[0].totalCents === 800_000 && payees[0].codes.includes("6010"), JSON.stringify(payees));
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
