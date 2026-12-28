import { formatQuantity, formatTaxRate, STATE_LABEL } from "@/lib/documentMath";
import { contentDisposition } from "@/lib/documents";
import type { InvoiceView } from "@/lib/invoices";
import { formatUSD } from "@/lib/money";
import { drawTable, fitText, PAGE, Pdf, textWidth, wrapText, type Font } from "@/lib/pdf";
import { formatDate } from "@/lib/period";

// An invoice as a PDF: what its page shows (components/invoices/InvoiceDocument.tsx),
// made from the same InvoiceView, so it can say nothing the page doesn't.

const LEFT = 54;
const RIGHT = PAGE.width - 54;
const BOTTOM = PAGE.height - 60;
const COLUMNS = [{ width: 264 }, { width: 60 }, { width: 84 }, { width: 96 }];
const GRAY = 0.35;

/** `text` with each word wider than the line cut into pieces that fit it. The writer ends such a word with "…", and a web address without its end opens nothing. */
function breakWords(text: string, width: number, size: number, font: Font = "regular"): string {
  return text.replace(/\S+/g, (word) => {
    if (textWidth(word, size, font) <= width) return word;
    const pieces = [""];
    for (const ch of word) {
      if (textWidth(pieces[pieces.length - 1] + ch, size, font) > width) pieces.push("");
      pieces[pieces.length - 1] += ch;
    }
    return pieces.join(" ");
  });
}

const lines = (text: string, width: number, size: number, font?: Font) => text.split("\n").flatMap((l) => wrapText(breakWords(l, width, size, font), width, size, font));

export function invoicePdf(i: InvoiceView): Buffer {
  const title = i.number ? `Invoice ${i.number}` : "Draft invoice";
  const pdf = new Pdf({ title: `${title} from ${i.company}`, author: i.company });
  pdf.addPage();

  // The company on the left, the invoice's own facts on the right.
  let left = 66;
  for (const l of lines(i.company, 290, 15, "bold")) {
    pdf.text(LEFT, left, l, { size: 15, font: "bold" });
    left += 19;
  }
  for (const l of lines(i.fromDetails ?? "", 290, 9.5).filter(Boolean)) {
    pdf.text(LEFT, left, l, { size: 9.5, gray: GRAY });
    left += 13;
  }
  pdf.text(RIGHT, 66, fitText(title, 200, 15, "bold"), { size: 15, font: "bold", align: "right" });
  let right = 85;
  for (const l of [`Dated ${formatDate(i.date)}`, `Due ${formatDate(i.dueDate)}`, STATE_LABEL[i.state]]) {
    pdf.text(RIGHT, right, l, { size: 9.5, gray: GRAY, align: "right" });
    right += 13;
  }

  let y = Math.max(left, right) + 16;
  pdf.text(LEFT, y, "BILL TO", { size: 8, font: "bold", gray: GRAY });
  y += 14;
  for (const l of lines(i.billToName, 400, 10.5, "bold")) {
    pdf.text(LEFT, y, l, { size: 10.5, font: "bold" });
    y += 14;
  }
  for (const l of lines(i.billToAddress ?? "", 400, 9.5).filter(Boolean)) {
    pdf.text(LEFT, y, l, { size: 9.5, gray: GRAY });
    y += 13;
  }
  y += 14;

  const head = (top: number) => {
    let x = LEFT;
    ["Description", "Qty", "Price", "Amount"].forEach((name, c) => {
      pdf.text(c === 0 ? x + 3 : x + COLUMNS[c].width - 3, top + 9, name, { size: 8, font: "bold", gray: GRAY, align: c === 0 ? "left" : "right" });
      x += COLUMNS[c].width;
    });
    pdf.line(LEFT, top + 14, RIGHT, top + 14, { gray: GRAY });
    return top + 18;
  };
  const newPage = () => {
    pdf.addPage();
    pdf.text(LEFT, 54, fitText(`${title}, ${i.company}`, RIGHT - LEFT, 9), { size: 9, gray: GRAY });
    return 72;
  };
  y = drawTable(pdf, {
    x: LEFT, y: head(y), bottom: BOTTOM, columns: COLUMNS, size: 9.5,
    newPage: () => head(newPage()),
    // A description of several lines is a row for each: the writer runs a cell's text together.
    rows: i.lines.flatMap((l) => {
      const [first, ...more] = (i.taxCents > 0 && !l.taxable ? `${l.description} (no tax)` : l.description).split("\n").map((text) => breakWords(text, COLUMNS[0].width - 8, 9.5));
      return [{ cells: [first, formatQuantity(l.quantityMilli), formatUSD(l.unitPriceCents), formatUSD(l.amountCents)] }, ...more.map((text) => ({ cells: [text] }))];
    }),
  });

  const open = Math.max(0, i.totalCents - i.paidCents);
  const over = Math.max(0, i.paidCents - i.totalCents);
  const totals: Array<[string, number, boolean]> = [
    ...(i.taxCents > 0
      ? ([["Subtotal", i.subtotalCents, false], [`${i.taxName ?? "Sales tax"} (${formatTaxRate(i.taxRateMilli)}%)`, i.taxCents, false]] as Array<[string, number, boolean]>)
      : []),
    ["Total", i.totalCents, true],
    ...(i.paidCents > 0 ? ([["Paid", -i.paidCents, false], over > 0 ? ["Overpaid", over, true] : ["Still owed", open, true]] as Array<[string, number, boolean]>) : []),
  ];
  if (y + 24 + totals.length * 18 > BOTTOM) y = newPage();
  else pdf.line(LEFT, y + 2, RIGHT, y + 2, { gray: 0.75 });
  y += 22;
  for (const [label, cents, strong] of totals) {
    const font = strong ? ("bold" as const) : ("regular" as const);
    if (strong) pdf.line(RIGHT - 240, y - 12, RIGHT, y - 12, { gray: GRAY });
    pdf.text(RIGHT - 240, y, fitText(label, 140, 10, font), { size: 10, font });
    pdf.text(RIGHT - 3, y, formatUSD(cents), { size: 10, font, align: "right" });
    y += 18;
  }

  y += 14;
  const owed = i.state === "open" || i.state === "part" || i.state === "overdue";
  const tail = [...(i.state === "void" ? ["This invoice was called off. There is nothing to pay."] : []), ...(i.notes ? lines(i.notes, RIGHT - LEFT, 9.5) : [])];
  for (const l of tail) {
    if (y > BOTTOM) y = newPage();
    pdf.text(LEFT, y, l, { size: 9.5, gray: GRAY });
    y += 13;
  }
  if (owed && i.paymentUrl) {
    y += 6;
    for (const l of lines(`Pay at ${i.paymentUrl}`, RIGHT - LEFT, 9.5)) {
      if (y > BOTTOM) y = newPage();
      pdf.text(LEFT, y, l, { size: 9.5 });
      y += 13;
    }
  }

  for (let p = 0; p < pdf.pageCount && pdf.pageCount > 1; p++) {
    pdf.text(RIGHT, PAGE.height - 36, `Page ${p + 1} of ${pdf.pageCount}`, { size: 8, gray: GRAY, align: "right" }, p);
  }
  return pdf.finish();
}

/** The response both downloads give: the owner's and the customer's. */
export function invoicePdfResponse(i: InvoiceView): Response {
  const bytes = invoicePdf(i);
  // A prefix may hold "/" (lib/invoices.ts), which no filename can: a browser would rewrite it its own way.
  const filename = `invoice-${(i.number ?? "draft").replace(/\//g, "-")}.pdf`;
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": "application/pdf",
      "content-length": String(bytes.byteLength),
      "content-disposition": contentDisposition(filename, "attachment"),
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex, nofollow",
      "referrer-policy": "no-referrer",
      "cache-control": "private, no-store",
    },
  });
}
