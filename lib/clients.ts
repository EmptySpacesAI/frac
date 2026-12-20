import { systemDb, workspaceDb } from "@/lib/db";
import { companyNow } from "@/lib/companyClock";
import { booksLockedThrough } from "@/lib/lock";
import { transactionsToReview } from "@/lib/overview";
import type { Role } from "@/lib/roles";
import { bankSyncState } from "@/lib/setup";
import type { SyncTarget } from "@/lib/syncWorkspace";

export type ClientCompany = {
  id: string;
  name: string;
  role: Role;
  /** Transactions waiting for a category, as that company's Overview counts them. */
  toReview: number;
  /** Banks connected, and the ones whose last sync went wrong. */
  banks: number;
  failing: SyncTarget[];
  /**
   * When the bank that is furthest behind last synced: the day every feed here
   * is good to. Null before a first sync, or with no bank.
   */
  syncedAt: Date | null;
  closedThrough: Date | null;
};

// Each company takes four queries, and the pool is ten connections shared with
// every other request (docs/database.md).
const AT_ONCE = 3;

/**
 * Every company this person belongs to and what each is waiting for, the ones
 * that need them first: the Clients page, for an accountant keeping several.
 *
 * The list is the person's own memberships, read here rather than passed in,
 * and each company's figures come through its own workspaceDb, so row-level
 * security answers for one company at a time and no query spans two.
 */
export async function clientCompanies(userId: string): Promise<ClientCompany[]> {
  const memberships = await systemDb.membership.findMany({
    where: { userId },
    select: { role: true, workspace: { select: { id: true, name: true } } },
  });
  const companies: ClientCompany[] = [];
  for (let i = 0; i < memberships.length; i += AT_ONCE) {
    companies.push(...(await Promise.all(memberships.slice(i, i + AT_ONCE).map((m) => company(m.workspace, m.role as Role)))));
  }
  const waiting = (c: ClientCompany) => c.toReview > 0 || c.failing.length > 0;
  return companies.sort((a, b) => Number(waiting(b)) - Number(waiting(a)) || a.name.localeCompare(b.name, "en"));
}

async function company({ id, name }: { id: string; name: string }, role: Role): Promise<ClientCompany> {
  const db = workspaceDb(id);
  const [toReview, { banks }, closedThrough] = await Promise.all([
    companyNow(db).then((now) => transactionsToReview(db, now)),
    bankSyncState(db),
    booksLockedThrough(db, { view: true }),
  ]);
  const synced = banks.map((b) => b.lastSyncAt);
  return {
    id,
    name,
    role,
    toReview,
    banks: banks.length,
    failing: banks.filter((b) => b.lastError).map((b) => b.target),
    syncedAt: synced.every((d) => d !== null) ? (synced.sort((a, b) => a!.getTime() - b!.getTime())[0] ?? null) : null,
    closedThrough,
  };
}
