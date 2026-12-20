import { after, NextResponse } from "next/server";
import { z } from "zod";
import { DEMO_ONLY, requireWorkspace, VIEW_ONLY } from "@/lib/auth/workspace";
import { getSession } from "@/lib/auth/session";
import { appOrigin } from "@/lib/auth/constants";
import { revalidateBooks } from "@/lib/cache";
import { noteWeb } from "@/lib/activity";
import { readFormData } from "@/lib/requestBody";
import { withinBudget } from "@/lib/syncWorkspace";
import { ROLE_KEYS, toolOf, TREATMENTS, type Role, type Treatment } from "@/lib/tools/formats";
import { importToolFile, MAX_TOOL_FILE_BYTES, type ToolImportResult } from "@/lib/tools/write";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Words = <T extends string>(of: [T, ...T[]]) => z.record(z.string().max(200), z.enum(of));
const Choices = z.object({
  columns: z.record(z.enum(ROLE_KEYS as [Role, ...Role[]]), z.array(z.number().int().min(0).max(1000)).max(40)).optional(),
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
  const origin = req.headers.get("origin");
  if (origin && origin !== appOrigin(req.url)) {
    return NextResponse.json({ ok: false, error: "Cross-origin upload refused." }, { status: 403 });
  }
  const tooBig = () => NextResponse.json({ ok: false, error: "That file is over 10 MB. Export a shorter period at a time and import each." }, { status: 413 });
  const maxBody = MAX_TOOL_FILE_BYTES + 256 * 1024;
  if (Number(req.headers.get("content-length") ?? 0) > maxBody) return tooBig();
  if (!(await getSession())) {
    return NextResponse.json({ ok: false, error: "You've been signed out — sign in again." }, { status: 401 });
  }
  const ctx = await requireWorkspace();
  if (ctx.demo) return NextResponse.json({ ok: false, error: DEMO_ONLY }, { status: 403 });
  if (ctx.role === "VIEWER") return NextResponse.json({ ok: false, error: VIEW_ONLY }, { status: 403 });
  let form: FormData | null;
  try {
    form = await readFormData(req, maxBody);
  } catch {
    return NextResponse.json({ ok: false, error: "Send the file as a form upload." }, { status: 400 });
  }
  if (!form) return tooBig();
  // The page that sent this was showing this company (another tab may have switched).
  if (form.get("ws") !== ctx.workspace.id) {
    return NextResponse.json({ ok: false, error: `You've switched to ${ctx.workspace.name} in another tab. Reload the page, then import again.` }, { status: 409 });
  }
  const tool = toolOf(form.get("tool"));
  const file = form.get("file");
  if (!tool || !(file instanceof File) || file.size === 0) {
    return NextResponse.json({ ok: false, error: "Pick a tool and the file it exported." }, { status: 400 });
  }
  if (file.size > MAX_TOOL_FILE_BYTES) return tooBig();
  let said: unknown;
  try {
    said = JSON.parse(String(form.get("choices") || "{}"));
  } catch {
    said = null;
  }
  const choices = Choices.safeParse(said);
  if (!choices.success) return NextResponse.json({ ok: false, error: "Those column choices couldn't be read. Reload the page and try again." }, { status: 400 });
  const { intoId, ...chosen } = choices.data;

  const work = importToolFile(ctx.db, tool, { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), choices: chosen, intoId }, form.get("write") === "1");
  const noted = async (r: ToolImportResult) => {
    const entries = r.ok ? (r.imported ? r.entries : 0) : (r.partial?.entries ?? 0);
    if (!entries) return;
    revalidateBooks();
    await noteWeb(ctx, `Imported from ${tool.name}`, r.ok ? `${entries} entries from ${file.name}, ${r.from} to ${r.to}` : `stopped partway: ${entries} entries from ${file.name}`);
  };
  // Thousands of sales outlast the load balancer's 60 s: past the budget it carries on here (R-M33).
  const done = await withinBudget(work);
  if (!done.done) {
    after(async () => {
      const r = await work.catch(() => null);
      if (r) await noted(r);
    });
    return NextResponse.json({ ok: true, background: true });
  }
  await noted(done.value);
  return NextResponse.json(done.value, done.value.ok ? undefined : { status: 400 });
}
