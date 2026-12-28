import { createHash } from "node:crypto";
import { parseNamedDate, parseStatementDate, statementDateOrder, type DateOrder } from "@/lib/csvImport";
import { excelSerialDay } from "@/lib/xlsx";
import { formatUSD } from "@/lib/money";
import { TOOL_REFERENCE_PREFIX } from "@/lib/ownEntries";
import { toInputDate } from "@/lib/period";
import {
  COMES_BACK,
  GIVES_BACK,
  guessColumns,
  guessStatus,
  guessTreatment,
  headingKey,
  presetColumns,
  presetFor,
  recognise,
  rolesOf,
  SALES_ROLE_KEYS,
  SALES_ROLES,
  type Mapping,
  type Role,
  type ToolDef,
  type Treatment,
} from "@/lib/tools/formats";
import { MAX_COLUMNS, payrollJournalTable } from "@/lib/tools/payrollJournal";
import type { Preset, Reading } from "@/lib/tools/presets";

// Reads a sales tool's export — Square, Stripe, Shopify and the rest — into
// balanced entries: what reached the tool's balance, what it kept, what was
// sold, and the tax and tips that are owed on. Pure: the file's rows in, a
// plan out (lib/tools/write.ts books it, against real accounts).
//
// Two rules hold everything else up. Every row must add up to the file's own
// net, or nothing is imported and the rows are named. And a payout is never a
// sale: the bank shows the payout, so here it is left out.

/** The accounts an entry books to, by what each is for (lib/tools/accounts.ts finds them). */
export type Slot =
  | "clearing" | "cash" | "gift" | "fees" | "returns" | "sales" | "shipping" | "tax" | "tips"
  | "wages" | "tipsPaid" | "reimbursed" | "employerTaxes" | "benefits" | "taxesOwed" | "deductionsOwed";

export type PlannedEntry = {
  date: Date;
  memo: string;
  /** Signed cents by account: positive is a debit. They sum to zero. */
  amounts: Partial<Record<Slot, number>>;
  /** What says this row was imported already, and which row it is when its figures have changed since. */
  reference: string;
  rowKey: string;
  /** The row's key had it been on another day, for one with a number of its own: an invoice's paid date can be corrected. */
  keyOn?: (day: Date) => string;
};

/** What the person chose on the screen, over what the file's headings say. */
export type Choices = {
  columns?: Mapping;
  types?: Record<string, Treatment>;
  statuses?: Record<string, "in" | "out">;
  includes?: { tax?: boolean; tips?: boolean; shipping?: boolean };
  /** The pay date, for a payroll file that has no column with one: "YYYY-MM-DD". */
  payDay?: string;
};

type WordCount<T> = { value: string; rows: number; is: T | null };
type LeftOut = { why: string; rows: number; cents: number };

export type ToolFile = {
  ok: true;
  /** The file is an export Frac knows by its headings. */
  known: boolean;
  columns: Array<{ heading: string; sample: string }>;
  mapping: Mapping;
  types: WordCount<Treatment>[];
  statuses: WordCount<"in" | "out">[];
  /** Asked only when the file has no net to check against. */
  asksIncludes: boolean;
  /** Asked only of a payroll file with no pay date in it. */
  asksPayDay: boolean;
  includes: Reading["includes"];
  entries: PlannedEntry[];
  leftOut: LeftOut[];
  notes: string[];
  /** Why this can't be imported as it stands, each with the rows it is about. Empty when it can. */
  problems: string[];
};
export type ToolFileResult = ToolFile | { ok: false; error: string };

/** Past this, a shorter period at a time: each row is an entry. */
export const MAX_TOOL_ROWS = 20_000;
/** How far down the headings may start: some exports open with a title and a glossary. */
const HEADING_ROWS = 40;
/** Rows named in one refusal. */
const NAMED = 6;

export const some = <T>(xs: T[], say: (x: T) => string) =>
  `${xs.slice(0, NAMED).map(say).join("; ")}${xs.length > NAMED ? `; and ${(xs.length - NAMED).toLocaleString("en-US")} more` : ""}`;

/**
 * "$1,234.56", "- $50.00", "$-1.00", "(12.00)", "+ $25.00", "--" → cents; null
 * when it isn't US money. A spreadsheet saves 2.3 as 2.2999999999999998, so a
 * long decimal counts when it is a cent to within a thousandth of one; a real
 * fraction of a cent, a comma for a decimal point or another currency's sign
 * doesn't.
 */
export function toolCents(raw: string): number | null {
  let v = raw.trim().replace(/[\u2212\u2013\u2014]/g, "-").replace(/\s+/g, "");
  if (v === "" || /^-+$/.test(v) || /^n\/?a$/i.test(v)) return 0;
  let sign = 1;
  const brackets = v.match(/^(-?)\((.*)\)$/);
  if (brackets) {
    // Brackets are the minus: one before them or inside them too, "(-5.00)", read as plus five.
    if (brackets[1] || /-/.test(brackets[2])) return null;
    sign = -1;
    v = brackets[2];
  }
  const m = v.match(/^([+-]?)(?:US\$|USD|\$)?([+-]?)(\d{1,3}(?:,\d{3})+|\d*)(\.\d+)?(E-\d{1,2})?(?:USD)?$/i);
  if (!m || (m[3] === "" && !m[4]) || (m[1] && m[2])) return null;
  if (m[1] === "-" || m[2] === "-") sign *= -1;
  const cents = Number(`${m[3].replace(/,/g, "") || "0"}${m[4] ?? ""}${m[5] ?? ""}`) * 100;
  const whole = Math.round(cents);
  if (!Number.isFinite(cents) || whole > 1e12 || Math.abs(cents - whole) > 0.001) return null;
  return whole === 0 ? 0 : sign * whole;
}

/** A comma after the date ("12/01/2026, 9:14 AM") ends it, as a space does. */
const withoutComma = (v: string) => v.trim().replace(/^([\d/-]+),/, "$1");

/** The day in "2026-12-01 09:14:22 -0500", "12/01/2026", "July 30, 2026", "Dec 1, 2026 12:03:04 AM PST", "23-Aug-2026 09:34 PM EDT" or an Excel serial; as the file wrote it, with no time zone worked out. */
export function toolDay(raw: string, order: DateOrder = "mdy"): Date | null {
  const named = parseNamedDate(raw);
  if (named !== undefined) return named;
  const v = raw.trim().replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+/i, "");
  return parseStatementDate(withoutComma(v), order) ?? excelSerialDay(v);
}

/** Which way slashed dates read, judged on the whole file; null when it reads both ways. */
export const dateOrder = (values: string[]) => statementDateOrder(values.map(withoutComma));

const filled = (row: string[]) => row.filter((c) => c.trim() !== "").length;

/** The heading row: the one this tool's export is known by, else the row near the top with the most columns a guess recognises. */
export function findHeadings(tool: ToolDef, rows: string[][]): number {
  const top = rows.slice(0, HEADING_ROWS);
  const known = top.findIndex((r) => presetFor(tool.id, r));
  if (known >= 0) return known;
  let best = -1;
  let score = 1;
  top.forEach((r, i) => {
    const n = Object.keys(guessColumns(r, tool.kind)).length;
    if (n > score) [best, score] = [i, n];
  });
  if (best >= 0) return best;
  // No heading this version knows: the first row as wide as the file's rows are.
  const width = Math.max(0, ...rows.slice(0, 200).map(filled));
  return width < 2 ? -1 : top.findIndex((r) => filled(r) >= Math.max(2, width * 0.6));
}

type Row = {
  /** Its row in the file, counted from 1 as a spreadsheet shows it. */
  n: number;
  day: Date;
  id: string;
  /** The sale this refund was written onto. A sale has one, so another date or amount is the same refund, changed. */
  refundOf?: string;
  type: string;
  text: string;
  is: Treatment;
  money: Record<Money, number>;
};
const MONEY = SALES_ROLE_KEYS.filter((r) => SALES_ROLES[r].money);
type Money = "gross" | "discounts" | "refunds" | "shipping" | "tax" | "tips" | "giftSold" | "fees" | "cash" | "giftUsed" | "net";

/** What each column does to the net, for one row read one way. */
function parts(m: Row["money"], how: Reading) {
  const back = m.gross < 0 ? -1 : 1;
  // What comes off a sale comes back with its refund; a refund column, and a fee, only ever take off.
  const taken = (cents: number, sign: 1 | -1 | "off", turns = 1) => (sign === "off" ? -turns * Math.abs(cents) : sign * cents) || 0;
  // A part of the sales figure goes the way the figure does, however the file signs it: the net can't tell.
  const part = (cents: number, inside: boolean) => (inside && m.gross !== 0 ? back * Math.abs(cents) : cents) || 0;
  const tax = part(m.tax, how.includes.tax);
  const tips = part(m.tips, how.includes.tips);
  const shipping = part(m.shipping, how.includes.shipping);
  const sales = m.gross - (how.includes.tax ? tax : 0) - (how.includes.tips ? tips : 0) - (how.includes.shipping ? shipping : 0);
  const discounts = taken(m.discounts, how.discounts, back);
  const refunds = taken(m.refunds, how.refunds);
  const fees = taken(m.fees, how.fees);
  return { sales, discounts, refunds, fees, tax, tips, shipping, net: sales + shipping + tax + tips + m.giftSold + discounts + refunds + fees };
}

/** Whether a row comes to the file's net. Some tools write nothing there for a sale whose cash never reaches them. */
function addsUp(r: Row, how: Reading): boolean {
  const { net } = parts(r.money, how);
  const elsewhere = r.is === "cash" || r.is === "gift" ? net : r.money.cash + r.money.giftUsed;
  return r.money.net === net || r.money.net === net - elsewhere;
}

/**
 * How the file's columns add up. With a net to check against, the way that
 * makes every row come out is the way it is written: exports differ on whether
 * a fee is -0.59 or 0.59, and on whether the sales figure has the tax in it.
 * Without one, what is known of the export stands, or the person's answer.
 */
function readingOf(rows: Row[], mapping: Mapping, preset: Preset | null, includes: Choices["includes"]): { how: Reading; wrong: Row[] } {
  const usual: Reading = preset?.reading ?? {
    discounts: "off",
    refunds: "off",
    // Written as a minus on most sales, it is already signed. A fee handed back with a refund doesn't say.
    fees: rows.filter((r) => r.money.gross > 0 && r.money.fees < 0).length > rows.filter((r) => r.money.gross > 0 && r.money.fees > 0).length ? 1 : -1,
    includes: { tax: false, tips: false, shipping: false },
  };
  const told = { ...usual, includes: { ...usual.includes, ...includes } };
  if (!mapping.net) return { how: told, wrong: [] };
  const wrongFor = (how: Reading) => rows.filter((r) => !addsUp(r, how));
  let best = { how: told, wrong: wrongFor(told) };
  const signs = (role: Role): Array<1 | -1> => (mapping[role] ? [1, -1] : [1]);
  const held = (role: Role) => (mapping[role] ? [false, true] : [false]);
  for (const discounts of signs("discounts"))
    for (const refunds of signs("refunds"))
      for (const fees of signs("fees"))
        for (const tax of held("tax"))
          for (const tips of held("tips"))
            for (const shipping of held("shipping")) {
              if (best.wrong.length === 0) return best;
              const how: Reading = { discounts, refunds, fees, includes: { tax, tips, shipping } };
              const wrong = wrongFor(how);
              if (wrong.length < best.wrong.length) best = { how, wrong };
            }
  return best;
}

/** One row as signed cents by account, debits positive. Null when nothing moved. */
function amountsOf(r: Row, how: Reading): PlannedEntry["amounts"] | null {
  const p = parts(r.money, how);
  const net = p.net;
  const out: Partial<Record<Slot, number>> = {};
  const add = (slot: Slot, cents: number) => {
    const sum = (out[slot] ?? 0) + cents;
    if (sum === 0) delete out[slot];
    else out[slot] = sum;
  };
  if (r.is === "fee") {
    add("clearing", net);
    add("fees", -net);
  } else {
    // What was taken in cash or with a gift card never comes in a payout.
    const cash = r.is === "cash" ? net : r.money.cash;
    const gift = r.is === "gift" ? net : r.money.giftUsed;
    add("clearing", net - cash - gift);
    add("cash", cash);
    add("gift", gift - r.money.giftSold);
    add("fees", -p.fees);
    add("returns", -p.discounts - p.refunds);
    // A row that gives the sale back takes nothing off what was sold: it is a return.
    const back = p.sales < 0;
    add(back ? "returns" : "sales", -p.sales);
    add(back ? "returns" : "shipping", -p.shipping);
    add("tax", -p.tax);
    add("tips", -p.tips);
  }
  return Object.keys(out).length ? out : null;
}

export const hash = (...said: unknown[]) => createHash("sha256").update(JSON.stringify(said)).digest("hex").slice(0, 20);

/** What marks an entry as imported from this tool: its clientReference starts with this. */
export const toolPrefix = (toolId: string) => `${TOOL_REFERENCE_PREFIX}${toolId}:`;

/**
 * A row's reference says where it was read (the columns its date and number
 * came from), which row it is, and what was booked. The same row exported
 * again has all three, and is skipped. One whose figures changed since (a tip
 * added, a refund written onto the sale) has the first two, and is named
 * rather than booked a second time (lib/tools/write.ts). So is a file read by
 * another date or number column over days already imported: no row of it could
 * be told from what is there. A row with no number of its own shares its day's
 * key: a file that leaves out or changes one of a day's rows and adds another
 * is stopped at too. Rows exactly alike are counted: two $5 sales on a day are
 * two, in this file and in the next.
 */
function referencesFor(toolId: string, readBy: string, rows: Array<{ r: Row; amounts: PlannedEntry["amounts"] }>): Array<Pick<PlannedEntry, "rowKey" | "reference" | "keyOn">> {
  const seen = new Map<string, number>();
  const start = `${toolPrefix(toolId)}${readBy}:`;
  return rows.map(({ r, amounts }) => {
    const keyOn = (day: Date) => start + hash(r.id, day.toISOString().slice(0, 10));
    const rowKey = r.refundOf ? start + hash("refund", r.refundOf) : keyOn(r.day);
    const base = `${rowKey}:${hash(Object.entries(amounts).sort(([a], [b]) => (a < b ? -1 : 1)))}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { rowKey, reference: n ? `${base}:${n}` : base, ...(r.id && !r.refundOf ? { keyOn } : {}) };
  });
}

/**
 * Refunds and fees written without a minus: "Refund, 40.00". When every one in
 * the file is, they are money out all the same. With a known export the signs
 * are known.
 */
function turnUnsigned(rows: Row[]): string | null {
  const turned: string[] = [];
  for (const [what, mine] of [
    ["Refunds", rows.filter((r) => r.is !== "fee" && GIVES_BACK.test(r.type) && !COMES_BACK.test(r.type))],
    ["Fees", rows.filter((r) => r.is === "fee")],
  ] as const) {
    const plus = (k: Money) => mine.some((r) => r.money[k] > 0) && !mine.some((r) => r.money[k] < 0);
    if (!plus("gross")) continue;
    const net = plus("net");
    for (const r of mine) {
      for (const k of ["gross", "discounts", "shipping", "tax", "tips", "giftSold", "cash", "giftUsed"] as const) r.money[k] = -Math.abs(r.money[k]) || 0;
      if (net) r.money.net = -r.money.net || 0;
    }
    turned.push(what);
  }
  return turned.length ? `${turned.join(" and ")} have no minus in this file. They are booked as money out.` : null;
}

/** Where a file's headings are, what is under them, and which column is which. The same for sales and payroll. */
export function openFile(tool: ToolDef, file: string[][], choices: Choices) {
  const rows = payrollJournalTable(file) ?? file;
  const refuse = (error: string) => ({ ok: false as const, error });
  const at = findHeadings(tool, rows);
  if (at < 0) return refuse("There are no columns to read in that file. Export it again as CSV or Excel, with its headings.");
  // Without the blank ones at the end, which a spreadsheet adds under a cell that was pushed past them.
  const headings = rows[at].slice(0, MAX_COLUMNS);
  while (headings.length > 1 && headings[headings.length - 1].trim() === "") headings.pop();
  const preset = presetFor(tool.id, headings);
  const other = preset ? null : recognise(headings);
  if (other && other.id !== tool.id) return refuse(`That is ${other.name}'s export, not ${tool.name}'s. Pick ${other.name} above, then import it.`);
  const said = rows.slice(0, at).flat().join(" ").match(/\ball amounts in ([A-Z]{3})\b/i)?.[1].toUpperCase();
  if (said && said !== "USD") return refuse(`That file is in ${said}. Only US dollar exports can be imported.`);

  const body = rows.slice(at + 1);
  const filledRows = body.filter((r) => filled(r) > 0).length;
  if (filledRows === 0) return refuse("That file has headings and no rows under them.");
  if (filledRows > MAX_TOOL_ROWS) {
    return refuse(`That file has more than ${MAX_TOOL_ROWS.toLocaleString("en-US")} rows. Export a shorter period at a time and import each; they can overlap.`);
  }
  const columns = headings.map((heading, i) => ({
    heading: heading.trim() || `Column ${i + 1}`,
    sample: (body.find((r) => (r[i] ?? "").trim() !== "")?.[i] ?? "").trim().slice(0, 40),
  }));
  const mapping: Mapping = {};
  const chosen = choices.columns ?? (preset ? presetColumns(preset, headings) : guessColumns(headings, tool.kind));
  const roles = rolesOf(tool.kind);
  for (const { role } of roles) {
    const cols = [...new Set(chosen[role] ?? [])].filter((i) => Number.isInteger(i) && i >= 0 && i < headings.length);
    if (cols.length) mapping[role] = cols;
  }
  const twice = roles.filter((r) => r.money).flatMap((r) => mapping[r.role] ?? []).find((c, i, all) => all.indexOf(c) !== i);
  const problems = twice === undefined ? [] : [`${columns[twice].heading} is picked for two things. Each amount can count once.`];
  const cell = (r: string[], role: Role) => (mapping[role] ?? []).map((i) => (r[i] ?? "").trim()).filter(Boolean).join(" ");
  // A row is named by its place in the file, counted from 1 as a spreadsheet
  // shows it: counted from under the headings, "row 3" was the file's row 5.
  // Not for Gusto's journal, whose table is made here from its sections.
  const rowOf = (i: number) => (rows === file ? at + 2 + i : i + 1);
  return { ok: true as const, headings, preset, body, columns, mapping, problems, cell, rowOf };
}

/**
 * Whether a row doesn't line up with the headings: a quote never closed ran
 * the rows after it into one cell, or a comma inside a name moved every cell
 * along. Its amounts are another column's, or gone.
 */
export function outOfLine(r: string[], headings: string[], needed: number, dated: boolean): boolean {
  if (r.length < headings.length && r.some((c) => /[\r\n]/.test(c.trim()))) return true;
  return r.slice(headings.length).some((c) => c.trim() !== "") || (r.length < needed && dated);
}
export const misreadProblem = (rows: string[]) =>
  `These rows don't line up with the headings: ${some(rows, String)}. A quote or a comma inside a name is usually why. Fix those rows, or export the file again as Excel.`;
export const MIXED_DATES = "The dates read day first on some rows and month first on others. Export the file again without opening it in a spreadsheet.";

/** Reads one export and plans its entries. `choices` is what the screen sent back: columns, and what each type and status is. */
export function readSalesFile(tool: ToolDef, rows: string[][], choices: Choices = {}): ToolFileResult {
  const opened = openFile(tool, rows, choices);
  if (!opened.ok) return opened;
  const { headings, preset, body, columns, mapping, cell, rowOf } = opened;

  const file: ToolFile = {
    ok: true,
    known: !!preset,
    columns,
    mapping,
    types: [],
    statuses: [],
    asksPayDay: false,
    asksIncludes: !preset && !mapping.net && !!(mapping.tax || mapping.tips || mapping.shipping),
    includes: { tax: false, tips: false, shipping: false, ...preset?.reading.includes, ...choices.includes },
    entries: [],
    leftOut: [],
    notes: [],
    problems: [],
  };
  if (!mapping.date) file.problems.push("Pick the column with the date.");
  if (!mapping.gross) file.problems.push("Pick the column with the sales.");
  file.problems.push(...opened.problems);
  if (file.problems.length) return file;

  const order = dateOrder(body.flatMap((r) => cell(r, "date")));
  if (!order) {
    file.problems.push(MIXED_DATES);
    return file;
  }

  const at = new Map(headings.map((h, i) => [headingKey(h), i]));
  /** What a column without a role says on a row. */
  const other = (r: string[], heading: string) => (r[at.get(headingKey(heading)) ?? -1] ?? "").trim();
  for (const n of preset?.notes ?? []) {
    if (typeof n === "string") file.notes.push(n);
    else if (body.some((r) => n.is.test(other(r, n.column)))) file.notes.push(n.say);
  }

  // What each type and status is: the person's word, the export's, a guess, or a question.
  const tally = new Map<string, number>();
  const statusTally = new Map<string, number>();
  const typeIs = (v: string): Treatment | null =>
    mapping.type ? (own(choices.types, v) ?? own(preset?.types, v.toLowerCase()) ?? (preset?.allTypes ? null : guessTreatment(v))) : "sale";
  const refundsShown = !!mapping.refunds || body.some((r) => GIVES_BACK.test(cell(r, "type")) || (mapping.gross ?? []).some((c) => (toolCents(r[c] ?? "") ?? 0) < 0));
  const statusIs = (v: string) => (mapping.status ? (own(choices.statuses, v) ?? guessStatus(v, refundsShown)) : "in");

  const left = new Map<string, LeftOut>();
  const leave = (why: string, cents: number) => {
    const l = left.get(why) ?? { why, rows: 0, cents: 0 };
    l.rows++;
    l.cents += cents;
    left.set(why, l);
  };
  const unread: string[] = [];
  const undated: string[] = [];
  const foreign: string[] = [];
  const rounded: string[] = [];
  const unequal: Array<{ where: string; got: number; total: number }> = [];
  const misread: string[] = [];
  const needed = Math.max(...Object.values(mapping).flat()) + 1;
  let read: Row[] = [];
  body.forEach((r, i) => {
    const raw = cell(r, "date");
    const money = {} as Row["money"];
    let blank = true;
    let bad = "";
    for (const role of MONEY as Money[]) {
      let sum = 0;
      for (const c of mapping[role] ?? []) {
        const cents = toolCents(r[c] ?? "");
        if (cents === null) bad ||= `${columns[c].heading} is “${(r[c] ?? "").trim().slice(0, 30)}”`;
        else sum += cents;
        if (cents !== 0) blank = false;
      }
      money[role] = sum;
    }
    // A totals line, or a line of the file's own (an opening balance, a footnote): no sale.
    if (/^((grand|report|sub) ?)?totals?:?$/i.test((r.find((c) => c.trim() !== "") ?? "").trim())) return;
    if (blank && !raw) return;
    const where = `row ${rowOf(i)}${raw ? ` (${raw.slice(0, 24)})` : ""}`;
    if (outOfLine(r, headings, needed, !!toolDay(raw, order))) return void misread.push(where);
    const type = cell(r, "type");
    const status = cell(r, "status");
    const is = typeIs(type);
    const counts = statusIs(status);
    // A payout's own status ("Issued"), or a failed row's type, is nothing to ask about.
    if (mapping.type && counts !== "out") tally.set(type, (tally.get(type) ?? 0) + 1);
    if (mapping.status && (is !== "out" || counts === "out")) statusTally.set(status, (statusTally.get(status) ?? 0) + 1);
    const amount = money.net || money.gross || money.fees;
    const skip = preset?.skip?.find((s) => s.is.test(other(r, s.column)));
    if (skip) return leave(skip.why, amount);
    if (counts === "out") return leave(`${status || "No status"}`, amount);
    // A payout is the bank's to show. What the tool charged for sending it isn't.
    // Not on a type the person left out themselves: that is the whole row.
    const charged = is === "out" && !own(choices.types, type) && money.gross !== 0 && money.fees !== 0 && !!raw && !bad;
    if (is === "out") {
      leave(type || "No type", charged ? money.gross : amount);
      if (!charged) return;
      const net = mapping.net ? money.net - money.gross : 0;
      for (const k of MONEY as Money[]) if (k !== "fees") money[k] = k === "net" ? net : 0;
    }
    if (!raw) return leave("No date (not paid yet)", amount);
    if (bad) return void unread.push(`${where}: ${bad}`);
    const day = toolDay(raw, order);
    if (!day) return void undated.push(`${where}`);
    const currency = cell(r, "currency");
    if (currency && !/^(usd|us\$|\$|us dollars?)$/i.test(currency)) return void foreign.push(`${where}: ${currency.slice(0, 12)}`);
    const id = cell(r, "id");
    // A spreadsheet rounds a long number to 1.9044E+18, and then every one reads the same.
    if (/^\d(\.\d+)?E\+\d+$/i.test(id)) return void rounded.push(where);
    const text = cell(r, "description");
    const givesBack = GIVES_BACK.test(type) && !COMES_BACK.test(type);
    if (tool.wallet && is === "sale" && money.gross < 0 && !GIVES_BACK.test(type)) {
      return leave(`${type || "Payments"}: money you spent from the balance`, amount);
    }
    if (tool.wallet && is === "sale" && money.gross > 0 && givesBack && preset) {
      return leave(`${type}: money given back to you`, amount);
    }
    if (blank) return;
    if (preset?.total) {
      const written = other(r, preset.total);
      const total = written ? toolCents(written) : null;
      if (written && total === null) return void unread.push(`${where}: ${preset.total} is “${written.slice(0, 30)}”`);
      if (total !== null && total !== money.gross + money.tips) unequal.push({ where, got: money.gross + money.tips, total });
    }
    if (preset?.refund) {
      const { date, gross, tips } = preset.refund;
      const wrong = [gross, tips].find((h) => toolCents(other(r, h)) === null);
      if (wrong) return void unread.push(`${where}: ${wrong} is “${other(r, wrong).slice(0, 30)}”`);
      const back = [gross, tips].map((h) => -Math.abs(toolCents(other(r, h))!));
      const none = {} as Row["money"];
      for (const k of MONEY as Money[]) none[k] = 0;
      if (back[0] || back[1]) {
        const given = other(r, date) ? toolDay(other(r, date), order) : day;
        if (!given) return void undated.push(`${where}, ${date}`);
        read.push({ n: rowOf(i), day: given, id, refundOf: id, type: "Refund", text, is: is ?? "sale", money: { ...none, gross: back[0] || 0, tips: back[1] || 0 } });
      }
    }
    // An unanswered type or status is asked about below; until then its rows read as sales.
    read.push({ n: rowOf(i), day, id, type, text, is: charged ? "fee" : (is ?? "sale"), money });
  });

  file.types = [...tally].map(([value, n]) => ({ value, rows: n, is: typeIs(value) }));
  file.statuses = [...statusTally].map(([value, n]) => ({ value, rows: n, is: statusIs(value) }));
  file.leftOut = [...left.values()].sort((a, b) => b.rows - a.rows);

  const ask = (words: WordCount<unknown>[], what: string) => {
    const open = words.filter((w) => w.is === null);
    if (open.length) file.problems.push(`Say what ${open.length === 1 ? "this" : "these"} ${what} ${open.length === 1 ? "is" : "are"}: ${some(open, (w) => `“${w.value || "blank"}”`)}.`);
  };
  ask(file.types, file.types.filter((t) => t.is === null).length === 1 ? "type" : "types");
  ask(file.statuses, file.statuses.filter((t) => t.is === null).length === 1 ? "status" : "statuses");
  if (foreign.length) file.problems.push(`Only US dollars can be imported, and these rows aren't: ${some(foreign, String)}. Export the US dollar rows on their own.`);
  if (rounded.length) file.problems.push(`The transaction numbers were rounded by a spreadsheet, so one can't be told from another: ${some(rounded, String)}. Export the file again and import it without opening it first.`);
  if (misread.length) file.problems.push(misreadProblem(misread));
  if (undated.length) file.problems.push(`These dates can't be read: ${some(undated, String)}.`);
  if (unread.length) file.problems.push(`These amounts can't be read: ${some(unread, String)}.`);

  if (unequal.length) {
    file.problems.push(
      `${unequal.length === 1 ? "A row doesn't" : `${unequal.length.toLocaleString("en-US")} rows don't`} come to the file's own ${preset!.total}: ${some(unequal, (u) => `${u.where} comes to ${formatUSD(u.got)}, the file says ${formatUSD(u.total)}`)}. If a tip or gratuity is inside the sales amount already, take its column off Tips.`
    );
  }
  if (!preset) file.notes.push(...[turnUnsigned(read)].filter((n) => n !== null));
  if (preset?.byId) read = oneRowPerNumber(read);
  const { how, wrong } = readingOf(read, mapping, preset, choices.includes);
  file.includes = how.includes;
  if (wrong.length) {
    file.problems.push(
      `${wrong.length === 1 ? "A row doesn't" : `${wrong.length.toLocaleString("en-US")} rows don't`} add up to the file's own net: ${some(wrong, (r) => {
        const got = parts(r.money, how).net;
        return `row ${r.n} (${toInputDate(r.day)}${r.id ? `, ${r.id.slice(0, 24)}` : ""}) comes to ${formatUSD(got)}, the file says ${formatUSD(r.money.net)}`;
      })}. A column is missing or picked for the wrong thing.`
    );
  }

  const kept = read.flatMap((r) => {
    const amounts = amountsOf(r, how);
    return amounts ? [{ r, amounts }] : [];
  });
  const readBy = hash(...(["date", "id"] as const).map((role) => (mapping[role] ?? []).map((i) => headingKey(headings[i])))).slice(0, 8);
  const refs = referencesFor(tool.id, readBy, kept);
  file.entries = kept.map(({ r, amounts }, i) => ({
    date: r.day,
    memo: [tool.name, r.type || "sale", r.text || r.id].filter(Boolean).join(" · ").slice(0, 160),
    amounts,
    ...refs[i],
  }));
  if (!mapping.net && !preset) file.notes.push("The file has no net to check against, so compare the figures below with the tool's own before importing.");
  if (!mapping.currency) file.notes.push("The file doesn't say its currency; it is read as US dollars.");
  if (file.problems.length === 0 && file.entries.length === 0) file.problems.push("There is nothing to import in that file: every row is left out or zero.");
  return file;
}

/** A value only if it was really set: a type named "constructor" is not one of an object's own words. */
function own<T>(words: Record<string, T> | undefined, key: string): T | undefined {
  return words && Object.hasOwn(words, key) ? words[key] : undefined;
}

/** An invoice exported a line at a time, as the one sale it is. */
function oneRowPerNumber(rows: Row[]): Row[] {
  const byId = new Map<string, Row>();
  const out: Row[] = [];
  for (const r of rows) {
    const key = r.id ? `${r.id}\n${r.day.getTime()}\n${r.is}` : "";
    const first = key ? byId.get(key) : undefined;
    if (!first) {
      const own = { ...r, money: { ...r.money } };
      if (key) byId.set(key, own);
      out.push(own);
    } else for (const k of MONEY as Money[]) first.money[k] += r.money[k];
  }
  return out;
}
