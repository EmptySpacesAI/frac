import { fileMb } from "@/lib/fileLimit";
import { after, NextResponse } from "next/server";
import { mayImportBooks } from "@/lib/roles";
import { revalidateBooks } from "@/lib/cache";
import { noteWeb } from "@/lib/activity";
import { importGnucash, importQuickbooks, importWave, importXero, MAX_QBO_FILE_BYTES, type QboFile, type QboImportResult } from "@/lib/quickbooksImport";
import { readUpload, refuseUpload } from "@/lib/uploadRequest";
import { withinBudget } from "@/lib/syncWorkspace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Moving in from another ledger (lib/quickbooksImport.ts): a multipart form
// with `journal`, QuickBooks' Journal report (.xlsx or .csv), and optionally
// `accounts`, its Account List or QuickBooks Desktop's chart of accounts
// (.iif) — or with `book`, a GnuCash book, alone. `source` says which ledger
// they are from (qbo, qbd, xero, gnucash or wave); Xero's two files go in the
// same fields as QuickBooks', and Wave's one in `book`. Without `write=1` it only
// previews. Owners and accountants only: it adds accounts and a company's whole history.
// A route, as the statement upload is: the files are past a server action's 1 MB.
export async function POST(req: Request) {
  const tooBig = `Those files are over ${fileMb(20)} MB. From QuickBooks or Xero, export the Journal a year at a time and import each.`;
  const up = await readUpload(req, {
    maxBytes: 2 * MAX_QBO_FILE_BYTES + 64 * 1024,
    tooBig,
    notAForm: "Send the files as a form upload.",
    may: { role: mayImportBooks, error: "Only an owner or an accountant can import a company's books." },
  });
  if (!up.ok) return up.response;
  const { ctx, form } = up;
  // The page that sent this was showing this company (another tab may have
  // switched). Required: a request that doesn't say which company it means
  // would put a whole history into whichever one is current.
  if (form.get("ws") !== ctx.workspace.id) {
    return NextResponse.json({ ok: false, error: `You've switched to ${ctx.workspace.name} in another tab. Reload the page, then import again.` }, { status: 409 });
  }
  const read = async (field: string): Promise<QboFile | null> => {
    const f = form.get(field);
    return f instanceof File && f.size > 0 ? { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) } : null;
  };
  const [journal, accounts, book] = await Promise.all([read("journal"), read("accounts"), read("book")]);
  if (!journal && !book) return NextResponse.json({ ok: false, error: "Pick the file to import." }, { status: 400 });
  if ([journal, accounts, book].some((f) => (f?.bytes.length ?? 0) > MAX_QBO_FILE_BYTES)) return refuseUpload(tooBig, 413);

  const write = form.get("write") === "1";
  const source = form.get("source");
  if (!journal && source === "xero") return NextResponse.json({ ok: false, error: "Pick the file to import." }, { status: 400 });
  const [from, work] = book
    ? source === "wave"
      ? (["Wave", importWave(ctx.db, book, write)] as const)
      : (["GnuCash", importGnucash(ctx.db, book, write)] as const)
    : source === "xero"
      ? (["Xero", importXero(ctx.db, { journal: journal!, accounts }, write)] as const)
      : (["QuickBooks", importQuickbooks(ctx.db, { journal: journal!, accounts }, write)] as const);
  // `background`: the dialog was told "still importing" and has gone, so the
  // activity log is the only place left to say how a write ended: a refusal
  // and a failure are recorded there too.
  const noted = async (r: QboImportResult | null, background = false) => {
    if (!r?.ok) {
      // Stopped partway: what landed is in the books, so the pages and the activity log show it.
      if (r?.partial) {
        revalidateBooks();
        return noteWeb(ctx, `Imported from ${from}`, `stopped partway: ${r.partial.entries} entries imported, ${r.partial.accounts} accounts added`);
      }
      if (background && write) await noteWeb(ctx, `An import from ${from} didn't finish`, r ? r.error.slice(0, 500) : "It stopped on an error. Import the same files again; entries already in are skipped.");
      return;
    }
    if (!r.imported) return;
    if (r.entries === 0 && r.newAccounts.length === 0) {
      if (background) await noteWeb(ctx, `Imported from ${from}`, "nothing new: every entry in the file was already here");
      return;
    }
    revalidateBooks();
    await noteWeb(ctx, `Imported from ${from}`, `${r.entries} entries, ${r.from} to ${r.to}; ${r.newAccounts.length} accounts added`);
  };
  // Years of entries outlast the load balancer's 60 s: past the budget it carries on here (R-M33).
  const done = await withinBudget(work);
  if (!done.done) {
    after(async () => noted(await work.catch(() => null), true));
    return NextResponse.json({ ok: true, background: true });
  }
  await noted(done.value);
  return NextResponse.json(done.value, done.value.ok ? undefined : { status: 400 });
}
