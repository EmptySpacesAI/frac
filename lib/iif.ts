import { parseStatementAmount, parseStatementDate } from "@/lib/csvImport";
import { balancedEntries, kindOfType, type QboAccount, type QboEntry, type QboJournal } from "@/lib/quickbooks";
import { Refused } from "@/lib/result";

// QuickBooks Desktop's own text format (.iif): tab-separated rows, each
// starting with a keyword, under header rows that start with "!". Desktop
// exports its lists this way (File > Utilities > Export > Lists to IIF Files),
// and the chart of accounts is the one read here, in place of QuickBooks
// Online's Account List. Desktop does not export transactions as IIF (Intuit:
// "You can import transactions but you can't export them"), so its history
// comes from the Journal report like Online's; an IIF that does carry TRNS
// rows was written by another program for import, and is read too.
//
// Read against Intuit's IIF Import Kit (its header help and example files),
// 2026-12-19.

/** Intuit's ACCNTTYPE keywords, said as the QuickBooks type names lib/quickbooks.ts knows. NONPOSTING holds estimates and purchase orders: not the books. */
const ACCOUNT_TYPES: Record<string, string> = {
  AP: "Accounts payable",
  AR: "Accounts receivable",
  BANK: "Bank",
  CCARD: "Credit Card",
  COGS: "Cost of Goods Sold",
  EQUITY: "Equity",
  EXEXP: "Other Expense",
  EXINC: "Other Income",
  EXP: "Expense",
  FIXASSET: "Fixed Asset",
  INC: "Income",
  LTLIAB: "Long Term Liability",
  OASSET: "Other Asset",
  OCASSET: "Other Current Asset",
  OCLIAB: "Other Current Liability",
};
/**
 * Intuit's lists have a few dozen columns. A header row of millions of tabs was
 * searched from its start for every field of every row under it.
 */
const MAX_COLUMNS = 200;
/** The most lines an import takes is a fraction of this (lib/quickbooksImport.ts); a file of nothing but line ends has millions. */
export const MAX_IIF_LINES = 400_000;
/** Transactions that post nothing. */
const NON_POSTING = new Set(["ESTIMATES", "ESTIMATE", "PURCHORD"]);

/** An IIF file starts with a header row: "!" and a keyword, then a tab. */
export function looksLikeIif(text: string): boolean {
  return /^\uFEFF?!(HDR|ACCNT|TRNS|CUST|VEND|CLASS|INVITEM|EMP|OTHERNAME)\t/.test(text.slice(0, 200));
}

type Iif = {
  accounts: QboAccount[];
  unknownTypes: string[];
  /** Null when the file has no transactions in it: a list export. */
  journal: QboJournal | null;
};

/** A field as written: Excel wraps one with a comma in quotes ("9,600.25"). */
const unquote = (v: string) => (/^".*"$/.test(v) ? v.slice(1, -1).replace(/""/g, '"') : v).trim();

/**
 * `work` counts the cells looked at, for the test that holds a file of very
 * wide rows to the column limit.
 */
export function readIif(text: string, work?: { cells: number }): Iif {
  /** Each kind of row's columns, by name: where it is, the first of a name when a header repeats one. */
  const headers = new Map<string, Map<string, number>>();
  const accounts: QboAccount[] = [];
  const unknown = new Set<string>();
  const entries: QboEntry[] = [];
  const problems: string[] = [];
  let sawTransactions = false;
  let current: QboEntry | null = null;
  /** Inside a transaction whose own row couldn't be read: its lines are not problems of their own. */
  let unreadOpen = false;
  let debits = 0;
  const body = text.replace(/^\uFEFF/, "");
  const lineEnd = /\r\n|\r|\n/g;
  // A line at a time, not the whole file split at once: that was an array entry for every line end in it.
  for (let i = 0, from = 0; from <= body.length; i++) {
    if (i >= MAX_IIF_LINES) throw new Refused(`That IIF file has more than ${MAX_IIF_LINES.toLocaleString("en-US")} lines, more than one import takes.`);
    lineEnd.lastIndex = from;
    const end = lineEnd.exec(body);
    const line = body.slice(from, end ? end.index : body.length);
    from = end ? end.index + end[0].length : body.length + 1;
    const cells = line.split("\t", MAX_COLUMNS).map(unquote);
    if (work) work.cells += cells.length;
    const keyword = cells[0];
    if (!keyword) continue;
    if (keyword.startsWith("!")) {
      const places = new Map<string, number>();
      cells.forEach((c, at) => {
        const name = c.toUpperCase();
        if (!places.has(name)) places.set(name, at);
      });
      headers.set(keyword.slice(1), places);
      continue;
    }
    const columns = headers.get(keyword);
    if (!columns) continue;
    const cell = (name: string) => {
      const at = columns.get(name);
      return at === undefined ? "" : (cells[at] ?? "");
    };
    if (keyword === "ACCNT") {
      const name = cell("NAME");
      const type = cell("ACCNTTYPE").toUpperCase();
      if (!name || !type || type === "NONPOSTING") continue;
      const said = Object.hasOwn(ACCOUNT_TYPES, type) ? ACCOUNT_TYPES[type] : undefined;
      const kind = said ? kindOfType(said) : undefined;
      if (!said || !kind) {
        unknown.add(type);
        continue;
      }
      accounts.push({ name, kind, description: cell("DESC"), number: cell("ACCNUM") });
      continue;
    }
    if (keyword === "ENDTRNS") {
      current = null;
      unreadOpen = false;
      continue;
    }
    if (keyword !== "TRNS" && keyword !== "SPL") continue;
    sawTransactions = true;
    if (keyword === "TRNS") {
      const rawDate = cell("DATE");
      const date = parseStatementDate(rawDate, "mdy");
      if (!date) {
        problems.push(`Row ${i + 1}: “${rawDate}” isn't a date.`);
        current = null;
        unreadOpen = true;
        continue;
      }
      unreadOpen = false;
      current = { date, type: cell("TRNSTYPE"), num: cell("DOCNUM"), name: cell("NAME"), lines: [], row: i + 1 };
      if (!NON_POSTING.has(current.type.toUpperCase())) entries.push(current);
    }
    if (!current) {
      // A line under a transaction whose date couldn't be read: that problem is
      // already said. One with no transaction over it at all was dropped
      // without a word, and its amount with it.
      if (!unreadOpen) problems.push(`Row ${i + 1}: a line (SPL) with no transaction (TRNS) above it.`);
      continue;
    }
    if (NON_POSTING.has(current.type.toUpperCase())) continue;
    const account = cell("ACCNT");
    const raw = cell("AMOUNT");
    // Debits positive, credits negative (Intuit's header help for TRNS).
    const amount = raw === "" ? 0 : parseStatementAmount(raw);
    if (amount === null) {
      problems.push(`Row ${i + 1}: “${raw}” isn't an amount.`);
      continue;
    }
    if (amount === 0) continue;
    if (!account) {
      problems.push(`Row ${i + 1}: an amount with no account.`);
      continue;
    }
    if (amount > 0) debits += amount;
    current.lines.push({ account, memo: cell("MEMO") || cell("NAME") || current.name, debitCents: amount > 0 ? amount : 0, creditCents: amount < 0 ? -amount : 0 });
  }
  let journal: QboJournal | null = null;
  if (sawTransactions) {
    const kept = balancedEntries(entries, problems);
    journal = problems.length
      ? { ok: false, error: `${problems.length === 1 ? "One line" : `${problems.length} lines`} of that IIF file couldn't be read, so nothing was imported.`, problems: problems.slice(0, 20) }
      : kept.length === 0
        ? { ok: false, error: "That IIF file has no transactions that post to the books." }
        : { ok: true, entries: kept, totalCents: debits };
  }
  return { accounts, unknownTypes: [...unknown], journal };
}
