import { NextResponse } from "next/server";
import { noteWeb } from "@/lib/activity";
import { suggestCategories } from "@/lib/ai/suggest";
import { appOrigin } from "@/lib/auth/constants";
import { getSession } from "@/lib/auth/session";
import { requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { readBodyBytes } from "@/lib/requestBody";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const refuse = (status: number, error: string) => NextResponse.json({ ok: false, error }, { status });

// Asks the model about the next payees nobody has filed (lib/ai/suggest.ts),
// for { ws }. Books nothing: the answers show under each row, and picking one
// is the ordinary recategorize. A route, not a server action: a tab runs its
// actions one at a time, so every pick on the page would wait out the model.
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && origin !== appOrigin(req.url)) return refuse(403, "Cross-origin request refused.");
  if (!(await getSession())) return refuse(401, "You've been signed out — sign in again.");
  const bytes = await readBodyBytes(req, 1024);
  let body: { ws?: unknown } | null = null;
  try {
    if (bytes) body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    // Not JSON: no company named, refused below.
  }
  const g = await requireRenderedWorkspace(body?.ws);
  if (!g.ok) return refuse(409, g.error);
  const r = await suggestCategories(g.ctx.db);
  if (r.ok && r.asked > 0) {
    revalidateBooks();
    await noteWeb(g.ctx, "Asked AI for categories", `${r.asked} ${r.asked === 1 ? "payee" : "payees"}, ${r.suggested} suggested`);
  }
  return NextResponse.json(r, { status: r.ok ? 200 : 400 });
}
