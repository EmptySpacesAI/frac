// Runs the post-sync pass over a workspace: pair the obvious transfers, then
// re-run the categoriser over every still-uncategorised line. The same thing
// every sync does at its end; here for support and for trying a vendor-table
// change against real data.
//   pnpm tsx scripts/recategorize.ts <slug> [--yes]   (--yes: anywhere but a local database)
import { finishSync, withSyncLock } from "../lib/syncWorkspace";
import { workspaceFromArgs } from "./lib";

(async () => {
  const db = await workspaceFromArgs();
  const locked = await withSyncLock(db, () => finishSync(db));
  if (locked.busy) {
    console.error("A sync of this workspace is running — try again when it's done.");
    process.exit(1);
  }
  const r = locked.value;
  console.log(`transfers paired: ${r.transfersPaired}, recategorized: ${r.recategorized}`);
  process.exit(0);
})();
