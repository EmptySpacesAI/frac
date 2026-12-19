import { systemDb, workspaceDb } from "../lib/db";
import { ensureDefaultAccounts } from "../lib/workspaces";
import { ensureDemoCompany } from "../lib/demoCompany";

// Runs on every deploy, after the migrations (factor-migrate). Tops up each
// workspace's chart with the reserved accounts and any default added since it
// last got one (lib/workspaces.ts → ensureDefaultAccounts), and never changes
// an existing account. It creates no workspaces (that is `pnpm workspace
// create`) but the demo company, and that only with DEMO_COMPANY=1. One summary line: slugs are company names, and this log is copied
// into CI (A7-16).
async function main() {
  const workspaces = await systemDb.workspace.findMany({ select: { id: true } });
  for (const w of workspaces) await ensureDefaultAccounts(workspaceDb(w.id));
  // The hosted app's demo company (/demo), only where it is asked for: a
  // self-hosted copy has no use for a made-up café in its database.
  // A demo that won't build must not stop a deploy: the one there stays.
  if (process.env.DEMO_COMPANY === "1") {
    console.log(await ensureDemoCompany().then((did) => `Seed: demo company ${did}.`, (e) => `Seed: the demo company was not rebuilt. ${e instanceof Error ? e.message : e}`));
  }
  console.log(
    workspaces.length === 0
      ? "Seed: no workspaces yet. Create one with `pnpm workspace create`."
      : `Seed: ${workspaces.length} workspace${workspaces.length === 1 ? "" : "s"} checked.`
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await systemDb.$disconnect();
  });
