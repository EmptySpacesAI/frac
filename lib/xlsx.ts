import { inflateRawSync } from "node:zlib";

// A worksheet of an .xlsx file as rows of text — the first, or the first that
// is the one the caller is after — enough to read a report another program
// exported (lib/quickbooks.ts), with no dependency: an .xlsx is a ZIP of XML.
// Server only (node:zlib).
//
// Cells come back as the text the file stores: a shared or inline string as it
// is, a number as its digits (a date cell is a serial number, which the reader
// of that column turns into a day — excelSerialDay), a formula as its cached
// value. Styles are not read.

/**
 * What a file's parts may unpack to, all of them together: a report is a few
 * MB, a ZIP bomb is not. One budget, not one per part — four parts of 64 MB
 * each, held as text at once, are past what the task's heap holds, and a
 * crash there takes every company's requests with it.
 */
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
/** A worksheet's last column, XFD. */
const MAX_COLUMNS = 16_384;
/**
 * Cells in all, counting the empty ones a row is filled out with: the most
 * lines an import takes, at some twenty columns. One cell at XFD on each of
 * 400,000 rows is a small file, and was billions of them.
 */
const MAX_CELLS = 10_000_000;
/** The workbook and its relationships name the sheets: a few KB. */
const MAX_INDEX_BYTES = 1024 * 1024;

export class NotASpreadsheet extends Error {}
/**
 * A workbook that counts its days from 1904, as Excel for Mac once did by
 * default: a date cell is a bare number and styles are not read, so nothing
 * here can tell which numbers to move by four years and a day. Read as they
 * are, every date landed that much early.
 */
export class Dates1904 extends NotASpreadsheet {}
/** What to say for one: saved as CSV, the dates are written out as days. */
export const DATES_1904 = "uses the 1904 date system, an old Excel for Mac setting, so its dates can't be read. Save it as CSV and import that.";
/** Sheets looked through for the one a caller wants. */
const MAX_SHEETS = 20;

export function looksLikeXlsx(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/** The ZIP's entries by name, read from its central directory. Each is read with the most bytes it may unpack to. */
export function zipEntries(bytes: Uint8Array): Map<string, (max: number) => Buffer> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end-of-central-directory record: in the last 64 KB + 22 bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new NotASpreadsheet("no ZIP directory");
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, (max: number) => Buffer>();
  for (let n = 0; n < count; n++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw new NotASpreadsheet("bad ZIP directory");
    const method = buf.readUInt16LE(at + 10);
    const compressed = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
    out.set(name, (max) => {
      if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new NotASpreadsheet("bad ZIP entry");
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + compressed);
      if (method !== 0 && method !== 8) throw new NotASpreadsheet("unsupported compression");
      if (max < 1 || (method === 0 && data.length > max)) throw new NotASpreadsheet("too large");
      return method === 0 ? data : inflateRawSync(data, { maxOutputLength: max });
    });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
/**
 * Text with its XML character references read: the five named ones, and a
 * character by its number when that is one (0 and anything past U+10FFFF
 * stay as written, where String.fromCodePoint would throw). The one decoder
 * for every file read by tag here: a workbook's, a GnuCash book's
 * (lib/gnucash.ts), and, with `sgml`, an OFX file's (lib/ofx.ts), whose names
 * come in any case and include &nbsp;. A name looked up is one of the table's
 * own: "&constructor;" is not an entity.
 */
export function unescapeXml(s: string, sgml = false): string {
  return s.replace(sgml ? /&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+);/gi : /&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (m, e: string) => {
    if (e[0] !== "#") {
      const name = sgml ? e.toLowerCase() : e;
      return sgml && name === "nbsp" ? " " : Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : m;
    }
    const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

/**
 * Every `<tag …/>` and `<tag …>…</tag>` in `xml`, in order: its attributes,
 * and its body (null when it closes itself). One pass with indexOf, stopping
 * at a tag that never closes. A regex that looked for the closing tag from
 * each opening one read the rest of the file again for every tag left open —
 * a few KB of `<row>` unpacking to megabytes held the one server process for
 * hours — and, trying the opening form first, took a self-closing `<si/>` or
 * `<row/>` for one that ran on to the next one's end, so every shared string
 * after an empty one named the string before it.
 */
function* elements(xml: string, tag: string): Generator<{ attrs: string; body: string | null }> {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let at = 0;
  for (;;) {
    const start = xml.indexOf(open, at);
    if (start < 0) return;
    const nameEnd = start + open.length;
    // "<c" also begins "<col", and "<t" "<tabColor": the name ends here, or it is another tag.
    if (!/[\s/>]/.test(xml.charAt(nameEnd))) {
      at = nameEnd;
      continue;
    }
    const end = xml.indexOf(">", nameEnd);
    if (end < 0) return;
    if (xml.charCodeAt(end - 1) === 47 /* "/" */) {
      yield { attrs: xml.slice(nameEnd, end - 1), body: null };
      at = end + 1;
      continue;
    }
    const stop = xml.indexOf(close, end + 1);
    if (stop < 0) return;
    yield { attrs: xml.slice(nameEnd, end), body: xml.slice(end + 1, stop) };
    at = stop + close.length;
  }
}

/** The text of every <t> in a string item, phonetic runs left out. */
function textOf(xml: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const phonetic = xml.indexOf("<rPh", at);
    const upTo = phonetic < 0 ? xml.length : phonetic;
    for (const t of elements(xml.slice(at, upTo), "t")) out += unescapeXml(t.body ?? "");
    const resume = phonetic < 0 ? -1 : xml.indexOf("</rPh>", phonetic);
    if (resume < 0) return out;
    at = resume + "</rPh>".length;
  }
}

/** "BC12" → 54 (zero-based column). */
function columnOf(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}

/**
 * The first sheet's rows, each as wide as its last filled cell; rows the file
 * leaves out come back empty, so a blank line between two blocks is still one.
 * With `wanted`, the first sheet it says yes to, in the workbook's order: a
 * program may put a sheet of its own (tips, a cover) ahead of the report. The
 * first sheet's when none is, so what is said of the file is said of that.
 * Throws NotASpreadsheet when the bytes aren't a workbook.
 */
export function readXlsx(bytes: Uint8Array, maxRows = Infinity, maxColumns = MAX_COLUMNS, wanted?: (rows: string[][]) => boolean): string[][] {
  let entries: Map<string, (max: number) => Buffer>;
  try {
    entries = zipEntries(bytes);
  } catch (e) {
    throw e instanceof NotASpreadsheet ? e : new NotASpreadsheet("unreadable ZIP");
  }
  let budget = MAX_UNPACKED_BYTES;
  const part = (name: string, max = budget) => {
    const read = entries.get(name);
    if (!read) return null;
    try {
      const unpacked = read(Math.min(max, budget));
      budget -= unpacked.length;
      return unpacked.toString("utf8");
    } catch {
      throw new NotASpreadsheet(`unreadable ${name}`);
    }
  };
  // The sheets in the workbook's order, each by its relationship; sheet1.xml for the first when that can't be followed.
  const workbook = part("xl/workbook.xml", MAX_INDEX_BYTES);
  const rels = part("xl/_rels/workbook.xml.rels", MAX_INDEX_BYTES);
  for (const pr of workbook ? elements(workbook, "workbookPr") : []) {
    if (/\bdate1904="(1|true)"/.test(pr.attrs)) throw new Dates1904("1904 date system");
    break;
  }
  const relIds: string[] = [];
  for (const sheet of workbook ? elements(workbook, "sheet") : []) {
    const relId = sheet.attrs.match(/\br:id="([^"]+)"/)?.[1];
    if (relId) relIds.push(relId);
    if (relIds.length >= MAX_SHEETS) break;
  }
  const targets = new Map<string, string>();
  for (const rel of rels ? elements(rels, "Relationship") : []) {
    const relId = rel.attrs.match(/\bId="([^"]+)"/)?.[1];
    const target = rel.attrs.match(/\bTarget="([^"]+)"/)?.[1];
    if (relId && target) targets.set(relId, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  }
  const paths = relIds.map((relId) => targets.get(relId));
  const sheet = part(paths[0] ?? "xl/worksheets/sheet1.xml");
  if (!sheet) throw new NotASpreadsheet("no worksheet");
  const shared: string[] = [];
  const sst = part("xl/sharedStrings.xml");
  if (sst) for (const si of elements(sst, "si")) shared.push(textOf(si.body ?? ""));

  const rowsOf = (xml: string): string[][] => {
    const rows: string[][] = [];
    let cells = 0;
    for (const r of elements(xml, "row")) {
      const at = Number(r.attrs.match(/\br="(\d+)"/)?.[1] ?? rows.length + 1) - 1;
      if (at >= maxRows) break;
      while (rows.length < at) rows.push([]);
      const row: string[] = [];
      let next = 0;
      for (const c of elements(r.body ?? "", "c")) {
        const attrs = c.attrs;
        const ref = attrs.match(/\br="([A-Z]+)\d+"/)?.[1];
        const col = ref ? columnOf(ref) : next;
        // A sheet ends at column XFD. A reference past it ("ZZZZZZZ1") had the row padded out to it, cell by empty cell, into the billions.
        if (col >= maxColumns) continue;
        next = col + 1;
        const type = attrs.match(/\bt="([^"]+)"/)?.[1];
        const body = c.body ?? "";
        let v: string | undefined;
        for (const value of elements(body, "v")) {
          v = value.body ?? undefined;
          break;
        }
        let text = "";
        if (type === "s") text = shared[Number(v)] ?? "";
        else if (type === "inlineStr") text = textOf(body);
        else if (v !== undefined) text = unescapeXml(v);
        if (text === "") continue;
        cells += Math.max(0, col + 1 - row.length);
        if (cells > MAX_CELLS) throw new NotASpreadsheet("too many cells");
        while (row.length < col) row.push("");
        row[col] = text;
      }
      rows[at] = row;
    }
    return rows;
  };
  const first = rowsOf(sheet);
  if (!wanted || wanted(first)) return first;
  for (const path of paths.slice(1)) {
    let rows: string[][];
    try {
      const xml = path ? part(path) : null;
      if (!xml) continue;
      rows = rowsOf(xml);
    } catch (e) {
      // A later sheet that can't be read, or is past what may be unpacked: the first one stands.
      if (e instanceof NotASpreadsheet) break;
      throw e;
    }
    if (wanted(rows)) return rows;
  }
  return first;
}

/**
 * A spreadsheet's serial day number as a UTC-midnight date, or null when it
 * isn't a plausible one (2000 through 2100): how a date cell is stored.
 * Excel's day 1 is 1900-01-01 and it counts a Feb 29, 1900 that never was, so
 * day 25569 is 1970-01-01.
 */
export function excelSerialDay(raw: string): Date | null {
  if (!/^\d{5}(\.\d+)?$/.test(raw.trim())) return null;
  const serial = Math.floor(Number(raw));
  if (serial < 36526 || serial > 73415) return null;
  return new Date((serial - 25569) * 86_400_000);
}
