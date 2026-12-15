import type { WorkspaceDb } from "@/lib/db";
import { displayCents } from "@/lib/feedSigns";
import { resolvePeriod } from "@/lib/period";
import { companyNow } from "@/lib/companyClock";
import { VISIBLE_TRANSACTIONS } from "@/lib/transactions";

// The ⌘K palette's content search (components/CommandPalette.tsx, through
// app/api/search). Pages are matched in the browser; this finds what lives in
// the books themselves.

/** Rows per group. A palette answers "where is it"; each group's page has the rest. */
const RESULTS_PER_GROUP = 5;

/**
 * Text typed into a search, for Prisma's contains / startsWith: Prisma passes
 * it to LIKE as it is, so a "%" or "_" in it was a wildcard — "100%" matched
 * every row with "100" in it (R-L78, checked against Prisma 5.22's SQL).
 * Backslash is Postgres's default LIKE escape.
 */
export function likeText(q: string): string {
  return q.replace(/[\\%_]/g, "\\$&");
}

export type AccountHit = { id: string; code: string; name: string; type: string };
export type TransactionHit = { id: string; description: string; date: Date; cents: number };

export async function searchBooks(
  db: WorkspaceDb,
  rawQuery: string
): Promise<{ accounts: AccountHit[]; transactions: TransactionHit[] }> {
  const q = rawQuery.trim().slice(0, 100);
  if (!q) return { accounts: [], transactions: [] };
  const like = likeText(q);
  const [accounts, transactions] = await Promise.all([
    // A code is typed from its start ("50" → 5000…5099); a name anywhere.
    db.account.findMany({
      where: {
        isArchived: false,
        OR: [{ code: { startsWith: like } }, { name: { contains: like, mode: "insensitive" } }],
      },
      select: { id: true, code: true, name: true, type: true },
      orderBy: { code: "asc" },
      take: RESULTS_PER_GROUP,
    }),
    // Description or memo, as the search box on /transactions matches them —
    // not its amounts — newest first, so a result lands on a page that lists
    // it (R-L75). Transactions opens on "all" — up to today — so a
    // future-dated row found here would land on a page that doesn't list it:
    // through the company's today, as the list's "All time" (R-M17). Only
    // this read waits for the company's clock.
    companyNow(db).then((now) =>
      db.transaction.findMany({
        where: {
          AND: [
            VISIBLE_TRANSACTIONS,
            { date: { lte: resolvePeriod(undefined, undefined, undefined, "all", now).to } },
            {
              OR: [
                { description: { contains: like, mode: "insensitive" } },
                { journalEntry: { memo: { contains: like, mode: "insensitive" } } },
              ],
            },
          ],
        },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        select: { id: true, description: true, date: true, amountCents: true, source: true },
        take: RESULTS_PER_GROUP,
      })
    ),
  ]);
  // Plain objects: the extended client's rows carry symbol properties, which
  // a server action can't hand to the browser.
  return {
    accounts: accounts.map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type })),
    transactions: transactions.map((t) => ({
      id: t.id,
      description: t.description,
      date: t.date,
      cents: displayCents(t.source, t.amountCents),
    })),
  };
}
