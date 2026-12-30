import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { requireWorkspace, VIEW_ONLY } from "@/lib/auth/workspace";
import { crossOrigin } from "@/lib/oauthHttp";
import { readBodyBytes } from "@/lib/requestBody";
import { mayEdit } from "@/lib/roles";
import { slidingWindow } from "@/lib/slidingWindow";
import { readUploadToken } from "@/lib/uploadLinks";
import { refuseUpload } from "@/lib/uploadRequest";
import { storesUploads, storeUpload, type UploadOwner } from "@/lib/uploadStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// A file is asked for here and then stored, whether or not it is ever used.
// More than a page sends one after another: a folder of receipts picked at once
// asks for each (app/(app)/receipts/AddReceipt.tsx).
const perMinute = slidingWindow(300, 60_000);

// Where the browser should put a file before it posts the form that names it
// (lib/uploadStore.ts): `stored` is null where the form carries the file
// itself. For whoever may upload: a signed-in person who may change the books,
// or the holder of an upload link, sent as `link`.
export async function POST(req: Request) {
  if (crossOrigin(req)) return refuseUpload("Cross-origin upload refused.", 403);
  if (!storesUploads()) return NextResponse.json({ ok: true, stored: null });
  const body = await readBodyBytes(req, 4096);
  let link: unknown;
  try {
    link = (JSON.parse(new TextDecoder().decode(body ?? new Uint8Array())) as { link?: unknown } | null)?.link;
  } catch {
    return refuseUpload("Send JSON.", 400);
  }
  let owner: UploadOwner;
  if (typeof link === "string") {
    const claim = await readUploadToken(link);
    if (!claim.ok) return refuseUpload(claim.error, 403);
    owner = { link };
  } else {
    if (!(await getSession())) return refuseUpload("You've been signed out — sign in again.", 401);
    const ctx = await requireWorkspace();
    if (!mayEdit(ctx.role)) return refuseUpload(VIEW_ONLY, 403);
    owner = { userId: ctx.userId };
  }
  if (!perMinute.take("link" in owner ? owner.link : owner.userId)) return refuseUpload("That's a lot of files at once. Wait a minute, then try again.", 429);
  return NextResponse.json({ ok: true, stored: await storeUpload(owner) });
}
