// Replays a workspace's bank feeds through the current booking rules.
// Operator tool, not a button — docs/banks.md → "Transfers between two of our own banks".
//   pnpm tsx scripts/rebuild.ts <slug> [--yes]   (--yes: anywhere but a local database)
import { rebuildJournalEntries } from "../lib/rebuild";
import { finishSync, withSyncLock } from "../lib/syncWorkspace";
import { workspaceFromArgs } from "./lib";

(async () => {
  const db = await workspaceFromArgs();
  // Under the workspace's sync lease, so the 00:00/12:00 sync can't interleave
  // with the replay (A4-24). Then the post-sync pass, as after a sync: the
  // replay unmatched every feed-to-feed transfer, and the books would count
  // them as spend and income until the next sync re-paired them (R-L52).
  const locked = await withSyncLock(db, async () => {
    const rebuilt = await rebuildJournalEntries(db);
    return { ...rebuilt, finished: await finishSync(db) };
  });
  if (locked.busy) {
    console.error("A sync of this workspace is running — try again when it's done.");
    process.exit(1);
  }
  const r = locked.value;
  console.log(
    `rebuilt: ${r.rebuilt}, left alone in the closed period: ${r.skippedLocked}, reversed and left alone: ${r.skippedReversed}, errors: ${r.errors.length}` +
      `; then ${r.finished.transfersPaired} transfers re-paired, ${r.finished.recategorized} categorised`
  );
  for (const e of r.errors) console.log(`  ${e}`);
  process.exit(r.errors.length ? 1 : 0);
})();
