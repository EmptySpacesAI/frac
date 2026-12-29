import { gunzipSync } from "node:zlib";
import { parseStatementDate } from "@/lib/csvImport";
import { toInputDate } from "@/lib/period";
import { balancedEntries, kindOfType, type QboAccount, type QboEntry, type QboJournal } from "@/lib/quickbooks";
import { unescapeXml } from "@/lib/xlsx";

// Moving in from GnuCash: its own book file holds everything — the account
// tree and every transaction with its splits — so one file is the whole move.
// GnuCash saves XML, gzip-compressed, unless a book was saved as SQLite; that
// one is told how to save as XML. Reading is here and pure; the plan and the
// writing are the ones QuickBooks' import uses (lib/quickbooksImport.ts).
//
// Read against GnuCash's own example and test books (doc/examples and
// libgnucash/backend/xml/test in its repository) and its XML format notes,
// 2026-12-19. GnuCash writes this file itself and always the same way, so the
// elements are found by name rather than with a general XML parser.

/**
 * What a compressed book may unpack to, the same ceiling a spreadsheet's parts
 * have (lib/xlsx.ts): the whole of it is held as text at once, and a 20 MB
 * upload of nothing unpacks to gigabytes — past what the task's heap holds, and
 * a crash there takes every company's requests with it. A book of the most
 * lines one import takes (lib/quickbooksImport.ts) is about 40 MB.
 */
const MAX_XML_BYTES = 64 * 1024 * 1024;

/** GnuCash's account types, said as the QuickBooks type names lib/quickbooks.ts knows. */
const ACCOUNT_TYPES: Record<string, string> = {
  BANK: "Bank",
  CASH: "Bank",
  ASSET: "Other Current Asset",
  // Held at what was paid: a split's value is in the transaction's currency, its quantity the shares.
  STOCK: "Other Current Asset",
  MUTUAL: "Other Current Asset",
  RECEIVABLE: "Accounts receivable",
  CREDIT: "Credit Card",
  LIABILITY: "Other Current Liability",
  PAYABLE: "Accounts payable",
  EQUITY: "Equity",
  // What GnuCash balances a trade between two currencies or commodities with.
  TRADING: "Equity",
  INCOME: "Income",
  EXPENSE: "Expense",
};

/**
 * The accounts GnuCash makes for itself, to hold what a transaction is out by
 * (Imbalance-USD, where Check & Repair puts it) or a split with no account
 * (Orphan-USD). It makes them of type BANK, and they are not money in a bank:
 * as one, what the book is out by was counted in the company's cash.
 */
const SCRUB_ACCOUNT = /^(Imbalance|Orphan)-[A-Z]{3}$/;

const GZIP = [0x1f, 0x8b];
const SQLITE = "SQLite format 3\u0000";
const TEMPLATES_OPEN = "<gnc:template-transactions>";
const TEMPLATES_CLOSE = "</gnc:template-transactions>";

type GnucashBook =
  | { ok: true; journal: Extract<QboJournal, { ok: true }>; accounts: QboAccount[]; unknownTypes: string[] }
  | { ok: false; error: string; problems?: string[] };

const NOT_A_BOOK = "That isn't a GnuCash book. Pick the file GnuCash saves your books in (it usually ends in .gnucash).";

/** The text of the first <tag …>…</tag> in `xml`, or "" (also for <tag/>). */
function text(xml: string, tag: string): string {
  const open = xml.indexOf(`<${tag}`);
  if (open < 0) return "";
  const gt = xml.indexOf(">", open);
  if (gt < 0 || xml[gt - 1] === "/") return "";
  const close = xml.indexOf(`</${tag}>`, gt);
  return close < 0 ? "" : unescapeXml(xml.slice(gt + 1, close)).trim();
}
/**
 * Every <tag …>…</tag> block in `xml`, in order, without one regular
 * expression over the whole file. The name is checked before the closing tag
 * is looked for: looked for first, a book of millions of `<gnc:accountX` and
 * one `</gnc:account>` read on to the end of the file from each of them, hours
 * of it with every company's requests waiting. `work` counts those searches,
 * for the test that holds this to one pass.
 */
export function* blocks(xml: string, tag: string, work?: { searches: number }): Generator<string> {
  const start = `<${tag}`;
  const end = `</${tag}>`;
  let at = 0;
  for (;;) {
    const open = xml.indexOf(start, at);
    if (open < 0) return;
    // Not a longer tag that starts the same way (<trn:split> and <trn:splits>).
    if (!/[\s>]/.test(xml.charAt(open + start.length))) {
      at = open + start.length;
      continue;
    }
    if (work) work.searches++;
    const close = xml.indexOf(end, open);
    if (close < 0) return;
    yield xml.slice(open, close);
    at = close + end.length;
  }
}

/** Cents from GnuCash's "12345/100"; null when it isn't a whole number of cents or isn't a fraction at all. */
function centsOf(value: string): number | null {
  const m = value.match(/^(-?\d+)\/(\d+)$/);
  if (!m) return null;
  const [n, d] = [BigInt(m[1]), BigInt(m[2])];
  if (d === BigInt(0) || (n * BigInt(100)) % d !== BigInt(0)) return null;
  const cents = Number((n * BigInt(100)) / d);
  return Number.isSafeInteger(cents) ? cents : null;
}

export function readGnucash(bytes: Uint8Array): GnucashBook {
  if (new TextDecoder("latin1").decode(bytes.subarray(0, SQLITE.length)) === SQLITE) {
    return { ok: false, error: "This GnuCash book was saved as a database (SQLite). In GnuCash choose File, Save As, set the data format to XML, and import the file that makes." };
  }
  let raw = bytes;
  if (bytes[0] === GZIP[0] && bytes[1] === GZIP[1]) {
    try {
      raw = gunzipSync(bytes, { maxOutputLength: MAX_XML_BYTES });
    } catch {
      return { ok: false, error: "That GnuCash book couldn't be unpacked: it is damaged, or far larger than a company's books. Save it again from GnuCash and import that." };
    }
  }
  const xml = new TextDecoder("utf-8").decode(raw);
  if (!/<gnc-v2[\s>]/.test(xml.slice(0, 4096))) return { ok: false, error: NOT_A_BOOK };
  // Scheduled transactions keep their templates as accounts and transactions
  // of their own: not the books. The file is read as the parts around them,
  // not joined up again without them — that was a second copy of it in memory.
  const parts: string[] = [];
  let rest = xml;
  for (;;) {
    const from = rest.indexOf(TEMPLATES_OPEN);
    const to = from < 0 ? -1 : rest.indexOf(TEMPLATES_CLOSE, from);
    if (to < 0) break;
    parts.push(rest.slice(0, from));
    rest = rest.slice(to + TEMPLATES_CLOSE.length);
  }
  parts.push(rest);
  const every = function* (tag: string): Generator<string> {
    for (const part of parts) yield* blocks(part, tag);
  };

  type Node = { name: string; type: string; parent: string; code: string; description: string };
  const nodes = new Map<string, Node>();
  for (const a of every("gnc:account")) {
    nodes.set(text(a, "act:id"), { name: text(a, "act:name"), type: text(a, "act:type").toUpperCase(), parent: text(a, "act:parent"), code: text(a, "act:code"), description: text(a, "act:description") });
  }
  if (nodes.size === 0) return { ok: false, error: NOT_A_BOOK };
  /** "Assets:Bank:Checking One", from the top account under the root. A colon in a name would read as a level. */
  const fullName = (id: string): string => {
    const parts: string[] = [];
    for (let n = nodes.get(id), hops = 0; n && n.type !== "ROOT" && hops < 50; n = nodes.get(n.parent), hops++) parts.unshift(n.name.replace(/:/g, "-"));
    return parts.join(":");
  };
  const accounts: QboAccount[] = [];
  const unknown = new Set<string>();
  const nameOf = new Map<string, string>();
  for (const [id, n] of nodes) {
    if (n.type === "ROOT") continue;
    const name = fullName(id);
    const said = n.type === "BANK" && SCRUB_ACCOUNT.test(n.name) ? "Other Current Asset" : Object.hasOwn(ACCOUNT_TYPES, n.type) ? ACCOUNT_TYPES[n.type] : undefined;
    const kind = said ? kindOfType(said) : undefined;
    nameOf.set(id, name);
    if (!said || !kind) {
      unknown.add(n.type);
      continue;
    }
    accounts.push({ name, kind, description: n.description, number: n.code });
  }

  const entries: QboEntry[] = [];
  const problems: string[] = [];
  const foreign = new Map<string, number>();
  let debits = 0;
  let nth = 0;
  for (const t of every("gnc:transaction")) {
    nth++;
    // Tools > Close Book writes each closed year's income and expense into
    // equity as transactions of their own, marked with this slot. The
    // statements here close every year themselves (lib/balances.ts), so
    // bringing those in would close each year twice and leave its profit and
    // loss at zero.
    if (t.includes("<slot:key>book_closing</slot:key>")) continue;
    const currency = text(t.slice(t.indexOf("<trn:currency>")), "cmdty:id") || "USD";
    if (currency !== "USD") {
      foreign.set(currency, (foreign.get(currency) ?? 0) + 1);
      continue;
    }
    const posted = text(t.slice(Math.max(0, t.indexOf("<trn:date-posted>"))), "ts:date");
    // The day as the book wrote it ("2000-09-08 21:18:41 +0200"): GnuCash posts on a day, and its time is the writer's clock.
    // A day that isn't one (February 31) is refused, not rolled into March.
    const date = parseStatementDate(posted.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? "");
    const name = text(t, "trn:description");
    if (!date) {
      problems.push(`Transaction ${nth}${name ? ` (${name})` : ""}: “${posted}” isn't a date.`);
      continue;
    }
    const entry: QboEntry = { date, type: "", num: text(t, "trn:num"), name, lines: [], row: nth };
    let bad = false;
    for (const s of blocks(t, "trn:split")) {
      const value = text(s, "split:value");
      const cents = centsOf(value);
      const account = nameOf.get(text(s, "split:account"));
      if (cents === null || !account) {
        problems.push(`${toInputDate(date)}${name ? ` ${name}` : ""}: ${cents === null ? `“${value}” isn't an amount in whole cents` : "a split books to an account the book doesn't have"}.`);
        bad = true;
        break;
      }
      if (cents === 0) continue;
      if (cents > 0) debits += cents;
      entry.lines.push({ account, memo: text(s, "split:memo") || name, debitCents: cents > 0 ? cents : 0, creditCents: cents < 0 ? -cents : 0 });
    }
    if (!bad) entries.push(entry);
  }
  if (foreign.size) {
    const which = [...foreign].map(([c, n]) => `${n.toLocaleString("en-US")} in ${c}`).join(", ");
    return { ok: false, error: `This book has transactions in other currencies (${which}). Frac keeps a company's books in US dollars, so a book kept in another currency can't be imported.` };
  }
  const kept = balancedEntries(entries, problems);
  if (problems.length) {
    // GnuCash itself balances one that doesn't, into an Imbalance account, when asked to.
    return {
      ok: false,
      error: `${problems.length === 1 ? "One transaction" : `${problems.length} transactions`} in that book couldn't be read, so nothing was imported. If they don't balance, open the book in GnuCash, run Check & Repair from the Actions menu, save, and import again.`,
      problems: problems.slice(0, 20),
    };
  }
  if (kept.length === 0) return { ok: false, error: "That GnuCash book has no transactions in it." };
  return { ok: true, journal: { ok: true, entries: kept, totalCents: debits }, accounts, unknownTypes: [...unknown] };
}
