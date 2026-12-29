import { NextResponse } from "next/server";
import { noteWeb } from "@/lib/activity";
import { suggestCategories } from "@/lib/ai/suggest";
import { getSession } from "@/lib/auth/session";
import { crossOrigin } from "@/lib/oauthHttp";
import { requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { readBodyBytes } from "@/lib/requestBody";
import { slidingWindow } from "@/lib/slidingWindow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// One person, over every company they are in, as the chat's is
// (app/api/chat/route.ts). A press asks about 25 payees, so a few a minute is
// someone working down a long list; the daily limits bound the bill.
const perPerson = slidingWindow(6, 60_000);

const refuse = (status: number, error: string) => NextResponse.json({ ok: false, error }, { status });

// Asks the model about the next payees nobody has filed (lib/ai/suggest.ts),
// for { ws }. Books nothing: the answers show under each row, and picking one
// is the ordinary recategorize. A route, not a server action: a tab runs its
// actions one at a time, so every pick on the page would wait out the model.
export async function POST(req: Request) {
  if (crossOrigin(req)) return refuse(403, "Cross-origin request refused.");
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
  if (!perPerson.take(g.ctx.userId)) return refuse(429, "That's a lot of asking at once. Wait a minute, then try again.");
  const r = await suggestCategories(g.ctx.db, g.ctx.userId);
  if (r.ok && r.asked > 0) {
    revalidateBooks();
    await noteWeb(g.ctx, "Asked AI for categories", `${r.asked} ${r.asked === 1 ? "payee" : "payees"}, ${r.suggested} suggested`);
  }
  return NextResponse.json(r, { status: r.ok ? 200 : 400 });
}
