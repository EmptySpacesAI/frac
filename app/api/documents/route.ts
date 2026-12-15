import { NextResponse } from "next/server";
import { requireWorkspace, VIEW_ONLY } from "@/lib/auth/workspace";
import { getSession } from "@/lib/auth/session";
import { appOrigin } from "@/lib/auth/constants";
import { revalidateBooks } from "@/lib/cache";
import { attachDocument, MAX_UPLOAD_BYTES } from "@/lib/documents";
import { noteWeb, txnLabel } from "@/lib/activity";
import { readFormData } from "@/lib/requestBody";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Attaches a file to a transaction: multipart form with `transactionId` and
// `file`. A route rather than a server action because a server action's body
// stops at 1 MB and a scanned receipt doesn't. lib/documents.ts has the rules.
//
// No rendered-workspace check is needed: the upload names a transaction, and
// under another workspace's scope that row simply isn't found.
export async function POST(req: Request) {
  // The session cookie is SameSite=Lax, which already keeps a cross-site POST
  // from carrying it; the Origin check says the same thing out loud.
  const origin = req.headers.get("origin");
  if (origin && origin !== appOrigin(req.url)) {
    return NextResponse.json({ ok: false, error: "Cross-origin upload refused." }, { status: 403 });
  }
  const tooBig = () => NextResponse.json({ ok: false, error: "That file is over 10 MB." }, { status: 413 });
  if (Number(req.headers.get("content-length") ?? 0) > MAX_UPLOAD_BYTES) return tooBig();

  // Middleware doesn't run here (big bodies; see its matcher): a lapsed
  // session gets a 401 the upload can show, not a redirect to /login's HTML.
  if (!(await getSession())) {
    return NextResponse.json({ ok: false, error: "You've been signed out — sign in again." }, { status: 401 });
  }
  const ctx = await requireWorkspace();
  const { db, userId, role } = ctx;
  if (role === "VIEWER") return NextResponse.json({ ok: false, error: VIEW_ONLY }, { status: 403 });
  let form: FormData | null;
  try {
    // Counted as it streams: a chunked upload declares no length (R-M1).
    form = await readFormData(req, MAX_UPLOAD_BYTES);
  } catch {
    return NextResponse.json({ ok: false, error: "Send the file as a form upload." }, { status: 400 });
  }
  if (!form) return tooBig();
  const transactionId = form.get("transactionId");
  const file = form.get("file");
  if (typeof transactionId !== "string" || !transactionId || !(file instanceof File)) {
    return NextResponse.json({ ok: false, error: "Pick a file to attach." }, { status: 400 });
  }

  const r = await attachDocument(db, {
    transactionId,
    filename: file.name,
    bytes: new Uint8Array(await file.arrayBuffer()),
    uploadedByUserId: userId,
  });
  if (!r.ok) return NextResponse.json(r, { status: 400 });
  revalidateBooks();
  await noteWeb(ctx, "Attached a file", `${r.document.filename} to ${await txnLabel(db, transactionId)}`);
  return NextResponse.json({ ok: true, id: r.document.id });
}
