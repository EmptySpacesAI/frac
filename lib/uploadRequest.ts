import { NextResponse } from "next/server";
import { appOrigin } from "@/lib/auth/constants";
import { getSession } from "@/lib/auth/session";
import { requireWorkspace, VIEW_ONLY, type WorkspaceContext } from "@/lib/auth/workspace";
import { MAX_UPLOAD_BYTES } from "@/lib/documents";
import { readFormData } from "@/lib/requestBody";

// What every file upload from a signed-in page is held to before its own
// route looks at it. These are routes rather than server actions because an
// action's body stops at 1 MB and a scanned receipt doesn't.

export const refuseUpload = (error: string, status: number) => NextResponse.json({ ok: false, error }, { status });

export async function readUploadForm(req: Request): Promise<{ ok: true; ctx: WorkspaceContext; form: FormData; file: File } | { ok: false; response: NextResponse }> {
  const no = (error: string, status: number) => ({ ok: false as const, response: refuseUpload(error, status) });
  // The session cookie is SameSite=Lax, which already keeps a cross-site POST
  // from carrying it; the Origin check says the same thing out loud.
  const origin = req.headers.get("origin");
  if (origin && origin !== appOrigin(req.url)) return no("Cross-origin upload refused.", 403);
  if (Number(req.headers.get("content-length") ?? 0) > MAX_UPLOAD_BYTES) return no("That file is over 10 MB.", 413);
  // Middleware doesn't run on these (big bodies; see its matcher): a lapsed
  // session gets a 401 the upload can show, not a redirect to /login's HTML.
  if (!(await getSession())) return no("You've been signed out — sign in again.", 401);
  const ctx = await requireWorkspace();
  if (ctx.role === "VIEWER") return no(VIEW_ONLY, 403);
  let form: FormData | null;
  try {
    // Counted as it streams: a chunked upload declares no length (R-M1).
    form = await readFormData(req, MAX_UPLOAD_BYTES);
  } catch {
    return no("Send the file as a form upload.", 400);
  }
  if (!form) return no("That file is over 10 MB.", 413);
  const file = form.get("file");
  if (!(file instanceof File)) return no("Pick a file to attach.", 400);
  return { ok: true, ctx, form, file };
}
