import { NextResponse } from "next/server";
import { noteWeb } from "@/lib/activity";
import { appOrigin } from "@/lib/auth/constants";
import { getSession } from "@/lib/auth/session";
import { requireWorkspace, VIEW_ONLY } from "@/lib/auth/workspace";
import { attachBillFile, billFile } from "@/lib/bills";
import { revalidateBooks } from "@/lib/cache";
import { contentDisposition, MAX_UPLOAD_BYTES } from "@/lib/documents";
import { readFormData } from "@/lib/requestBody";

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
  const answer = (error: string, status: number) => NextResponse.json({ ok: false, error }, { status });
  const origin = req.headers.get("origin");
  if (origin && origin !== appOrigin(req.url)) return answer("Cross-origin upload refused.", 403);
  if (Number(req.headers.get("content-length") ?? 0) > MAX_UPLOAD_BYTES) return answer("That file is over 10 MB.", 413);
  // Middleware doesn't run here (big bodies; see its matcher), so a lapsed session is answered here.
  if (!(await getSession())) return answer("You've been signed out. Sign in again.", 401);
  const ctx = await requireWorkspace();
  if (ctx.role === "VIEWER") return answer(VIEW_ONLY, 403);
  let form: FormData | null;
  try {
    form = await readFormData(req, MAX_UPLOAD_BYTES);
  } catch {
    return answer("Send the file as a form upload.", 400);
  }
  if (!form) return answer("That file is over 10 MB.", 413);
  const file = form.get("file");
  if (!(file instanceof File)) return answer("Pick a file to attach.", 400);
  const r = await attachBillFile(ctx.db, { billId: id, filename: file.name, bytes: new Uint8Array(await file.arrayBuffer()), uploadedByUserId: ctx.userId });
  if (!r.ok) return NextResponse.json(r, { status: 400 });
  revalidateBooks();
  const bill = await ctx.db.bill.findUnique({ where: { id }, select: { vendorName: true } });
  await noteWeb(ctx, "Attached a file", `${r.filename} to a bill from ${bill?.vendorName ?? "a vendor"}`);
  return NextResponse.json({ ok: true });
}
