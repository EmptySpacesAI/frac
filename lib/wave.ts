import { parseCsv, parseStatementDate, decodeStatement } from "@/lib/csvImport";
import { balancedEntries, cents, kindOfType, unleveled, type QboAccount, type QboEntry, type QboJournal } from "@/lib/quickbooks";
import { Dates1904, DATES_1904, excelSerialDay, looksLikeXlsx, NotASpreadsheet, readXlsx, zipEntries } from "@/lib/xlsx";

// Moving in from Wave: Settings → Other → Data Export emails a ZIP whose
// accounting.csv is the whole ledger, one row per line of each transaction,
// with the kind of every account beside it, so one file is the whole move.
// Reading is here and pure; the plan and the writing are the ones QuickBooks'
// import uses (lib/quickbooksImport.ts).
//
// The columns are as published by people who read their own real exports
// (2026-10); Wave documents none of it. One column's header is a single space,
// so every column is found by its name.

/** Every account type Wave has, by the words the export uses, said as the QuickBooks type names lib/quickbooks.ts knows. */
const ACCOUNT_TYPES: Record<string, string> = {
  "cash and bank": "Bank",
  "money in transit": "Other Current Asset",
  "other short-term asset": "Other Current Asset",
  "system receivable invoice": "Accounts receivable",
  "system receivable non-invoice": "Accounts receivable",
  receivable: "Accounts receivable",
  inventory: "Other Current Asset",
  "vendor prepayments and vendor credits": "Other Current Asset",
  "property, plant, equipment": "Fixed Asset",
  "depreciation and amortization": "Fixed Asset",
  "other long-term asset": "Other Asset",
  "credit card": "Credit Card",
  "system payable bill": "Accounts payable",
  "system payable non-bill": "Accounts payable",
  payable: "Accounts payable",
  "sales tax on sales and purchases": "Other Current Liability",
  "system customer credits": "Other Current Liability",
  "customer prepayments and customer credits": "Other Current Liability",
  "due for payroll": "Other Current Liability",
  "due to you and other business owners": "Other Current Liability",
  "other short-term liability": "Other Current Liability",
  "loan and line of credit": "Long Term Liability",
  "other long-term liability": "Long Term Liability",
  "retained earnings: profit": "Equity",
  "business owner contribution and drawing": "Equity",
  income: "Income",
  discount: "Income",
  "uncategorized income": "Other Income",
  "other income": "Other Income",
  "gain on foreign exchange": "Other Income",
  "cost of goods sold": "Cost of Goods Sold",
  "operating expense": "Expense",
  "payment processing fee": "Expense",
  "payroll expense": "Expense",
  "uncategorized expense": "Expense",
  "loss on foreign exchange": "Other Expense",
};
/** Wave calls accounts of two groups "Transfers", so that one goes by its group. */
const TRANSFERS: Record<string, string> = { asset: "Other Current Asset", equity: "Equity" };
/** The group an account's kind must be in: a type's name alone is not trusted against it. */
const GROUP: Record<string, string> = { asset: "ASSET", liability: "LIABILITY", equity: "EQUITY", income: "INCOME", expense: "EXPENSE" };

const COLUMNS = {
  id: "transaction id",
  date: "transaction date",
  account: "account name",
  description: "transaction description",
  line: "transaction line description",
  debit: "debit amount (two column approach)",
  credit: "credit amount (two column approach)",
  invoice: "invoice number",
  bill: "bill number",
  group: "account group",
  type: "account type",
} as const;
type Column = keyof typeof COLUMNS;
const REQUIRED: Column[] = ["id", "date", "account", "debit", "credit", "group", "type"];

const NOT_WAVE =
  "That isn't Wave's export. In Wave open Settings, then Data Export, choose Export all transactions as CSV, and pick the .zip file Wave emails you, or the accounting.csv inside it.";
const TOO_LARGE = "That Wave export unpacks to more than 24 MB, more than one import takes.";
/**
 * What the ledger in the ZIP may unpack to. One of the most lines an import
 * takes (lib/quickbooksImport.ts) is about 20 MB of Wave's CSV, and read as
 * cells it is many times its size in memory: at 64 MB, a 64 KB ZIP of commas
 * took 1.7 GB, and a crash takes every company's requests with it.
 */
const MAX_CSV_BYTES = 24 * 1024 * 1024;
/** Wave's export has 23. */
const MAX_COLUMNS = 100;
/** A transaction's 19-digit id as a spreadsheet saves it: "1.9044E+18", the same for many transactions. */
const ROUNDED_ID = /^\d(\.\d+)?E\+\d+$/i;

type WaveBooks =
  | { ok: true; journal: Extract<QboJournal, { ok: true }>; accounts: QboAccount[]; unknownTypes: string[] }
  | { ok: false; error: string; problems?: string[] };

/**
 * The ledger's rows: from the ZIP Wave sends, the accounting.csv in it, or the
 * same sheet as Excel. Null when it is none of them. A CSV's blank rows are
 * kept, as a sheet's are, so a row is named by its place in the file.
 */
function rowsOf(bytes: Uint8Array, maxRows: number): string[][] | "too large" | "1904" | null {
  if (!looksLikeXlsx(bytes)) return parseCsv(decodeStatement(bytes), maxRows, MAX_COLUMNS, true);
  try {
    const entries = zipEntries(bytes);
    const ledger = [...entries].find(([name]) => /(^|\/)accounting\.csv$/i.test(name) && !name.startsWith("__MACOSX/"));
    if (ledger) return parseCsv(decodeStatement(ledger[1](MAX_CSV_BYTES)), maxRows, MAX_COLUMNS, true);
    return entries.has("xl/workbook.xml") ? readXlsx(bytes, maxRows) : null;
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ERR_BUFFER_TOO_LARGE") return "too large";
    if (e instanceof Dates1904) return "1904";
    // A damaged file.
    if (e instanceof NotASpreadsheet || e instanceof RangeError || code?.startsWith("Z_")) return null;
    throw e;
  }
}

export function readWave(bytes: Uint8Array, maxRows = Infinity): WaveBooks {
  const rows = rowsOf(bytes, maxRows);
  if (rows === "too large") return { ok: false, error: TOO_LARGE };
  if (rows === "1904") return { ok: false, error: `That workbook ${DATES_1904}` };
  // The headings are the first row with anything in it.
  const top = rows?.findIndex((r) => r.some((c) => c.trim() !== "")) ?? -1;
  if (!rows || top < 0) return { ok: false, error: NOT_WAVE };
  const head = rows[top].map((h) => h.trim().toLowerCase());
  const col = Object.fromEntries((Object.keys(COLUMNS) as Column[]).map((k) => [k, head.indexOf(COLUMNS[k])])) as Record<Column, number>;
  if (REQUIRED.some((k) => col[k] < 0)) return { ok: false, error: NOT_WAVE };
  const cell = (r: string[], k: Column) => (col[k] < 0 ? "" : (r[col[k]] ?? "").trim());

  // Wave keeps accounts of one name and different types apart by an id the
  // export leaves empty, so those are told apart by their type, every one of
  // them: named by which came first, an export a month on could name them the
  // other way round. An entry's reference is made from the name without the
  // type (QboLine.said): an account's namesake, added in Wave after the first
  // import, would otherwise bring that account's whole history in again.
  const typesOf = new Map<string, Set<string>>();
  for (const r of rows.slice(top + 1)) {
    const name = cell(r, "account").toLowerCase();
    typesOf.set(name, (typesOf.get(name) ?? new Set()).add(`${cell(r, "group")}|${cell(r, "type")}`.toLowerCase()));
  }
  const accounts = new Map<string, QboAccount>();
  const unknown = new Set<string>();
  const entries = new Map<string, QboEntry>();
  const problems: string[] = [];
  let debits = 0;
  for (let i = top + 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.every((c) => c.trim() === "")) continue;
    const id = cell(r, "id");
    const account = unleveled(cell(r, "account"));
    const date = parseStatementDate(cell(r, "date")) ?? excelSerialDay(cell(r, "date"));
    const debit = cents(cell(r, "debit"));
    const credit = cents(cell(r, "credit"));
    if (ROUNDED_ID.test(id)) {
      problems.push(`Row ${i + 1}: a spreadsheet rounded this transaction's ID to “${id}”, so it can't be told from others.`);
      continue;
    }
    if (!id || !account || !date || debit === null || credit === null) {
      const what = !id ? "a line with no transaction" : !date ? `“${cell(r, "date")}” isn't a date` : !account ? "a line with no account" : `“${cell(r, debit === null ? "debit" : "credit")}” isn't an amount`;
      problems.push(`Row ${i + 1}: ${what}.`);
      continue;
    }
    const type = cell(r, "type");
    const group = cell(r, "group").toLowerCase();
    const own = (table: Record<string, string>, key: string) => (Object.hasOwn(table, key) ? table[key] : undefined);
    const said = type.toLowerCase() === "transfers" ? own(TRANSFERS, group) : own(ACCOUNT_TYPES, type.toLowerCase());
    const kind = said ? kindOfType(said) : undefined;
    const name = typesOf.get(cell(r, "account").toLowerCase())!.size > 1 ? `${account} (${[cell(r, "group"), type].filter(Boolean).join(", ")})` : account;
    if (!kind || kind.type !== own(GROUP, group)) unknown.add([cell(r, "group"), type].filter(Boolean).join(": "));
    else if (!accounts.has(name)) accounts.set(name, { name, kind, description: "", number: "" });

    let entry = entries.get(id);
    if (!entry) {
      entry = { date, type: "", num: "", name: cell(r, "description"), lines: [], row: i + 1 };
      entries.set(id, entry);
    } else if (entry.date.getTime() !== date.getTime()) {
      problems.push(`Row ${i + 1}: one transaction with two dates.`);
      continue;
    }
    entry.num ||= cell(r, "invoice") || cell(r, "bill");
    const net = debit - credit;
    if (net === 0) continue;
    if (net > 0) debits += net;
    entry.lines.push({ account: name, ...(name === account ? {} : { said: account }), memo: cell(r, "line") || entry.name, debitCents: net > 0 ? net : 0, creditCents: net < 0 ? -net : 0 });
  }
  const kept = balancedEntries([...entries.values()], problems);
  if (problems.length) {
    return {
      ok: false,
      error: `${problems.length === 1 ? "One line" : `${problems.length} lines`} of that export couldn't be read, so nothing was imported. Ask Wave for a fresh export and import it as it arrives, without opening and saving it first.`,
      problems: problems.slice(0, 20),
    };
  }
  if (kept.length === 0) return { ok: false, error: "That Wave export has no transactions in it." };
  return { ok: true, journal: { ok: true, entries: kept, totalCents: debits }, accounts: [...accounts.values()], unknownTypes: [...unknown] };
}
