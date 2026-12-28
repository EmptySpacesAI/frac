import { DAY_MS, FAR_PAST } from "@/lib/period";
import { unescapeXml } from "@/lib/xlsx";

// The file a bank's "Download transactions" button gives: OFX, and the two
// names Intuit sells it under — .QFX (Quicken) and .QBO (QuickBooks Web
// Connect). One format: a header, then tags. Version 1 is SGML, where a value
// runs from its tag to the end of the line with no closing tag; version 2 is
// XML. Both read the same way here: a transaction is what sits between
// <STMTTRN> and </STMTTRN>, and a value is what follows its tag up to the
// next "<" or line break. Deterministic, like the CSV reader beside it
// (lib/csvImport.ts): nothing is guessed from a value.

type OfxRow = {
  date: Date;
  description: string;
  amountCents: number;
  /** The bank's own id for the row (FITID); "" when the file gives none. */
  fitId: string;
};

type OfxRead =
  /** `unreadableRows`: the first few of the transactions counted in `unreadable`, each with which it is and why. */
  | { ok: true; rows: OfxRow[]; unreadable: number; unreadableRows: string[]; skipped: number; card: boolean }
  | { ok: false; error: string };

/** Whether a file's text is OFX (or QFX, or QBO), whatever its name says. */
export function looksLikeOfx(text: string): boolean {
  const head = text.slice(0, 4096);
  return /<OFX>/i.test(head) || /^\s*OFXHEADER\s*[:=]/im.test(head) || /<\?OFX\s/i.test(head);
}

/** Rows named in an answer, with why each wasn't read. */
const NAMED_ROWS = 20;

/** A tag's value inside `block`: up to the next tag or line break. "" when the tag isn't there. */
function valueOf(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}>([^<\\r\\n]*)`, "i"));
  if (!m) return "";
  // XML files may wrap a value in CDATA, which the "<" above stops short of.
  const cdata = block.match(new RegExp(`<${tag}>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>`, "i"));
  // SGML's names are in any case, and banks write &nbsp;.
  return unescapeXml(cdata ? cdata[1] : m[1], true).trim().replace(/\s+/g, " ");
}

/**
 * "20260305", "20260305120000", "20260305120000.000[-5:EST]" → that day, at
 * UTC midnight. The first eight digits are the day as the bank wrote it; the
 * time and zone after them are not applied, since a bank that writes midnight
 * GMT for a posting date means the date, not the evening before in New York.
 */
export function parseOfxDate(raw: string): Date | null {
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})/);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCMonth() === mo - 1 && date.getUTCDate() === d ? date : null;
}

/**
 * "-12.50", "+1200", "1200.5", "-12,50", "-.50" → cents. OFX allows a comma
 * or a period as the decimal mark and no thousands separators, so "-12,50" is
 * twelve fifty here (in a CSV, where commas group thousands, it is refused),
 * and the zero before the mark is optional: "-.50" is fifty cents out.
 * Anything with both marks, or more than two decimals, isn't an amount.
 */
export function parseOfxAmount(raw: string): number | null {
  const m = raw.trim().match(/^([+-]?)(\d*)(?:[.,](\d{1,2}))?$/);
  if (!m || (m[2] === "" && m[3] === undefined)) return null;
  const cents = Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? (m[1] === "-" ? -cents : cents) : null;
}

const TYPE_WORDS: Record<string, string> = {
  CHECK: "Check",
  ATM: "ATM",
  INT: "Interest",
  DIV: "Dividend",
  FEE: "Bank fee",
  SRVCHG: "Service charge",
  DEP: "Deposit",
  XFER: "Transfer",
  POS: "Card purchase",
  PAYMENT: "Payment",
  DIRECTDEP: "Direct deposit",
  DIRECTDEBIT: "Direct debit",
  REPEATPMT: "Repeating payment",
  CASH: "Cash withdrawal",
  CREDIT: "Credit",
  DEBIT: "Debit",
  OTHER: "Other",
};

/**
 * The words for a row. NAME is the payee, cut by the format at 32 characters;
 * MEMO is the rest of what the bank knows. Banks fill them three ways: the
 * memo repeats the name in full (the memo is used), the memo adds to it (both,
 * name first), or only one is there. With neither, the type and check number.
 */
function describe(block: string): string {
  const payeeBlock = block.match(/<PAYEE>([\s\S]*?)(?:<\/PAYEE>|$)/i)?.[1] ?? "";
  const name = valueOf(block, "NAME") || valueOf(payeeBlock, "NAME");
  const memo = valueOf(block, "MEMO");
  const check = valueOf(block, "CHECKNUM");
  let words: string;
  if (name && memo) {
    const [n, mm] = [name.toLowerCase(), memo.toLowerCase()];
    words = mm.startsWith(n) || mm.includes(n) ? memo : n.includes(mm) ? name : `${name} ${memo}`;
  } else words = name || memo;
  if (!words) {
    const type = valueOf(block, "TRNTYPE").toUpperCase();
    words = Object.hasOwn(TYPE_WORDS, type) ? TYPE_WORDS[type] : "";
    if (check && /^\d+$/.test(check) && Number(check) > 0) words = `${words || "Check"} ${check}`.trim();
  } else if (check && /^\d+$/.test(check) && Number(check) > 0 && !words.includes(check) && valueOf(block, "TRNTYPE").toUpperCase() === "CHECK") {
    words = `${words} ${check}`;
  }
  return words.slice(0, 300);
}

/**
 * The rows of an OFX, QFX or QBO file, oldest first: money in positive, money
 * out negative, as the format has it for a bank account and for a card (a
 * purchase is negative on both). One account per file: a file holding two is
 * refused, since its rows would all land on the one account being imported
 * onto. Rows whose date or amount can't be read, or whose amount is in
 * another currency, are counted, not guessed at.
 */
export function readOfx(text: string, maxRows: number): OfxRead {
  if (!looksLikeOfx(text)) return { ok: false, error: "That isn't an OFX, QFX or QBO file." };
  const statements = text.match(/<(?:CC)?STMTRS>/gi) ?? [];
  if (statements.length === 0) {
    return /<INVSTMTRS>/i.test(text)
      ? { ok: false, error: "That's an investment account's file. Only bank and card statements import." }
      : { ok: false, error: "That file has no bank statement in it." };
  }
  if (statements.length > 1) {
    return { ok: false, error: `That file holds ${statements.length} accounts. Download one account at a time, and import each onto its own account here.` };
  }
  const currency = valueOf(text, "CURDEF").toUpperCase();
  if (currency && currency !== "USD") return { ok: false, error: `That statement is in ${currency}. Statements import into USD accounts only.` };

  const blocks: string[] = [];
  const re = /<STMTTRN>([\s\S]*?)(?=<\/STMTTRN>|<STMTTRN>|<\/BANKTRANLIST>|$)/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    blocks.push(m[1]);
    if (blocks.length > maxRows) {
      return { ok: false, error: `That's over ${maxRows.toLocaleString("en-US")} rows — import it a year at a time.` };
    }
  }
  if (blocks.length === 0) return { ok: false, error: "That file has no transactions in it." };

  const rows: OfxRow[] = [];
  let unreadable = 0;
  const unreadableRows: string[] = [];
  // Nothing before the books can begin, nor after tomorrow: a misread date,
  // counted, not booked a century off (as lib/csvImport.ts → readStatement).
  const latest = Date.now() + 2 * DAY_MS;
  for (const [nth, block] of blocks.entries()) {
    const [rawDate, rawAmount] = [valueOf(block, "DTPOSTED"), valueOf(block, "TRNAMT")];
    const date = parseOfxDate(rawDate);
    const amountCents = parseOfxAmount(rawAmount);
    const description = describe(block);
    const dateFits = date !== null && date.getTime() >= FAR_PAST.getTime() && date.getTime() <= latest;
    // A row may name a currency of its own (<CURRENCY>): its amount is in
    // that, not the statement's dollars. <ORIGCURRENCY> is the other way
    // round — an amount already converted — and reads as it is.
    const ownCurrency = valueOf(block.match(/<CURRENCY>([\s\S]*?)(?:<\/CURRENCY>|$)/i)?.[1] ?? "", "CURSYM").toUpperCase();
    const foreign = ownCurrency !== "" && ownCurrency !== "USD";
    if (!date || !dateFits || amountCents === null || amountCents === 0 || !description || foreign) {
      unreadable++;
      if (unreadableRows.length < NAMED_ROWS) {
        const said = (v: string) => `“${v.slice(0, 30)}”`;
        const why = !date
          ? rawDate ? `${said(rawDate)} isn't a date` : "it has no date"
          : !dateFits
            ? `${said(rawDate)} is before 2000 or after tomorrow`
            : amountCents === null
              ? rawAmount ? `${said(rawAmount)} isn't an amount` : "it has no amount"
              : amountCents === 0
                ? "its amount is zero"
                : !description
                  ? "it has no description"
                  : `it is in ${ownCurrency}, not US dollars`;
        unreadableRows.push(`Transaction ${nth + 1}: ${why}.`);
      }
      continue;
    }
    rows.push({ date, description, amountCents, fitId: valueOf(block, "FITID") });
  }
  // Oldest first and stable, as the CSV reader sorts and for its reasons.
  rows.sort((a, b) => a.date.getTime() - b.date.getTime());
  return { ok: true, rows, unreadable, unreadableRows, skipped: 0, card: /<CCSTMTRS>/i.test(text) };
}
