// The reports beyond the statements themselves: the P&L beside earlier
// periods, the tax report, budgets, the PDFs a bank is sent, and the 1099 list.
//
//   pnpm run verify:reports
//
// The date arithmetic, the PDF writer and the 1099 rules are pure and run in
// CI's `check`. The figures need a local database (CI's db-check has one).
// Workspaces are deleted afterwards.
import { inflateSync } from "node:zlib";
import { drawTable, fitText, PAGE, Pdf, textWidth, winAnsi, wrapText, type TableRow } from "@/lib/pdf";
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

/** The text drawn on each page of a PDF, in order, and whether its cross-reference table points where it says. */
function readPdf(bytes: Buffer): { pages: Array<Array<{ x: number; y: number; size: number; text: string }>>; offsetsHold: boolean } {
  const raw = bytes.toString("latin1");
  const table = raw.slice(Number(raw.match(/startxref\n(\d+)/)![1]));
  const offsets = [...table.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  const offsetsHold = table.startsWith("xref\n") && offsets.length > 0 && offsets.every((o, i) => raw.startsWith(`${i + 1} 0 obj\n`, o));
  const pages = [...raw.matchAll(/\/Length (\d+) \/Filter \/FlateDecode >>\nstream\n/g)].map((m) => {
    const at = m.index! + m[0].length;
    const ops = inflateSync(bytes.subarray(at, at + Number(m[1]))).toString("latin1");
    return [...ops.matchAll(/ ([\d.]+) Tf ([\d.-]+) ([\d.-]+) Td \(((?:\\.|[^\\)])*)\) Tj/g)].map((t) => ({
      size: Number(t[1]),
      x: Number(t[2]),
      y: PAGE.height - Number(t[3]),
      text: new TextDecoder("windows-1252").decode(Buffer.from(t[4].replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))).replace(/\\(.)/g, "$1"), "latin1")),
    }));
  });
  return { pages, offsetsHold };
}

function pdfs() {
  console.log("\n— the PDF writer —");
  const drawn = (s: string) => new TextDecoder("windows-1252").decode(Buffer.from(winAnsi(s)));
  check("Western European text is exact, with its quotes and dashes", drawn("Café “Zoë” – 100 € Ångström’s") === "Café “Zoë” – 100 € Ångström’s", drawn("Café “Zoë” – 100 € Ångström’s"));
  check("a letter it can't draw loses its accent, then its identity, never the line", drawn("Łódź Şişli → −5") === "Lódz Sisli -> -5" && drawn("東京 Café") === "?? Café" && drawn("a\u200eb\tc") === "ab c", [drawn("Łódź Şişli → −5"), drawn("東京 Café")]);
  // Adobe's own figures: "Hello" is 722+556+222+222+556 thousandths.
  check("widths are Helvetica's", textWidth("Hello", 10) === 22.78 && textWidth("Hello", 10, "bold") === 24.45, [textWidth("Hello", 10), textWidth("Hello", 10, "bold")]);
  const long = "W".repeat(5_000);
  check("text is cut to fit, or wrapped, and never past its width", fitText("Rent", 100, 10) === "Rent" && textWidth(fitText(long, 100, 10), 100 / 10) <= 100 && wrapText(`one two ${long} three`, 100, 10).every((l) => textWidth(l, 10) <= 100));

  const pdf = new Pdf({ title: "Bücher 東京", created: new Date(Date.UTC(2026, 11, 19, 12)) });
  let tops = 0;
  const newPage = () => {
    pdf.addPage();
    tops++;
    pdf.text(50, 50, "HEADING");
    return 70;
  };
  const rows: TableRow[] = [];
  for (let s = 0; s < 12; s++) {
    rows.push({ kind: "section", cells: [`Section ${s}`] });
    for (let i = 0; i < 17; i++) rows.push({ cells: [`Row ${s}.${i}${i % 5 === 0 ? ` ${"with a long name that wraps ".repeat(4)}` : ""} (a\\b)`, "$1,234.56"] });
    rows.push({ kind: "total", cells: [`Total ${s}`, "$99,999,999,999.99"] });
  }
  drawTable(pdf, { x: 50, y: newPage(), bottom: 700, columns: [{ width: 300 }, { width: 70, align: "right" }], rows, newPage });
  const bytes = pdf.finish();
  const read = readPdf(bytes);
  const text = read.pages.flat().map((t) => t.text);
  check("a file a reader can open: header, objects where the table says, an end", bytes.subarray(0, 8).toString() === "%PDF-1.7" && read.offsetsHold && bytes.toString("latin1").trimEnd().endsWith("%%EOF"));
  check("its title keeps every script", bytes.toString("latin1").includes(`<FEFF${[..."Bücher 東京"].map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("").toUpperCase()}>`));
  check("a long table goes on over pages, each with the heading, and loses no row", tops > 3 && read.pages.length === tops && read.pages.every((p) => p[0].text === "HEADING") && text.filter((t) => /^Row \d/.test(t)).length === 12 * 17 && text.filter((t) => /^Total/.test(t)).length === 12, { tops, rows: text.filter((t) => /^Row \d/.test(t)).length });
  check("nothing is drawn below the bottom of the page", read.pages.flat().every((t) => t.y <= 700 && t.y > 0));
  check("a section's heading is never the last thing on a page, nor a total the first", read.pages.every((p) => !/^Section/.test(p.at(-1)!.text) && !/^Total/.test(p[1].text)), read.pages.map((p) => [p[1].text, p.at(-1)!.text]));
  // Every length of list before a one-row section and its totals: wherever the page ends, they go over together.
  const stranded: number[] = [];
  for (let n = 20; n < 60; n++) {
    const doc = new Pdf({ title: "t" });
    const start = () => (doc.addPage(), 70);
    const list: TableRow[] = [...Array.from({ length: n }, (_, i): TableRow => ({ cells: [`Row ${i}`, "1"] })), { kind: "section", cells: ["Expenses"] }, { cells: ["Rent", "1"] }, { kind: "total", cells: ["Total expenses", "1"] }, { kind: "grand", cells: ["Net income", "1"] }];
    drawTable(doc, { x: 50, y: start(), bottom: 700, columns: [{ width: 300 }, { width: 70 }], rows: list, newPage: start });
    const holds = readPdf(doc.finish()).pages.filter((p) => p.some((t) => ["Expenses", "Rent", "Total expenses", "Net income"].includes(t.text)));
    if (holds.length !== 1) stranded.push(n);
  }
  check("a section of one row stays whole, from its heading to the last total", stranded.length === 0, stranded);
  const big = read.pages.flat().filter((t) => t.text === "$99,999,999,999.99");
  check("a figure too wide for its column is drawn smaller, whole", big.length === 12 && big.every((t) => t.size < 9 && t.x >= 350), big[0]);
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
    console.log("\n— database: the statements as PDFs —");
    const { statementsPdf } = await import("@/lib/statementsPdf");
    const { balanceSheet, cashFlow } = await import("@/lib/reports");
    const { formatUSD } = await import("@/lib/money");
    const dollarsOf = (c: number) => (c === 0 ? "—" : formatUSD(c));
    const doc = { company: "Verify Reports", slug: SLUG, from: year.from, to: year.to, today: on("2026-12-31"), created: new Date(Date.UTC(2026, 11, 31)) };
    // A row's label, then its figures, left to right.
    const rowIn = (pages: ReturnType<typeof readPdf>["pages"], label: string) => {
      for (const p of pages) {
        const at = p.findIndex((t) => t.text === label);
        if (at >= 0) return p.slice(at + 1).filter((t) => t.y === p[at].y).map((t) => t.text).join(" | ");
      }
      return "(no such row)";
    };
    const one = await statementsPdf(db, { ...doc, statement: "pnl" });
    const single = readPdf(one.bytes).pages;
    check("the P&L by itself is the page's figures in one column", one.filename === `${SLUG}-profit-and-loss-2026-01-01-to-2026-12-31.pdf` && rowIn(single, "Net income") === dollarsOf(yearPnl.netIncome) && rowIn(single, "Meals & Entertainment") === "$100.01", [one.filename, rowIn(single, "Net income")]);
    const pack = await statementsPdf(db, { ...doc, statement: "package" });
    const pages = readPdf(pack.bytes).pages;
    const before = { from: on("2025-01-01"), to: endOfDay(on("2025-12-31")) };
    const [pnl25, bs26, bs25, cf26, cf25] = [await profitAndLoss(db, before.from, before.to), await balanceSheet(db, year.to), await balanceSheet(db, before.to), await cashFlow(db, year.from, year.to), await cashFlow(db, before.from, before.to)];
    check("the package has a cover and the three statements, the year before beside each", pages[0].some((t) => t.text === "Financial statements") && rowIn(pages.slice(1), "Net income") === `${dollarsOf(yearPnl.netIncome)} | ${dollarsOf(pnl25.netIncome)}`, rowIn(pages.slice(1), "Net income"));
    check("…the balance sheet's two sides", rowIn(pages, "Total assets") === `${dollarsOf(bs26.totalAssets)} | ${dollarsOf(bs25.totalAssets)}` && rowIn(pages, "Total liabilities and equity") === rowIn(pages, "Total assets"), [rowIn(pages, "Total assets"), rowIn(pages, "Total liabilities and equity")]);
    check("…and cash, ending where the next year begins", rowIn(pages, "Cash at the end") === `${dollarsOf(cf26.closingCash)} | ${dollarsOf(cf25.closingCash)}` && cf26.openingCash === cf25.closingCash, rowIn(pages, "Cash at the end"));
    check("every page says what it isn't, and which it is", pages.slice(1).every((p, i) => p.some((t) => t.text.startsWith("Unaudited. Cash basis.")) && p.some((t) => t.text === `Page ${i + 2} of ${pages.length}`)) && pages[0].some((t) => /^Unaudited/.test(t.text)));
    const eur = await db.account.create({ data: { code: "1031", name: "Wise EUR", type: "ASSET", normalBalance: "DEBIT", isCash: true, currency: "EUR" } });
    await createJournalEntry({ date: on("2025-06-01"), memo: "euros", lines: [{ accountId: eur.id, debitCents: 10_000, nativeDebitCents: 9_000, nativeCurrency: "EUR" }, { accountId: bank.id, creditCents: 10_000 }] }, db);
    await createJournalEntry({ date: on("2026-06-01"), memo: "euros spent", lines: [{ accountId: bank.id, debitCents: 10_000 }, { accountId: eur.id, creditCents: 10_000, nativeCreditCents: 9_000, nativeCurrency: "EUR" }] }, db);
    await createJournalEntry({ date: on("2025-06-02"), memo: "Invoice #1", clientReference: "qbo:verify", lines: [{ accountId: bank.id, debitCents: 100 }, { accountId: await idOf("4000"), creditCents: 100 }] }, db);
    const moved = readPdf((await statementsPdf(db, { ...doc, statement: "package" })).bytes).pages;
    const words = (p: (typeof moved)[number]) => p.map((t) => t.text).join(" ");
    check("foreign cash only the earlier column has is still explained", moved.some((p) => /As of Dec 31, 2025: /.test(words(p))) && !moved.some((p) => /As of Dec 31, 2026: /.test(words(p))), moved.map(words)[2]?.slice(-300));
    check("imported history is not called cash basis, on the cover or any page", /can include unpaid invoices/.test(words(moved[0])) && moved.every((p) => /except imported history/.test(words(p))) && !pages.some((p) => /imported/.test(words(p))));
    check("the cover says the books begin partway through the earlier year", pages[0].some((t) => /begin on Mar 5, 2025.*covers only part/.test(t.text)), pages[0].map((t) => t.text));
    check("…and where each statement starts", ["Profit and loss", "Balance sheet", "Cash flow"].every((s) => pages[Number(rowIn([pages[0]], s)) - 1]?.some((t) => t.text === s)));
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
  .then(pdfs)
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
