import { createHash, timingSafeEqual } from "node:crypto";
import { after, NextResponse } from "next/server";
import { atOnce } from "@/lib/atOnce";
import { systemDb, workspaceDb } from "@/lib/db";
import { anyBankConnected, booksBySchedule, syncAllProviders, withSyncLock } from "@/lib/syncWorkspace";
import { revalidateBooks } from "@/lib/cache";
import { DAY_MS } from "@/lib/period";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Scheduled-sync endpoint, called twice a day by a schedule outside
// the app (docs/deploying.md → "Scheduled sync"). Protected by a shared bearer
// token in CRON_SECRET — without it, anyone on the public internet could
// trigger Brex/Ramp/Mercury/Meow/Wise/SimpleFIN polling (cheap, idempotent, but still pointless
// attack surface).
//
// Answers 202 at once and syncs in the background (sweep S21). It used to
// hold the request open until every workspace was done, behind a load
// balancer that drops a request idle for 60 s: past a handful of companies
// the schedule logged a 504 every run while the work carried on unseen. Now
// each workspace's outcome is one line in the app's log, and its banks'
// rows on Integrations say what happened (lib/syncWorkspace.ts).
//
// Two workspaces at a time, each through its own scoped client; one's failure
// doesn't stop the rest. A workspace already syncing (the button, an
// assistant) is skipped — the lease is in the database (S43). Workspaces
// with no bank connected and nothing to book by its date, or nobody left in them, are
// skipped, and so are dormant ones — nobody signed in and no assistant called in DORMANT_DAYS — so
// a company that left keeps no bank credentials in use; the next sign-in
// resumes it, and Sync works any time (S94, A3-33).
//
// The company tried longest ago goes first: a host may cut this work off
// before the end of the list (docs/amplify.md), and in one fixed order the
// same companies at the end of it would never sync.
const DORMANT_DAYS = 90;

/** When a company's last sync ended, or started if it was cut off and left its lease behind; 0 for never. */
async function lastTried(workspaceId: string): Promise<number> {
  const s = await workspaceDb(workspaceId)
    .workspaceSettings.findFirst({ select: { syncingSince: true, syncFinishedAt: true } })
    .catch(() => null);
  return Math.max(s?.syncingSince?.getTime() ?? 0, s?.syncFinishedAt?.getTime() ?? 0);
}

export async function POST(req: Request) {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    return new NextResponse("CRON_SECRET not configured", { status: 500 });
  }
  const auth = req.headers.get("authorization") ?? "";
  // Hash both sides so the comparison is constant-time whatever the lengths (L5).
  const digest = (s: string) => createHash("sha256").update(s).digest();
  if (!timingSafeEqual(digest(auth), digest(`Bearer ${expected}`))) {
    return new NextResponse("Unauthorized", { status: 401 });
  }

  const startedAt = new Date();
  const awake = new Date(startedAt.getTime() - DORMANT_DAYS * DAY_MS);
  const workspaces = await systemDb.workspace.findMany({
    where: {
      memberships: { some: { user: { isDisabled: false } } },
      OR: [
        { memberships: { some: { user: { isDisabled: false, lastLoginAt: { gte: awake } } } } },
        { apiTokens: { some: { lastUsedAt: { gte: awake } } } },
        // Made recently, and nobody's first sign-in recorded yet.
        { createdAt: { gte: awake } },
      ],
    },
    select: { id: true, slug: true },
    orderBy: { createdAt: "asc" },
  });

  after(async () => {
    // Housekeeping while it's here: Better Auth deletes an expired session
    // only when its cookie comes back, and an abandoned sign-in leaves its
    // Verification row — each with an IP and a user agent, kept for nothing
    // (A1-21).
    const dayAgo = new Date(startedAt.getTime() - DAY_MS);
    await Promise.all([
      systemDb.session.deleteMany({ where: { expiresAt: { lt: dayAgo } } }),
      systemDb.verification.deleteMany({ where: { expiresAt: { lt: dayAgo } } }),
    ])
      .then(([s, v]) => {
        if (s.count || v.count) console.log(`[cron] purged ${s.count} expired sessions, ${v.count} verifications`);
      })
      .catch((e) => console.error("[cron] purge failed", e));

    const inTurn = atOnce(4);
    const tried = await Promise.all(workspaces.map((w) => inTurn(async () => ({ w, at: await lastTried(w.id) }))));
    const queue = tried.sort((a, b) => a.at - b.at).map((t) => t.w);
    let synced = 0;
    let failed = 0;
    async function worker() {
      for (let w = queue.shift(); w; w = queue.shift()) {
        const db = workspaceDb(w.id);
        try {
          if (!(await anyBankConnected(db)) && !(await booksBySchedule(db))) continue;
          // The tokens are read under the lease, before each bank: a sync or
          // a disconnect that finished since moved the cursors or took one away.
          const out = await withSyncLock(db, () => syncAllProviders(db));
          if (out.busy) {
            console.log(`[cron] ${w.slug}: skipped, already syncing`);
            continue;
          }
          const r = out.value;
          const problems =
            r.failed.length +
            (r.finishError ? 1 : 0) +
            r.ran.reduce(
              (n, x) =>
                n +
                (x.result.brex?.errors.length ?? 0) +
                (x.result.ramp?.errors.length ?? 0) +
                (x.result.mercury?.errors.length ?? 0) +
                (x.result.meow?.errors.length ?? 0) +
                (x.result.wise?.errors.length ?? 0) +
                (x.result.simplefin?.errors.length ?? 0),
              0
            );
          if (problems) failed++;
          else synced++;
          console.log(
            `[cron] ${w.slug}: ${r.ran.map((x) => x.target).join("+") || "nothing"}` +
              ` · ${r.transfersPaired} paired · ${r.recategorized} categorised` +
              (problems ? ` · ${problems} problem${problems === 1 ? "" : "s"}` : "")
          );
        } catch (e) {
          failed++;
          console.error(`[cron] ${w.slug}: failed`, e);
        }
      }
    }
    await Promise.all([worker(), worker()]);
    revalidateBooks();
    console.log(
      `[cron] done in ${Math.round((Date.now() - startedAt.getTime()) / 1000)} s: ${synced} clean, ${failed} with problems`
    );
  });

  return NextResponse.json({ ok: true, at: startedAt.toISOString(), workspaces: workspaces.length }, { status: 202 });
}
