import { NextResponse } from "next/server";
import { appOrigin } from "@/lib/auth/constants";
import { revalidateBooks } from "@/lib/cache";
import { workspaceDb, systemDb } from "@/lib/db";
import { attachDocument, MAX_UPLOAD_BYTES } from "@/lib/documents";
import { crossOrigin } from "@/lib/oauthHttp";
import { readFormData } from "@/lib/requestBody";
import { readUploadToken, spendUploadLink, unspendUploadLink } from "@/lib/uploadLinks";
import { recordActivity, txnLabel } from "@/lib/activity";
import { collectUploads } from "@/lib/uploadStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The form on /upload/<token> posts here (lib/uploadLinks.ts, S73). The
// token is the authority — no session — so it is checked first, and the
// answer is a redirect back to the page, which says how it went: a plain
// form has nowhere else to show a failure, so nothing here answers a bare
// 500 (R-L15).
export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const origin = appOrigin(req.url);
  const back = (q: string) => NextResponse.redirect(new URL(`/upload/${token}?${q}`, origin), { status: 303 });
  if (crossOrigin(req)) return new NextResponse("Forbidden", { status: 403 });
  if (Number(req.headers.get("content-length") ?? 0) > MAX_UPLOAD_BYTES) return back("error=size");
  try {
    const claim = await readUploadToken(token);
    if (!claim.ok) return back("error=link");
    let form: FormData | null;
    try {
      // Counted as it streams: a chunked upload declares no length (R-M1).
      form = await readFormData(req, MAX_UPLOAD_BYTES);
    } catch {
      return back("error=file");
    }
    if (!form) return back("error=size");
    const files = await collectUploads(form, { link: token }, MAX_UPLOAD_BYTES);
    if (files !== "ok") return back(files === "size" ? "error=size" : "error=file");
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0) return back("error=file");
    // Spent before the attach, so two uploads at once can't both use it; given
    // back if the file doesn't go in, so a wrong pick can be tried again.
    if (!(await spendUploadLink(token, claim.expiresAt))) return back("error=link");
    const db = workspaceDb(claim.workspaceId);
    const r = await attachDocument(db, {
      transactionId: claim.transactionId,
      filename: file.name,
      bytes: new Uint8Array(await file.arrayBuffer()),
      uploadedByUserId: claim.userId,
    }).catch(async (e) => {
      await unspendUploadLink(token);
      throw e;
    });
    if (!r.ok) {
      await unspendUploadLink(token);
      return back("error=attach");
    }
    revalidateBooks();
    // The file is in. From here a failure is the activity line's alone, and
    // must not send the person back to a page saying the upload failed.
    try {
      const who = await systemDb.user.findUnique({ where: { id: claim.userId }, select: { name: true, email: true } });
      await recordActivity(
        db,
        { userId: claim.userId, who: who?.name?.trim() || who?.email || "someone", via: "web", client: null },
        "Attached a file",
        `${r.document.filename} to ${await txnLabel(db, claim.transactionId)}, by upload link`
      );
    } catch (e) {
      console.error("[upload link] activity:", e);
    }
    return back("done=1");
  } catch (e) {
    console.error("[upload link]", e);
    return back("error=attach");
  }
}
