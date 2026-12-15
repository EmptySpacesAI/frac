import { systemDb } from "@/lib/db";

/**
 * Stops a verify script that creates and deletes workspaces from running
 * anywhere but a local database (S79). The URL must name localhost — and,
 * because an SSH tunnel to production does too, the database must say it is
 * disposable (`frac.disposable`, set by docs/development.md → "Local dev" and by
 * ciDbCheck.sh), which no production database does, and not be Aurora.
 * Exits 2 otherwise.
 *
 * `names` lists the env vars to check; the app's URL always is.
 */
export async function assertLocalDatabase(
  script: string,
  names: Array<"APP_DATABASE_URL" | "DATABASE_URL"> = ["APP_DATABASE_URL"]
): Promise<void> {
  const local = (u: string | undefined) => /@(localhost|127\.0\.0\.1)[:/]/.test(u ?? "");
  const refuse = (why: string): never => {
    console.error(`${script} creates and deletes workspaces; it only runs against a local database. ${why}`);
    process.exit(2);
  };
  for (const name of names) if (!local(process.env[name])) refuse(`${name} isn't localhost.`);
  // Not answering is not an answer: a tunnel to a cluster still waking up
  // times out here, and the script's cleanup must not run against it later.
  let row: { aurora: boolean; disposable: boolean } | undefined;
  try {
    [row] = await systemDb.$queryRaw<Array<{ aurora: boolean; disposable: boolean }>>`
      SELECT to_regproc('aurora_version') IS NOT NULL AS aurora,
             coalesce(current_setting('frac.disposable', true), '') = 'on' AS disposable
    `;
  } catch (e) {
    return refuse(`Couldn't ask the server what it is: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
  }
  if (row?.aurora !== false) refuse("This localhost is a tunnel to Aurora.");
  if (!row.disposable) {
    refuse(
      "This database isn't marked disposable, and a tunnel to a production Postgres is localhost too. If it is yours " +
        "to wipe: ALTER DATABASE <name> SET frac.disposable = 'on' (docs/development.md → \"Local dev\"), then reconnect."
    );
  }
}
