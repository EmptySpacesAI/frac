import { deflateSync } from "node:zlib";

// A small PDF writer: text, rules and shaded rows on US Letter pages, with
// tables that break across them. No dependency, as lib/zip.ts has none.
//
// The two faces are the standard Helvetica pair every reader has, so nothing
// is embedded. They are written in WinAnsi (Windows-1252): Western European
// text is exact, a letter outside it loses its accent ("ş" → "s"), and one
// with no near match is written "?". A document's title carries full Unicode.
//
// Measures are points (72 to the inch), and y runs DOWN from the top of the
// page — the way a page is laid out, not the way PDF counts.

export const PAGE = { width: 612, height: 792 } as const;

export type Font = "regular" | "bold";

/** Advance widths for codes 32–255, in thousandths of the size: Adobe's metrics for Helvetica and Helvetica-Bold. */
const WIDTHS: Record<Font, number[]> = {
  regular: (
    "278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 " +
    "1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 " +
    "333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584 0 " +
    "556 0 222 556 333 1000 556 556 333 1000 667 333 1000 0 611 0 0 222 222 333 333 350 556 1000 333 1000 500 333 944 0 500 667 " +
    "278 333 556 556 556 556 260 556 333 737 370 556 584 333 737 333 400 584 333 333 333 556 537 278 333 333 365 556 834 834 834 611 " +
    "667 667 667 667 667 667 1000 722 667 667 667 667 278 278 278 278 722 722 778 778 778 778 778 584 778 722 722 722 722 667 667 611 " +
    "556 556 556 556 556 556 889 500 556 556 556 556 278 278 278 278 556 556 556 556 556 556 556 584 611 556 556 556 556 500 556 500"
  ).split(" ").map(Number),
  bold: (
    "278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 " +
    "975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 " +
    "333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 611 611 389 556 333 611 556 778 556 556 500 389 280 389 584 0 " +
    "556 0 278 556 500 1000 556 556 333 1000 667 333 1000 0 611 0 0 278 278 500 500 350 556 1000 333 1000 556 333 944 0 500 667 " +
    "278 333 556 556 556 556 280 556 333 737 370 556 584 333 737 333 400 584 333 333 333 611 556 278 333 333 365 556 834 834 834 611 " +
    "722 722 722 722 722 722 1000 722 667 667 667 667 278 278 278 278 722 722 778 778 778 778 778 584 778 722 722 722 722 667 667 611 " +
    "556 556 556 556 556 556 889 556 556 556 556 556 278 278 278 278 611 611 611 611 611 611 611 584 611 611 611 611 611 556 611 556"
  ).split(" ").map(Number),
};

/** Windows-1252's own codes, 0x80–0x9F; the rest of it is Latin-1. */
const CP1252: Record<string, number> = {
  "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85, "†": 0x86, "‡": 0x87, "ˆ": 0x88, "‰": 0x89, "Š": 0x8a, "‹": 0x8b, "Œ": 0x8c, "Ž": 0x8e,
  "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97, "˜": 0x98, "™": 0x99, "š": 0x9a, "›": 0x9b, "œ": 0x9c, "ž": 0x9e, "Ÿ": 0x9f,
};

/** Letters with no accent to drop, and signs, by what to write instead. */
const NEAR: Record<string, string> = {
  "−": "-", "‐": "-", "‑": "-", "‒": "–", "―": "—", "→": "->", "←": "<-", "≥": ">=", "≤": "<=", "≠": "!=", "′": "'", "″": '"',
  "ł": "l", "Ł": "L", "đ": "d", "Đ": "D", "ı": "i", "ħ": "h", "Ħ": "H", "ŋ": "n", "Ŋ": "N",
};

const codeOf = (ch: string): number | null => {
  const c = ch.codePointAt(0)!;
  if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff)) return c;
  return CP1252[ch] ?? null;
};

/** `text` as the codes it is drawn with. */
export function winAnsi(text: string): number[] {
  const out: number[] = [];
  for (const ch of text.normalize("NFC")) {
    if (/\s/.test(ch)) {
      out.push(0x20);
      continue;
    }
    // Control and formatting characters draw nothing: a direction mark in a name is not a "?".
    // Nor is an accent no single letter carries, which NFC leaves on its own ("ẹ́").
    if (/[\p{Cc}\p{Cf}\p{M}]/u.test(ch)) continue;
    const direct = codeOf(ch);
    if (direct !== null) {
      out.push(direct);
      continue;
    }
    const near = [...(NEAR[ch] ?? ch.normalize("NFKD").replace(/\p{M}/gu, ""))].map(codeOf);
    if (near.length > 0 && near.every((c) => c !== null)) out.push(...(near as number[]));
    else out.push(0x3f);
  }
  return out;
}

export function textWidth(text: string, size: number, font: Font = "regular"): number {
  return (winAnsi(text).reduce((s, c) => s + WIDTHS[font][c - 32], 0) * size) / 1000;
}

/** `text` cut to `width` with an ellipsis, or whole when it fits. */
export function fitText(text: string, width: number, size: number, font: Font = "regular"): string {
  if (textWidth(text, size, font) <= width) return text;
  const chars = [...text];
  // Halve the range: a 10,000-letter memo is measured a dozen times, not ten thousand.
  let keep = 0;
  for (let lo = 0, hi = chars.length; lo <= hi; ) {
    const mid = (lo + hi) >> 1;
    if (textWidth(`${chars.slice(0, mid).join("").trimEnd()}…`, size, font) <= width) {
      keep = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return `${chars.slice(0, keep).join("").trimEnd()}…`;
}

/** `text` over as many lines as it needs. A word wider than the line is cut. */
export function wrapText(text: string, width: number, size: number, font: Font = "regular"): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const longer = line ? `${line} ${word}` : word;
    if (textWidth(longer, size, font) <= width) line = longer;
    else {
      if (line) lines.push(line);
      line = fitText(word, width, size, font);
    }
  }
  if (line) lines.push(line);
  return lines.length > 0 ? lines : [""];
}

const num = (n: number) => String(Math.round(n * 100) / 100);

/** A string for a content stream: ASCII, with everything else in octal. */
const literal = (text: string) =>
  `(${winAnsi(text)
    .map((c) => (c === 0x28 || c === 0x29 || c === 0x5c ? `\\${String.fromCharCode(c)}` : c >= 0x20 && c <= 0x7e ? String.fromCharCode(c) : `\\${c.toString(8).padStart(3, "0")}`))
    .join("")})`;

/** A string for the document's properties, in full Unicode: UTF-16BE behind its byte order mark. */
const unicode = (text: string) => `<FEFF${[...Buffer.from(text, "utf16le").swap16()].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase()}>`;

export type TextOptions = {
  size?: number;
  font?: Font;
  /** 0 is black, 1 is white. */
  gray?: number;
  /** "right" ends the text at x; "center" centers it there. */
  align?: "left" | "right" | "center";
};

export class Pdf {
  private pages: string[][] = [];

  /** `created`: the document's date, a real instant. */
  constructor(private readonly meta: { title: string; author?: string; created?: Date }) {}

  get pageCount(): number {
    return this.pages.length;
  }

  addPage(): void {
    this.pages.push([]);
  }

  private put(op: string, page = this.pages.length - 1): void {
    if (!this.pages[page]) throw new Error("A PDF needs a page before anything is drawn on it.");
    this.pages[page].push(op);
  }

  /** `y`: the line the letters sit on. `page`: an earlier page to draw on, for a footer that knows the count. */
  text(x: number, y: number, text: string, opts: TextOptions = {}, page?: number): void {
    const { size = 10, font = "regular", gray = 0, align = "left" } = opts;
    const width = align === "left" ? 0 : textWidth(text, size, font);
    const left = align === "right" ? x - width : align === "center" ? x - width / 2 : x;
    this.put(`BT ${num(gray)} g /${font === "bold" ? "F2" : "F1"} ${num(size)} Tf ${num(left)} ${num(PAGE.height - y)} Td ${literal(text)} Tj ET`, page);
  }

  line(x1: number, y1: number, x2: number, y2: number, opts: { width?: number; gray?: number } = {}): void {
    this.put(`${num(opts.gray ?? 0)} G ${num(opts.width ?? 0.5)} w ${num(x1)} ${num(PAGE.height - y1)} m ${num(x2)} ${num(PAGE.height - y2)} l S`);
  }

  /** A filled box; `y` is its top. */
  fill(x: number, y: number, width: number, height: number, gray: number): void {
    this.put(`${num(gray)} g ${num(x)} ${num(PAGE.height - y - height)} ${num(width)} ${num(height)} re f`);
  }

  finish(): Buffer {
    if (this.pages.length === 0) this.addPage();
    // 1 catalog, 2 page tree, 3–4 fonts, 5 properties, then a page and its content each.
    const font = (name: string) => Buffer.from(`<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`);
    const at = (i: number) => 6 + i * 2;
    const created = this.meta.created ?? new Date();
    const stamp = created.toISOString().replace(/\D/g, "").slice(0, 14);
    const objects: Buffer[] = [
      Buffer.from(`<< /Type /Catalog /Pages 2 0 R /Lang (en-US) /ViewerPreferences << /DisplayDocTitle true >> >>`),
      Buffer.from(`<< /Type /Pages /Count ${this.pages.length} /Kids [${this.pages.map((_, i) => `${at(i)} 0 R`).join(" ")}] >>`),
      font("Helvetica"),
      font("Helvetica-Bold"),
      Buffer.from(
        `<< /Title ${unicode(this.meta.title)}${this.meta.author ? ` /Author ${unicode(this.meta.author)}` : ""} /Producer (Frac) /CreationDate (D:${stamp}Z) >>`
      ),
    ];
    this.pages.forEach((ops, i) => {
      const body = deflateSync(Buffer.from(ops.join("\n"), "latin1"));
      objects.push(
        Buffer.from(
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.width} ${PAGE.height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${at(i) + 1} 0 R >>`
        ),
        Buffer.concat([Buffer.from(`<< /Length ${body.length} /Filter /FlateDecode >>\nstream\n`), body, Buffer.from("\nendstream")])
      );
    });

    // The binary comment tells a mail gateway this isn't text.
    const parts: Buffer[] = [Buffer.concat([Buffer.from("%PDF-1.7\n%"), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3, 0x0a])])];
    let offset = parts[0].length;
    const offsets = objects.map((body, i) => {
      const whole = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from("\nendobj\n")]);
      const start = offset;
      parts.push(whole);
      offset += whole.length;
      return start;
    });
    parts.push(
      Buffer.from(
        `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}` +
          `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${offset}\n%%EOF\n`
      )
    );
    return Buffer.concat(parts);
  }
}

// ── Tables ───────────────────────────────────────────────────────────────────

export type TableColumn = { width: number; align?: "left" | "right" };
export type TableRow = {
  cells: string[];
  /** "section": a shaded heading, never the last thing on a page. "total": bold, ruled above. "grand": bold, ruled above and double below. */
  kind?: "row" | "section" | "total" | "grand";
  indent?: number;
};

/**
 * Draws `rows` from `y` down, moving to a new page when one is full. The first
 * column wraps; the others are figures, which shrink to fit rather than lose a
 * digit. `newPage` starts a page, draws its heading and column names, and
 * returns where to go on from. Returns the y below the last row.
 */
export function drawTable(
  pdf: Pdf,
  opts: { x: number; y: number; bottom: number; columns: TableColumn[]; rows: TableRow[]; size?: number; newPage: () => number }
): number {
  const { x, bottom, columns, rows, size = 9, newPage } = opts;
  const leading = size * 1.3;
  const pad = 2;
  const total = columns.reduce((s, c) => s + c.width, 0);
  const layout = rows.map((r) => {
    const font: Font = r.kind && r.kind !== "row" ? "bold" : "regular";
    // A section's heading has the whole width: it has no figures.
    const room = (r.kind === "section" ? total : columns[0].width) - (r.indent ?? 0) - 6;
    const lines = wrapText(r.cells[0] ?? "", room, size, font);
    return { r, font, lines, height: lines.length * leading + pad * 2 };
  });
  // What must share a page: a heading with its first row, and a total with the
  // row it adds up. Worked out from the end, so a section of one row stays whole
  // from its heading to its total, and to a grand total after that.
  const needs: number[] = [];
  for (let i = layout.length - 1; i >= 0; i--) {
    const next = layout[i + 1]?.r.kind;
    const together = layout[i + 1] && (layout[i].r.kind === "section" || next === "total" || next === "grand");
    needs[i] = layout[i].height + (together ? needs[i + 1] : 0);
  }
  let y = opts.y;
  layout.forEach(({ r, font, lines, height }, i) => {
    if (y + needs[i] > bottom) y = newPage();
    if (r.kind === "section") pdf.fill(x, y, total, height, 0.94);
    if (r.kind === "total" || r.kind === "grand") pdf.line(x, y, x + total, y, { gray: 0.35 });
    lines.forEach((line, n) => pdf.text(x + 3 + (r.indent ?? 0), y + pad + size * 0.95 + n * leading, line, { size, font }));
    let right = x + columns[0].width;
    for (let c = 1; c < columns.length; c++) {
      const col = columns[c];
      const cell = r.cells[c] ?? "";
      if (cell) {
        const room = col.width - 6;
        const wide = textWidth(cell, size, font);
        const fits = wide > room ? (size * room) / wide : size;
        pdf.text(col.align === "left" ? right + 3 : right + col.width - 3, y + pad + size * 0.95 + (lines.length - 1) * leading, cell, { size: fits, font, align: col.align ?? "right" });
      }
      right += col.width;
    }
    y += height;
    if (r.kind === "grand") {
      pdf.line(x, y, x + total, y, { gray: 0.35 });
      pdf.line(x, y + 2, x + total, y + 2, { gray: 0.35 });
      y += 4;
    }
  });
  return y;
}
