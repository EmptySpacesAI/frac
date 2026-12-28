import { NextResponse } from "next/server";
import { noteWebOrFail } from "@/lib/activity";
import { DEMO_ONLY, requireWorkspace } from "@/lib/auth/workspace";
import { companyNow } from "@/lib/companyClock";
import { claimExport } from "@/lib/exports";
import { necFile } from "@/lib/form1099";
import { publicMessage, Refused } from "@/lib/result";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The year's 1099-NECs as rows to file from (lib/form1099.ts). The one place
// whole taxpayer numbers leave the app, so: an owner's alone, its own file
// rather than part of the Year-end ZIP an accountant is sent, and every
// download is in Activity.
export async function GET(req: Request) {
  const sp = new URL(req.url).searchParams;
  const ctx = await requireWorkspace();
  const { db, workspace, userId, role, demo } = ctx;
  if (demo) return new NextResponse(DEMO_ONLY, { status: 403 });
  if (sp.get("ws") !== workspace.id) {
    return new NextResponse(`You've switched to ${workspace.name} in another tab. Reload the page, then download again.`, { status: 409 });
  }
  if (role !== "OWNER") return new NextResponse("Only an owner can download the 1099 file: it has everyone's taxpayer numbers.", { status: 403 });
  const year = Number(sp.get("year"));
  if (!Number.isInteger(year) || year < 2000 || year > (await companyNow(db)).getFullYear()) return new NextResponse("Pick a year.", { status: 400 });
  const slot = claimExport({ workspaceId: workspace.id, userId });
  if (!slot.ok) return new NextResponse(slot.error, { status: 429 });
  try {
    const file = await necFile(db, workspace.slug, year);
    // Before the file, and with no file if it fails.
    await noteWebOrFail(ctx, "Downloaded the 1099-NEC file", `${year}: ${file.count} ${file.count === 1 ? "contractor" : "contractors"}, with their taxpayer numbers`);
    return new NextResponse(file.csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${file.filename}"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    return new NextResponse(publicMessage(e, "[1099]"), { status: e instanceof Refused ? 400 : 503 });
  } finally {
    slot.release();
  }
}
