import { fileMb } from "@/lib/fileLimit";
import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { requireWorkspace, VIEW_ONLY, type WorkspaceContext } from "@/lib/auth/workspace";
import { MAX_UPLOAD_BYTES } from "@/lib/documents";
import { crossOrigin } from "@/lib/oauthHttp";
import { readFormData } from "@/lib/requestBody";
import { mayEdit, type Role } from "@/lib/roles";
import { collectUploads } from "@/lib/uploadStore";

// What every file upload from a signed-in page is held to before its own
// route looks at it. These are routes rather than server actions because an
// action's body stops at 1 MB and a scanned receipt doesn't.

export const refuseUpload = (error: string, status: number) => NextResponse.json({ ok: false, error }, { status });

type Upload = { ok: true; ctx: WorkspaceContext; form: FormData } | { ok: false; response: NextResponse };

/** What one route takes: how much, and from whom. */
type UploadLimits = {
  /** The most the whole request body may be, the form's other fields included. */
  maxBytes: number;
  /** What a body over that is told. */
  tooBig: string;
  /** What a body that isn't a form is told. */
  notAForm?: string;
  /** Who may send it and what anyone else is told, where editing the books isn't the rule. */
  may?: { role: (role: Role) => boolean; error: string };
};

/**
 * The checks every upload passes, in the order they answer, and the form: the
 * origin, the size, the session, the role. What the form must hold is the
 * route's to say.
 */
export async function readUpload(req: Request, limits: UploadLimits): Promise<Upload> {
  const no = (error: string, status: number) => ({ ok: false as const, response: refuseUpload(error, status) });
  // The session cookie is SameSite=Lax, which already keeps a cross-site POST
  // from carrying it; the Origin check says the same thing out loud.
  if (crossOrigin(req)) return no("Cross-origin upload refused.", 403);
  if (Number(req.headers.get("content-length") ?? 0) > limits.maxBytes) return no(limits.tooBig, 413);
  // Middleware doesn't run on these (big bodies; see its matcher): a lapsed
  // session gets a 401 the upload can show, not a redirect to /login's HTML.
  // A demo visitor stops here too: they have no session, and their pages
  // offer no upload.
  if (!(await getSession())) return no("You've been signed out — sign in again.", 401);
  const ctx = await requireWorkspace();
  if (limits.may ? !limits.may.role(ctx.role) : !mayEdit(ctx.role)) return no(limits.may?.error ?? VIEW_ONLY, 403);
  let form: FormData | null;
  try {
    // Counted as it streams: a chunked upload declares no length (R-M1).
    form = await readFormData(req, limits.maxBytes);
  } catch {
    return no(limits.notAForm ?? "Send the file as a form upload.", 400);
  }
  if (!form) return no(limits.tooBig, 413);
  // A file sent ahead to the bucket is read back only now: whose it is and what they may do are known.
  const files = await collectUploads(form, { userId: ctx.userId }, limits.maxBytes);
  if (files === "size") return no(limits.tooBig, 413);
  if (files === "missing") return no("That file didn't arrive. Try again.", 400);
  return { ok: true, ctx, form };
}

/** One file of up to 10 MB to attach, in the form's `file`: a receipt, a bill's own file, a document. */
export async function readUploadForm(req: Request): Promise<{ ok: true; ctx: WorkspaceContext; form: FormData; file: File } | { ok: false; response: NextResponse }> {
  const up = await readUpload(req, { maxBytes: MAX_UPLOAD_BYTES, tooBig: `That file is over ${fileMb(10)} MB.` });
  if (!up.ok) return up;
  const file = up.form.get("file");
  if (!(file instanceof File)) return { ok: false, response: refuseUpload("Pick a file to attach.", 400) };
  return { ...up, file };
}
