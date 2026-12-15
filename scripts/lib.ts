import { systemDb, workspaceDb, type WorkspaceDb } from "../lib/db";

// The ledger scripts act on one workspace, named by slug as the first argument:
//   pnpm exec tsx scripts/rebuild.ts rebase
export async function workspaceFromArgs(): Promise<WorkspaceDb> {
  const slug = process.argv[2];
  if (!slug) {
    console.error(`usage: tsx ${process.argv[1]} <workspace-slug>   (pnpm workspace list)`);
    process.exit(2);
  }
  const w = await systemDb.workspace.findUnique({ where: { slug } });
  if (!w) {
    console.error(`No workspace with slug "${slug}".`);
    process.exit(2);
  }
  return workspaceDb(w.id);
}
