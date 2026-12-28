import { NextResponse } from "next/server";
import { noteWeb } from "@/lib/activity";
import { requireWorkspace } from "@/lib/auth/workspace";
import { attachBillFile, billFile } from "@/lib/bills";
import { revalidateBooks } from "@/lib/cache";
import { contentDisposition } from "@/lib/documents";
import { readUploadForm } from "@/lib/uploadRequest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

/** The file on a bill, inline, as app/api/documents/[id] serves a receipt: only ever a PDF or an image, by its own bytes. */
export async function GET(_req: Request, { params }: Params) {
  const { id } = await params;
  const { db, workspace } = await requireWorkspace();
  const file = await billFile(db, id);
  if (!file) {
    return new NextResponse(`That file isn't in ${workspace.name}'s books. It may have been removed, or you've switched company in another tab.`, {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return new NextResponse(new Uint8Array(file.bytes), {
    headers: {
      "content-type": file.contentType,
      "content-length": String(file.bytes.byteLength),
      "content-disposition": contentDisposition(file.filename),
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
}

/** Attaches the bill itself: a form upload with `file`, held to the rules app/api/documents is. */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const up = await readUploadForm(req);
  if (!up.ok) return up.response;
  const { ctx, file } = up;
  const r = await attachBillFile(ctx.db, { billId: id, filename: file.name, bytes: new Uint8Array(await file.arrayBuffer()), uploadedByUserId: ctx.userId });
  if (!r.ok) return NextResponse.json(r, { status: 400 });
  revalidateBooks();
  // Read inside noteWeb: the file is attached, and a lookup that fails now mustn't say it isn't.
  await noteWeb(ctx, "Attached a file", async () => {
    const bill = await ctx.db.bill.findUnique({ where: { id }, select: { vendorName: true } });
    return `${r.filename} to a bill from ${bill?.vendorName ?? "a vendor"}`;
  });
  return NextResponse.json({ ok: true });
}
