// What every verify suite shares and none should copy: the pass/fail tally,
// and the question "is there a local database to run the second half against".
// Nothing here imports the database client, so a pure half can use it.
import type { TenantDb } from "@/lib/db";

/** A suite's tally: `check` prints one line a check and counts it. */
export function checker() {
  const counts = { pass: 0, fail: 0 };
  const check = (name: string, ok: boolean, detail: unknown = "") => {
    if (ok) counts.pass++;
    else counts.fail++;
    console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  };
  /** Refused, with words that match. */
  const refused = (name: string, r: { ok: boolean; error?: string }, match: RegExp) => check(name, !r.ok && match.test(r.error ?? ""), r);
  return { counts, check, refused };
}

/**
 * The entries whose debits and credits differ. "The ledger balances" has to be
 * asked of each entry: over all lines at once, two entries out by opposite
 * amounts add up to a ledger that looks right.
 */
export async function unbalancedEntries(db: Pick<TenantDb, "journalLine">): Promise<string[]> {
  const sums = await db.journalLine.groupBy({ by: ["journalEntryId"], _sum: { debitCents: true, creditCents: true } });
  return sums.filter((e) => e._sum.debitCents !== e._sum.creditCents).map((e) => e.journalEntryId);
}

/** Every journal entry balances on its own. */
export async function ledgerBalances(db: Pick<TenantDb, "journalLine">): Promise<boolean> {
  return (await unbalancedEntries(db)).length === 0;
}

/** A connection string whose host is this machine. A tunnel is too: scripts/localOnly.ts asks the server what it is. */
export const isLocalUrl = (url: string | undefined) => /@(localhost|127\.0\.0\.1)[:/]/.test(url ?? "");

/**
 * Whether a suite's database half can run: APP_DATABASE_URL names this
 * machine. Without one the half is skipped, which is right on a laptop with no
 * database and wrong where the database half is the point: with REQUIRE_DB=1
 * (scripts/ciDbCheck.sh sets it) a half that would be skipped stops the run
 * instead, so a changed host can't leave the database checks green and unrun.
 */
export function local(): boolean {
  if (isLocalUrl(process.env.APP_DATABASE_URL)) return true;
  if (process.env.REQUIRE_DB === "1") {
    console.error("REQUIRE_DB=1, and APP_DATABASE_URL isn't a local database: the database half would have been skipped.");
    process.exit(1);
  }
  return false;
}
