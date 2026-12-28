import { PrismaClient } from "@prisma/client";
import { systemDb } from "@/lib/db";
import { isLocalUrl } from "./kit";

type Kind = { aurora: boolean; disposable: boolean };
type Asks = { $queryRaw: (query: TemplateStringsArray) => Promise<Kind[]> };

/** What the server behind one connection says it is. */
async function kindOf(client: Asks): Promise<Kind | undefined> {
  const [row] = await client.$queryRaw`
    SELECT to_regproc('aurora_version') IS NOT NULL AS aurora,
           coalesce(current_setting('frac.disposable', true), '') = 'on' AS disposable
  `;
  return row;
}

/**
 * Stops a verify script that creates and deletes workspaces from running
 * anywhere but a local database (S79). The URL must name localhost — and,
 * because an SSH tunnel to production does too, the database must say it is
 * disposable (`frac.disposable`, set by docs/development.md → "Local dev" and by
 * ciDbCheck.sh), which no production database does, and not be Aurora.
 * Exits 2 otherwise.
 *
 * `names` lists the env vars the script connects with; the app's URL always
 * is one. Each is asked over a connection of its own: two URLs can name two
 * servers, and one saying it is disposable says nothing about the other.
 * A script that opens DATABASE_URL itself (the owner role, for DDL) must name it.
 */
export async function assertLocalDatabase(
  script: string,
  names: Array<"APP_DATABASE_URL" | "DATABASE_URL"> = ["APP_DATABASE_URL"]
): Promise<void> {
  const refuse = (why: string): never => {
    console.error(`${script} creates and deletes workspaces; it only runs against a local database. ${why}`);
    process.exit(2);
  };
  const all = [...new Set<"APP_DATABASE_URL" | "DATABASE_URL">(["APP_DATABASE_URL", ...names])];
  for (const name of all) if (!isLocalUrl(process.env[name])) refuse(`${name} isn't localhost.`);

  const judge = (name: string, row: Kind | undefined) => {
    if (row?.aurora !== false) refuse(`${name}: this localhost is a tunnel to Aurora.`);
    else if (!row.disposable) {
      refuse(
        `${name}: this database isn't marked disposable, and a tunnel to a production Postgres is localhost too. If it is yours ` +
          "to wipe: ALTER DATABASE <name> SET frac.disposable = 'on' (docs/development.md → \"Local dev\"), then reconnect."
      );
    }
  };
  // Not answering is not an answer: a tunnel to a cluster still waking up
  // times out here, and the script's cleanup must not run against it later.
  const unanswered = (name: string, e: unknown): never =>
    refuse(`${name}: couldn't ask the server what it is: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);

  // The client the suites write through, whatever it resolved its URL from.
  try {
    judge("APP_DATABASE_URL", await kindOf(systemDb));
  } catch (e) {
    unanswered("APP_DATABASE_URL", e);
  }
  for (const name of all) {
    const asked = new PrismaClient({ datasourceUrl: process.env[name] });
    try {
      judge(name, await kindOf(asked));
    } catch (e) {
      unanswered(name, e);
    } finally {
      await asked.$disconnect().catch(() => {});
    }
  }
}
