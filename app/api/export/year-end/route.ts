import { NextResponse } from "next/server";
import { fiscalYearDays, fiscalYearOf, form1099Year } from "@/lib/fiscalYear";
import { fiscalStartMonth } from "@/lib/settings";
import { DEMO_ONLY, requireWorkspace } from "@/lib/auth/workspace";
import { BOM, claimExport, documentRegisters, exportReport, exportStream, snapshotParts, streamedReport, type ExportReport } from "@/lib/exports";
import { endOfDay, FAR_PAST, toInputDate } from "@/lib/period";
import { companyNow } from "@/lib/companyClock";
import { billFile } from "@/lib/bills";
import { documentFile } from "@/lib/documents";
import { ZIP_MAX_BYTES, ZIP_MAX_ENTRIES, ZipWriter } from "@/lib/zip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The year-end package as one download (sweep S26): the statements a tax
// preparer asks for, as CSVs, and every receipt attached to a transaction
// dated in the year, filed by date — one ZIP, streamed a file at a time.
// `ws` is required and guards against a company switched in another tab, as
// for one CSV: a link without one could hand over the wrong company's books.
const REPORTS: Array<{ report: ExportReport; asOf: boolean }> = [
  { report: "pnl", asOf: false },
  { report: "pnl-by-month", asOf: false },
  { report: "tax", asOf: false },
  { report: "balance-sheet", asOf: true },
  { report: "trial-balance", asOf: true },
  { report: "general-ledger", asOf: false },
  { report: "cash-flow", asOf: false },
  { report: "journal", asOf: false },
  { report: "payees", asOf: false },
];
// Every statement on one snapshot: the ledger's two minutes and the journal's
// (lib/exports.ts → EXPORT_SNAPSHOT_MS), and the short ones beside them.
const BUNDLE_SNAPSHOT_MS = 240_000;

export async function GET(req: Request) {
  const { db, workspace, userId, demo } = await requireWorkspace();
  if (demo) return new NextResponse(DEMO_ONLY, { status: 403 });
  const sp = new URL(req.url).searchParams;
  if (sp.get("ws") !== workspace.id) {
    return new NextResponse(`You've switched to ${workspace.name} in another tab. Reload the page, then download again.`, {
      status: 409,
    });
  }
  // `all`: everything since the books began — the whole company's books and
  // files in one go, for leaving or for an acquirer's diligence (S64).
  const all = sp.get("year") === "all";
  const year = Number(sp.get("year"));
  // The company's fiscal year of that name (lib/fiscalYear.ts), as the Year-end page links it.
  // On the company's clock, as the page is: on the server's, the morning of
  // January 1 in Sydney was still last year, and the year the page offered was
  // refused here.
  const [fiscalStart, now] = await Promise.all([fiscalStartMonth(db), companyNow(db)]);
  const current = fiscalYearOf(now, fiscalStart);
  if (!all && (!Number.isInteger(year) || year < 2000 || year > current)) {
    return new NextResponse("Pick a year.", { status: 400 });
  }
  const days = all ? null : fiscalYearDays(year, fiscalStart);
  const from = days ? days.first : FAR_PAST;
  // The year in progress stops at today, as the page's own files do: run to
  // its last day, the balance sheet was named for a date still to come and the
  // P&L by month had empty months after this one. All time runs through
  // tomorrow, for an entry dated a day ahead of the company's clock.
  const to = days
    ? endOfDay(year === current && now < days.last ? now : days.last)
    : endOfDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  // The payees file is the 1099 list, and 1099s go by calendar year whatever
  // the fiscal year: the same calendar year the Year-end page lists and links
  // (lib/fiscalYear.ts → form1099Year). The fiscal year itself on a calendar one.
  const payeeYear = all ? null : form1099Year(year, fiscalStart);
  const payeeRange = payeeYear === null ? { from, to } : { from: new Date(payeeYear, 0, 1), to: endOfDay(new Date(payeeYear, 11, 31)) };
  // One export per company and per person at a time, and a few in all (lib/exports.ts).
  const slot = claimExport({ workspaceId: workspace.id, userId });
  if (!slot.ok) return new NextResponse(slot.error, { status: 429 });
  let handedOff = false;
  try {
    const docs = await db.document.findMany({
      where: { transaction: { date: { gte: from, lte: to }, isIgnored: false } },
      // The filename comes from documentFile: cleaned there, as every download is (M9).
      select: { id: true, sizeBytes: true, transaction: { select: { date: true, description: true } } },
      orderBy: [{ transaction: { date: "asc" } }, { createdAt: "asc" }],
    });
    // And the bills' own files, which hang on the bill and not on a transaction.
    const billFiles = await db.billFile.findMany({
      where: { bill: { date: { gte: from, lte: to } } },
      select: { billId: true, sizeBytes: true, bill: { select: { date: true, vendorName: true } } },
      orderBy: [{ bill: { date: "asc" } }, { createdAt: "asc" }],
    });
    // Past the plain ZIP format's ceilings the file would come out unreadable;
    // said here, before the download starts, rather than as a broken one (L58).
    const receiptBytes = [...docs, ...billFiles].reduce((s, d) => s + d.sizeBytes, 0);
    if (docs.length + billFiles.length + REPORTS.length + 2 > ZIP_MAX_ENTRIES || receiptBytes > ZIP_MAX_BYTES) {
      return new NextResponse(
        `That's more than one ZIP file can hold: ${(docs.length + billFiles.length).toLocaleString("en-US")} receipts and bills, ${(receiptBytes / 1e9).toFixed(1)} GB.${all ? " Download it a year at a time." : ""}`,
        { status: 413 }
      );
    }

    const zip = new ZipWriter();
    const enc = new TextEncoder();
    // Every statement read on one snapshot: each on its own, a sync committing
    // while the bundle was built left the trial balance and the ledger in it
    // disagreeing. Each is handed on as it's done. The ledger and the journal
    // as their parts, encoded one at a time — never joined into one string and
    // copied again (L57).
    const statements = snapshotParts<{ name: string; data: Uint8Array[] }>(
      db,
      async (tx, emit) => {
        for (const { report, asOf } of REPORTS) {
          // A tax form is one year's: every year at once goes on none.
          if (all && report === "tax") continue;
          const range = asOf ? { from: new Date(0), to } : report === "payees" ? payeeRange : { from, to };
          const long = streamedReport(tx, workspace.slug, report, range);
          if (long) {
            const data = [enc.encode(BOM)];
            for await (const c of long.chunks) data.push(enc.encode(c));
            emit({ name: long.filename, data });
            continue;
          }
          const file = await exportReport(tx, workspace.slug, report, range);
          emit({ name: file.filename, data: [enc.encode(BOM + file.csv)] });
        }
        for (const file of await documentRegisters(tx, workspace.slug, { from, to })) emit({ name: file.filename, data: [enc.encode(BOM + file.csv)] });
      },
      BUNDLE_SNAPSHOT_MS
    );
    const receipts: Array<() => Promise<Uint8Array[] | null>> = docs.map((d, i) => async () => {
      const file = await documentFile(db, d.id);
      if (!file) return null;
      // Receipts/2026-03-05 Figma - invoice.pdf — sortable, and readable on its own.
      const what = fileSafe(d.transaction.description).slice(0, 60);
      const name = `receipts/${toInputDate(d.transaction.date)} ${what || "transaction"} - ${String(i + 1).padStart(3, "0")} ${fileSafe(file.filename) || "document"}`;
      return zip.add(name, new Uint8Array(file.bytes));
    });
    receipts.push(
      ...billFiles.map((b, i) => async () => {
        const file = await billFile(db, b.billId);
        if (!file) return null;
        const name = `bills/${toInputDate(b.bill.date)} ${fileSafe(b.bill.vendorName).slice(0, 60)} - ${String(i + 1).padStart(3, "0")} ${fileSafe(file.filename) || "bill"}`;
        return zip.add(name, new Uint8Array(file.bytes));
      })
    );

    // The slot is for the statements: their snapshot holds a connection and
    // their text waits in memory. The receipts after them are fetched one at a
    // time as the reader takes them, so the slot goes back before the first,
    // and a long download of receipts keeps nobody else's export waiting.
    let held = true;
    let finished = false;
    const letGo = () => {
      held = false;
      slot.release();
    };
    const stream = exportStream({
      async next() {
        if (held) {
          const statement = await statements.next();
          if (!statement.done) return zip.add(statement.value.name, statement.value.data);
          letGo();
        }
        for (let next = receipts.shift(); next; next = receipts.shift()) {
          const chunks = await next();
          if (chunks) return chunks;
        }
        if (finished) return null;
        finished = true;
        return [zip.finish()];
      },
      // Abandoned or failed: the slot goes back once the snapshot has ended.
      async stop() {
        try {
          await statements.return(undefined);
        } finally {
          letGo();
        }
      },
      rationed: () => held,
    });
    handedOff = true;
    return new NextResponse(stream, {
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${workspace.slug}-${all ? "all-time" : `year-end-${year}`}.zip"`,
        "cache-control": "no-store",
      },
    });
  } finally {
    if (!handedOff) slot.release();
  }
}

// What Windows refuses in a file name, and the slashes that would make a
// folder — in the bank's words and in a receipt's own name alike (L59).
function fileSafe(s: string): string {
  return s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim();
}
