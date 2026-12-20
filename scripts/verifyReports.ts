// The reports beyond the statements themselves: the P&L beside earlier
// periods, the tax report, budgets, the PDFs a bank is sent, and the 1099 list.
//
//   pnpm run verify:reports
//
// The date arithmetic, the PDF writer and the 1099 rules are pure and run in
// CI's `check`. The figures need a local database (CI's db-check has one).
// Workspaces are deleted afterwards.
import { changeRatio, comparedAs, comparisonsFor } from "@/lib/compare";
import { resolvePeriod, toInputDate } from "@/lib/period";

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
    const all = await exportReport(db, SLUG, "pnl-compared", { from: new Date(2000, 0, 1), to: march.to, presetId: "all" }).then(() => "", (e: Error) => e.message);
    check("all time is refused in words", /nothing before it/.test(all), all);
  } finally {
    await cleanup();
  }
}

Promise.resolve()
  .then(comparisons)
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
