import { after, NextResponse } from "next/server";
import { revalidateBooks } from "@/lib/cache";
import { decodeStatement, importStatement, MAX_STATEMENT_BYTES } from "@/lib/csvImport";
import { accountLabel, noteWeb } from "@/lib/activity";
import { readUpload } from "@/lib/uploadRequest";
import { withinBudget } from "@/lib/syncWorkspace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Imports a bank statement file (CSV, OFX, QFX or QBO) onto a bank account the company added — a
// multipart form with `accountId` and `file` (lib/csvImport.ts, sweep S28).
// A route like the receipt upload, for the same reason: a year's statement
// can be over a server action's 1 MB. The account names a row, so under
// another workspace's scope it simply isn't found.
export async function POST(req: Request) {
  const up = await readUpload(req, { maxBytes: MAX_STATEMENT_BYTES + 64 * 1024, tooBig: "That file is over 5 MB — import it a year at a time." });
  if (!up.ok) return up.response;
  const { ctx, form } = up;
  const { db } = ctx;
  const accountId = form.get("accountId");
  const file = form.get("file");
  if (typeof accountId !== "string" || !accountId || !(file instanceof File)) {
    return NextResponse.json({ ok: false, error: "Pick a statement to import." }, { status: 400 });
  }
  const work = importStatement(db, { accountId, text: decodeStatement(new Uint8Array(await file.arrayBuffer())) });
  // `background`: the dialog was told "still importing" and has gone, so the
  // activity log is the only place left to say how it ended. There every
  // outcome is recorded, a refusal and a failure too, with the rows that were
  // left out; otherwise only an import that added rows is.
  const noted = async (r: Awaited<typeof work> | null, background = false) => {
    if (r?.ok && r.created > 0) revalidateBooks();
    if (!background && !(r?.ok && r.created > 0)) return;
    const onto = async () => `${file.name} onto ${await accountLabel(db, accountId)}`;
    if (!r?.ok) {
      return noteWeb(ctx, "A statement import didn't finish", async () => `${await onto()}: ${r ? r.error : "it stopped on an error. Import the file again; rows already in are skipped."}`);
    }
    const left = [
      r.unreadable ? `${r.unreadable} unreadable` : "",
      r.closed ? `${r.closed} in the closed period left out` : "",
      r.movedIn ? `${r.movedIn} left to the history moved in` : "",
      r.errors.length ? `${r.errors.length} couldn't be booked` : "",
    ].filter(Boolean);
    await noteWeb(ctx, "Imported a statement", async () => `${r.created} rows from ${await onto()}${left.length ? `; ${left.join(", ")}` : ""}`);
  };
  // A statement of thousands of rows outlasts the load balancer's 60 s: past
  // the budget it carries on here and the dialog says so, as a sync does (R-M33).
  const done = await withinBudget(work);
  if (!done.done) {
    after(async () => noted(await work.catch(() => null), true));
    return NextResponse.json({ ok: true, background: true });
  }
  const r = done.value;
  if (!r.ok) return NextResponse.json(r, { status: 400 });
  await noted(r);
  return NextResponse.json(r);
}
