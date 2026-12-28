import { createHash } from "node:crypto";
import type { WorkspaceDb } from "@/lib/db";
import { bankOfAccount, isCashAccount, MERCURY_CHECKING_CODE, QBO_REFERENCE_PREFIX } from "@/lib/accounts";
import { mercuryIsLive } from "@/lib/settings";
import { buildCategorizer } from "@/lib/categorize";
import { bookFeedTransactions, type FeedBooking } from "@/lib/feedBooking";
import { booksLockedThrough, isLocked } from "@/lib/lock";
import { normalizeText } from "@/lib/categorize/normalize";
import { existingExternalIds } from "@/lib/sync";
import { autoMatchTransfers } from "@/lib/transfers";
import { bookDepreciation } from "@/lib/assets";
import { splitLoanPayments } from "@/lib/loans";
import { DAY_MS, FAR_PAST, toInputDate } from "@/lib/period";
import { statementLines } from "@/lib/statementLines";
import { looksLikeOfx, readOfx } from "@/lib/ofx";
import { simplefinFeedSpan } from "@/lib/syncSimplefin";
import { withSyncLock } from "@/lib/syncWorkspace";

// A bank Frac has no feed for — SVB, Chase, a second Brex entity —
// still exports a statement: a CSV, or the OFX, QFX or QBO file behind its
// "Download transactions" button (lib/ofx.ts reads those; readStatementFile
// tells them apart by what the file holds, not its name). Importing one books each row like a feed row
// (sweep S28): through the categoriser and the company's rules, onto the bank
// account the company added (an asset marked as a bank), deduplicated so the
// next month's statement can overlap this one, and paired with the other half
// of any transfer the feeds already have. Deterministic: column names decide
// which column is which; nothing is guessed from the values.

export const MAX_STATEMENT_BYTES = 5 * 1024 * 1024;

/**
 * A statement file's bytes as text. UTF-8 when they are valid UTF-8;
 * otherwise Windows-1252, which is what an OFX version 1 file and an
 * Excel-saved CSV are written in — read as UTF-8, "Café" lost its é. A file
 * that opens with UTF-16's byte-order mark (Excel's "Unicode Text") is read as
 * that: as Windows-1252 every other character of it was a NUL, and the answer
 * was that it had no columns.
 */
export function decodeStatement(bytes: Uint8Array): string {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null;
  if (utf16) {
    try {
      return new TextDecoder(utf16, { fatal: true }).decode(bytes);
    } catch {
      // Not UTF-16 after all: read as below.
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}
const MAX_ROWS = 20_000;
/** Far more than any statement has; a row of nothing but commas has millions. */
const MAX_STATEMENT_COLUMNS = 200;
/** How far down the header may sit: some banks open the file with a summary of the period. */
const HEADER_ROWS = 40;
/** Rows named in an answer, with why each wasn't read. */
const NAMED_ROWS = 20;

/**
 * RFC 4180-ish: quoted fields, doubled quotes, CRLF or LF, a BOM. A quote
 * opens a quoted field only at the field's start: one inside a field is a
 * character — JOE"S PIZZA, a 27" MONITOR — where it used to swallow the rows
 * after it into one field. Blank rows are dropped as they are read (or, with
 * `keepBlank`, kept as empty rows, for a reader that names a row by its place
 * in the file: dropped, every row after one was named a row early), and
 * reading stops once there are more than `maxRows` rows: a file of nothing
 * but line breaks was an array per line, millions of them, before the row
 * limit was ever checked. Likewise a row's cells past `maxColumns` are dropped:
 * a file of nothing but commas was one row of millions of them. A field is
 * taken in runs, not a character at a time: joined one by one, each character
 * of a 20 MB field held some 40 bytes, most of a task's memory.
 */
export function parseCsv(text: string, maxRows = Infinity, maxColumns = Infinity, keepBlank = false): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  // The field has had a quoted section: a quote after it is a character.
  let wasQuoted = false;
  const s = text.replace(/^\uFEFF/, "");
  const endRow = () => {
    row.push(field);
    field = "";
    wasQuoted = false;
    if (row.some((f) => f.trim() !== "")) {
      rows.push(row);
      row = [];
    } else {
      row.length = 0;
      if (keepBlank) rows.push([]);
    }
  };
  for (let i = 0; i < s.length && rows.length <= maxRows; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else {
        const close = s.indexOf('"', i);
        const to = close < 0 ? s.length : close;
        field += s.slice(i, to);
        i = to - 1;
      }
    } else if (c === '"' && !wasQuoted && field.trim() === "") {
      // Spaces before the opening quote are padding, not part of the value.
      field = "";
      quoted = true;
      wasQuoted = true;
    } else if (c === ",") {
      if (row.length < maxColumns) row.push(field);
      field = "";
      wasQuoted = false;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      endRow();
    } else {
      // Once the field has begun a quote is a character like any other; before that it may open a quoted section.
      const begun = wasQuoted || c.trim() !== "" || field.trim() !== "";
      let to = i + 1;
      while (to < s.length && s[to] !== "," && s[to] !== "\n" && s[to] !== "\r" && (begun || s[to] !== '"')) to++;
      field += s.slice(i, to);
      i = to - 1;
    }
  }
  if (rows.length <= maxRows && (field !== "" || row.length > 0)) endRow();
  return rows;
}

type Columns = { date: number; description: number; amount?: number; debit?: number; credit?: number; status?: number; currency?: number };

const DATE_NAMES = ["date", "posting date", "posted date", "transaction date", "date utc", "booking date", "value date"];
const DESCRIPTION_NAMES = ["description", "bank description", "payee", "name", "details", "memo", "merchant", "counterparty"];
const AMOUNT_NAMES = ["amount", "amount usd", "transaction amount", "net amount"];
const DEBIT_NAMES = ["debit", "withdrawal", "withdrawals", "money out", "paid out", "debit amount"];
const CREDIT_NAMES = ["credit", "deposit", "deposits", "money in", "paid in", "credit amount"];
const CURRENCY_NAMES = ["currency", "currency code", "ccy"];
/** A column that is there to say which way a row went, and one that may (Chase's Details says DEBIT, CREDIT, CHECK and DSLIP). */
const DIRECTION_NAMES = ["debit credit", "credit debit", "dr cr", "cr dr", "debit or credit", "credit or debit", "direction"];
const TYPE_NAMES = ["type", "transaction type", "details"];
const OUT_WORDS = new Set(["debit", "dr", "db", "withdrawal"]);
const IN_WORDS = new Set(["credit", "cr", "deposit"]);

/** Which column is which, from the header row; null when it can't tell. */
export function detectColumns(header: string[]): Columns | null {
  const names = header.map((h) => normalizeText(h));
  const find = (candidates: string[]) => {
    for (const c of candidates) {
      const i = names.indexOf(c);
      if (i !== -1) return i;
    }
    return undefined;
  };
  const date = find(DATE_NAMES);
  const description = find(DESCRIPTION_NAMES);
  const amount = find(AMOUNT_NAMES);
  const debit = find(DEBIT_NAMES);
  const credit = find(CREDIT_NAMES);
  const status = find(["status", "state"]);
  const currency = find(CURRENCY_NAMES);
  if (date === undefined || description === undefined) return null;
  if (amount === undefined && (debit === undefined || credit === undefined)) return null;
  return { date, description, amount, debit, credit, status, currency };
}

/** The columns that may say debit or credit, the ones named for it first. Never the one read as the description. */
function directionColumns(header: string[], cols: Columns): Array<{ at: number; named: boolean }> {
  const names = header.map((h) => normalizeText(h));
  const of = (candidates: string[], named: boolean) => names.flatMap((n, at) => (candidates.includes(n) && at !== cols.description ? [{ at, named }] : []));
  return [...of(DIRECTION_NAMES, true), ...of(TYPE_NAMES, false)];
}

export type DateOrder = "mdy" | "dmy";
const SLASHED_DATE = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})(?:[T ].*)?$/;

/**
 * Which way a statement's slashed dates read, judged on the whole file: a
 * first number over 12 is a day (25/03/2026), a second over 12 is a day the
 * US way (03/25/2026). Read row by row, a DD/MM statement had its 1st–12th of
 * each month swapped silently and the rest refused (R-M32). Null when the
 * file reads both ways; one that never says — every day the 12th or before —
 * reads the US way, as US banks write it.
 */
export function statementDateOrder(values: string[]): DateOrder | null {
  let dayFirst = false;
  let monthFirst = false;
  for (const v of values) {
    const match = v.trim().match(SLASHED_DATE);
    if (!match) continue;
    if (Number(match[1]) > 12) dayFirst = true;
    if (Number(match[2]) > 12) monthFirst = true;
  }
  if (dayFirst && monthFirst) return null;
  return dayFirst ? "dmy" : "mdy";
}

/** "2026-03-05", "03/05/2026", "3/5/26", "03-05-2026" (US order unless `order` says) → UTC midnight; null otherwise. */
export function parseStatementDate(raw: string, order: DateOrder = "mdy"): Date | null {
  const v = raw.trim();
  let y: number, m: number, d: number;
  let match = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/);
  if (match) [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  else if ((match = v.match(SLASHED_DATE))) {
    [m, d, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (order === "dmy") [m, d] = [d, m];
    // "26" is 2026, "99" 1999 — then before FAR_PAST, and counted unreadable.
    if (y < 100) y += y <= (new Date().getUTCFullYear() % 100) + 1 ? 2000 : 1900;
  } else return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date : null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * A day written with its month's name: "July 30, 2026", "Dec 1, 2026 12:03:04
 * AM PST", "7 Oct 2026", "23-Aug-2026 09:34 PM EDT", with or without the
 * weekday before it. UTC midnight; null when it names a month and isn't a day
 * (February 31), and undefined when it isn't written that way at all, for the
 * caller to read as it reads other dates. The one reader of these, for every
 * file that has them (lib/xero.ts, lib/tools/read.ts).
 */
export function parseNamedDate(raw: string): Date | null | undefined {
  const v = raw.trim().replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+/i, "");
  const named = v.match(/^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:\D.*)?$/i);
  const dayFirst = v.match(/^(\d{1,2})[\s-]([a-z]{3,9})\.?,?[\s-](\d{4})(?:\D.*)?$/i);
  const [month, day, year] = named ? [named[1], named[2], named[3]] : dayFirst ? [dayFirst[2], dayFirst[1], dayFirst[3]] : [];
  if (!month) return undefined;
  const m = MONTHS.indexOf(month.slice(0, 3).toLowerCase());
  const date = new Date(Date.UTC(Number(year), m, Number(day)));
  return m >= 0 && date.getUTCMonth() === m ? date : null;
}

/**
 * "$1,234.56", "-1,234.56", "(1,234.56)", "1234.5" → cents; null when it isn't
 * money, or is signed twice ("(-5.00)"). A comma is read only as a thousands separator, in groups of three:
 * "12,50" is a decimal comma, and stripping it booked 1250 — a hundred times
 * the amount — so it is unreadable, like any other shape.
 */
export function parseStatementAmount(raw: string): number | null {
  let v = raw.trim().replace(/[$\s]/g, "").replace(/^USD/i, "");
  if (v === "") return null;
  let sign = 1;
  const bracketed = /^\(.*\)$/.test(v);
  if (bracketed) {
    sign = -1;
    v = v.slice(1, -1);
  }
  // Brackets are the minus: one inside them too, "(-5.00)", read as plus five.
  if (bracketed && /^[+-]/.test(v)) return null;
  if (v.startsWith("-")) {
    sign = -1;
    v = v.slice(1);
  } else if (v.startsWith("+")) v = v.slice(1);
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(v)) return null;
  return sign * Math.round(Number(v.replace(/,/g, "")) * 100);
}

type StatementRow = {
  date: Date;
  description: string;
  amountCents: number;
  /** A CSV row's cells, as read; none for an OFX row. */
  cells: string[];
  /** An OFX row's own id from the bank (FITID), when the file gives one. */
  fitId?: string;
};

const SKIPPED_STATUSES = new Set(["failed", "cancelled", "canceled", "declined", "returned", "pending", "reversed"]);

type StatementRead =
  /** `unreadableRows`: the first few of the rows counted in `unreadable`, each with where it is and why. */
  | { ok: true; rows: StatementRow[]; unreadable: number; unreadableRows: string[]; skipped: number }
  | { ok: false; error: string };

const TOO_LONG = `That's over ${MAX_ROWS.toLocaleString("en-US")} rows — import it a year at a time.`;

/**
 * The rows of a statement, oldest first: money in positive, money out
 * negative. Rows that didn't happen (failed, cancelled, pending) are left
 * out; rows whose date or amount can't be read, whose cells don't line up
 * with the header, or that are in another currency are counted and named,
 * not guessed at.
 */
export function readStatement(text: string): StatementRead {
  // Blank rows are kept, so a row is named by its place in the file. Room for
  // one between every two rows (a file saved with doubled line ends), and one
  // row past that is enough to say the file is too long.
  const most = 2 * MAX_ROWS + HEADER_ROWS;
  const table = parseCsv(text, most, MAX_STATEMENT_COLUMNS, true);
  if (table.filter((r) => r.length > 0).length < 2) return { ok: false, error: "That file has no rows." };
  // The header is the first row near the top that names the columns: a bank
  // may put the account and the period's totals over it.
  let head = -1;
  let found: Columns | null = null;
  for (let i = 0; i < Math.min(table.length, HEADER_ROWS) && !found; i++) {
    found = detectColumns(table[i]);
    if (found) head = i;
  }
  if (!found) {
    return {
      ok: false,
      error:
        "Couldn't find the columns. A statement needs a date, a description, and an amount (or debit and credit) column, with a header row naming them.",
    };
  }
  const cols = found;
  const header = table[head];
  /** Each row under the header with its place in the file, counted from 1 as a spreadsheet shows it. */
  const body = table.slice(head + 1).flatMap((cells, i) => (cells.length > 0 ? [{ cells, at: head + 2 + i }] : []));
  if (body.length === 0) return { ok: false, error: "That file has no rows." };
  if (table.length > most || body.length > MAX_ROWS) return { ok: false, error: TOO_LONG };
  const order = statementDateOrder(body.map(({ cells }) => cells[cols.date] ?? ""));
  if (!order) {
    return {
      ok: false,
      error: "The dates read both ways — some day first (25/03), some month first (03/25). Export the statement with one date format, YYYY-MM-DD if the bank offers it.",
    };
  }
  const rows: Array<StatementRow & { at: number }> = [];
  let unreadable = 0;
  const unreadableRows: string[] = [];
  const unread = (at: number, why: string, lines = 1) => {
    unreadable += lines;
    if (unreadableRows.length < NAMED_ROWS) unreadableRows.push(`Row ${at}: ${why}.`);
  };
  let skipped = 0;
  // A statement holds nothing before the books can begin, nor after
  // tomorrow (two days: the company's today may be ahead of UTC's). Either is
  // a misread date, counted, not booked a century off.
  const latest = Date.now() + 2 * DAY_MS;
  // The header's width, less any empty names a trailing comma left on it.
  let width = header.length;
  while (width > 0 && header[width - 1].trim() === "") width--;
  // The columns read: a row may stop after the last of them, as some
  // exporters write a row whose trailing cells (a balance, a check number)
  // are empty, with no commas for them. The currency is not one of them: a
  // row that leaves it out is in the statement's own.
  const needed = Math.max(...[cols.date, cols.description, cols.amount, cols.debit, cols.credit, cols.status].filter((i): i is number => i !== undefined)) + 1;
  const linesIn = (c: string) => /\r|\n/.test(c);
  for (const { cells, at } of body) {
    // A row that doesn't line up with the header — short of the columns read,
    // short of the header with a line break swallowed into a cell, or with
    // words past it — was misread: an unclosed quote ran the rows after it
    // into one field, or a stray comma split a value. It is counted with
    // every line it swallowed, not booked from the wrong columns. Empty cells
    // past the header are a trailing comma (Chase writes one per row).
    const short = cells.length < needed || (cells.length < width && cells.some(linesIn));
    if (short || cells.slice(width).some((c) => c.trim() !== "")) {
      unread(at, "its cells don't line up with the header (a quote or a comma inside a value)", 1 + cells.reduce((n, c) => n + c.split(/\r\n|\r|\n/).slice(1).filter((l) => l.trim() !== "").length, 0));
      continue;
    }
    const status = cols.status !== undefined ? normalizeText(cells[cols.status] ?? "") : "";
    if (SKIPPED_STATUSES.has(status)) {
      skipped++;
      continue;
    }
    const rawDate = (cells[cols.date] ?? "").trim();
    const date = parseStatementDate(rawDate, order);
    let amountCents: number | null;
    let rawAmount: string;
    if (cols.amount !== undefined) {
      rawAmount = (cells[cols.amount] ?? "").trim();
      amountCents = parseStatementAmount(rawAmount);
    } else {
      const [rawDebit, rawCredit] = [(cells[cols.debit!] ?? "").trim(), (cells[cols.credit!] ?? "").trim()];
      const debit = parseStatementAmount(rawDebit) ?? 0;
      const credit = parseStatementAmount(rawCredit) ?? 0;
      rawAmount = rawDebit || rawCredit;
      amountCents = credit - Math.abs(debit) === 0 && credit === 0 && debit === 0 ? null : credit - Math.abs(debit);
    }
    const description = (cells[cols.description] ?? "").trim().replace(/\s+/g, " ").slice(0, 300);
    const dateFits = date !== null && date.getTime() >= FAR_PAST.getTime() && date.getTime() <= latest;
    // The amount is in the row's own currency, not the account's dollars.
    const currency = cols.currency !== undefined ? (cells[cols.currency] ?? "").trim() : "";
    const said = (v: string) => `“${v.slice(0, 30)}”`;
    if (!date) unread(at, rawDate ? `${said(rawDate)} isn't a date` : "it has no date");
    else if (!dateFits) unread(at, `${said(rawDate)} is before 2000 or after tomorrow`);
    else if (amountCents === null) unread(at, rawAmount ? `${said(rawAmount)} isn't an amount` : "it has no amount");
    else if (amountCents === 0) unread(at, "its amount is zero");
    else if (!description) unread(at, "it has no description");
    else if (currency && !/^(usd|us\$|\$|us dollars?)$/i.test(currency)) unread(at, `it is in ${currency.slice(0, 12)}, not US dollars`);
    else rows.push({ date, description, amountCents, cells, at });
  }
  // Some exports write every amount without a sign and say which way it went
  // in a column beside it: read as signed, each withdrawal was a deposit, and
  // income. A negative amount anywhere says the amounts are signed, and the
  // column is left alone. So is a column that never says debit: Chase's
  // Details on a file of deposits says CREDIT and DSLIP, and nothing turns.
  if (cols.amount !== undefined && rows.length > 0 && !rows.some((r) => r.amountCents < 0)) {
    for (const column of directionColumns(header, cols)) {
      const ways = rows.map((r) => {
        const word = normalizeText(r.cells[column.at] ?? "");
        return OUT_WORDS.has(word) || (column.named && word === "d") ? "out" : IN_WORDS.has(word) || (column.named && word === "c") ? "in" : null;
      });
      if (!column.named && !ways.includes("out")) continue;
      const odd = ways.indexOf(null);
      if (odd >= 0) {
        const value = (rows[odd].cells[column.at] ?? "").trim().slice(0, 30);
        return {
          ok: false,
          error: `The amounts in this file have no sign, and its ${header[column.at].trim()} column says debit or credit on some rows but ${value ? `“${value}”` : "nothing"} on row ${rows[odd].at}, so there is no telling which way that money went. Nothing was imported. Fix that column, or export the statement with signed amounts.`,
        };
      }
      rows.forEach((r, i) => {
        if (ways[i] === "out") r.amountCents = -r.amountCents;
      });
      break;
    }
  }
  // Date order, as the rebuild replays them: the categoriser draws down what
  // the company owes a founder as it goes, so a newest-first statement filed
  // a repayment before the loan it repays. Stable, so rows with the same day
  // keep the file's order and statementIds gives each the id it always had.
  rows.sort((a, b) => a.date.getTime() - b.date.getTime());
  return { ok: true, rows: rows.map(({ date, description, amountCents, cells }) => ({ date, description, amountCents, cells })), unreadable, unreadableRows, skipped };
}

/** A statement file's rows, whichever format it is: OFX, QFX and QBO by what they hold, anything else as a CSV. */
export function readStatementFile(text: string): StatementRead {
  // A workbook is a ZIP, and read as a CSV it has no columns: say what it is.
  if (text.startsWith("PK\u0003\u0004")) return { ok: false, error: "That's an Excel workbook. Save it as CSV (File, Save As) and import that." };
  if (!looksLikeOfx(text)) return readStatement(text);
  const read = readOfx(text, MAX_ROWS);
  if (!read.ok) return read;
  // A card's file reads from the cardholder's side: a purchase is money out.
  // Booked onto a bank account it would take the card's spend out of the bank.
  if (read.card) return { ok: false, error: "That's a credit card's file. Only bank account statements import for now." };
  return {
    ok: true,
    rows: read.rows.map((r) => ({ date: r.date, description: r.description, amountCents: r.amountCents, cells: [], ...(r.fitId ? { fitId: r.fitId } : {}) })),
    unreadable: read.unreadable,
    unreadableRows: read.unreadableRows,
    skipped: read.skipped,
  };
}

// What marks an id as made from the bank's own id for the row. Not hex, so it
// can't be the start of a hash.
const FITID_MARK = "ofx";

const idPrefix = (accountId: string) => `csv_${accountId}_`;
const fromFitId = (accountId: string, externalId: string) => externalId.startsWith(idPrefix(accountId) + FITID_MARK);
const dayAndAmount = (date: Date, amountCents: number) => `${date.toISOString().slice(0, 10)}|${amountCents}`;

/**
 * Each row's identity, and which repeat of it this is in the file, so two
 * identical coffees on one day stay two, and next month's statement
 * overlapping this one adds nothing. A CSV row is the account, the day, the
 * amount and the words. An OFX row is the bank's own id for it (FITID) with
 * the day and the amount: some banks number each file's rows from 1, and the
 * id alone would then drop April's row 1 as March's.
 */
export function statementIds(accountId: string, rows: StatementRow[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const day = dayAndAmount(r.date, r.amountCents);
    const key = r.fitId ? `fitid|${r.fitId}|${day}` : `${day}|${normalizeText(r.description)}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return `${idPrefix(accountId)}${r.fitId ? FITID_MARK : ""}${createHash("sha256").update(key).digest("hex").slice(0, 24)}_${n}`;
  });
}

/**
 * The ids a CSV's rows had before decodeStatement: a Windows-1252 file was
 * read as UTF-8 then, so each accented letter was U+FFFD and fell out of the
 * row's words. A row imported then is stored under this id, not the one
 * above — without it, the next overlapping statement booked "CAFÉ MILANO" a
 * second time. The same as statementIds for a file with no such letters.
 */
export function statementIdsAsReadBefore(accountId: string, rows: StatementRow[]): string[] {
  return statementIds(
    accountId,
    rows.map((r) => (r.fitId ? r : { ...r, description: r.description.replace(/[\u0080-\uffff]/g, "\uFFFD") }))
  );
}

/**
 * Which of a file's new rows the account already has from a file of the other
 * kind: March imported as a CSV, then again as a QBO. The two name a row
 * differently (a CSV has no FITID, and the words differ), so ids can't tell;
 * the day and the amount do. Counted, so two coffees on one day stay two: a
 * row is taken as there only while the other kind still has one of that day
 * and amount unclaimed.
 *
 * And from a file of the same kind, for a bank whose FITIDs don't hold from
 * one download to the next (it numbers each file's rows from 1): a new OFX
 * row is there already when the account has an OFX row of that day, amount
 * and words that this file doesn't name by id. A bank whose ids hold never
 * gets here: its overlap is found by id, and what this file names is left out.
 */
async function alreadyThereFromOtherFormat(db: WorkspaceDb, accountId: string, rows: StatementRow[], ids: string[], known: Set<string>): Promise<Set<string>> {
  const fresh = rows.map((r, i) => ({ r, id: ids[i] })).filter((x) => !known.has(x.id));
  if (fresh.length === 0) return new Set();
  const existing = await db.transaction.findMany({
    where: {
      source: "CSV",
      externalId: { startsWith: idPrefix(accountId) },
      date: { gte: fresh[0].r.date, lte: fresh[fresh.length - 1].r.date },
    },
    select: { externalId: true, date: true, amountCents: true, description: true },
  });
  const inThisFile = new Set(ids);
  const worded = (date: Date, amountCents: number, description: string) => `${dayAndAmount(date, amountCents)}|${normalizeText(description)}`;
  const unclaimed = { ofx: new Map<string, number>(), csv: new Map<string, number>(), renumbered: new Map<string, number>() };
  const add = (to: Map<string, number>, key: string) => to.set(key, (to.get(key) ?? 0) + 1);
  for (const t of existing) {
    const externalId = t.externalId ?? "";
    const amountCents = Number(t.amountCents);
    const ofx = fromFitId(accountId, externalId);
    add(ofx ? unclaimed.ofx : unclaimed.csv, dayAndAmount(t.date, amountCents));
    if (ofx && !inThisFile.has(externalId)) add(unclaimed.renumbered, worded(t.date, amountCents, t.description));
  }
  const claim = (from: Map<string, number>, key: string) => {
    const left = from.get(key) ?? 0;
    if (left > 0) from.set(key, left - 1);
    return left > 0;
  };
  const there = new Set<string>();
  for (const { r, id } of fresh) {
    const ofx = fromFitId(accountId, id);
    if (
      claim(ofx ? unclaimed.csv : unclaimed.ofx, dayAndAmount(r.date, r.amountCents)) ||
      (ofx && claim(unclaimed.renumbered, worded(r.date, r.amountCents, r.description)))
    ) {
      there.add(id);
    }
  }
  return there;
}

type ImportResult = {
  ok: true;
  created: number;
  /** Already there — from an earlier, overlapping statement of either kind of file. */
  alreadyThere: number;
  /** Dated on or before the last entry moved in from another ledger onto this account: that history has these days already. */
  movedIn: number;
  /** Dated where the SimpleFIN feed has the account's rows, or will: left to it (lib/syncSimplefin.ts → simplefinFeedSpan). */
  leftToFeed: number;
  /** Dated in the closed period: left out. */
  closed: number;
  /** Failed, cancelled or pending at the bank. */
  skipped: number;
  /** A date or amount that couldn't be read, or a date before 2000 or after tomorrow. */
  unreadable: number;
  /** The first few of those rows, each with where it is in the file and why. */
  unreadableRows: string[];
  transfersPaired: number;
  errors: string[];
};

/**
 * Imports a statement file (CSV, OFX, QFX or QBO) onto `accountId`, a bank account the company added,
 * holding the company's sync lease (lib/syncWorkspace.ts): a retry of a slow
 * import, or a sync, running beside it booked and paired the same rows at
 * once (R-M33). Busy is said, not waited on.
 */
export async function importStatement(
  db: WorkspaceDb,
  input: { accountId: string; text: string }
): Promise<ImportResult | { ok: false; error: string }> {
  const locked = await withSyncLock(db, () => importStatementNow(db, input));
  return locked.busy
    ? { ok: false, error: "A sync or another import is running for this company — try again in a minute." }
    : locked.value;
}

/**
 * The day of the last entry moved in from another ledger (lib/quickbooksImport.ts)
 * that books to this account, or null. Those entries are the bank's history
 * as the old books had it, with no bank row behind them, so no row's id can
 * say a statement's row is one of them: a statement takes over from the day
 * after, as a bank feed does (lib/syncMercury.ts → statementsThrough). One
 * reversed since, and its reversal, are nothing.
 */
export async function movedInThrough(db: WorkspaceDb, accountId: string): Promise<Date | null> {
  const last = await db.journalEntry.findFirst({
    where: { clientReference: { startsWith: QBO_REFERENCE_PREFIX }, reversesId: null, reversedBy: { is: null }, lines: { some: { accountId } } },
    orderBy: { date: "desc" },
    select: { date: true },
  });
  return last?.date ?? null;
}

async function importStatementNow(
  db: WorkspaceDb,
  input: { accountId: string; text: string }
): Promise<ImportResult | { ok: false; error: string }> {
  if (Buffer.byteLength(input.text) > MAX_STATEMENT_BYTES) return { ok: false, error: "That file is over 5 MB — import it a year at a time." };
  const account = await db.account.findUnique({
    where: { id: input.accountId },
    select: { id: true, code: true, name: true, type: true, isCash: true, isArchived: true, currency: true },
  });
  if (!account || account.isArchived) return { ok: false, error: "Account not found." };
  if (account.type !== "ASSET" || !isCashAccount(account)) {
    return { ok: false, error: "Import a statement onto a bank account — an asset marked as a bank on the Chart of accounts." };
  }
  const mercuryNamed = /\bmercury\b/i.test(account.name);
  const mercuryLive = account.code === MERCURY_CHECKING_CODE || mercuryNamed ? await mercuryIsLive(db) : undefined;
  if (bankOfAccount(account.code, { ...account, mercuryLive }) !== null) {
    return { ok: false, error: `${account.name} has a bank feed: its transactions arrive on their own.` };
  }
  // The feed books every Mercury account, savings too, onto 1070: a
  // statement from one of them on an account of its own would count it twice.
  if (mercuryNamed && mercuryLive) {
    return {
      ok: false,
      error: `Mercury is connected, and its feed books all your Mercury accounts onto ${MERCURY_CHECKING_CODE}. Importing this would count them twice.`,
    };
  }
  if ((account.currency || "USD").toUpperCase() !== "USD") return { ok: false, error: "Statements import into USD accounts only." };

  const read = readStatementFile(input.text);
  if (!read.ok) return read;
  const ids = statementIds(account.id, read.rows);
  const idsBefore = statementIdsAsReadBefore(account.id, read.rows);
  // An account SimpleFIN feeds takes a statement for the days before the
  // feed's first: from then on the feed has the rows, through its last booked
  // day once it is stopped (lib/syncSimplefin.ts → simplefinFeedSpan).
  const fed = await simplefinFeedSpan(db, account.id);
  const [stored, lockedThrough, categorizer, movedThrough] = await Promise.all([
    existingExternalIds(db, [...ids, ...idsBefore.filter((id, i) => id !== ids[i])]),
    booksLockedThrough(db),
    buildCategorizer(db),
    movedInThrough(db, account.id),
  ]);
  const byId = new Set(ids.filter((id, i) => stored.has(id) || stored.has(idsBefore[i])));
  // The days the moved-in history covers are left to it: booked again from the
  // statement, the overlap was in cash, income and expenses twice.
  const movedIn = new Set(movedThrough ? ids.filter((id, i) => !byId.has(id) && read.rows[i].date <= movedThrough) : []);
  const taken = new Set([...byId, ...movedIn]);
  const feeds = new Set(fed ? ids.filter((id, i) => !taken.has(id) && read.rows[i].date >= fed.from && (fed.live || read.rows[i].date <= fed.to)) : []);
  const known = new Set([...taken, ...feeds, ...(await alreadyThereFromOtherFormat(db, account.id, read.rows, ids, taken))]);
  let closed = 0;
  const bookings: FeedBooking[] = [];
  read.rows.forEach((r, i) => {
    if (known.has(ids[i])) return;
    if (isLocked(r.date, lockedThrough)) {
      closed++;
      return;
    }
    bookings.push({
      externalId: ids[i],
      source: "CSV",
      date: r.date,
      description: r.description,
      amountCents: r.amountCents,
      rawPayload: {
        accountId: account.id,
        date: toInputDate(r.date),
        description: r.description,
        amountCents: r.amountCents,
        ...(r.fitId ? { fitId: r.fitId } : { cells: r.cells }),
      },
      lines: statementLines(r, account.id, categorizer),
    });
  });
  // The filter above saves building rows already closed; the write re-reads
  // the close inside each chunk, so a close committing meanwhile is kept (L12).
  const wrote = await bookFeedTransactions(db, bookings, { refuseClosed: true });
  // As after a sync: for a company with no feed, its statements are the sync.
  // None of it failing may say the import did: the rows are in, the next sync
  // pairs what this left, and the loan's page shows what is still whole.
  const { paired } =
    wrote.created > 0
      ? await autoMatchTransfers(db).catch((e) => {
          console.error("[import] matching transfers:", e);
          return { paired: 0 };
        })
      : { paired: 0 };
  await splitLoanPayments(db).catch((e) => console.error("[import] splitting loan payments:", e));
  await bookDepreciation(db).catch((e) => console.error("[import] booking depreciation:", e));
  return {
    ok: true,
    created: wrote.created,
    alreadyThere: read.rows.filter((_, i) => known.has(ids[i]) && !feeds.has(ids[i]) && !movedIn.has(ids[i])).length,
    movedIn: movedIn.size,
    leftToFeed: read.rows.filter((_, i) => feeds.has(ids[i])).length,
    closed: closed + wrote.closed,
    skipped: read.skipped,
    unreadable: read.unreadable,
    unreadableRows: read.unreadableRows,
    transfersPaired: paired,
    errors: wrote.errors.map((e) => e.error),
  };
}
