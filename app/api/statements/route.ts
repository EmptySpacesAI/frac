import { after, NextResponse } from "next/server";
import { requireWorkspace, VIEW_ONLY } from "@/lib/auth/workspace";
import { getSession } from "@/lib/auth/session";
import { appOrigin } from "@/lib/auth/constants";
import { revalidateBooks } from "@/lib/cache";
import { decodeStatement, importStatement, MAX_STATEMENT_BYTES } from "@/lib/csvImport";
import { accountLabel, noteWeb } from "@/lib/activity";
import { readFormData } from "@/lib/requestBody";
import { withinBudget } from "@/lib/syncWorkspace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Imports a bank statement file (CSV, OFX, QFX or QBO) onto a bank account the company added — a
// multipart form with `accountId` and `file` (lib/csvImport.ts, sweep S28).
// A route like the receipt upload, for the same reason: a year's statement
// can be over a server action's 1 MB. The account names a row, so under
// another workspace's scope it simply isn't found.
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && origin !== appOrigin(req.url)) {
    return NextResponse.json({ ok: false, error: "Cross-origin upload refused." }, { status: 403 });
  }
  const tooBig = () =>
    NextResponse.json({ ok: false, error: "That file is over 5 MB — import it a year at a time." }, { status: 413 });
  const maxBody = MAX_STATEMENT_BYTES + 64 * 1024;
  if (Number(req.headers.get("content-length") ?? 0) > maxBody) return tooBig();
  // Outside middleware (big bodies): a lapsed session is a 401 the dialog can show.
  if (!(await getSession())) {
    return NextResponse.json({ ok: false, error: "You've been signed out — sign in again." }, { status: 401 });
  }
  const ctx = await requireWorkspace();
  const { db, role } = ctx;
  if (role === "VIEWER") return NextResponse.json({ ok: false, error: VIEW_ONLY }, { status: 403 });
  let form: FormData | null;
  try {
    // Counted as it streams: a chunked upload declares no length (R-M1).
    form = await readFormData(req, maxBody);
  } catch {
    return NextResponse.json({ ok: false, error: "Send the file as a form upload." }, { status: 400 });
  }
  if (!form) return tooBig();
  const accountId = form.get("accountId");
  const file = form.get("file");
  if (typeof accountId !== "string" || !accountId || !(file instanceof File)) {
    return NextResponse.json({ ok: false, error: "Pick a statement to import." }, { status: 400 });
  }
  const work = importStatement(db, { accountId, text: decodeStatement(new Uint8Array(await file.arrayBuffer())) });
  const noted = async (r: Awaited<typeof work>) => {
    if (!r.ok || r.created === 0) return;
    revalidateBooks();
    await noteWeb(ctx, "Imported a statement", `${r.created} rows from ${file.name} onto ${await accountLabel(db, accountId)}`);
  };
  // A statement of thousands of rows outlasts the load balancer's 60 s: past
  // the budget it carries on here and the dialog says so, as a sync does (R-M33).
  const done = await withinBudget(work);
  if (!done.done) {
    after(async () => {
      const r = await work.catch(() => null);
      if (r) await noted(r);
    });
    return NextResponse.json({ ok: true, background: true });
  }
  const r = done.value;
  if (!r.ok) return NextResponse.json(r, { status: 400 });
  await noted(r);
  return NextResponse.json(r);
}
