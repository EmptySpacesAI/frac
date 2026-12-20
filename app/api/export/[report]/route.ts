import { NextResponse } from "next/server";
import { fiscalStartMonth } from "@/lib/settings";
import { DEMO_ONLY, requireWorkspace } from "@/lib/auth/workspace";
import { basisOf } from "@/lib/accrual";
import { BOM, claimExport, ExportRefused, exportReport, isAsOfReport, isExportReport, streamedReport } from "@/lib/exports";
import { resolveAsOf, resolvePeriod } from "@/lib/period";
import { comparedAs } from "@/lib/compare";
import { companyNow } from "@/lib/companyClock";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// A report as a CSV download, for the signed-in user's current workspace.
// Takes the same query parameters as the report page it sits on: from/to or
// period for a range report, asOf for a balance-sheet one — plus `ws`, the
// workspace the page was rendered for, so a company switched in another tab
// gets a refusal rather than the other company's books (L17).
export async function GET(req: Request, { params }: { params: Promise<{ report: string }> }) {
  const { report } = await params;
  if (!isExportReport(report)) return new NextResponse("Unknown report", { status: 404 });
  const { db, workspace, demo } = await requireWorkspace();
  // One export runs per company at a time (lib/exports.ts): a demo visitor's would hold everyone else's up.
  if (demo) return new NextResponse(DEMO_ONLY, { status: 403 });

  const sp = new URL(req.url).searchParams;
  const rendered = sp.get("ws");
  if (rendered && rendered !== workspace.id) {
    return new NextResponse(
      `You've switched to ${workspace.name} in another tab. Reload the report page, then export again.`,
      { status: 409 }
    );
  }
  // One export per company at a time, and a few in all (lib/exports.ts).
  const slot = claimExport(workspace.id);
  if (!slot.ok) return new NextResponse(slot.error, { status: 429 });
  let handedOff = false;
  try {
    // Presets and "today" on the company's clock, as the page that linked here (R-M17).
    const [now, fiscalStart] = await Promise.all([companyNow(db), fiscalStartMonth(db)]);
    const range = isAsOfReport(report)
      ? { from: new Date(0), to: resolveAsOf(sp.get("asOf") ?? undefined, now).date }
      : (() => {
          // `as`: the preset the page showed, which its dates alone don't say (lib/compare.ts).
          const p = comparedAs(resolvePeriod(
            sp.get("from") ?? undefined,
            sp.get("to") ?? undefined,
            sp.get("period") ?? undefined,
            "all",
            now,
            fiscalStart
          ), sp.get("as") ?? undefined);
          return { from: p.from, to: p.to, presetId: p.presetId };
        })();

    // The general ledger streams, a few thousand rows at a time (S91).
    const streamed = streamedReport(db, workspace.slug, report, range);
    if (streamed) {
      const enc = new TextEncoder();
      let first = true;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await streamed.chunks.next();
            if (next.done) {
              slot.release();
              return controller.close();
            }
            controller.enqueue(enc.encode((first ? BOM : "") + next.value));
            first = false;
          } catch (e) {
            slot.release();
            console.error(`[export] ${report}:`, e);
            controller.error(e);
          }
        },
        // The download was abandoned: the slot goes back once its snapshot has ended.
        async cancel() {
          try {
            await streamed.chunks.return(undefined);
          } finally {
            slot.release();
          }
        },
      });
      handedOff = true;
      return new NextResponse(body, {
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="${streamed.filename}"`,
          "cache-control": "no-store",
        },
      });
    }
    const file = await exportReport(db, workspace.slug, report, { ...range, basis: basisOf(sp.get("basis")) });
    return new NextResponse(BOM + file.csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${file.filename}"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    if (e instanceof ExportRefused) return new NextResponse(e.message, { status: 400 });
    throw e;
  } finally {
    if (!handedOff) slot.release();
  }
}
