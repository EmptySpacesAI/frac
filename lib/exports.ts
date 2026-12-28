import { onOneSnapshot, type TenantDb } from "@/lib/db";
import { fiscalYearLabel, fiscalYearOf } from "@/lib/fiscalYear";
import { ACCOUNT_TYPE_LABEL } from "@/lib/accounts";
import { ACCOUNT_TYPES } from "@/lib/types";
import { FAR_PAST, toInputDate, type PresetId } from "@/lib/period";
import { budgetReport, type BudgetFigures } from "@/lib/budget";
import { fiscalStartMonth } from "@/lib/settings";
import { form1099Threshold } from "@/lib/form1099Fields";
import { taxReport, taxReportNotes } from "@/lib/taxReport";
import { formatUSD } from "@/lib/money";
import { changeRatio, profitAndLossCompared } from "@/lib/compare";
import { sourceLabel } from "@/lib/types";
import { plainMoney } from "@/lib/currency";
import { NO_ACCRUAL_BY_LABEL, profitAndLossByLabel, type LabelledProfitAndLoss } from "@/lib/labels";
import { LABEL_WORDS } from "@/lib/labelKinds";
import type { Basis } from "@/lib/accrual";
import { QUANTITY_ONE } from "@/lib/documentMath";
import { billSettlements, invoiceSettlements, paidByDocument } from "@/lib/settlements";
import { ASSET_KINDS, assetStandings } from "@/lib/assets";
import { rateOn, tripCents } from "@/lib/mileageRates";
import { closingEntryIds, statementEntries } from "@/lib/balances";
import {
  balanceSheet,
  cashFlow,
  generalLedger,
  ledgerTotals,
  profitAndLoss,
  profitAndLossByMonth,
  paymentsByPayee,
  trialBalance,
  CASH_FLOW_LABEL,
  CASH_FLOW_SECTIONS,
  RETAINED_EARNINGS_CODE,
} from "@/lib/reports";

// The books, as CSV. This is how they leave the building: to the CPA filing
// the 1120, to a spreadsheet, to whoever asks. Every statement page has the
// button; the Year-end page bundles a fiscal year's worth. The figures come
// from lib/reports.ts — the same functions the pages render — so a CSV can
// never say something different from the screen. Amounts are USD dollars
// with two decimals and no symbol, so a spreadsheet reads them as numbers;
// negative is a leading minus.

export type ExportReport =
  | "pnl"
  | "pnl-by-month"
  | "pnl-by-class"
  | "pnl-by-location"
  | "pnl-compared"
  | "balance-sheet"
  | "trial-balance"
  | "general-ledger"
  | "cash-flow"
  | "tax"
  | "budget"
  | "journal"
  | "payees"
  | "assets"
  | "mileage";

const EXPORT_REPORTS: ExportReport[] = [
  "pnl",
  "pnl-by-month",
  "pnl-by-class",
  "pnl-by-location",
  "pnl-compared",
  "balance-sheet",
  "trial-balance",
  "general-ledger",
  "cash-flow",
  "tax",
  "budget",
  "journal",
  "payees",
  "assets",
  "mileage",
];

export const EXPORT_LABEL: Record<ExportReport, string> = {
  pnl: "Profit & loss",
  "pnl-by-month": "Profit & loss by month",
  "pnl-by-class": "Profit & loss by class",
  "pnl-by-location": "Profit & loss by location",
  "pnl-compared": "Profit & loss compared",
  "balance-sheet": "Balance sheet",
  "trial-balance": "Trial balance",
  "general-ledger": "General ledger",
  "cash-flow": "Cash flow",
  tax: "Tax report",
  budget: "Budget against actual",
  journal: "Journal",
  payees: "Payments by payee",
  assets: "Asset register",
  mileage: "Mileage log",
};

/** Balance-sheet reports take one date; the rest take a range (the asset register reads only its end). */
export function isAsOfReport(report: ExportReport): boolean {
  return report === "balance-sheet" || report === "trial-balance";
}

export function isExportReport(s: string): s is ExportReport {
  return (EXPORT_REPORTS as string[]).includes(s);
}

// An export holds a pooled connection in one long transaction
// (EXPORT_SNAPSHOT_MS) and its CSV text in memory, and anyone who can see the
// books can start one, a viewer too: ten at once of a long ledger took every
// connection in the pool, from every company. The app is one process, so a
// count here is enough: one export per company and per person at a time,
// EXPORTS_AT_ONCE in all. Per person as well, or one account with three
// companies holds every slot there is. A slot nobody gave back within
// EXPORT_SLOT_MAX_MS belongs to a download that never finished, and is let go
// rather than held forever.
const EXPORTS_AT_ONCE = 3;
const EXPORT_SLOT_MAX_MS = 15 * 60_000;
type ExportSlot = { since: number; workspaceId: string; userId: string | null };
const exporting = new Set<ExportSlot>();

/**
 * A slot for one export of this company's books — give it back with
 * `release` once the download has finished or failed — or the sentence to
 * answer with (a 429) when there's none. `userId`: who asked, when a person did.
 */
export function claimExport(
  who: string | { workspaceId: string; userId: string },
  now = Date.now()
): { ok: true; release: () => void } | { ok: false; error: string } {
  const { workspaceId, userId } = typeof who === "string" ? { workspaceId: who, userId: null } : who;
  for (const slot of exporting) if (now - slot.since > EXPORT_SLOT_MAX_MS) exporting.delete(slot);
  const running = [...exporting];
  if (running.some((s) => s.workspaceId === workspaceId)) {
    return { ok: false, error: "An export of these books is already running. Try again once it has downloaded." };
  }
  if (userId !== null && running.some((s) => s.userId === userId)) {
    return { ok: false, error: "You have an export running already. Try again once it has downloaded." };
  }
  if (running.length >= EXPORTS_AT_ONCE) return { ok: false, error: "Too many exports are running right now. Try again in a minute." };
  const slot: ExportSlot = { since: now, workspaceId, userId };
  exporting.add(slot);
  // Only its own: one let go as stale is no longer in the set, and another export's may be.
  return { ok: true, release: () => void exporting.delete(slot) };
}

// A reader that takes nothing for this long while its export holds a slot is
// dropped: reading a few bytes a minute kept a slot, and the CSV text waiting
// behind it, for as long as the slot lasts. A minute is the load balancer's
// own patience with a silent connection.
const EXPORT_IDLE_MS = 60_000;
// Handed over this much at a time, so "took nothing" is measured against a
// piece any working connection clears in well under the minute, not against a
// whole ledger enqueued at once.
const EXPORT_PIECE_BYTES = 64 * 1024;

/**
 * A streamed download's body. `next` gives the next bytes, or null at the end;
 * `stop` ends the source early and gives back what it holds, and is called
 * once, when the reader cancels, when `next` throws, or when the reader goes
 * quiet for `idleMs` while `rationed()` says a slot is still held.
 */
export function exportStream(
  source: { next: () => Promise<Uint8Array[] | null>; stop: () => Promise<void>; rationed: () => boolean },
  idleMs = EXPORT_IDLE_MS,
  pieceBytes = EXPORT_PIECE_BYTES
): ReadableStream<Uint8Array> {
  const pending: Uint8Array[] = [];
  let idle: ReturnType<typeof setTimeout> | null = null;
  let over = false;
  const end = async () => {
    over = true;
    pending.length = 0;
    if (idle) clearTimeout(idle);
    await source.stop();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (idle) clearTimeout(idle);
      try {
        while (pending.length === 0) {
          const more = await source.next();
          if (over) return;
          if (more === null) {
            over = true;
            return controller.close();
          }
          for (const part of more) for (let at = 0; at < part.length; at += pieceBytes) pending.push(part.subarray(at, at + pieceBytes));
        }
        const piece = pending.shift();
        if (piece) controller.enqueue(piece);
        if (source.rationed()) {
          idle = setTimeout(() => {
            controller.error(new Error("The download stopped being read."));
            void end().catch((e) => console.error("[export] ending an abandoned download:", e));
          }, idleMs);
          // A timer, not a reason to keep the process alive.
          idle.unref?.();
        }
      } catch (e) {
        if (over) return;
        console.error("[export]", e);
        await end().catch(() => undefined);
        controller.error(e);
      }
    },
    // The download was abandoned: the slot goes back once the source has ended.
    async cancel() {
      if (!over) await end();
    },
  });
}

type Cell = string | number | null | undefined;

export function dollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

// A text cell a spreadsheet could read as a formula gets a leading apostrophe
// — a bank description is untrusted input to whatever opens the file. A plain
// number (an amount, negative or not) is left alone.
function cell(v: Cell): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return String(v);
  const guarded = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

// A UTF-8 byte-order mark, so Excel on Windows reads "€" as "€" (L17).
export const BOM = "﻿";

export function toCsv(rows: Cell[][]): string {
  return rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

type ExportFile = { filename: string; csv: string };

function name(slug: string, report: string, suffix: string): string {
  return `${slug}-${report}-${suffix}.csv`;
}

/** The file says which books it is of; plain is cash. */
const on = (report: string, basis?: Basis) => (basis === "accrual" ? `${report}-accrual` : report);

async function exportProfitAndLoss(db: TenantDb, slug: string, from: Date, to: Date, basis?: Basis): Promise<ExportFile> {
  const r = await profitAndLoss(db, from, to, basis);
  const rows: Cell[][] = [["Section", "Code", "Account", "Amount"]];
  for (const b of r.income) rows.push(["Income", b.code, b.name, dollars(b.amountCents)]);
  rows.push(["Income", "", "Total income", dollars(r.totalIncome)]);
  for (const b of r.expense) rows.push(["Expense", b.code, b.name, dollars(b.amountCents)]);
  rows.push(["Expense", "", "Total expense", dollars(r.totalExpense)]);
  rows.push(["", "", "Net income", dollars(r.netIncome)]);
  return {
    filename: name(slug, on("profit-and-loss", basis), `${toInputDate(from)}-to-${toInputDate(to)}`),
    csv: toCsv(rows),
  };
}

/** A percentage for a spreadsheet: "12.5", or empty where one says nothing (lib/compare.ts → changeRatio). */
const percent = (now: number, was: number): string => {
  const r = changeRatio(now, was);
  return r === null ? "" : (r * 100).toFixed(1);
};

async function exportProfitAndLossCompared(db: TenantDb, slug: string, range: ExportRange): Promise<ExportFile> {
  const r = await profitAndLossCompared(db, { from: range.from, to: range.to, presetId: range.presetId ?? "custom" }, range.basis);
  if (r.comparisons.length === 0) throw new ExportRefused("All time has nothing before it to compare with. Pick a period, then export again.");
  const days = (s: { from: Date; to: Date }) => `${toInputDate(s.from)} to ${toInputDate(s.to)}`;
  const rows: Cell[][] = [
    ["Section", "Code", "Account", days(range), ...r.comparisons.flatMap((c) => [`${c.label} (${days(c.span)})`, "Change", "Change %"])],
  ];
  const line = (section: string, code: string, name: string, v: { amountCents: number; was: number[] }) =>
    rows.push([section, code, name, dollars(v.amountCents), ...v.was.flatMap((w) => [dollars(w), dollars(v.amountCents - w), percent(v.amountCents, w)])]);
  for (const b of r.income) line("Income", b.code, b.name, b);
  line("Income", "", "Total income", r.totalIncome);
  for (const b of r.expense) line("Expense", b.code, b.name, b);
  line("Expense", "", "Total expense", r.totalExpense);
  line("", "", "Net income", r.netIncome);
  return { filename: name(slug, on("profit-and-loss-compared", range.basis), `${toInputDate(range.from)}-to-${toInputDate(range.to)}`), csv: toCsv(rows) };
}

/** Budget beside actual for the month the range ends in, and for its fiscal year through it. */
async function exportBudget(db: TenantDb, slug: string, range: ExportRange): Promise<ExportFile> {
  const r = await budgetReport(db, range.to, await fiscalStartMonth(db));
  const month = toInputDate(r.month.from).slice(0, 7);
  const year = `${toInputDate(r.yearToDate.from)} to ${toInputDate(r.yearToDate.to)}`;
  const rows: Cell[][] = [
    ["Section", "Code", "Account", `${month} budget`, `${month} actual`, "Difference", `${year} budget`, `${year} actual`, "Difference"],
  ];
  const line = (section: string, code: string, name: string, v: BudgetFigures) =>
    rows.push([section, code, name, dollars(v.monthBudget), dollars(v.monthActual), dollars(v.monthActual - v.monthBudget), dollars(v.yearBudget), dollars(v.yearActual), dollars(v.yearActual - v.yearBudget)]);
  for (const b of r.income) line("Income", b.code, b.name, b);
  line("Income", "", "Total income", r.totalIncome);
  for (const b of r.expense) line("Expense", b.code, b.name, b);
  line("Expense", "", "Total expense", r.totalExpense);
  line("", "", "Net income", r.net);
  return { filename: name(slug, "budget", month), csv: toCsv(rows) };
}

/** The year by tax form line: one row per account, with its line and the line's total, then what a reader has to know. */
async function exportTaxReport(db: TenantDb, slug: string, range: ExportRange): Promise<ExportFile> {
  const r = await taxReport(db, range.from, range.to);
  const rows: Cell[][] = [["Form", "Line", "Category", "Section", "Code", "Account", "Amount", "Line total"]];
  const form = r.form?.short ?? "";
  const section = (kind: "INCOME" | "EXPENSE") => (kind === "INCOME" ? "Income" : "Expense");
  for (const l of r.lines)
    for (const c of l.categories)
      for (const a of c.accounts) rows.push([form, l.line ?? "", c.label, section(l.kind), a.code, a.name, dollars(a.amountCents), dollars(l.amountCents)]);
  for (const c of r.offForm)
    for (const a of c.accounts) rows.push([form, "Not on the form", c.label, section(c.kind), a.code, a.name, dollars(a.amountCents), ""]);
  for (const a of r.unassigned) rows.push([form, "No tax line set", "", section(a.kind), a.code, a.name, dollars(a.amountCents), ""]);
  rows.push(["", "", "", "", "", "Net income", dollars(r.netIncome), ""]);
  for (const n of r.notBooked) rows.push([form, n.line, n.label, "Not in the books", "", "", dollars(n.amountCents), ""]);
  rows.push([]);
  for (const n of taxReportNotes(r, formatUSD)) rows.push([`Note: ${n}`]);
  return { filename: name(slug, "tax-report", `${toInputDate(range.from)}-to-${toInputDate(range.to)}`), csv: toCsv(rows) };
}

/** An export that can't be made as asked, and the sentence that says why. */
export class ExportRefused extends Error {}

// Two columns a month in one query, and Postgres takes 1,664 at most: past
// about 830 months a custom period failed with a 500. Fifty years of columns
// is more than any spreadsheet wants anyway.
const MAX_CSV_MONTHS = 600;

async function exportProfitAndLossByMonth(db: TenantDb, slug: string, from: Date, to: Date, basis?: Basis): Promise<ExportFile> {
  // Every month in the period, not the page's last 24 (L65). All time starts
  // at the books' first month rather than two decades of empty columns from
  // FAR_PAST; a period someone picked keeps every month of it.
  let start = from;
  if (from.getTime() <= FAR_PAST.getTime()) {
    const within = { where: { date: { gte: from, lte: to } }, orderBy: { date: "asc" as const }, select: { date: true } };
    const firsts = [await db.journalEntry.findFirst(within)];
    // On accrual an invoice or a bill can come before the first entry.
    if (basis === "accrual") firsts.push(await db.invoice.findFirst(within), await db.bill.findFirst(within));
    const days = firsts.flatMap((f) => (f ? [f.date.getTime()] : []));
    if (days.length) start = new Date(Math.min(...days));
  }
  const months = (to.getFullYear() - start.getFullYear()) * 12 + to.getMonth() - start.getMonth() + 1;
  if (months > MAX_CSV_MONTHS) {
    throw new ExportRefused(
      `That period is ${months.toLocaleString("en-US")} months, and the P&L by month takes ${MAX_CSV_MONTHS} at most — a column each. Pick a shorter period.`
    );
  }
  const r = await profitAndLossByMonth(db, start, to, Infinity, basis);
  return {
    filename: name(slug, on("profit-and-loss-by-month", basis), `${toInputDate(r.months[0] ?? from)}-to-${toInputDate(to)}`),
    csv: toCsv(columnRows(r.months.map((m) => toInputDate(m).slice(0, 7)), r)),
  };
}

async function exportProfitAndLossByLabel(db: TenantDb, slug: string, { from, to, basis }: ExportRange, kind: "CLASS" | "LOCATION"): Promise<ExportFile> {
  if (basis === "accrual") throw new ExportRefused(NO_ACCRUAL_BY_LABEL);
  const r = await profitAndLossByLabel(db, from, to, kind);
  return {
    filename: name(slug, `profit-and-loss-by-${LABEL_WORDS[kind].one}`, `${toInputDate(from)}-to-${toInputDate(to)}`),
    csv: toCsv(columnRows(r.columns.map((c) => c.name), r)),
  };
}

/** A P&L with a column per month, class or location, and a total after them. */
function columnRows(head: string[], r: Pick<LabelledProfitAndLoss, "income" | "expense" | "totals">): Cell[][] {
  const rows: Cell[][] = [["Section", "Code", "Account", ...head, "Total"]];
  const total = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
  for (const b of r.income) rows.push(["Income", b.code, b.name, ...b.amounts.map(dollars), dollars(b.total)]);
  rows.push(["Income", "", "Total income", ...r.totals.income.map(dollars), dollars(total(r.totals.income))]);
  for (const b of r.expense) rows.push(["Expense", b.code, b.name, ...b.amounts.map(dollars), dollars(b.total)]);
  rows.push(["Expense", "", "Total expense", ...r.totals.expense.map(dollars), dollars(total(r.totals.expense))]);
  rows.push(["", "", "Net income", ...r.totals.net.map(dollars), dollars(total(r.totals.net))]);
  return rows;
}

async function exportPayees(db: TenantDb, slug: string, from: Date, to: Date): Promise<ExportFile> {
  const r = await paymentsByPayee(db, from, to);
  // The threshold is a calendar year's, so it says something only of one.
  const threshold = from.getFullYear() === to.getFullYear() ? form1099Threshold(to.getFullYear()).cents : null;
  const rows: Cell[][] = [["Payee", "Example description", "Accounts", "Payments", "Total"]];
  if (threshold !== null) rows[0].push(`$${(threshold / 100).toLocaleString("en-US")} or more`);
  // Part of the total that was billed and not paid the day it was booked
  // (PayeeTotal.billedCents). A 1099 counts what was paid in the year, so such
  // a total can't say "yes" on its own: the 1099s page works those out by hand,
  // and this says to.
  rows[0].push("Billed, not paid that day");
  for (const p of r) {
    const row: Cell[] = [p.payee, p.example, p.codes.join(" "), p.payments, dollars(p.totalCents)];
    if (threshold !== null) row.push(p.billedCents !== 0 ? "check" : p.totalCents >= threshold ? "yes" : "");
    row.push(p.billedCents !== 0 ? dollars(p.billedCents) : "");
    rows.push(row);
  }
  return { filename: name(slug, "payments-by-payee", `${toInputDate(from)}-to-${toInputDate(to)}`), csv: toCsv(rows) };
}

// What a tax preparer fills Form 4562 from: cost, date and what was sold when.
// The depreciation is the books' own, straight-line, and the column says so.
async function exportAssets(db: TenantDb, slug: string, asOf: Date): Promise<ExportFile> {
  const optional = (cents: number | null) => (cents === null ? "" : dollars(cents));
  const rows: Cell[][] = [
    [
      "Asset",
      "Kind",
      "In service",
      "Cost",
      "Life in months",
      "Worth at the end",
      "Taken before these books",
      "Book depreciation to date (straight-line)",
      "Book value",
      "Disposed of",
      "Proceeds",
      "Gain or loss",
      "Account",
    ],
  ];
  for (const { asset: a, ...s } of await assetStandings(db, asOf)) {
    rows.push([
      a.name,
      ASSET_KINDS[a.kind],
      toInputDate(a.inServiceOn),
      dollars(a.costCents),
      a.lifeMonths ?? "",
      dollars(a.salvageCents),
      dollars(a.openingDepreciationCents),
      dollars(s.accumulatedCents),
      dollars(s.bookValueCents),
      a.disposedOn ? toInputDate(a.disposedOn) : "",
      optional(a.proceedsCents),
      optional(s.gainCents),
      `${a.assetAccount.code} ${a.assetAccount.name}`,
    ]);
  }
  return { filename: name(slug, "asset-register", toInputDate(asOf)), csv: toCsv(rows) };
}

// The record the IRS asks for: when, where, how far and what for.
async function exportMileage(db: TenantDb, slug: string, from: Date, to: Date): Promise<ExportFile> {
  const trips = await db.mileageTrip.findMany({ where: { date: { gte: from, lte: to } }, orderBy: [{ date: "asc" }, { id: "asc" }] });
  const rows: Cell[][] = [["Date", "Purpose", "From", "To", "Miles", "Cents a mile", "Amount", "Booked"]];
  for (const t of trips) {
    const rate = rateOn(t.date);
    const cents = tripCents(t);
    rows.push([
      toInputDate(t.date),
      t.purpose,
      t.fromPlace,
      t.toPlace,
      (t.milesTenths / 10).toFixed(1),
      rate ? (rate.tenthCents / 10).toFixed(1) : "",
      cents === null ? "" : dollars(cents),
      t.journalEntryId ? "yes" : "no",
    ]);
  }
  return { filename: name(slug, "mileage", `${toInputDate(from)}-to-${toInputDate(to)}`), csv: toCsv(rows) };
}

async function exportBalanceSheet(db: TenantDb, slug: string, asOf: Date, basis?: Basis): Promise<ExportFile> {
  const [r, fiscalStart] = await Promise.all([balanceSheet(db, asOf, basis), fiscalStartMonth(db)]);
  const year = fiscalYearOf(asOf, fiscalStart);
  const rows: Cell[][] = [["Section", "Code", "Account", "Amount"]];
  for (const b of r.assets) rows.push(["Assets", b.code, b.name, dollars(b.amountCents)]);
  rows.push(["Assets", "", "Total assets", dollars(r.totalAssets)]);
  for (const b of r.currentLiabilities) rows.push(["Current liabilities", b.code, b.name, dollars(b.amountCents)]);
  for (const b of r.longTermLiabilities) rows.push(["Long-term liabilities", b.code, b.name, dollars(b.amountCents)]);
  rows.push(["Liabilities", "", "Total liabilities", dollars(r.totalLiabilities)]);
  for (const b of r.equity) rows.push(["Equity", b.code, b.name, dollars(b.amountCents)]);
  if (r.retainedEarningsCents !== 0) {
    rows.push(["Equity", RETAINED_EARNINGS_CODE, `Retained Earnings (through ${fiscalYearLabel(year - 1, fiscalStart)})`, dollars(r.retainedEarningsCents)]);
  }
  rows.push(["Equity", "", `Current year earnings (${fiscalYearLabel(year, fiscalStart)})`, dollars(r.currentYearEarningsCents)]);
  rows.push(["Equity", "", "Total equity", dollars(r.totalEquity)]);
  rows.push(["", "", "Total liabilities and equity", dollars(r.totalLiabilitiesAndEquity)]);
  if (r.fxNote) rows.push(["Note", "", r.fxNote, ""]);
  return { filename: name(slug, on("balance-sheet", basis), `as-of-${toInputDate(asOf)}`), csv: toCsv(rows) };
}

async function exportTrialBalance(db: TenantDb, slug: string, asOf: Date, basis?: Basis): Promise<ExportFile> {
  const r = await trialBalance(db, asOf, basis);
  const rows: Cell[][] = [["Code", "Account", "Type", "Debit", "Credit"]];
  for (const s of r.sections) {
    for (const b of s.rows) {
      rows.push([
        b.code,
        b.name,
        ACCOUNT_TYPE_LABEL[b.type],
        b.debitBal ? dollars(b.debitBal) : "",
        b.creditBal ? dollars(b.creditBal) : "",
      ]);
    }
  }
  rows.push(["", "Totals", "", dollars(r.totalDebit), dollars(r.totalCredit)]);
  return { filename: name(slug, on("trial-balance", basis), `as-of-${toInputDate(asOf)}`), csv: toCsv(rows) };
}

/**
 * Every line in the period, account by account, with the balance carried in
 * from before the period and running through it — the report a CPA means by
 * "send me the GL". "Balance" is on the account's normal side: a debit-normal
 * account (assets, expenses) grows with debits, a credit-normal one
 * (liabilities, equity, income) with credits.
 */
// Lines per generalLedger call when the CSV walks the ledger: a few thousand
// rows of objects at a time, not a whole ledger's (S91, D3-4). A chunk is
// whole accounts — an account's running balance and year-end rows are worked
// out in one call — so one account past this many lines (the main bank, over
// years) is read as one batch of its own: the bound is the largest account,
// not this number (L57).
const LEDGER_CHUNK_LINES = 5_000;
// The long exports read in several queries, all on one snapshot: walked a page
// at a time, a sync committing between two pages shifted the journal's offsets
// (an entry twice, or not at all) and left the ledger's accounts disagreeing
// (R-M28). What is held until the reader takes it is the CSV text, not the rows.
const EXPORT_SNAPSHOT_MS = 120_000;

/**
 * `produce`'s parts, read on one snapshot, each handed on as soon as it is
 * made rather than when the snapshot ends: an all-time ledger took a minute or
 * more to read and the download sent nothing meanwhile, and the load balancer
 * drops a request idle for 60 s. A reader that stops early still waits here
 * for the snapshot to end, so an export isn't counted done (claimExport) while
 * its transaction still holds a connection.
 */
export async function* snapshotParts<T>(
  db: TenantDb,
  produce: (tx: TenantDb, emit: (part: T) => void) => Promise<void>,
  timeout = EXPORT_SNAPSHOT_MS
): AsyncGenerator<T> {
  const ready: T[] = [];
  const state: { done: boolean; failure: { error: unknown } | null; wake: (() => void) | null } = { done: false, failure: null, wake: null };
  const run = onOneSnapshot(
    db,
    (tx) =>
      produce(tx, (part) => {
        ready.push(part);
        state.wake?.();
      }),
    timeout
  )
    .then(
      () => {
        state.done = true;
      },
      (error: unknown) => {
        state.failure = { error };
      }
    )
    .finally(() => state.wake?.());
  try {
    for (;;) {
      if (ready.length > 0) yield ready.shift()!;
      else if (state.failure) throw state.failure.error;
      else if (state.done) return;
      else await new Promise<void>((resolve) => (state.wake = resolve));
    }
  } finally {
    await run;
  }
}

/**
 * The general ledger as CSV text, a few accounts at a time, in the order the
 * page shows them — the same generalLedger, so the two can't disagree, but
 * never the whole ledger's rows as objects at once: an all-time export on the
 * one small task used to be enough to exhaust its heap (S91). Every chunk is
 * read on one snapshot (R-M28).
 */
export async function* generalLedgerCsv(
  db: TenantDb,
  from: Date,
  to: Date,
  chunkLines = LEDGER_CHUNK_LINES
): AsyncGenerator<string> {
  yield toCsv([["Code", "Account", "Date", "Description", "Memo", "Source", "Debit", "Credit", "Balance (normal side)"]]);
  yield* snapshotParts<string>(db, (tx, emit) => generalLedgerParts(tx, from, to, chunkLines, emit));
}

async function generalLedgerParts(db: TenantDb, from: Date, to: Date, chunkLines: number, emit: (part: string) => void): Promise<void> {
  // The whole ledger's sums once, for every chunk: each chunk read them again,
  // over every account whichever it showed.
  const notClosing = await statementEntries(db);
  const totals = await ledgerTotals(db, from, to, notClosing);
  const countOf = new Map(totals.inPeriod.map((c) => [c.accountId, c._count._all]));
  const ordered = ACCOUNT_TYPES.flatMap((t) => totals.accounts.filter((a) => a.type === t));
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const a of ordered) {
    const n = countOf.get(a.id) ?? 0;
    if (current.length > 0 && size + n > chunkLines) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(a.id);
    size += n;
  }
  if (current.length > 0) chunks.push(current);
  for (const accountIds of chunks) {
    const r = await generalLedger(db, from, to, { accountIds, notClosing, totals });
    const rows: Cell[][] = [];
    for (const s of r.sections) {
      for (const a of s.accounts) {
        rows.push([a.account.code, a.account.name, toInputDate(from), "Opening balance", "", "", "", "", dollars(a.openingCents)]);
        for (const l of a.lines) {
          rows.push([
            a.account.code,
            a.account.name,
            toInputDate(l.date),
            l.description,
            l.memo,
            l.yearEnd ? "Year end" : sourceLabel(l.source),
            l.debitCents ? dollars(l.debitCents) : "",
            l.creditCents ? dollars(l.creditCents) : "",
            dollars(l.running),
          ]);
        }
        rows.push([a.account.code, a.account.name, toInputDate(to), "Closing balance", "", "", "", "", dollars(a.closingCents)]);
      }
    }
    if (rows.length) emit(toCsv(rows));
  }
}

async function collect(chunks: AsyncGenerator<string>): Promise<string> {
  let out = "";
  for await (const c of chunks) out += c;
  return out;
}

async function exportGeneralLedger(db: TenantDb, slug: string, from: Date, to: Date): Promise<ExportFile> {
  return {
    filename: name(slug, "general-ledger", `${toInputDate(from)}-to-${toInputDate(to)}`),
    csv: await collect(generalLedgerCsv(db, from, to)),
  };
}

/** A report that can be long, as chunks of CSV text for a streamed download; null for the short ones. */
export function streamedReport(
  db: TenantDb,
  slug: string,
  report: ExportReport,
  range: { from: Date; to: Date }
): { filename: string; chunks: AsyncGenerator<string> } | null {
  if (report === "general-ledger") {
    return {
      filename: name(slug, "general-ledger", `${toInputDate(range.from)}-to-${toInputDate(range.to)}`),
      chunks: generalLedgerCsv(db, range.from, range.to),
    };
  }
  if (report === "journal") {
    return { filename: name(slug, "journal", `${toInputDate(range.from)}-to-${toInputDate(range.to)}`), chunks: journalCsv(db, range.from, range.to) };
  }
  return null;
}

async function exportCashFlow(db: TenantDb, slug: string, from: Date, to: Date): Promise<ExportFile> {
  const r = await cashFlow(db, from, to);
  const rows: Cell[][] = [["Section", "Code", "Account", "Amount"]];
  rows.push(["", "", "Opening cash", dollars(r.openingCash)]);
  for (const s of CASH_FLOW_SECTIONS) {
    for (const b of r.rows[s]) rows.push([CASH_FLOW_LABEL[s], b.code, b.name, dollars(b.amountCents)]);
    rows.push([CASH_FLOW_LABEL[s], "", `Net ${s}`, dollars(r.totals[s])]);
  }
  rows.push(["", "", "Net change in cash", dollars(r.netChange)]);
  rows.push(["", "", "Closing cash", dollars(r.closingCash)]);
  return { filename: name(slug, "cash-flow", `${toInputDate(from)}-to-${toInputDate(to)}`), csv: toCsv(rows) };
}

/** Every entry in the period as its lines, in date order — the journal itself. */
const JOURNAL_HEADER: Cell[] = [
  "Date",
  "Entry",
  "Description",
  "Entry memo",
  "Source",
  "Code",
  "Account",
  "Debit",
  "Credit",
  "Line memo",
  "Native currency",
  "Native debit",
  "Native credit",
  "FX rate to USD",
];
const JOURNAL_PAGE = 2_000;

/** The journal as CSV text, two thousand entries at a time, oldest first (S91), on one snapshot (R-M28). */
export async function* journalCsv(db: TenantDb, from: Date, to: Date, page = JOURNAL_PAGE): AsyncGenerator<string> {
  yield toCsv([JOURNAL_HEADER]);
  yield* snapshotParts<string>(db, (tx, emit) => journalParts(tx, from, to, page, emit));
}

async function journalParts(db: TenantDb, from: Date, to: Date, page: number, emit: (part: string) => void): Promise<void> {
  // Marked as the Journal page marks them: in the file, but the statements
  // and the ledger leave them out (L65).
  const closing = await closingEntryIds(db);
  // Each page starts after the last entry of the one before, in the order
  // they're read: an offset made Postgres walk every earlier page again, so
  // the last page of a long journal cost as much as the whole of it.
  type Cursor = { date: Date; createdAt: Date; id: string };
  let after: Cursor | null = null;
  for (;;) {
    const entries = await db.journalEntry.findMany({
      where: {
        date: { gte: from, lte: to },
        ...(after
          ? {
              OR: [
                { date: { gt: after.date } },
                { date: after.date, createdAt: { gt: after.createdAt } },
                { date: after.date, createdAt: after.createdAt, id: { gt: after.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      take: page,
      select: {
        id: true,
        date: true,
        createdAt: true,
        memo: true,
        reversesId: true,
        transaction: { select: { description: true, source: true } },
        lines: {
          select: {
            debitCents: true,
            creditCents: true,
            memo: true,
            nativeCurrency: true,
            nativeDebitCents: true,
            nativeCreditCents: true,
            fxRateToUsd: true,
            account: { select: { code: true, name: true } },
          },
          orderBy: [{ debitCents: "desc" }, { creditCents: "asc" }],
        },
      },
    });
    const rows: Cell[][] = [];
    for (const e of entries) {
      for (const l of e.lines) {
        rows.push([
          toInputDate(e.date),
          e.id,
          e.transaction?.description ?? e.memo ?? "",
          // A feed entry's memo starts as the bank's words; once someone
          // edits it, it's the note they wrote for the preparer (A5-26).
          e.transaction && e.memo && e.memo !== e.transaction.description ? e.memo : "",
          closing.has(e.id) ? "Closing entry · not in the statements" : e.reversesId ? "Reversal" : sourceLabel(e.transaction?.source),
          l.account.code,
          l.account.name,
          l.debitCents ? dollars(l.debitCents) : "",
          l.creditCents ? dollars(l.creditCents) : "",
          l.memo ?? "",
          l.nativeCurrency ?? "",
          l.nativeCurrency && l.nativeDebitCents ? plainMoney(l.nativeDebitCents, l.nativeCurrency) : "",
          l.nativeCurrency && l.nativeCreditCents ? plainMoney(l.nativeCreditCents, l.nativeCurrency) : "",
          l.fxRateToUsd ?? "",
        ]);
      }
    }
    if (rows.length) emit(toCsv(rows));
    if (entries.length < page) return;
    const last: Cursor = entries[entries.length - 1];
    after = { date: last.date, createdAt: last.createdAt, id: last.id };
  }
}

async function exportJournal(db: TenantDb, slug: string, from: Date, to: Date): Promise<ExportFile> {
  return { filename: name(slug, "journal", `${toInputDate(from)}-to-${toInputDate(to)}`), csv: await collect(journalCsv(db, from, to)) };
}

/**
 * The invoices and the bills dated in a range, one row a line, for the year-end
 * download: nothing else the company takes away with it has them. None, no file.
 */
export async function documentRegisters(db: TenantDb, slug: string, range: { from: Date; to: Date }): Promise<ExportFile[]> {
  const date = { gte: range.from, lte: range.to };
  const order = [{ date: "asc" as const }, { createdAt: "asc" as const }];
  const account = { select: { code: true, name: true } };
  const [invoices, bills] = await Promise.all([
    db.invoice.findMany({
      where: { date, status: { not: "DRAFT" } },
      orderBy: order,
      select: {
        id: true, number: true, status: true, date: true, dueDate: true, billToName: true, totalCents: true, taxCents: true, customer: { select: { name: true } }, taxAccount: account,
        lines: { orderBy: { position: "asc" }, select: { description: true, quantityMilli: true, unitPriceCents: true, amountCents: true, account } },
      },
    }),
    db.bill.findMany({
      where: { date },
      orderBy: order,
      select: { id: true, vendorName: true, number: true, status: true, date: true, dueDate: true, totalCents: true, lines: { orderBy: { position: "asc" }, select: { description: true, amountCents: true, account } } },
    }),
  ]);
  const [paidIn, paidOut] = [paidByDocument(await invoiceSettlements(db, invoices.map((i) => i.id))), paidByDocument(await billSettlements(db, bills.map((b) => b.id)))];
  const period = `${toInputDate(range.from)}-to-${toInputDate(range.to)}`;
  const out: ExportFile[] = [];
  // What the document comes to is on its first line alone, so a column adds up.
  if (invoices.length) {
    const rows: Cell[][] = [["Number", "Customer", "Dated", "Due", "Status", "Total", "Paid", "Description", "Quantity", "Price", "Amount", "Code", "Account"]];
    for (const i of invoices) {
      const lines = [
        ...i.lines.map((l): Cell[] => [l.description, l.quantityMilli / QUANTITY_ONE, dollars(l.unitPriceCents), dollars(l.amountCents), l.account.code, l.account.name]),
        ...(i.taxCents > 0 ? [["Sales tax", "", "", dollars(i.taxCents), i.taxAccount?.code ?? "", i.taxAccount?.name ?? ""] as Cell[]] : []),
      ];
      lines.forEach((l, n) =>
        rows.push([i.number ?? "", i.billToName ?? i.customer.name, toInputDate(i.date), toInputDate(i.dueDate), i.status.toLowerCase(), n ? "" : dollars(i.totalCents), n ? "" : dollars(paidIn.get(i.id) ?? 0), ...l])
      );
    }
    out.push({ filename: name(slug, "invoices", period), csv: toCsv(rows) });
  }
  if (bills.length) {
    const rows: Cell[][] = [["Vendor", "Number", "Dated", "Due", "Status", "Total", "Paid", "Description", "Amount", "Code", "Account"]];
    for (const b of bills) {
      b.lines.forEach((l, n) =>
        rows.push([b.vendorName, b.number ?? "", toInputDate(b.date), toInputDate(b.dueDate), b.status.toLowerCase(), n ? "" : dollars(b.totalCents), n ? "" : dollars(paidOut.get(b.id) ?? 0), l.description ?? "", dollars(l.amountCents), l.account.code, l.account.name])
      );
    }
    out.push({ filename: name(slug, "bills", period), csv: toCsv(rows) });
  }
  return out;
}

/**
 * The days a report covers. `presetId`: the preset they came from, which
 * decides what a comparison sets them beside (lib/compare.ts). `basis` is for
 * the P&L, balance sheet and trial balance; the rest are the cash books whatever it says.
 */
type ExportRange = { from: Date; to: Date; presetId?: PresetId | null; basis?: Basis };

export async function exportReport(
  db: TenantDb,
  slug: string,
  report: ExportReport,
  range: ExportRange
): Promise<ExportFile> {
  switch (report) {
    case "pnl":
      return exportProfitAndLoss(db, slug, range.from, range.to, range.basis);
    case "pnl-by-month":
      return exportProfitAndLossByMonth(db, slug, range.from, range.to, range.basis);
    case "tax":
      return exportTaxReport(db, slug, range);
    case "budget":
      return exportBudget(db, slug, range);
    case "pnl-compared":
      return exportProfitAndLossCompared(db, slug, range);
    case "pnl-by-class":
      return exportProfitAndLossByLabel(db, slug, range, "CLASS");
    case "pnl-by-location":
      return exportProfitAndLossByLabel(db, slug, range, "LOCATION");
    case "balance-sheet":
      return exportBalanceSheet(db, slug, range.to, range.basis);
    case "trial-balance":
      return exportTrialBalance(db, slug, range.to, range.basis);
    case "general-ledger":
      return exportGeneralLedger(db, slug, range.from, range.to);
    case "cash-flow":
      return exportCashFlow(db, slug, range.from, range.to);
    case "journal":
      return exportJournal(db, slug, range.from, range.to);
    case "payees":
      return exportPayees(db, slug, range.from, range.to);
    case "assets":
      return exportAssets(db, slug, range.to);
    case "mileage":
      return exportMileage(db, slug, range.from, range.to);
  }
}
