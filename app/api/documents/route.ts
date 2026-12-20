import { NextResponse } from "next/server";
import { revalidateBooks } from "@/lib/cache";
import { attachDocument } from "@/lib/documents";
import { noteWeb, txnLabel } from "@/lib/activity";
import { readUploadForm, refuseUpload } from "@/lib/uploadRequest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Attaches a file to a transaction: multipart form with `transactionId` and
// `file`. lib/uploadRequest.ts checks the request; lib/documents.ts has the rules.
//
// No rendered-workspace check is needed: the upload names a transaction, and
// under another workspace's scope that row simply isn't found.
export async function POST(req: Request) {
  const up = await readUploadForm(req);
  if (!up.ok) return up.response;
  const { ctx, form, file } = up;
  const transactionId = form.get("transactionId");
  if (typeof transactionId !== "string" || !transactionId) return refuseUpload("Pick a file to attach.", 400);

  const r = await attachDocument(ctx.db, {
    transactionId,
    filename: file.name,
    bytes: new Uint8Array(await file.arrayBuffer()),
    uploadedByUserId: ctx.userId,
  });
  if (!r.ok) return NextResponse.json(r, { status: 400 });
  revalidateBooks();
  await noteWeb(ctx, "Attached a file", `${r.document.filename} to ${await txnLabel(ctx.db, transactionId)}`);
  return NextResponse.json({ ok: true, id: r.document.id });
}
