import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/auth/workspace";
import { searchBooks } from "@/lib/search";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The ⌘K palette's content search (components/CommandPalette.tsx), for the
// signed-in user's current workspace. A GET rather than a server action: the
// palette asks as someone types, and Next runs a client's actions one at a
// time and can't cancel them — each pause would queue another search behind
// the last, and a page chosen mid-search would render twice. A fetch is
// aborted when the next one starts. `ws` is the workspace the page was
// rendered for, as on /api/export: results from a company switched to in
// another tab would link to pages this tab can't open.
export async function GET(req: Request) {
  const { db, workspace } = await requireWorkspace();
  const sp = new URL(req.url).searchParams;
  if (sp.get("ws") !== workspace.id) {
    return NextResponse.json(
      { error: `You've switched to ${workspace.name} in another tab. Reload this page, then try again.` },
      { status: 409 }
    );
  }
  const found = await searchBooks(db, sp.get("q") ?? "");
  return NextResponse.json(found, { headers: { "cache-control": "no-store" } });
}
