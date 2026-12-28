import { ACCRUAL_ACCOUNTS, type Basis } from "@/lib/accrual";
import { QBO_REFERENCE_PREFIX } from "@/lib/accounts";
import { comparisonsFor } from "@/lib/compare";
import { onOneSnapshot, type TenantDb } from "@/lib/db";
import { formatUSD } from "@/lib/money";
import { drawTable, PAGE, Pdf, textWidth, wrapText, fitText, type TableColumn, type TableRow } from "@/lib/pdf";
import { endOfDay, FAR_PAST, formatDate, toInputDate } from "@/lib/period";
import { balanceSheet, cashFlow, CASH_FLOW_LABEL, CASH_FLOW_SECTIONS, profitAndLoss, type BalanceSheet, type CashFlow, type ReportRow } from "@/lib/reports";

// The statements as a bank or a lender asks for them: PDFs on letter paper,
// each figure the report page's own (lib/reports.ts). One statement by itself,
// or the package: a cover, then all three with the same days a year earlier
// beside them.
//
// Every page says that these are not audited, and which basis they are on,
// because the person reading it wasn't there when it was made. A P&L or a
// balance sheet can be on accrual (lib/accrual.ts); the cash flow and the
// package a lender gets are the cash books.

const PDF_STATEMENTS = ["pnl", "balance-sheet", "cash-flow", "package"] as const;
export type PdfStatement = (typeof PDF_STATEMENTS)[number];

export function isPdfStatement(v: unknown): v is PdfStatement {
  return (PDF_STATEMENTS as readonly unknown[]).includes(v);
}

const MARGIN = 54;
const WIDTH = PAGE.width - MARGIN * 2;
const BOTTOM = PAGE.height - 60;
/** What every page says. `imported`: the books hold history from other software, which came over with its receivables and payables (docs/moving-in.md). */
const basisLine = (imported: boolean, basis: Basis) => `Unaudited. ${basis === "accrual" ? "Accrual basis" : imported ? "Cash basis, except imported history" : "Cash basis"}. US dollars.`;

type Statement = {
  title: string;
  /** "January 1, 2026 to …" under the title. */
  covers: string;
  /** One heading per figure column, each over as many lines as it has. */
  columns: string[][];
  rows: TableRow[];
  notes: string[];
};

type Span = { from: Date; to: Date };

const money = (cents: number) => (cents === 0 ? "—" : formatUSD(cents));
const spanWords = (s: Span) => (s.from.getTime() <= FAR_PAST.getTime() ? `Through ${formatDate(s.to)}` : `${formatDate(s.from)} – ${formatDate(s.to)}`);
const spanColumn = (s: Span) => (s.from.getTime() <= FAR_PAST.getTime() ? ["Through", formatDate(s.to)] : [`${formatDate(s.from)} –`, formatDate(s.to)]);

/** Where an accrual-only row sorts: it has no code of its own (lib/accrual.ts → ACCRUAL_ACCOUNTS). */
const ACCRUAL_AT = new Map<string, string>(ACCRUAL_ACCOUNTS.map((a) => [a.id, a.at]));

/**
 * One row per account in any of the periods, with a figure for each, in the
 * order the page lists them: by code, an accrual-only row after the codes up
 * to its place (lib/balances.ts) and not, for having no code, above cash.
 */
function merged(periods: ReportRow[][]): TableRow[] {
  const byId = new Map<string, { at: string; accrual: boolean; name: string; cents: number[] }>();
  periods.forEach((rows, i) => {
    for (const r of rows) {
      const place = ACCRUAL_AT.get(r.id);
      const at = byId.get(r.id) ?? { at: place ?? r.code, accrual: place !== undefined, name: r.name, cents: periods.map(() => 0) };
      at.cents[i] = r.amountCents;
      byId.set(r.id, at);
    }
  });
  return [...byId.values()]
    .sort((a, b) => a.at.localeCompare(b.at) || Number(a.accrual) - Number(b.accrual))
    .map((r) => ({ cells: [r.name, ...r.cents.map(money)], indent: 10 }));
}

const heading = (title: string): TableRow => ({ kind: "section", cells: [title] });
const total = (label: string, cents: number[], kind: "total" | "grand" = "total"): TableRow => ({ kind, cells: [label, ...cents.map(money)] });
const none = (label: string): TableRow => ({ cells: [label], indent: 10 });

async function pnlStatement(db: TenantDb, spans: Span[], basis: Basis): Promise<Statement> {
  const r: Awaited<ReturnType<typeof profitAndLoss>>[] = [];
  for (const s of spans) r.push(await profitAndLoss(db, s.from, s.to, basis));
  const income = merged(r.map((x) => x.income));
  const expense = merged(r.map((x) => x.expense));
  return {
    title: "Profit and loss",
    covers: spanWords(spans[0]),
    columns: spans.map(spanColumn),
    rows: [
      heading("Income"),
      ...(income.length ? income : [none("None in this period")]),
      total("Total income", r.map((x) => x.totalIncome)),
      heading("Expenses"),
      ...(expense.length ? expense : [none("None in this period")]),
      total("Total expenses", r.map((x) => x.totalExpense)),
      total("Net income", r.map((x) => x.netIncome), "grand"),
    ],
    notes: [],
  };
}

async function balanceStatement(db: TenantDb, days: Date[], basis: Basis): Promise<Statement> {
  const r: BalanceSheet[] = [];
  for (const d of days) r.push(await balanceSheet(db, d, basis));
  const earnings = (label: string, cents: number[]): TableRow[] => (cents.some((c) => c !== 0) ? [{ cells: [label, ...cents.map(money)], indent: 10 }] : []);
  const section = (title: string, rows: TableRow[], cents: number[]) => [heading(title), ...(rows.length ? rows : [none("None")]), total(`Total ${title.toLowerCase()}`, cents)];
  const longTerm = merged(r.map((x) => x.longTermLiabilities));
  return {
    title: "Balance sheet",
    covers: `As of ${formatDate(days[0])}`,
    columns: days.map((d) => ["As of", formatDate(d)]),
    rows: [
      ...section("Assets", merged(r.map((x) => x.assets)), r.map((x) => x.totalAssets)),
      ...section("Current liabilities", merged(r.map((x) => x.currentLiabilities)), r.map((x) => x.totalCurrentLiabilities)),
      ...(longTerm.length ? section("Long-term liabilities", longTerm, r.map((x) => x.totalLongTermLiabilities)) : []),
      ...section(
        "Equity",
        [
          ...merged(r.map((x) => x.equity)),
          ...earnings("Retained earnings", r.map((x) => x.retainedEarningsCents)),
          ...earnings("Net income for the year to date", r.map((x) => x.currentYearEarningsCents)),
        ],
        r.map((x) => x.totalEquity)
      ),
      total("Total liabilities and equity", r.map((x) => x.totalLiabilitiesAndEquity), "grand"),
    ],
    notes: [
      // Either day's foreign cash, not only the first column's.
      ...r.flatMap((x) => (x.fxNote ? [r.length > 1 ? `As of ${formatDate(x.asOf)}: ${x.fxNote}` : x.fxNote] : [])),
      ...r.flatMap((x) => (x.balanced ? [] : [`As of ${formatDate(x.asOf)} the two sides differ by ${formatUSD(Math.abs(x.drift))}: an entry in the books is unbalanced.`])),
    ],
  };
}

async function cashStatement(db: TenantDb, spans: Span[]): Promise<Statement> {
  const r: CashFlow[] = [];
  for (const s of spans) r.push(await cashFlow(db, s.from, s.to));
  return {
    title: "Cash flow",
    covers: spanWords(spans[0]),
    columns: spans.map(spanColumn),
    rows: [
      ...CASH_FLOW_SECTIONS.flatMap((key) => {
        const title = CASH_FLOW_LABEL[key];
        const rows = merged(r.map((x) => x.rows[key]));
        return [heading(title), ...(rows.length ? rows : [none("None in this period")]), total(`Net cash from ${title.toLowerCase()}`, r.map((x) => x.totals[key]))];
      }),
      total("Net change in cash", r.map((x) => x.netChange)),
      { cells: ["Cash at the beginning", ...r.map((x) => money(x.openingCash))] },
      total("Cash at the end", r.map((x) => x.closingCash), "grand"),
    ],
    notes: ["Money in is positive, money out is in parentheses. Direct method: what moved through the company's bank accounts."],
  };
}

function drawStatement(pdf: Pdf, company: string, s: Statement) {
  const figures = s.columns.length;
  const figureWidth = figures === 1 ? 130 : 110;
  const columns: TableColumn[] = [{ width: WIDTH - figureWidth * figures }, ...s.columns.map((): TableColumn => ({ width: figureWidth, align: "right" }))];
  let continued = false;
  const newPage = () => {
    pdf.addPage();
    let y = MARGIN + 8;
    pdf.text(MARGIN, y, fitText(company, WIDTH, 10), { size: 10, gray: 0.35 });
    y += 24;
    pdf.text(MARGIN, y, continued ? `${s.title}, continued` : s.title, { size: 18, font: "bold" });
    y += 17;
    pdf.text(MARGIN, y, s.covers, { size: 10 });
    y += 26;
    const lines = Math.max(...s.columns.map((c) => c.length));
    s.columns.forEach((heads, i) => {
      const right = MARGIN + WIDTH - figureWidth * (figures - 1 - i) - 3;
      heads.forEach((h, n) => pdf.text(right, y + (lines - heads.length + n) * 11, h, { size: 8.5, font: "bold", align: "right" }));
    });
    y += (lines - 1) * 11 + 6;
    pdf.line(MARGIN, y, MARGIN + WIDTH, y, { width: 1 });
    continued = true;
    return y + 4;
  };
  let y = drawTable(pdf, { x: MARGIN, y: newPage(), bottom: BOTTOM, columns, rows: s.rows, newPage });
  y += 14;
  for (const note of s.notes) {
    const lines = wrapText(note, WIDTH, 8.5);
    if (y + lines.length * 11 > BOTTOM) y = newPage() + 8;
    for (const line of lines) {
      pdf.text(MARGIN, y, line, { size: 8.5, gray: 0.35 });
      y += 11;
    }
    y += 4;
  }
}

/** A company's name for the cover, whole: in smaller type when it won't go on three lines, or when one of its words won't go on one. */
function coverName(company: string): { size: number; lines: string[] } {
  const words = company.split(/\s+/).filter(Boolean);
  const sizes = [26, 22, 18, 14, 10];
  const size = sizes.find((s) => wrapText(company, WIDTH, s, "bold").length <= 3 && words.every((w) => textWidth(w, s, "bold") <= WIDTH)) ?? sizes[sizes.length - 1];
  return { size, lines: wrapText(company, WIDTH, size, "bold") };
}

function drawCover(pdf: Pdf, company: string, span: Span, prior: Span | null, contents: Array<{ title: string; page: number }>, made: string, imported: boolean, notes: string[]) {
  let y = 210;
  const name = coverName(company);
  for (const line of name.lines) {
    pdf.text(MARGIN, y, line, { size: name.size, font: "bold" }, 0);
    y += name.size + 6;
  }
  pdf.text(MARGIN, y + 2, "Financial statements", { size: 16 }, 0);
  y += 30;
  pdf.text(MARGIN, y, spanWords(span), { size: 11 }, 0);
  if (prior) {
    y += 16;
    pdf.text(MARGIN, y, `Beside ${spanWords(prior)}`, { size: 11, gray: 0.35 }, 0);
  }
  y += 44;
  for (const c of contents) {
    pdf.text(MARGIN, y, c.title, { size: 11 }, 0);
    pdf.text(MARGIN + 220, y, String(c.page), { size: 11, align: "right" }, 0);
    y += 18;
  }
  y = 600;
  const about = [
    `Prepared on ${made} from the company's own books, kept in Frac.`,
    imported
      ? `${basisLine(true, "cash")} Entries made in Frac count income when it is received and expenses when they are paid. History brought in from the company's earlier accounting software is as that software kept it, and can include unpaid invoices and bills.`
      : `${basisLine(false, "cash")} Income is counted when it is received and expenses when they are paid, so unpaid bills and invoices are not here.`,
    "No accountant has audited, reviewed or compiled these statements.",
    ...notes,
  ];
  for (const p of about) {
    for (const line of wrapText(p, WIDTH, 9)) {
      pdf.text(MARGIN, y, line, { size: 9, gray: 0.35 }, 0);
      y += 12;
    }
    y += 5;
  }
}

type PdfFile = { filename: string; bytes: Buffer; pages: number };

/**
 * One statement, or the package. `to` is the day a balance sheet is as of.
 * Every figure is read on one snapshot, so the three can't disagree; the
 * drawing is after it, off the database's time. `today`: the company's date.
 */
export async function statementsPdf(
  db: TenantDb,
  opts: { company: string; slug: string; statement: PdfStatement; from: Date; to: Date; today: Date; created?: Date; basis?: Basis }
): Promise<PdfFile> {
  const { company, statement } = opts;
  const basis: Basis = statement === "pnl" || statement === "balance-sheet" ? (opts.basis ?? "cash") : "cash";
  const span: Span = { from: opts.from, to: endOfDay(opts.to) };
  const prior = statement === "package" ? (comparisonsFor({ ...span, presetId: null }).at(-1)?.span ?? null) : null;
  const spans = prior ? [span, prior] : [span];
  const { statements, firstEntry, imported } = await onOneSnapshot(db, async (tx) => {
    const out: Statement[] = [];
    // One after another: a transaction is one connection.
    if (statement === "pnl" || statement === "package") out.push(await pnlStatement(tx, spans, basis));
    if (statement === "balance-sheet" || statement === "package") out.push(await balanceStatement(tx, spans.map((s) => s.to), basis));
    if (statement === "cash-flow" || statement === "package") out.push(await cashStatement(tx, spans));
    const first = prior ? await tx.journalEntry.findFirst({ orderBy: { date: "asc" }, select: { date: true } }) : null;
    const brought = await tx.journalEntry.count({ where: { clientReference: { startsWith: QBO_REFERENCE_PREFIX } }, take: 1 });
    return { statements: out, firstEntry: first?.date ?? null, imported: brought > 0 };
  });

  const title = statement === "package" ? "Financial statements" : statements[0].title;
  const pdf = new Pdf({ title: `${company}: ${title}`, author: company, created: opts.created });
  if (statement === "package") pdf.addPage();
  const contents = statements.map((s) => {
    const page = pdf.pageCount + 1;
    drawStatement(pdf, company, s);
    return { title: s.title, page };
  });
  if (statement === "package") {
    // A short first year reads as a collapse or a boom unless the page says why.
    const partial =
      prior && firstEntry && firstEntry.getTime() > prior.from.getTime()
        ? [`The books begin on ${formatDate(firstEntry)}, so the earlier column ${firstEntry.getTime() > prior.to.getTime() ? "is empty" : "covers only part of its period"}.`]
        : [];
    drawCover(pdf, company, span, prior, contents, formatDate(opts.today), imported, partial);
  }
  for (let i = 0; i < pdf.pageCount; i++) {
    if (statement === "package" && i === 0) continue;
    pdf.text(MARGIN, PAGE.height - 36, `${basisLine(imported, basis)} Prepared ${formatDate(opts.today)}.`, { size: 8, gray: 0.4 }, i);
    pdf.text(PAGE.width - MARGIN, PAGE.height - 36, `Page ${i + 1} of ${pdf.pageCount}`, { size: 8, gray: 0.4, align: "right" }, i);
  }
  const name = { pnl: "profit-and-loss", "balance-sheet": "balance-sheet", "cash-flow": "cash-flow", package: "financial-statements" }[statement];
  const dates =
    statement === "balance-sheet"
      ? `as-of-${toInputDate(span.to)}`
      : span.from.getTime() <= FAR_PAST.getTime()
        ? `through-${toInputDate(span.to)}`
        : `${toInputDate(span.from)}-to-${toInputDate(span.to)}`;
  return { filename: `${opts.slug}-${name}${basis === "accrual" ? "-accrual" : ""}-${dates}.pdf`, bytes: pdf.finish(), pages: pdf.pageCount };
}
