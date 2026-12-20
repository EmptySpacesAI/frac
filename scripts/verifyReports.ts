// The reports beyond the statements themselves: the P&L beside earlier
// periods, the tax report, budgets, the PDFs a bank is sent, and the 1099 list.
//
//   pnpm run verify:reports
//
// The date arithmetic, the PDF writer and the 1099 rules are pure and run in
// CI's `check`. The figures need a local database (CI's db-check has one).
// Workspaces are deleted afterwards.
import { changeRatio, comparedAs, comparisonsFor } from "@/lib/compare";
import { fiscalYearChoice, fiscalYearDays } from "@/lib/fiscalYear";
import { budgetBasis, budgetMonth } from "@/lib/budget";
import { monthKey, resolvePeriod, toInputDate } from "@/lib/period";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail: unknown = "") {
  if (ok) pass++;
  else fail++;
  const said = typeof detail === "string" ? detail : JSON.stringify(detail);
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !said ? "" : `\n       ${said}`}`);
}

const on = (s: string) => new Date(`${s}T00:00:00`);

function comparisons() {
  console.log("\n— what a period is compared with —");
  const now = new Date(2026, 11, 19, 15);
  const spans = (preset: string | undefined, fiscal = 1, from?: string, to?: string, at = now) =>
    comparisonsFor(resolvePeriod(from, to, preset, "ytd", at, fiscal)).map((c) => `${c.id} ${toInputDate(c.span.from)}..${toInputDate(c.span.to)}`).join(" | ");
  const is = (name: string, got: string, want: string) => check(name, got === want, got);
  is("a month to date: the same days last month, and last year", spans("month"), "previous 2026-11-01..2026-11-19 | last-year 2025-12-01..2025-12-19");
  is("last month: the whole month before, whatever its length", spans("lastMonth"), "previous 2026-10-01..2026-10-31 | last-year 2025-11-01..2025-11-30");
  is("a quarter to date: the same days into the quarter before", spans("qtd"), "previous 2026-07-01..2026-09-19 | last-year 2025-10-01..2025-12-19");
  is("…also in the quarter's first month, when it is the same days as the month", spans("qtd", 1, undefined, undefined, new Date(2026, 9, 5)), "previous 2026-07-01..2026-07-05 | last-year 2025-10-01..2025-10-05");
  is("a fiscal quarter that began in November steps back to August", spans("qtd", 11), "previous 2026-08-01..2026-09-19 | last-year 2025-11-01..2025-12-19");
  is("a year to date has one thing to compare with: last year's same days", spans("ytd"), "last-year 2025-01-01..2025-12-19");
  is("…the fiscal year's, for a July company", spans("ytd", 7), "last-year 2025-07-01..2025-12-19");
  is("a custom span of whole months steps back by as many", spans(undefined, 1, "2026-02-01", "2026-04-30"), "previous 2025-11-01..2026-01-31 | last-year 2025-02-01..2025-04-30");
  is("any other, by its own days", spans(undefined, 1, "2026-03-10", "2026-03-16"), "previous 2026-03-03..2026-03-09 | last-year 2025-03-10..2025-03-16");
  is("February 29 last year is February 28", spans(undefined, 1, "2024-02-29", "2024-03-06"), "previous 2024-02-22..2024-02-28 | last-year 2023-02-28..2023-03-06");
  is("a whole February in a leap year is compared with a whole one", spans(undefined, 1, "2025-02-01", "2025-02-28"), "previous 2025-01-01..2025-01-31 | last-year 2024-02-01..2024-02-29");
  is("a week ending February 28 is still seven days in a leap year", spans(undefined, 1, "2025-02-22", "2025-02-28"), "previous 2025-02-15..2025-02-21 | last-year 2024-02-22..2024-02-28");
  is("March 30 to date stays inside February", spans("month", 1, undefined, undefined, new Date(2026, 2, 30)), "previous 2026-02-01..2026-02-28 | last-year 2025-03-01..2025-03-30");
  is("all time is compared with nothing", spans("all"), "");
  // A download carries dates; on October 5 they are the month's and the quarter's both.
  const dates = resolvePeriod("2026-10-01", "2026-10-05", undefined, "ytd", new Date(2026, 9, 5));
  check("a link's dates keep the preset they came from, and nothing else is taken for one", dates.presetId === "month" && comparedAs(dates, "qtd").presetId === "qtd" && comparedAs(dates, "nonsense").presetId === "month" && comparedAs(dates, undefined).presetId === "month");
  check("a change is a share of what was, and says nothing from zero or from a loss", changeRatio(150, 100) === 0.5 && changeRatio(50, 100) === -0.5 && changeRatio(100, 0) === null && changeRatio(100, -50) === null);
}

function years() {
  console.log("\n— the years a report can be opened for —");
  const now = new Date(2026, 11, 19);
  const c = (asked: string | undefined, first: string | null, start = 1) => fiscalYearChoice(asked, now, first ? on(first) : null, start);
  check("the last full year unless another the books cover is asked for", c(undefined, "2023-05-01").year === 2025 && c("2024", "2023-05-01").year === 2024 && c("2021", "2023-05-01").year === 2025 && c("2025.5", "2023-05-01").year === 2025);
  check("this year for a company that began in it, and six years at most", c(undefined, "2026-05-01").year === 2026 && c(undefined, "2010-01-01").years.join() === "2026,2025,2024,2023,2022,2021");
  check("a July company is already in fiscal 2027", c(undefined, "2025-08-01", 7).current === 2027 && c(undefined, "2025-08-01", 7).year === 2026);
}

function months() {
  console.log("\n— the month a budget is shown for —");
  const now = new Date(2026, 11, 19);
  const m = (asked: string | undefined, first: string | null = null) => budgetMonth(asked, now, 1, first ? on(first) : null);
  check("the current month, unless one in reach is asked for", monthKey(m(undefined).month) === "2026-12" && monthKey(m("2026-03").month) === "2026-03" && monthKey(m("2026-13").month) === "2026-12" && monthKey(m("2031-01").month) === "2026-12");
  const basis = (first: string, at: Date, year = 2026) => {
    const b = budgetBasis(fiscalYearDays(year), on(first), at);
    return b ? `${toInputDate(b.from)}..${toInputDate(b.to)} ${b.months}` : "none";
  };
  check("books from February 1, seen in June: February through May is four months", basis("2026-02-01", new Date(2026, 5, 10)) === "2026-02-01..2026-05-31 4", basis("2026-02-01", new Date(2026, 5, 10)));
  check("a first month begun late is left out, and one whole month is enough", basis("2026-10-20", now) === "2026-11-01..2026-11-30 1" && basis("2026-12-01", now) === "none" && basis("2020-01-01", now, 2025) === "2025-01-01..2025-12-31 12", basis("2026-10-20", now));
  check("it stops at the end of next year, and at the books' first month", m("2027-12").next === null && m("2025-01").previous === null && monthKey(m("2025-01", "2022-06-03").previous!) === "2024-12" && m("2022-06", "2022-06-03").previous === null);
}

const local = () => /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.APP_DATABASE_URL ?? "");
const SLUG = "zz-reports-verify";
const OWNER = "zz-reports-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:reports");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, deleteWorkspace } = await import("@/lib/workspaces");
  const { createJournalEntry } = await import("@/lib/journal");
  const { profitAndLoss } = await import("@/lib/reports");
  const { profitAndLossCompared } = await import("@/lib/compare");
  const { exportReport } = await import("@/lib/exports");
  const { endOfDay } = await import("@/lib/period");

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: SLUG } } })) await deleteWorkspace(w.id);
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    const ws = await createWorkspace({ slug: SLUG, name: "Verify Reports", ownerEmail: OWNER, profile: { entityType: "SOLE_PROP", industry: "SERVICES" } });
    const db = workspaceDb(ws.id);
    const bank = await db.account.create({ data: { code: "1100", name: "Chase", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const idOf = async (code: string) => (await db.account.findFirstOrThrow({ where: { code } })).id;
    const spend = async (date: string, code: string, cents: number, memo = "bill") =>
      createJournalEntry({ date: on(date), memo, lines: [{ accountId: await idOf(code), debitCents: cents }, { accountId: bank.id, creditCents: cents }] }, db);
    const earn = async (date: string, code: string, cents: number) =>
      createJournalEntry({ date: on(date), memo: "sale", lines: [{ accountId: bank.id, debitCents: cents }, { accountId: await idOf(code), creditCents: cents }] }, db);

    console.log("\n— database: the P&L compared —");
    await earn("2025-03-05", "4000", 80_000);
    await earn("2026-02-10", "4000", 50_000);
    await earn("2026-03-10", "4000", 100_000);
    await spend("2026-02-11", "5400", 4_000);
    await spend("2026-03-11", "5700", 30_000);
    const march = { from: on("2026-03-01"), to: endOfDay(on("2026-03-31")), presetId: "custom" as const };
    const c = await profitAndLossCompared(db, march);
    const plain = await profitAndLoss(db, march.from, march.to);
    const rowOf = (code: string) => [...c.income, ...c.expense].find((r) => r.code === code);
    check("each column is that period's own P&L", c.netIncome.amountCents === plain.netIncome && c.netIncome.amountCents === 70_000 && c.netIncome.was.join() === "46000,80000" && c.totalIncome.was.join() === "50000,80000", c);
    check("an account only an earlier period used is still a row", rowOf("5400")?.amountCents === 0 && rowOf("5400")?.was.join() === "4000,0" && rowOf("5700")?.was.join() === "0,0", c.expense);
    const compared = await exportReport(db, SLUG, "pnl-compared", march);
    const csvLine = (csv: string, has: string) => csv.split("\r\n").find((l) => l.includes(has)) ?? "";
    check(
      "the CSV has the same columns, each with its dates, and no percentage from zero",
      /2026-03-01 to 2026-03-31,Previous period \(2026-02-01 to 2026-02-28\),Change,Change %,Last year \(2025-03-01 to 2025-03-31\)/.test(compared.csv) &&
        csvLine(compared.csv, "Total income") === "Income,,Total income,1000.00,500.00,500.00,100.0,800.00,200.00,25.0" &&
        csvLine(compared.csv, ",5700,") .endsWith("300.00,0.00,300.00,,0.00,300.00,"),
      compared.csv
    );
    console.log("\n— database: the Overview's month —");
    const { overviewFigures } = await import("@/lib/overview");
    await earn("2026-03-12", "4100", 2_500); // cashback: money in, not sales
    await createJournalEntry({ date: on("2026-03-13"), memo: "owner puts money in", lines: [{ accountId: bank.id, debitCents: 900_000 }, { accountId: await idOf("3000"), creditCents: 900_000 }] }, db);
    const onDay = new Date(2026, 2, 20, 12);
    const month = await overviewFigures(db, onDay);
    const monthPnl = await profitAndLoss(db, on("2026-03-01"), endOfDay(onDay));
    check(
      "money in, money out and profit are the month's P&L: other income counts, an owner's money doesn't",
      month.monthUncategorized.in === 0 && month.monthIncomeTotal === 102_500 && month.monthExpenseTotal === 30_000 && month.monthIncomeTotal - month.monthExpenseTotal === monthPnl.netIncome,
      { in: month.monthIncomeTotal, out: month.monthExpenseTotal, pnl: monthPnl.netIncome }
    );
    const loan = await createJournalEntry({ date: on("2026-03-14"), memo: "a loan nobody has filed yet", lines: [{ accountId: bank.id, debitCents: 5_000_000 }, { accountId: await idOf("4990"), creditCents: 5_000_000 }] }, db);
    const unfiled = await overviewFigures(db, onDay);
    check("a deposit nobody has categorized is counted, and said to be", unfiled.monthIncomeTotal === 5_102_500 && unfiled.monthUncategorized.in === 5_000_000, unfiled.monthUncategorized);
    await db.journalEntry.delete({ where: { id: loan.id } });
    console.log("\n— database: the tax report —");
    const { taxReport, taxReportNotes } = await import("@/lib/taxReport");
    const year = { from: on("2026-01-01"), to: endOfDay(on("2026-12-31")) };
    await spend("2026-04-02", "5600", 10_001); // meals: an odd cent, so half has to round
    await spend("2026-04-03", "6900", 7_500); // uncategorized: no tax line
    await spend("2026-04-04", "5900", 1_500); // bank fees: "other", one line with…
    await spend("2026-04-05", "5000", 2_500); // …software
    const ownPay = await db.account.create({ data: { code: "5215", name: "Own pay", type: "EXPENSE", normalBalance: "DEBIT", taxLine: "owner_pay" } });
    await createJournalEntry({ date: on("2026-04-06"), memo: "pay", lines: [{ accountId: ownPay.id, debitCents: 20_000 }, { accountId: bank.id, creditCents: 20_000 }] }, db);
    const t = await taxReport(db, year.from, year.to);
    const lineOf = (l: string) => t.lines.find((x) => x.line === l);
    check("a sole proprietor's year is on Schedule C, down the form", t.form?.id === "SCHEDULE_C" && t.lines.map((l) => l.line).join() === "line 1,line 6,line 8,line 18,line 24b,line 27b", t.lines.map((l) => l.line));
    check("accounts that share a line are added up on it", lineOf("line 27b")?.amountCents === 4_000 && lineOf("line 27b")?.categories[0].accounts.map((a) => a.code).join() === "5000,5900", lineOf("line 27b"));
    check("the owner's own pay is on no line of Schedule C, and says so", t.offForm.length === 1 && t.offForm[0].category === "owner_pay" && t.offForm[0].amountCents === 20_000, t.offForm);
    check("an account with no tax line is flagged, not dropped", t.unassigned.map((a) => a.code).join() === "6900", t.unassigned);
    const signed = (rows: Array<{ kind: string; amountCents: number }>) => rows.reduce((s, r) => s + (r.kind === "INCOME" ? r.amountCents : -r.amountCents), 0);
    const yearPnl = await profitAndLoss(db, year.from, year.to);
    check("everything on the P&L is on the report once", t.netIncome === yearPnl.netIncome && signed([...t.lines, ...t.offForm, ...t.unassigned]) === yearPnl.netIncome, { t: t.netIncome, p: yearPnl.netIncome });
    const notes = taxReportNotes(t, (c) => (c / 100).toFixed(2)).join("\n");
    check("meals stay whole, with half of them only mentioned", lineOf("line 24b")?.amountCents === 10_001 && /Meals are 100\.01 here.*50\.01.*has not been applied/.test(notes), notes);
    await earn("2026-04-07", "4900", 300); // where the feeds book interest
    const withInterest = await taxReport(db, year.from, year.to);
    check("interest the feeds put in Other Income is said to belong elsewhere", !taxReportNotes(t, String).some((n) => /4900/.test(n)) && taxReportNotes(withInterest, String).some((n) => /4900.*Schedule B/.test(n)));
    await db.journalEntry.deleteMany({ where: { date: on("2026-04-07") } });
    const taxCsv = await exportReport(db, SLUG, "tax", year);
    check("the CSV has the line, the account, and the flagged account", taxCsv.csv.includes("Schedule C,line 8,Advertising,Expense,5700,") && taxCsv.csv.includes("No tax line set,,Expense,6900,") && taxCsv.csv.includes("Net income"), taxCsv.csv);
    const older = await taxReport(db, on("2025-01-01"), endOfDay(on("2025-12-31")));
    check("a year whose form isn't the one the lines were read from says to check", taxReportNotes(older, String).some((n) => /2026 Schedule C.*2025 form/.test(n)) && !taxReportNotes(t, String).some((n) => /Check them against it/.test(n)));
    await db.workspaceSettings.updateMany({ data: { entityType: "C_CORP" } });
    const corp = await taxReport(db, year.from, year.to);
    check("the same books as a C corporation go on Form 1120, owner's pay included", corp.form?.id === "FORM_1120" && corp.offForm.length === 0 && corp.lines.find((l) => l.line === "line 12")?.amountCents === 20_000, corp.lines);
    await db.workspaceSettings.updateMany({ data: { entityType: "NONPROFIT" } });
    const charity = await taxReport(db, year.from, year.to);
    check("a nonprofit has no form: grouped by kind, and told why", charity.form === null && charity.noForm === "nonprofit" && charity.netIncome === t.netIncome && charity.lines.every((l) => l.line === null && l.categories.length === 1), charity);
    await db.workspaceSettings.updateMany({ data: { entityType: "SOLE_PROP" } });
    console.log("\n— database: the budget —");
    const { budgetAccounts, budgetReport, setBudget } = await import("@/lib/budget");
    // Seen from June 10, 2026. 2025's books begin on March 5 with one $800 sale: ten months of them.
    const june = new Date(2026, 5, 10);
    const accts = await budgetAccounts(db, 2027, 1, june);
    const acct = (code: string) => accts.find((a) => a.code === code);
    const sinceFirst = await budgetAccounts(db, 2026, 1, june);
    check("last year's average is over the whole months the books cover", sinceFirst.find((a) => a.code === "4000")?.lastYearCents === 8_000, sinceFirst.find((a) => a.code === "4000"));
    check("a year still running is averaged over its whole months alone", acct("4000")?.lastYearCents === 30_000 && acct("5700")?.lastYearCents === 6_000, [acct("4000"), acct("5700")]);
    check("no budget is offered for what waits for a category, nor for a bank", !acct("6900") && !acct("4990") && !acct("1100"));
    const [sales, ads, fees] = [await idOf("4000"), await idOf("5700"), await idOf("5900")];
    const wrote = await setBudget(db, 2026, [{ accountId: sales, monthlyCents: 60_000 }, { accountId: ads, monthlyCents: 20_000 }, { accountId: fees, monthlyCents: 0 }]);
    check("saving counts what changed: an empty line is none", wrote === 2 && (await setBudget(db, 2026, [{ accountId: sales, monthlyCents: 60_000 }])) === 0, wrote);
    const b = await budgetReport(db, on("2026-03-15"), 1);
    const bRow = (code: string) => [...b.income, ...b.expense].find((r) => r.code === code);
    check("a month beside its budget, and the year through it at three months of it", bRow("5700")?.monthBudget === 20_000 && bRow("5700")?.monthActual === 30_000 && bRow("5700")?.yearBudget === 60_000 && bRow("4000")?.yearActual === 150_000, b);
    const throughMarch = await profitAndLoss(db, on("2026-01-01"), endOfDay(on("2026-03-31")));
    check("an unbudgeted account is still a row, so the actuals are the P&L's", bRow("5400")?.yearBudget === 0 && bRow("5400")?.yearActual === 4_000 && b.net.yearActual === throughMarch.netIncome && b.net.yearBudget === 120_000, { net: b.net, pnl: throughMarch.netIncome });
    const july = await budgetReport(db, on("2026-03-15"), 7);
    check("a July company's March is nine months into fiscal 2026", july.year === 2026 && july.yearToDate.months === 9 && toInputDate(july.yearToDate.from) === "2025-07-01", july.yearToDate);
    const refused = await setBudget(db, 2026, [{ accountId: ads, monthlyCents: 1 }, { accountId: bank.id, monthlyCents: 5 }]).then(() => "", (e: Error) => e.message);
    const kept = await db.budgetLine.findFirst({ where: { accountId: ads } });
    check("a bank account is refused, and nothing of that save is kept", /neither income nor an expense/.test(refused) && kept?.monthlyCents === 20_000, { refused, kept: kept?.monthlyCents });
    await Promise.all([1, 2, 3, 4].map((n) => setBudget(db, 2026, [{ accountId: fees, monthlyCents: n * 100 }])));
    check("four people saving at once leave one line, and no error", (await db.budgetLine.count({ where: { accountId: fees } })) === 1);
    await setBudget(db, 2026, [{ accountId: fees, monthlyCents: 0 }]);
    check("zero takes a budget away", (await db.budgetLine.count({ where: { accountId: fees } })) === 0);
    const old = await db.account.create({ data: { code: "5999", name: "Old program", type: "EXPENSE", normalBalance: "DEBIT" } });
    await setBudget(db, 2026, [{ accountId: old.id, monthlyCents: 100 }]);
    await db.account.update({ where: { id: old.id }, data: { isArchived: true } });
    const raised = await setBudget(db, 2026, [{ accountId: old.id, monthlyCents: 200 }]).then(() => "", (e: Error) => e.message);
    const offered = (await budgetAccounts(db, 2026, 1, june)).find((a) => a.id === old.id);
    check("an archived account is offered only to take its budget away", offered?.isArchived === true && /archived/.test(raised) && (await setBudget(db, 2026, [{ accountId: old.id, monthlyCents: 0 }])) === 1 && !(await budgetAccounts(db, 2026, 1, june)).some((a) => a.id === old.id), raised);
    const budgetCsv = await exportReport(db, SLUG, "budget", march);
    check("the CSV is the same table", csvLine(budgetCsv.csv, ",5700,").endsWith("200.00,300.00,100.00,600.00,300.00,-300.00"), budgetCsv.csv);
    const all = await exportReport(db, SLUG, "pnl-compared", { from: new Date(2000, 0, 1), to: march.to, presetId: "all" }).then(() => "", (e: Error) => e.message);
    check("all time is refused in words", /nothing before it/.test(all), all);
  } finally {
    await cleanup();
  }
}

Promise.resolve()
  .then(comparisons)
  .then(years)
  .then(months)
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
