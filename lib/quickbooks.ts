import { createHash } from "node:crypto";
import type { AccountType } from "@/lib/types";
import { isCardCode, isCurrentAsset, isLongTermLiability, isReservedCode, isRevenueCode, RETAINED_EARNINGS_CODE, UNCATEGORIZED_CODE, UNCATEGORIZED_INCOME_CODE, QBO_REFERENCE_PREFIX, isWiseAccountCode } from "@/lib/accounts";
import { parseStatementAmount, parseStatementDate } from "@/lib/csvImport";
import { formatUSD, toCents } from "@/lib/money";
import { toInputDate } from "@/lib/period";
import { excelSerialDay } from "@/lib/xlsx";

// Moving in from QuickBooks Online, from two reports it exports to Excel or
// CSV: the Journal (every transaction as its debit and credit lines) and the
// Account List (each account's type). Reading them and planning the import are
// here and pure; lib/quickbooksImport.ts writes the plan.
//
// The layouts were read from QuickBooks' own report PDFs and Intuit's help
// pages on 2026-12-19, not from a real .xlsx (none is public), and QuickBooks
// renamed columns when it retired its classic reports in May 2026. So nothing
// is read by position: the header row is found wherever it sits, columns by
// any name they have gone by, amounts as text ("$1,234.56") or numbers, dates
// as text or a spreadsheet's serial day.

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
/** An account's name as a key: case, spacing and the spaces around a sub-account's colon don't matter. */
export const accountKey = (name: string) => norm(name).replace(/\s*:\s*/g, ":");

const JOURNAL_COLUMNS = {
  date: ["date", "transaction date", "trans date"],
  type: ["transaction type", "type"],
  num: ["num", "no.", "no", "number", "ref no.", "ref #"],
  name: ["name", "payee"],
  memo: ["memo/description", "memo", "description", "line description"],
  account: ["account", "account name", "account full name", "full name"],
  debit: ["debit"],
  credit: ["credit"],
} as const;
type JournalColumn = keyof typeof JOURNAL_COLUMNS;

const ACCOUNT_COLUMNS = {
  name: ["full name", "account full name", "account", "account name", "name"],
  type: ["type", "account type"],
  detail: ["detail type"],
  description: ["description"],
  number: ["number", "account #", "account number", "no.", "#"],
} as const;
type AccountColumn = keyof typeof ACCOUNT_COLUMNS;

/** The first row that has every `need` column, with where each known column is. First match wins per column. */
export function findHeader<K extends string>(rows: string[][], columns: Record<K, readonly string[]>, need: K[]): { at: number; col: Partial<Record<K, number>> } | null {
  for (let at = 0; at < Math.min(rows.length, 40); at++) {
    const cells = rows[at].map(norm);
    const col: Partial<Record<K, number>> = {};
    for (const key of Object.keys(columns) as K[]) {
      for (const name of columns[key]) {
        const i = cells.indexOf(name);
        if (i >= 0) {
          col[key] = i;
          break;
        }
      }
    }
    if (need.every((k) => col[k] !== undefined)) return { at, col };
  }
  return null;
}

type QboLine = {
  account: string;
  memo: string;
  debitCents: number;
  creditCents: number;
  /** The account's name as the file has it, when `account` is one the reader made and a later file could make differently: the entry's reference is made from this one. */
  said?: string;
};
export type QboEntry = {
  date: Date;
  type: string;
  num: string;
  name: string;
  lines: QboLine[];
  /** The file's row the entry starts on, counted from 1, for saying where a problem is. */
  row: number;
};
export type QboJournal =
  /** `totalCents`: the Debit column added up as QuickBooks prints it, the figure on the report's last line. */
  | { ok: true; entries: QboEntry[]; totalCents: number }
  | { ok: false; error: string; problems?: string[] };

/**
 * An account's name without QuickBooks Desktop's numbers. With account numbers
 * switched on, Desktop's reports print every level as "62100 · Insurance",
 * and its chart of accounts (.iif) has the name alone, the number in a column
 * of its own: left on, no account in the Journal was in the list.
 */
const unnumbered = (name: string) =>
  name
    .split(":")
    .map((level) => level.replace(/^\s*\d+\s*·\s*(?=\S)/, ""))
    .join(":");

/** A name from a ledger whose accounts have no levels: a colon in it would read as one. */
export const unleveled = (name: string) => name.replace(/\s*:\s*/g, " - ").trim();

const NOT_A_JOURNAL =
  "That isn't a QuickBooks Journal report. In QuickBooks Online open Reports, search for Journal, set the period to All Dates, and export it to Excel or CSV.";

function day(raw: string): Date | null {
  return parseStatementDate(raw, "mdy") ?? excelSerialDay(raw);
}
/** Cents from "$1,234.56", "1234.5" or a spreadsheet's 1234.5600000001; 0 for an empty cell; null when it isn't money. */
export function cents(raw: string | undefined): number | null {
  const v = (raw ?? "").trim();
  if (v === "") return 0;
  const read = parseStatementAmount(v);
  if (read !== null) return read;
  return /^-?\d+(\.\d+)?(e-?\d+)?$/i.test(v) && Number.isFinite(Number(v)) ? toCents(Number(v)) : null;
}
const where = (e: { date: Date; type: string; num: string; row: number }) =>
  `${toInputDate(e.date)}${e.type ? ` ${e.type}` : ""}${e.num ? ` ${e.num}` : ""} (row ${e.row})`;

/** Whether a sheet's rows are the Journal report, or the Account List: for picking the report out of a workbook that has other sheets. */
export const hasJournalHeader = (rows: string[][]) => findHeader<JournalColumn>(rows, JOURNAL_COLUMNS, ["date", "account", "debit", "credit"]) !== null;
export const hasAccountListHeader = (rows: string[][]) => findHeader<AccountColumn>(rows, ACCOUNT_COLUMNS, ["name", "type"]) !== null;

/** The Journal report's rows as balanced entries. Refused whole when any entry can't be read: half a ledger is not the books. */
export function readQboJournal(rows: string[][]): QboJournal {
  const header = findHeader<JournalColumn>(rows, JOURNAL_COLUMNS, ["date", "account", "debit", "credit"]);
  if (!header) return { ok: false, error: NOT_A_JOURNAL };
  const { col } = header;
  const cell = (r: string[], k: JournalColumn) => (col[k] === undefined ? "" : (r[col[k]!] ?? "").trim());
  const entries: QboEntry[] = [];
  const problems: string[] = [];
  let current: QboEntry | null = null;
  let reportTotal: number | null = null;
  // The Debit column as it is printed, negatives as negatives: what the report's own TOTAL adds up.
  let columnDebits = 0;
  for (let i = header.at + 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.every((c) => c.trim() === "")) continue;
    // The report's last line of figures; a footer timestamp may follow. TOTAL
    // is the row's first word and it names no account: a payee or a memo that
    // says "Total" is a line like any other, not the end of the report.
    if (norm(r.find((c) => c.trim() !== "") ?? "") === "total" && !cell(r, "account")) {
      // An empty cell is no figure to hold the lines to, and nor is 0: a
      // spreadsheet whose formulas were never computed stores nothing, or 0,
      // for its totals.
      reportTotal = cents(cell(r, "debit")) || null;
      break;
    }
    const rawDate = cell(r, "date");
    const account = unnumbered(cell(r, "account"));
    const debit = cents(cell(r, "debit"));
    const credit = cents(cell(r, "credit"));
    if (rawDate) {
      const date = day(rawDate);
      if (!date) {
        problems.push(`Row ${i + 1}: “${rawDate}” isn't a date.`);
        current = null;
        continue;
      }
      current = { date, type: cell(r, "type"), num: cell(r, "num"), name: cell(r, "name"), lines: [], row: i + 1 };
      entries.push(current);
    }
    if (debit === null || credit === null) {
      problems.push(`Row ${i + 1}: “${debit === null ? cell(r, "debit") : cell(r, "credit")}” isn't an amount.`);
      continue;
    }
    if (!account) {
      // A transaction's own total line, or QuickBooks' $0.00 line that links a credit to a charge.
      if (cell(r, "memo") && (debit !== 0 || credit !== 0) && !rawDate) problems.push(`Row ${i + 1}: an amount with no account.`);
      continue;
    }
    if (!current) {
      problems.push(`Row ${i + 1}: a line for ${account} before any transaction's date.`);
      continue;
    }
    columnDebits += debit;
    // One side per line, never negative: a negative debit is a credit.
    const net = debit - credit;
    if (net === 0) continue;
    current.lines.push({ account, memo: cell(r, "memo") || current.name, debitCents: net > 0 ? net : 0, creditCents: net < 0 ? -net : 0 });
  }
  const kept = balancedEntries(entries, problems);
  if (problems.length) return { ok: false, error: `${problems.length === 1 ? "One line" : `${problems.length} lines`} of that Journal couldn't be read, so nothing was imported.`, problems: problems.slice(0, 20) };
  if (kept.length === 0) return { ok: false, error: "That Journal has no transactions in it. Set its period to All Dates and export it again." };
  if (reportTotal !== null && reportTotal !== columnDebits) {
    return { ok: false, error: `The Journal's own total is ${formatUSD(reportTotal)} and its lines add up to ${formatUSD(columnDebits)}, so the file was cut short or changed. Export it again.` };
  }
  return { ok: true, entries: kept, totalCents: columnDebits };
}

/** What kind of account a QuickBooks type is here. */
type Kind = { type: AccountType; band: Band; cash?: true };
type Band = "bank" | "currentAsset" | "fixedAsset" | "card" | "liability" | "longTermLiability" | "equity" | "income" | "otherIncome" | "cogs" | "expense";
/** QuickBooks' account types, letters only and lower case ("Accounts receivable (A/R)" → "accountsreceivablear"). */
const QBO_TYPES: Record<string, Kind> = {
  bank: { type: "ASSET", band: "bank", cash: true },
  accountsreceivablear: { type: "ASSET", band: "currentAsset" },
  accountsreceivable: { type: "ASSET", band: "currentAsset" },
  othercurrentassets: { type: "ASSET", band: "currentAsset" },
  othercurrentasset: { type: "ASSET", band: "currentAsset" },
  fixedassets: { type: "ASSET", band: "fixedAsset" },
  fixedasset: { type: "ASSET", band: "fixedAsset" },
  otherassets: { type: "ASSET", band: "fixedAsset" },
  otherasset: { type: "ASSET", band: "fixedAsset" },
  accountspayableap: { type: "LIABILITY", band: "liability" },
  accountspayable: { type: "LIABILITY", band: "liability" },
  creditcard: { type: "LIABILITY", band: "card" },
  othercurrentliabilities: { type: "LIABILITY", band: "liability" },
  othercurrentliability: { type: "LIABILITY", band: "liability" },
  longtermliabilities: { type: "LIABILITY", band: "longTermLiability" },
  longtermliability: { type: "LIABILITY", band: "longTermLiability" },
  equity: { type: "EQUITY", band: "equity" },
  income: { type: "INCOME", band: "income" },
  otherincome: { type: "INCOME", band: "otherIncome" },
  costofgoodssold: { type: "EXPENSE", band: "cogs" },
  expenses: { type: "EXPENSE", band: "expense" },
  expense: { type: "EXPENSE", band: "expense" },
  otherexpense: { type: "EXPENSE", band: "expense" },
  otherexpenses: { type: "EXPENSE", band: "expense" },
};
/** The kind behind a QuickBooks account type's name, however it is spaced or cased; the other ledgers' types are said in these names too (lib/iif.ts, lib/gnucash.ts). */
export function kindOfType(qboType: string): Kind | undefined {
  // One of the table's own: a type named "constructor" is not an account type.
  const key = qboType.toLowerCase().replace(/[^a-z]/g, "");
  return Object.hasOwn(QBO_TYPES, key) ? QBO_TYPES[key] : undefined;
}

/**
 * Checks what a reader made of a ledger, whatever it was read from: entries
 * with no lines are dropped, and one whose debits and credits differ is a
 * problem.
 */
export function balancedEntries(entries: QboEntry[], problems: string[]): QboEntry[] {
  const kept: QboEntry[] = [];
  for (const e of entries) {
    if (e.lines.length === 0) continue;
    const debits = e.lines.reduce((s, l) => s + l.debitCents, 0);
    const credits = e.lines.reduce((s, l) => s + l.creditCents, 0);
    if (debits !== credits) {
      problems.push(`${where(e)}: debits ${formatUSD(debits)} and credits ${formatUSD(credits)} don't match.`);
      continue;
    }
    kept.push(e);
  }
  return kept;
}

/**
 * Where each kind's new accounts get their codes, first range first. The
 * ranges are the ones the figures read a meaning from (lib/accounts.ts): a
 * card in the 2000s is what runway takes off cash (isCardCode), 2500–2599 is
 * long-term (isLongTermLiability), and only 4000–4099 is sales revenue
 * (isRevenueCode) — interest and other income from 4200, or it would be in
 * the revenue headline and come off net burn. Cards start past Ramp's 2010
 * and Mercury's 2020.
 */
const BANDS: Record<Band, Array<[number, number]>> = {
  bank: [[1100, 1199]],
  currentAsset: [[1300, 1499]],
  fixedAsset: [[1500, 1999]],
  card: [[2030, 2099], [2100, 2499]],
  liability: [[2100, 2499], [2700, 2999]],
  longTermLiability: [[2500, 2599]],
  equity: [[3000, 3899]],
  income: [[4000, 4099], [4200, 4899]],
  otherIncome: [[4200, 4899]],
  cogs: [[6000, 6099], [5000, 6899]],
  expense: [[5000, 5999], [6100, 6899]],
};
const FIRST_DIGIT: Record<string, AccountType> = { "1": "ASSET", "2": "LIABILITY", "3": "EQUITY", "4": "INCOME", "5": "EXPENSE", "6": "EXPENSE" };
/**
 * Whether a code says what the kind is. The reports read current from
 * long-term and current from fixed off the code (lib/accounts.ts), so
 * QuickBooks' own number is kept only where it means the same here: a term
 * loan numbered 2700 kept its number and was set against this year's cash.
 */
function codeFits(code: string, band: Band): boolean {
  if (band === "longTermLiability") return isLongTermLiability(code);
  if (band === "card") return isCardCode(code);
  if (band === "liability") return !isLongTermLiability(code) && !isCardCode(code);
  if (band === "income") return isRevenueCode(code);
  if (band === "otherIncome") return !isRevenueCode(code);
  if (band === "bank" || band === "currentAsset") return isCurrentAsset(code);
  if (band === "fixedAsset") return !isCurrentAsset(code);
  return true;
}
/**
 * An account's name here: QuickBooks' full name, readable, within the chart's
 * 80 characters. One too long loses its outermost parents, not its end — the
 * end is what tells two sub-accounts apart.
 */
function nameHere(qboName: string): string {
  const parts = qboName.trim().split(/\s*:\s*/);
  while (parts.length > 1 && parts.join(": ").length > 80) parts.shift();
  return parts.join(": ").slice(0, 80);
}

export type QboAccount = { name: string; kind: Kind; description: string; number: string };
export type QboAccountList = { ok: true; accounts: QboAccount[]; unknownTypes: string[] } | { ok: false; error: string };

/** The Account List report's rows. A type QuickBooks added since is reported, not guessed at. */
export function readQboAccountList(rows: string[][]): QboAccountList {
  const header = findHeader<AccountColumn>(rows, ACCOUNT_COLUMNS, ["name", "type"]);
  if (!header) {
    return { ok: false, error: "That isn't a QuickBooks Account List. In QuickBooks Online open Reports, search for Account List, and export it to Excel or CSV." };
  }
  const { col } = header;
  const cell = (r: string[], k: AccountColumn) => (col[k] === undefined ? "" : (r[col[k]!] ?? "").trim());
  const accounts: QboAccount[] = [];
  const unknown = new Set<string>();
  for (const r of rows.slice(header.at + 1)) {
    const name = cell(r, "name");
    const qboType = cell(r, "type");
    if (!name || !qboType) continue;
    const kind = kindOfType(qboType);
    if (!kind) {
      unknown.add(qboType);
      continue;
    }
    accounts.push({ name, kind, description: cell(r, "description"), number: cell(r, "number") });
  }
  if (accounts.length === 0 && unknown.size === 0) return { ok: false, error: "That Account List has no accounts in it." };
  return { ok: true, accounts, unknownTypes: [...unknown] };
}

export type ExistingAccount = { id: string; code: string; name: string; type: string; isArchived: boolean; currency?: string | null };
export type PlannedAccount =
  | { qboName: string; use: string; code: string; name: string }
  | { qboName: string; use: null; code: string; name: string; type: AccountType; isCash: boolean; description: string | null };
type QboPlan =
  | { ok: true; accounts: PlannedAccount[]; entries: Array<QboEntry & { reference: string }> }
  | { ok: false; error: string; problems?: string[] };

const FEED_HISTORY_CODES = new Set(["1010", "1020", "1090", "1095", "2000", "2010", "2020"]);

/** Accounts every company here has, by the name QuickBooks gives its own. */
const SAME_ACCOUNT: Record<string, string> = {
  "retained earnings": RETAINED_EARNINGS_CODE,
  "opening balance equity": "3950",
  "uncategorized expense": UNCATEGORIZED_CODE,
  "uncategorized income": UNCATEGORIZED_INCOME_CODE,
};

/**
 * A stable name for an entry, so importing the same Journal again — or a
 * longer one that overlaps — adds nothing twice. From what the entry says,
 * not where it sits; `nth` tells two identical entries apart.
 */
function referenceOf(e: QboEntry, nth: number): string {
  const said = [e.date.toISOString().slice(0, 10), e.type, e.num, e.name, ...e.lines.map((l) => `${accountKey(l.said ?? l.account)}|${l.debitCents}|${l.creditCents}`)].join("\n");
  return `${QBO_REFERENCE_PREFIX}${createHash("sha256").update(said).digest("hex").slice(0, 32)}${nth ? `:${nth}` : ""}`;
}
/** Each entry's reference, in the Journal's order. Counted over the whole Journal, so the second of two identical entries keeps its own whichever of them is already in. */
export function qboReferences(journal: QboEntry[]): string[] {
  const seen = new Map<string, number>();
  return journal.map((e) => {
    const base = referenceOf(e, 0);
    const nth = seen.get(base) ?? 0;
    seen.set(base, nth + 1);
    return nth ? referenceOf(e, nth) : base;
  });
}

/** What an entry is called in the books: the memo its journal entry is written with (lib/quickbooksImport.ts). */
export const entryMemo = (e: Pick<QboEntry, "type" | "num" | "name">) => [e.type, e.num ? `#${e.num}` : "", e.name].filter(Boolean).join(" ").slice(0, 200) || "Imported";

/** An entry a move-in wrote before and that still stands, as the books have it. */
export type MovedIn = { reference: string; date: Date; memo: string | null };

/**
 * What has changed at the source since it was last imported, told from a file
 * that covers days already in the books. An entry's reference is made from
 * everything it says, so one corrected in the old books since (an amount, an
 * account or a customer renamed, a column left out of the export) has a new
 * reference, and reads as new: imported, it stood beside the entry it replaced
 * and every figure it touched counted twice.
 *
 * `gone` are the entries the books have for the file's days that the file no
 * longer has as they were. `changed` pairs the ones that can be: the same day,
 * type and number (a journal's own number, from Xero) as an entry of the file
 * that is not in the books, whatever else differs. `fresh` are the file's
 * entries not in the books yet, and `inFile` every reference the file makes.
 */
export function changedSince(fresh: QboEntry[], inFile: Set<string>, standing: MovedIn[]): { gone: MovedIn[]; changed: Array<{ was: MovedIn; now: QboEntry }> } {
  const gone = standing.filter((b) => !inFile.has(b.reference));
  if (gone.length === 0) return { gone, changed: [] };
  const numbered = new Map<string, QboEntry[]>();
  for (const e of fresh) {
    if (!e.num) continue;
    const day = toInputDate(e.date);
    numbered.set(day, [...(numbered.get(day) ?? []), e]);
  }
  const paired = new Set<QboEntry>();
  const changed: Array<{ was: MovedIn; now: QboEntry }> = [];
  for (const was of gone) {
    const memo = was.memo ?? "";
    // The memo opens with the type and number, then the name: "Invoice #1021 Amy's Bird Sanctuary".
    const now = (numbered.get(toInputDate(was.date)) ?? []).find((e) => {
      const head = entryMemo({ type: e.type, num: e.num, name: "" });
      return !paired.has(e) && (memo === head || memo.startsWith(`${head} `));
    });
    if (!now) continue;
    paired.add(now);
    changed.push({ was, now });
  }
  return { gone, changed };
}

/**
 * Which account each of the Journal's accounts books to — one the company
 * has, by name and type, or a new one with a free code in its kind's range —
 * and each entry's reference. Pure: the same files and chart plan the same.
 * `references` are the entries' own when `journal` is part of a longer one
 * (the entries not yet imported), so only the accounts those need are planned.
 */
export function planQboImport(journal: QboEntry[], list: QboAccount[], existing: ExistingAccount[], references: string[] = qboReferences(journal), untypedHelp?: string): QboPlan {
  const listed = new Map(list.map((a) => [accountKey(a.name), a]));
  // An Account List that names sub-accounts without their parents: by last
  // segment, when only one has it. Only entries named that way: one listed
  // under its full path is another account, and lent its kind to any missing
  // account that ended the same — "Payroll:Taxes", off the list, came in as
  // the liability "Liabilities:Taxes" is.
  const byLeaf = new Map<string, QboAccount | null>();
  for (const a of list) {
    const leaf = accountKey(a.name);
    if (leaf.includes(":")) continue;
    byLeaf.set(leaf, byLeaf.has(leaf) ? null : a);
  }
  // Never an account a bank feed books to (Brex, Meow, Wise, Ramp, the Mercury
  // card): those feeds bring their own whole history, and QuickBooks' copy of
  // it on the same account would double it. Mercury checking (1070) may be
  // matched: its feed carries on after imported entries (statementsThrough).
  const usable = existing.filter((a) => !a.isArchived && (a.currency || "USD").toUpperCase() === "USD" && !FEED_HISTORY_CODES.has(a.code) && !isWiseAccountCode(a.code));
  const byName = new Map<string, ExistingAccount[]>();
  for (const a of usable) byName.set(accountKey(a.name), [...(byName.get(accountKey(a.name)) ?? []), a]);
  const byCode = new Map(usable.map((a) => [a.code, a]));
  const taken = new Set(existing.map((a) => a.code));

  const planned = new Map<string, PlannedAccount>();
  const untyped: string[] = [];
  const full: string[] = [];
  for (const e of journal) {
    for (const l of e.lines) {
      const key = accountKey(l.account);
      if (planned.has(key)) continue;
      const info = listed.get(key) ?? byLeaf.get(key.split(":").pop()!) ?? null;
      const same = byCode.get(SAME_ACCOUNT[key] ?? "");
      // Under its name here too: an account this made from a name past 80 characters is on the chart under the shortened one.
      const have = same ?? [...(byName.get(key) ?? []), ...(byName.get(accountKey(nameHere(l.account))) ?? [])].find((a) => !info || a.type === info.kind.type);
      if (have) {
        planned.set(key, { qboName: l.account, use: have.id, code: have.code, name: have.name });
        continue;
      }
      if (!info) {
        untyped.push(l.account);
        continue;
      }
      const own =
        /^\d{4}$/.test(info.number) && FIRST_DIGIT[info.number[0]] === info.kind.type && codeFits(info.number, info.kind.band) && !taken.has(info.number) && !isReservedCode(info.number)
          ? info.number
          : null;
      let code = own;
      for (const [from, to] of own ? [] : BANDS[info.kind.band]) {
        for (let c = from; c <= to && !code; c++) if (!taken.has(String(c)) && !isReservedCode(String(c))) code = String(c);
      }
      if (!code) {
        full.push(l.account);
        continue;
      }
      taken.add(code);
      planned.set(key, {
        qboName: l.account,
        use: null,
        code,
        name: nameHere(l.account),
        type: info.kind.type,
        isCash: info.kind.cash === true,
        description: info.description ? info.description.slice(0, 200) : null,
      });
    }
  }
  if (untyped.length) {
    return {
      ok: false,
      error:
        untypedHelp ??
        `${untyped.length === 1 ? "One account" : `${untyped.length} accounts`} in the Journal ${untyped.length === 1 ? "isn't" : "aren't"} in the Account List, so there is no telling what kind ${untyped.length === 1 ? "it is" : "they are"}. Export the Account List from the same QuickBooks company and add it. One QuickBooks has deleted or made inactive is left off that list: add it on the Chart of accounts under the same name first.`,
      problems: untyped.slice(0, 20),
    };
  }
  // Two names past 80 characters can lose their parents down to the same
  // name: made as one account, the two were merged with no word of it.
  const shortened = new Map<string, string[]>();
  for (const a of planned.values()) {
    if (a.use === null) shortened.set(accountKey(a.name), [...(shortened.get(accountKey(a.name)) ?? []), a.qboName]);
  }
  const alike = [...shortened.values()].filter((names) => names.length > 1).flat();
  if (alike.length) {
    return {
      ok: false,
      error: "These accounts have names longer than 80 characters that shorten to the same name here, so they would become one account. Give each a shorter name in the old books, then export and import again.",
      problems: alike.slice(0, 20),
    };
  }
  if (full.length) {
    return { ok: false, error: "The chart has no free codes left for these accounts. Archive or re-code some on the Chart of accounts, then import again.", problems: full.slice(0, 20) };
  }
  return { ok: true, accounts: [...planned.values()], entries: journal.map((e, i) => ({ ...e, reference: references[i] })) };
}
