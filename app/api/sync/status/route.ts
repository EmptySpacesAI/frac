import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/auth/workspace";
import { syncingSince } from "@/lib/syncWorkspace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Whether a sync of the page's company is still running — one row read, for
// components/SyncWatcher.tsx to ask instead of re-rendering the page (R-M64).
// A GET rather than a server action, as /api/search is: Next runs a page's
// actions one at a time, so a poll queued the person's own clicks behind it,
// lit the top progress bar every few seconds, and cost a navigation made
// mid-poll an extra refresh. Any member may ask, viewers included. `ws` is the
// company the page was rendered for: one switched to in another tab answers
// 409, and the watcher stops rather than asking about the wrong company.
export async function GET(req: Request) {
  const { db, workspace } = await requireWorkspace();
  if (new URL(req.url).searchParams.get("ws") !== workspace.id) {
    return NextResponse.json({ error: "This page shows another company than the one you're in now." }, { status: 409 });
  }
  const s = await db.workspaceSettings.findFirst({ select: { syncingSince: true } });
  return NextResponse.json({ running: s ? syncingSince(s) !== null : false }, { headers: { "cache-control": "no-store" } });
}
