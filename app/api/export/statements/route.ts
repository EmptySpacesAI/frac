import { NextResponse } from "next/server";
import { DEMO_ONLY, requireWorkspace } from "@/lib/auth/workspace";
import { basisOf } from "@/lib/accrual";
import { companyNow } from "@/lib/companyClock";
import { claimExport } from "@/lib/exports";
import { resolveAsOf, resolvePeriod } from "@/lib/period";
import { fiscalStartMonth } from "@/lib/settings";
import { isPdfStatement, statementsPdf } from "@/lib/statementsPdf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// A statement as a PDF (lib/statementsPdf.ts), or the package a lender asks
// for: `statement`, with from/to — or asOf for a balance sheet — as the report
// pages link them, and the same `ws` guard and one-at-a-time slot as the CSVs
// (app/api/export/[report]/route.ts).
export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const statement = sp.get("statement");
  if (!isPdfStatement(statement)) return new NextResponse("Unknown statement", { status: 404 });
  const { db, workspace, demo } = await requireWorkspace();
  if (demo) return new NextResponse(DEMO_ONLY, { status: 403 });
  const rendered = sp.get("ws");
  if (rendered && rendered !== workspace.id) {
    return new NextResponse(`You've switched to ${workspace.name} in another tab. Reload the page, then download again.`, { status: 409 });
  }
  const slot = claimExport(workspace.id);
  if (!slot.ok) return new NextResponse(slot.error, { status: 429 });
  try {
    const [now, fiscalStart] = await Promise.all([companyNow(db), fiscalStartMonth(db)]);
    const period =
      statement === "balance-sheet"
        ? { from: new Date(0), to: resolveAsOf(sp.get("asOf") ?? undefined, now, fiscalStart).date }
        : resolvePeriod(sp.get("from") ?? undefined, sp.get("to") ?? undefined, sp.get("period") ?? undefined, "ytd", now, fiscalStart);
    const file = await statementsPdf(db, { company: workspace.name, slug: workspace.slug, statement, from: period.from, to: period.to, today: now, basis: basisOf(sp.get("basis")) });
    return new NextResponse(new Uint8Array(file.bytes), {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": `attachment; filename="${file.filename}"`,
        "cache-control": "no-store",
      },
    });
  } finally {
    slot.release();
  }
}
