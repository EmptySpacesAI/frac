// Any fiscal year: the month a company's year starts in, and everything that
// follows it — YTD and QTD, the year the statements close into retained
// earnings, the ledgers' year-end lines, the Year-end page's year, and which
// hand-made closing entries the statements leave out.
//
//   pnpm run verify:fiscal
//
// The calendar arithmetic and the presets are pure and run in CI's `check`.
// The statements need a local database (CI's db-check has one). Workspaces are
// deleted afterwards.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FISCAL_MONTHS,
  fiscalMonth,
  fiscalQuarterStart,
  fiscalYearDays,
  fiscalYearLabel,
  fiscalYearLastDay,
  fiscalYearOf,
  fiscalYearStart,
  form1099Year,
} from "@/lib/fiscalYear";
import { asOfPresetDate, resolveAsOf, resolvePeriod, toInputDate } from "@/lib/period";
import { baselineWindow } from "@/lib/runway";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `\n       ${detail}`}`);
}

const MIGRATION = readFileSync(join(__dirname, "../prisma/migrations/20261219210000_fiscal_year/migration.sql"), "utf8");
const day = (d: Date) => toInputDate(d);
const on = (y: number, m: number, d: number) => new Date(y, m - 1, d);

function pure() {
  console.log("\n— the fiscal year's days —");
  check("January is the default, and what anything unreadable means", fiscalMonth(undefined) === 1 && fiscalMonth(null) === 1 && fiscalMonth(0) === 1 && fiscalMonth(13) === 1 && fiscalMonth(2.5) === 1 && fiscalMonth(7) === 7);
  check("a calendar year starts Jan 1 and is named for itself", day(fiscalYearStart(on(2026, 12, 19))) === "2026-01-01" && fiscalYearOf(on(2026, 12, 19)) === 2026 && day(fiscalYearLastDay(on(2026, 3, 1))) === "2026-12-31");
  check(
    "a July year: June 30 is the old year's last day, July 1 the new year's first",
    day(fiscalYearStart(on(2026, 6, 30), 7)) === "2025-07-01" && day(fiscalYearStart(on(2026, 7, 1), 7)) === "2026-07-01" && day(fiscalYearLastDay(on(2026, 7, 1), 7)) === "2027-06-30"
  );
  check("…and is named for the calendar year it ends in", fiscalYearOf(on(2026, 6, 30), 7) === 2026 && fiscalYearOf(on(2026, 7, 1), 7) === 2027);
  const fy26 = fiscalYearDays(2026, 7);
  check("the year of a name, first day to last", day(fy26.first) === "2025-07-01" && day(fy26.last) === "2026-06-30" && day(fiscalYearDays(2026).first) === "2026-01-01" && day(fiscalYearDays(2026).last) === "2026-12-31");
  check("a March year ends on Feb 29 in a leap year", day(fiscalYearDays(2024, 3).last) === "2024-02-29" && day(fiscalYearDays(2025, 3).last) === "2025-02-28");
  check("every day of a year names that year, for every start month", FISCAL_MONTHS.every(({ value: m }) => {
    const { first, last } = fiscalYearDays(2026, m);
    return fiscalYearOf(first, m) === 2026 && fiscalYearOf(last, m) === 2026 && fiscalYearOf(new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1), m) === 2027;
  }));
  check(
    "quarters count from the year's first month",
    day(fiscalQuarterStart(on(2026, 2, 15), 7)) === "2026-01-01" && day(fiscalQuarterStart(on(2026, 5, 15), 2)) === "2026-05-01" && day(fiscalQuarterStart(on(2026, 1, 10), 11)) === "2025-11-01" && day(fiscalQuarterStart(on(2026, 5, 15))) === "2026-04-01"
  );
  check("a year's label says FY only when it isn't the calendar year", fiscalYearLabel(2026) === "2026" && fiscalYearLabel(2026, 7) === "FY 2026");
  check("1099s go by calendar year: the one that ends inside the fiscal year", form1099Year(2026) === 2026 && form1099Year(2026, 7) === 2025 && form1099Year(2026, 2) === 2025);

  console.log("\n— the presets —");
  const now = new Date(2026, 11, 19, 15, 0, 0);
  const ytd = resolvePeriod(undefined, undefined, "ytd", "ytd", now, 7);
  const qtd = resolvePeriod(undefined, undefined, "qtd", "ytd", now, 7);
  check("YTD starts on the fiscal year's first day", day(ytd.from) === "2026-07-01" && day(ytd.to) === "2026-12-19" && day(resolvePeriod(undefined, undefined, "ytd", "ytd", now).from) === "2026-01-01");
  check("QTD starts on the fiscal quarter's", day(qtd.from) === "2026-10-01" && day(resolvePeriod(undefined, undefined, "qtd", "ytd", now, 11).from) === "2026-11-01" && day(resolvePeriod(undefined, undefined, "qtd", "ytd", now).from) === "2026-10-01");
  check("dates that are the fiscal YTD read as that preset, and the calendar's don't", resolvePeriod("2026-07-01", "2026-12-19", undefined, "all", now, 7).presetId === "ytd" && resolvePeriod("2026-01-01", "2026-12-19", undefined, "all", now, 7).presetId === "custom");
  check("the balance sheet's Year end is the fiscal year's last day", day(asOfPresetDate("yearEnd", now, 7)) === "2027-06-30" && day(asOfPresetDate("yearEnd", now)) === "2026-12-31" && resolveAsOf("2027-06-30", now, 7).preset === "yearEnd" && resolveAsOf("2026-12-31", now, 7).preset !== "yearEnd");
  const firstMonth = baselineWindow("ytd", new Date(2026, 6, 15), 7);
  const third = baselineWindow("ytd", new Date(2026, 8, 15), 7);
  check("runway's YTD burn follows it: all of last year in the year's first month", day(firstMonth.from) === "2025-07-01" && firstMonth.months === 12 && day(third.from) === "2026-07-01" && third.months === 2, `${day(firstMonth.from)} ${firstMonth.months}, ${day(third.from)} ${third.months}`);

  console.log("\n— the migration —");
  check("the column defaults to January and takes 1 to 12 only", /"fiscalYearStartMonth" INTEGER NOT NULL DEFAULT 1/.test(MIGRATION) && /CHECK \("fiscalYearStartMonth" BETWEEN 1 AND 12\)/.test(MIGRATION) && /SET lock_timeout/.test(MIGRATION));
}

const local = () => /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.APP_DATABASE_URL ?? "");
const SLUG = "zz-fiscal-verify";
const OWNER = "zz-fiscal-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:fiscal");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, setFiscalYearStart } = await import("@/lib/workspaces");
  const { createJournalEntry } = await import("@/lib/journal");
  const { reverseEntry } = await import("@/lib/journalEdits");
  const { updateWorkspaceSettings, fiscalStartMonth } = await import("@/lib/settings");
  const { accountLedger, balanceSheet, generalLedger, openingBalance, trialBalance, yearEnd } = await import("@/lib/reports");
  const { closingEntryIds } = await import("@/lib/balances");
  const { exportReport } = await import("@/lib/exports");
  const { endOfDay } = await import("@/lib/period");

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: SLUG } } })) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    const ws = await createWorkspace({ slug: SLUG, name: "Verify Fiscal", ownerEmail: OWNER, profile: { entityType: "C_CORP", industry: "SERVICES" } });
    const db = workspaceDb(ws.id);
    const bank = await db.account.create({ data: { code: "1100", name: "Chase", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const byCode = async (code: string) => db.account.findFirstOrThrow({ where: { code } });
    const [sales, software, retained] = await Promise.all([byCode("4000"), byCode("5000"), byCode("3900")]);
    const sale = (date: string, cents: number) =>
      createJournalEntry({ date: new Date(date), memo: "sale", lines: [{ accountId: bank.id, debitCents: cents }, { accountId: sales.id, creditCents: cents }] }, db);
    const bill = (date: string, cents: number) =>
      createJournalEntry({ date: new Date(date), memo: "bill", lines: [{ accountId: software.id, debitCents: cents }, { accountId: bank.id, creditCents: cents }] }, db);
    // July years: FY2025 has 1,000 in; FY2026 6,000 in and 500 out; FY2027 300 out.
    await sale("2025-03-10", 100_000);
    await sale("2025-08-05", 200_000);
    await bill("2025-12-20", 50_000);
    await sale("2026-02-10", 400_000);
    await bill("2026-07-15", 30_000);

    const tbRow = async (asOf: string, code: string) => {
      const tb = await trialBalance(db, endOfDay(new Date(asOf)));
      const row = tb.sections.flatMap((s) => s.rows).find((r) => r.code === code);
      return { balanced: tb.balanced, cents: row ? row.creditBal - row.debitBal : 0 };
    };

    console.log("\n— database: a new company's year is the calendar's —");
    check("it starts in January", (await fiscalStartMonth(db)) === 1);
    const calSales = await tbRow("2026-03-31", "4000");
    const calRetained = await tbRow("2026-03-31", "3900");
    check("in March the trial balance shows the sales since Jan 1, the rest retained", calSales.cents === 400_000 && calRetained.cents === 250_000 && calSales.balanced, `${calSales.cents} ${calRetained.cents}`);

    console.log("\n— database: a year that starts in July —");
    const refused = await updateWorkspaceSettings(db, { fiscalYearStartMonth: 13 }).then(() => null, (e: Error) => e);
    check("a thirteenth month is refused by the database", !!refused && (await fiscalStartMonth(db)) === 1);
    await updateWorkspaceSettings(db, { fiscalYearStartMonth: 7 });
    const julSales = await tbRow("2026-03-31", "4000");
    const julRetained = await tbRow("2026-03-31", "3900");
    check("the trial balance shows the sales since July 1, and only the years before in retained earnings", julSales.cents === 600_000 && julRetained.cents === 100_000 && julSales.balanced, `${julSales.cents} ${julRetained.cents}`);
    const march = await balanceSheet(db, endOfDay(new Date("2026-03-31")));
    const july = await balanceSheet(db, endOfDay(new Date("2026-07-31")));
    check("the balance sheet splits equity the same way", march.retainedEarningsCents === 100_000 && march.currentYearEarningsCents === 550_000 && march.balanced, `${march.retainedEarningsCents} ${march.currentYearEarningsCents}`);
    check("…and closes the year on June 30: in July last year's income is retained", july.retainedEarningsCents === 650_000 && july.currentYearEarningsCents === -30_000 && july.balanced && july.totalEquity === march.totalEquity - 30_000, `${july.retainedEarningsCents} ${july.currentYearEarningsCents}`);
    const ye = await yearEnd(db, 2026);
    check("fiscal 2026 runs July 2025 through June 2026, with that year's income", day(ye.from) === "2025-07-01" && day(ye.to) === "2026-06-30" && ye.pnl.netIncome === 550_000 && ye.totalAssets === 650_000, `${day(ye.from)} ${day(ye.to)} ${ye.pnl.netIncome} ${ye.totalAssets}`);
    check("an income account opens the fiscal year at zero and carries the year so far", (await openingBalance(db, sales, new Date("2025-07-01"))) === 0 && (await openingBalance(db, sales, new Date("2026-03-01"))) === 600_000 && (await openingBalance(db, retained, new Date("2026-03-01"))) === 100_000);
    const span = [new Date("2025-01-01"), endOfDay(new Date("2026-12-31"))] as const;
    const ledger = await accountLedger(db, sales, span[0], span[1], { take: 50 });
    check(
      "its ledger closes on each June 30 the period crosses, and ends where the trial balance does",
      ledger.yearCloses.length === 2 && ledger.yearCloses.every((c) => day(c.date).endsWith("-06-30")) && ledger.yearCloses.map((c) => c.year).join() === "2025,2026" && ledger.closingCents === 0 && ledger.closingCents === (await tbRow("2026-12-31", "4000")).cents,
      JSON.stringify(ledger.yearCloses.map((c) => [day(c.date), c.year, c.cents]))
    );
    const gl = await generalLedger(db, span[0], span[1], {});
    const glOf = (code: string) => gl.sections.flatMap((s) => s.accounts).find((a) => a.account.code === code);
    const glCloses = glOf("4000")?.lines.filter((l) => l.yearEnd) ?? [];
    check(
      "the general ledger shows the same closes, and puts the two years' income on 3900",
      glCloses.length === 2 && glCloses.every((l) => day(l.date).endsWith("-06-30")) && glOf("4000")?.closingCents === 0 && glOf("3900")?.closingCents === 650_000 && glOf("3900")?.closingCents === (await tbRow("2026-12-31", "3900")).cents,
      `${glCloses.map((l) => day(l.date)).join()} ${glOf("4000")?.closingCents} ${glOf("3900")?.closingCents}`
    );
    const csv = (await exportReport(db, SLUG, "balance-sheet", { from: new Date(0), to: endOfDay(new Date("2026-07-31")) })).csv;
    check("the balance sheet export names the fiscal years", /Retained Earnings \(through FY 2026\)/.test(csv) && /Current year earnings \(FY 2027\)/.test(csv), csv.split("\r\n").filter((l) => /earnings/i.test(l)).join(" | "));

    console.log("\n— database: a closing entry booked by hand —");
    await createJournalEntry(
      {
        date: new Date("2026-06-30"),
        memo: "Close FY2026",
        lines: [
          { accountId: sales.id, debitCents: 600_000 },
          { accountId: software.id, creditCents: 50_000 },
          { accountId: retained.id, creditCents: 550_000 },
        ],
      },
      db
    );
    const afterClose = await balanceSheet(db, endOfDay(new Date("2026-07-31")));
    check("dated the fiscal year's last day, it is left out: the year isn't closed twice", (await closingEntryIds(db)).size === 1 && afterClose.retainedEarningsCents === 650_000 && afterClose.currentYearEarningsCents === -30_000, `${afterClose.retainedEarningsCents} ${afterClose.currentYearEarningsCents}`);
    const stranded = await setFiscalYearStart(db, 1).then(() => null, (e: Error) => e);
    check(
      "moving the year off it is refused, naming the entry, and the month stays",
      !!stranded && /a closing entry booked by hand/.test(stranded.message) && /Jun 30, 2026/.test(stranded.message) && (await fiscalStartMonth(db)) === 7,
      stranded?.message
    );
    await updateWorkspaceSettings(db, { fiscalYearStartMonth: 1 });
    check("…because on a calendar year June 30 is an ordinary day, and it would count", (await closingEntryIds(db)).size === 0);
    await updateWorkspaceSettings(db, { fiscalYearStartMonth: 7 });
    const closingEntry = await db.journalEntry.findFirstOrThrow({ where: { memo: "Close FY2026" } });
    const reversed = await reverseEntry(db, closingEntry.id);
    await setFiscalYearStart(db, 1).catch((e: Error) => check("no refusal", false, e.message));
    const cal = await balanceSheet(db, endOfDay(new Date("2026-12-31")));
    check("once it is reversed the change goes through, and the two cancel", reversed.ok && (await fiscalStartMonth(db)) === 1 && cal.balanced && cal.retainedEarningsCents + cal.currentYearEarningsCents === 620_000, `${JSON.stringify(reversed)} ${cal.retainedEarningsCents} ${cal.currentYearEarningsCents}`);
    const plain = await createWorkspace({ slug: `${SLUG}-plain`, name: "Verify Fiscal Plain", ownerEmail: OWNER });
    const unbudgeted = await setFiscalYearStart(workspaceDb(plain.id), 10);
    check("a company without one changes its year freely", (await fiscalStartMonth(workspaceDb(plain.id))) === 10);
    const rent = await workspaceDb(plain.id).account.findFirstOrThrow({ where: { type: "EXPENSE" } });
    await workspaceDb(plain.id).budgetLine.create({ data: { year: 2026, accountId: rent.id, monthlyCents: 100 } });
    check("…and is told when it has budgets whose months that moves", !unbudgeted.budgets && (await setFiscalYearStart(workspaceDb(plain.id), 1)).budgets);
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
