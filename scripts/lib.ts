import { onAmplify } from "../lib/amplify";
import { systemDb, workspaceDb, type WorkspaceDb } from "../lib/db";
import { isLocalUrl } from "./kit";

/** Which database lib/db.ts connects to, without credentials: "host:port/database". */
function databaseTarget(): string {
  if (onAmplify()) return `${process.env.AMPLIFY_DATABASE_HOST}:${process.env.AMPLIFY_DATABASE_PORT}/${process.env.AMPLIFY_DATABASE_NAME}`;
  try {
    const u = new URL(process.env.APP_DATABASE_URL ?? "");
    return `${u.host}${u.pathname}`;
  } catch {
    return "an APP_DATABASE_URL that isn't a URL";
  }
}

// The ledger scripts act on one workspace, named by slug as the first argument:
//   pnpm exec tsx scripts/rebuild.ts rebase
// They rewrite its books, with no dry run. So each says which database it is
// about to change, and anywhere but this machine it wants --yes as well: the
// same command line does very different things under a tunnel's .env.
export async function workspaceFromArgs(): Promise<WorkspaceDb> {
  const slug = process.argv[2];
  if (!slug || slug.startsWith("--")) {
    console.error(`usage: tsx ${process.argv[1]} <workspace-slug> [--yes]   (pnpm workspace list)`);
    process.exit(2);
  }
  const target = databaseTarget();
  // On Amplify the URL isn't used, and a laptop's .env still names a local one.
  if ((onAmplify() || !isLocalUrl(process.env.APP_DATABASE_URL)) && !process.argv.slice(3).includes("--yes")) {
    console.error(`This changes the books of "${slug}" on ${target}, which isn't a local database. If that is the one you mean, run it again with --yes.`);
    process.exit(2);
  }
  const w = await systemDb.workspace.findUnique({ where: { slug } });
  if (!w) {
    console.error(`No workspace with slug "${slug}" on ${target}.`);
    process.exit(2);
  }
  console.log(`${slug} on ${target}`);
  return workspaceDb(w.id);
}
