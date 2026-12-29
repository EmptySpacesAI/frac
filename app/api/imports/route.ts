import { fileMb } from "@/lib/fileLimit";
import { after, NextResponse } from "next/server";
import { z } from "zod";
import { revalidateBooks } from "@/lib/cache";
import { noteWeb } from "@/lib/activity";
import { readUpload, refuseUpload } from "@/lib/uploadRequest";
import { withinBudget } from "@/lib/syncWorkspace";
import { ROLE_KEYS, toolOf, TREATMENTS, type Role, type Treatment } from "@/lib/tools/formats";
import { importToolFile, MAX_TOOL_FILE_BYTES, type ToolImportResult } from "@/lib/tools/write";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Words = <T extends string>(of: [T, ...T[]]) => z.record(z.string().max(200), z.enum(of));
const Choices = z.object({
  // partialRecord: a record keyed by an enum demands every key.
  columns: z.partialRecord(z.enum(ROLE_KEYS as [Role, ...Role[]]), z.array(z.number().int().min(0).max(1000)).max(40)).optional(),
  types: Words(Object.keys(TREATMENTS) as [Treatment, ...Treatment[]]).optional(),
  statuses: Words(["in", "out"]).optional(),
  includes: z.object({ tax: z.boolean(), tips: z.boolean(), shipping: z.boolean() }).partial().optional(),
  payDay: z.string().max(10).optional(),
  intoId: z.string().max(64).nullish(),
});

// A sales or payroll tool's export (lib/tools/write.ts): a multipart form with `tool`,
// `file`, and `choices`, the columns and answers the screen holds, as JSON.
// Without `write=1` it only previews. A route, as the statement upload is:
// the files are past a server action's 1 MB.
export async function POST(req: Request) {
  const tooBig = `That file is over ${fileMb(10)} MB. Export a shorter period at a time and import each.`;
  const up = await readUpload(req, { maxBytes: MAX_TOOL_FILE_BYTES + 256 * 1024, tooBig });
  if (!up.ok) return up.response;
  const { ctx, form } = up;
  // The page that sent this was showing this company (another tab may have switched).
  if (form.get("ws") !== ctx.workspace.id) {
    return NextResponse.json({ ok: false, error: `You've switched to ${ctx.workspace.name} in another tab. Reload the page, then import again.` }, { status: 409 });
  }
  const tool = toolOf(form.get("tool"));
  const file = form.get("file");
  if (!tool || !(file instanceof File) || file.size === 0) {
    return NextResponse.json({ ok: false, error: "Pick a tool and the file it exported." }, { status: 400 });
  }
  if (file.size > MAX_TOOL_FILE_BYTES) return refuseUpload(tooBig, 413);
  let said: unknown;
  try {
    said = JSON.parse(String(form.get("choices") || "{}"));
  } catch {
    said = null;
  }
  const choices = Choices.safeParse(said);
  if (!choices.success) return NextResponse.json({ ok: false, error: "Those column choices couldn't be read. Reload the page and try again." }, { status: 400 });
  const { intoId, ...chosen } = choices.data;

  const write = form.get("write") === "1";
  const work = importToolFile(ctx.db, tool, { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), choices: chosen, intoId }, write);
  // `background`: the screen was told "still importing" and has moved on, so
  // the activity log is the only place left to say how a write ended: a
  // refusal and a failure are recorded there too.
  const noted = async (r: ToolImportResult | null, background = false) => {
    const entries = r?.ok ? (r.imported ? r.entries : 0) : (r?.partial?.entries ?? 0);
    if (!entries) {
      if (!background || !write) return;
      if (r?.ok) return noteWeb(ctx, `Imported from ${tool.name}`, `nothing new: every row of ${file.name} was already here`);
      return noteWeb(ctx, `An import from ${tool.name} didn't finish`, `${file.name}: ${r ? r.error.slice(0, 500) : "it stopped on an error. Import the file again; rows already in are skipped."}`);
    }
    revalidateBooks();
    await noteWeb(ctx, `Imported from ${tool.name}`, r?.ok ? `${entries} entries from ${file.name}, ${r.from} to ${r.to}` : `stopped partway: ${entries} entries from ${file.name}`);
  };
  // Thousands of sales outlast the load balancer's 60 s: past the budget it carries on here (R-M33).
  const done = await withinBudget(work);
  if (!done.done) {
    after(async () => noted(await work.catch(() => null), true));
    return NextResponse.json({ ok: true, background: true });
  }
  await noted(done.value);
  return NextResponse.json(done.value, done.value.ok ? undefined : { status: 400 });
}
