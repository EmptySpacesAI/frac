import { parseNamedDate, parseStatementDate, statementDateOrder, type DateOrder } from "@/lib/csvImport";
import { balancedEntries, cents, findHeader, kindOfType, unleveled, type QboAccount, type QboAccountList, type QboEntry, type QboJournal } from "@/lib/quickbooks";
import { excelSerialDay } from "@/lib/xlsx";

// Moving in from Xero, from two files it exports: the Journal Report (every
// journal with its debit and credit lines) and the chart of accounts (each
// account's type). Reading is here and pure; the plan and the writing are the
// ones QuickBooks' import uses (lib/quickbooksImport.ts).
//
// The Journal Report's columns, its "ID 12 …" heading over each journal and
// its "Total" under it are as published from exports of Xero's demo company
// (2026-09), and the chart's from Xero's own template for importing one. No
// real company's file was at hand. Columns are found by name. The totals are
// skipped, not checked: in Xero's .xlsx they are formulas never computed, and
// read as 0.

/** Xero's account types, said as the QuickBooks type names lib/quickbooks.ts knows. The last few are its own system accounts. */
const ACCOUNT_TYPES: Record<string, string> = {
  // Xero keeps a credit card as a bank account, and its chart says "Bank" for
  // both as far as is known. "Credit Card" is for a chart whose owner has
  // corrected the type in the file (docs/moving-in.md → "Xero").
  bank: "Bank",
  "credit card": "Credit Card",
  "current asset": "Other Current Asset",
  inventory: "Other Current Asset",
  prepayment: "Other Current Asset",
  "accounts receivable": "Accounts receivable",
  "fixed asset": "Fixed Asset",
  "non-current asset": "Other Asset",
  "accounts payable": "Accounts payable",
  "current liability": "Other Current Liability",
  liability: "Other Current Liability",
  "non-current liability": "Long Term Liability",
  equity: "Equity",
  "retained earnings": "Equity",
  revenue: "Income",
  sales: "Income",
  "other income": "Other Income",
  "direct costs": "Cost of Goods Sold",
  expense: "Expense",
  overhead: "Expense",
  depreciation: "Expense",
  "sales tax": "Other Current Liability",
  gst: "Other Current Liability",
  vat: "Other Current Liability",
  "unpaid expense claims": "Other Current Liability",
  historical: "Other Current Liability",
  rounding: "Other Current Liability",
  tracking: "Other Current Liability",
};

const JOURNAL_COLUMNS = {
  date: ["date", "journal date"],
  id: ["journal id", "journal number", "journal no.", "id"],
  account: ["account", "account name"],
  description: ["description", "line description"],
  debit: ["debit", "debit (usd)"],
  credit: ["credit", "credit (usd)"],
} as const;
type JournalColumn = keyof typeof JOURNAL_COLUMNS;

const CHART_COLUMNS = {
  code: ["*code", "code", "account code"],
  name: ["*name", "name", "account name", "account"],
  type: ["*type", "type", "account type"],
  description: ["description"],
} as const;
type ChartColumn = keyof typeof CHART_COLUMNS;

const NOT_A_JOURNAL =
  "That isn't Xero's Journal Report. In Xero open Accounting, Reports, find Journal Report, set the dates to cover everything, and export it to Excel.";
const NOT_A_CHART =
  "That isn't Xero's chart of accounts. In Xero open Accounting, Chart of accounts, and press Export.";

/** A day as Xero writes one: a spreadsheet's date, "7 Oct 2026", "Oct 7, 2026", or slashed in the file's own order. */
function day(raw: string, order: DateOrder): Date | null {
  const named = parseNamedDate(raw);
  return named !== undefined ? named : (parseStatementDate(raw, order) ?? excelSerialDay(raw));
}

/** Whether a sheet's rows are the Journal Report, or the chart: for picking it out of a workbook that has other sheets. */
export const hasXeroJournalHeader = (rows: string[][]) => findHeader<JournalColumn>(rows, JOURNAL_COLUMNS, ["date", "account", "debit", "credit"]) !== null;
export const hasXeroChartHeader = (rows: string[][]) => findHeader<ChartColumn>(rows, CHART_COLUMNS, ["name", "type"]) !== null;

/** The Journal Report's rows as balanced entries, refused whole when any can't be read. */
export function readXeroJournal(rows: string[][]): QboJournal {
  const header = findHeader<JournalColumn>(rows, JOURNAL_COLUMNS, ["date", "account", "debit", "credit"]);
  if (!header) return { ok: false, error: NOT_A_JOURNAL };
  const { col } = header;
  const cell = (r: string[], k: JournalColumn) => (col[k] === undefined ? "" : (r[col[k]!] ?? "").trim());
  const body = rows.slice(header.at + 1);
  const order = statementDateOrder(body.map((r) => cell(r, "date")));
  if (order === null) return { ok: false, error: "Some dates in that file read day first and others month first, so no day in it is certain. Export it from Xero again, to Excel." };

  const entries = new Map<string, QboEntry>();
  const problems: string[] = [];
  let debits = 0;
  let heading: { id: string; name: string } | null = null;
  for (const [i, r] of body.entries()) {
    const at = header.at + 2 + i;
    const first = (r.find((c) => c.trim() !== "") ?? "").trim();
    if (first === "") continue;
    const account = unleveled(cell(r, "account"));
    if (!account) {
      // "ID 12 What it was" opens a journal; "Total" closes one. An amount on any other row is a line we can't place.
      const opens = first.match(/^ID\s+(\S+)\s*(.*)$/i);
      if (opens) heading = { id: opens[1], name: opens[2].trim() };
      else if (!/^total\b/i.test(first) && (cents(cell(r, "debit")) || cents(cell(r, "credit")))) problems.push(`Row ${at}: an amount with no account.`);
      continue;
    }
    const id = cell(r, "id") || heading?.id;
    const date = day(cell(r, "date"), order);
    const debit = cents(cell(r, "debit"));
    const credit = cents(cell(r, "credit"));
    if (!id || !date || debit === null || credit === null) {
      const what = !id ? `a line for ${account} that belongs to no journal` : !date ? `“${cell(r, "date")}” isn't a date` : `“${cell(r, debit === null ? "debit" : "credit")}” isn't an amount`;
      problems.push(`Row ${at}: ${what}.`);
      continue;
    }
    let entry = entries.get(id);
    if (!entry) {
      entry = { date, type: "", num: id, name: heading?.id === id ? heading.name : cell(r, "description"), lines: [], row: at };
      entries.set(id, entry);
    } else if (entry.date.getTime() !== date.getTime()) {
      problems.push(`Row ${at}: journal ${id} has two dates.`);
      continue;
    }
    const net = debit - credit;
    if (net === 0) continue;
    if (net > 0) debits += net;
    entry.lines.push({ account, memo: cell(r, "description") || entry.name, debitCents: net > 0 ? net : 0, creditCents: net < 0 ? -net : 0 });
  }
  const kept = balancedEntries([...entries.values()], problems);
  if (problems.length) return { ok: false, error: `${problems.length === 1 ? "One line" : `${problems.length} lines`} of that Journal Report couldn't be read, so nothing was imported.`, problems: problems.slice(0, 20) };
  if (kept.length === 0) return { ok: false, error: "That Journal Report has no journals in it. Set its dates to cover everything and export it again." };
  return { ok: true, entries: kept, totalCents: debits };
}

/** The chart of accounts. A type Xero added since is reported, not guessed at. */
export function readXeroChart(rows: string[][]): QboAccountList {
  const header = findHeader<ChartColumn>(rows, CHART_COLUMNS, ["name", "type"]);
  if (!header) return { ok: false, error: NOT_A_CHART };
  const { col } = header;
  const cell = (r: string[], k: ChartColumn) => (col[k] === undefined ? "" : (r[col[k]!] ?? "").trim());
  const accounts: QboAccount[] = [];
  const unknown = new Set<string>();
  for (const r of rows.slice(header.at + 1)) {
    const name = unleveled(cell(r, "name"));
    const type = cell(r, "type");
    if (!name || !type) continue;
    const said = Object.hasOwn(ACCOUNT_TYPES, type.toLowerCase()) ? ACCOUNT_TYPES[type.toLowerCase()] : undefined;
    const kind = said ? kindOfType(said) : undefined;
    if (!kind) unknown.add(type);
    else accounts.push({ name, kind, description: cell(r, "description"), number: cell(r, "code") });
  }
  if (accounts.length === 0 && unknown.size === 0) return { ok: false, error: "That chart of accounts has no accounts in it." };
  return { ok: true, accounts, unknownTypes: [...unknown] };
}
