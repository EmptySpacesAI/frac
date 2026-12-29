import { NextResponse } from "next/server";
import { noteWeb } from "@/lib/activity";
import { requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { keepReceipt } from "@/lib/receipts";
import { readUploadForm, refuseUpload } from "@/lib/uploadRequest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Keeps a receipt until it has a transaction: multipart form with `file`, and
// the `workspaceId` the page was showing, since a photo names no company of its
// own and another tab may have switched since. lib/receipts.ts has the rules.
export async function POST(req: Request) {
  const up = await readUploadForm(req);
  if (!up.ok) return up.response;
  const ws = await requireRenderedWorkspace(up.form.get("workspaceId"));
  if (!ws.ok) return refuseUpload(ws.error, 409);
  const r = await keepReceipt(ws.ctx.db, {
    filename: up.file.name,
    bytes: new Uint8Array(await up.file.arrayBuffer()),
    uploadedByUserId: ws.ctx.userId,
  });
  if (!r.ok) return NextResponse.json(r, { status: 400 });
  revalidateBooks();
  if (r.isNew) await noteWeb(ws.ctx, "Added a receipt", `${r.filename}, waiting for its transaction`);
  // isNew: the same photo sent again is the one already waiting, and the page says so.
  return NextResponse.json({ ok: true, id: r.id, isNew: r.isNew });
}
