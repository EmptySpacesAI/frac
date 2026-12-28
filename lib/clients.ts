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
  /**
   * Its figures couldn't be read just now (its database queries failed): the
   * row says so, the figures above are empty, and the other companies still show.
   */
  unavailable: boolean;
};

// Each company's reads share one connection (a read-only transaction), and the
// pool is ten connections shared with every other request (docs/database.md):
// two companies at a time is two of them, however many the accountant keeps.
const AT_ONCE = 2;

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
  return companies.sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)) || a.name.localeCompare(b.name, "en"));
}

/** Whether a company is waiting on its bookkeeper: something to review, or a bank feed that failed. */
export const needsAttention = (c: ClientCompany) => c.toReview > 0 || c.failing.length > 0;

async function company({ id, name }: { id: string; name: string }, role: Role): Promise<ClientCompany> {
  try {
    // One after another on the transaction's connection: at once, on the
    // company's own client, they were three connections each.
    const { toReview, banks, closedThrough } = await workspaceDb(id).$tx(async (tx) => {
      const toReview = await transactionsToReview(tx, await companyNow(tx));
      const { banks } = await bankSyncState(tx);
      return { toReview, banks, closedThrough: await booksLockedThrough(tx, { view: true }) };
    });
    const synced = banks.flatMap((b) => (b.lastSyncAt ? [b.lastSyncAt] : []));
    return {
      id,
      name,
      role,
      toReview,
      banks: banks.length,
      failing: banks.filter((b) => b.lastError).map((b) => b.target),
      // Every bank must have synced once for there to be a day they are all good to.
      syncedAt: synced.length === banks.length ? (synced.sort((a, b) => a.getTime() - b.getTime())[0] ?? null) : null,
      closedThrough,
      unavailable: false,
    };
  } catch (e) {
    // One company's trouble is that row's, not the page's.
    console.error(`[clients] ${id}:`, e);
    return { id, name, role, toReview: 0, banks: 0, failing: [], syncedAt: null, closedThrough: null, unavailable: true };
  }
}
