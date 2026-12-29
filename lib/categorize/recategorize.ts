import type { WorkspaceDb } from "@/lib/db";
import { UNCATEGORIZED_CODE, UNCATEGORIZED_CODES } from "@/lib/accounts";
import { buildCategorizer, loadFounders, ownerCodesOf } from "./index";
import { namesAFounder, ownerDecidedCodes } from "./decide";
import { booksLockedThrough } from "@/lib/lock";
import { lockForEdit } from "@/lib/journal";

/**
 * Gives every still-uncategorised bank-feed line another go with what the
 * workspace knows now: a rule learned since, a teammate added since, a vendor
 * the table gained since. Only fallback lines are touched — anything a person
 * or an earlier rule decided stays — so it is safe to run after every sync.
 * Manual journal entries have no transaction and are left alone, and so is
 * anything dated in a closed period (lib/lock.ts) or reversed, and a payment
 * to a founder the founder logic would file to 2600 or 5210 (a person splits
 * those), and a line a person moved back to Uncategorized themselves
 * (JournalLine.keptUncategorized): it waits there for their decision, not for
 * the vendor table to make it again.
 */
export async function recategorizeUncategorized(
  db: WorkspaceDb
): Promise<{ recategorized: number; remaining: number }> {
  const buckets = await db.account.findMany({
    where: { code: { in: [...UNCATEGORIZED_CODES] } },
    select: { id: true, code: true },
  });
  const bucketIds = buckets.map((b) => b.id);
  const outBucket = buckets.find((b) => b.code === UNCATEGORIZED_CODE)?.id;
  if (bucketIds.length === 0) return { recategorized: 0, remaining: 0 };

  const lockedThrough = await booksLockedThrough(db);
  const ownerCodes = ownerDecidedCodes(ownerCodesOf((await db.workspaceSettings.findFirst({ select: { entityType: true } }))?.entityType));
  const [categorizer, founders, founderAccounts, lines] = await Promise.all([
    buildCategorizer(db),
    loadFounders(db.workspaceId),
    db.account.findMany({ where: { code: { in: ownerCodes } }, select: { id: true } }),
    db.journalLine.findMany({
      where: {
        accountId: { in: bucketIds },
        // Not a reversed entry: moving the original alone would stop it netting
        // against its reversal (sweep S2).
        journalEntry: {
          transaction: { isNot: null },
          reversedBy: { is: null },
          reversesId: null,
          ...(lockedThrough ? { date: { gt: lockedThrough } } : {}),
        },
      },
      select: {
        id: true,
        accountId: true,
        debitCents: true,
        keptUncategorized: true,
        journalEntry: {
          select: {
            transaction: { select: { description: true, amountCents: true } },
            lines: { select: { accountId: true } },
          },
        },
      },
    }),
  ]);

  const founderIds = new Set(founderAccounts.map((a) => a.id));
  // Group the moves by target so a pass over a thousand lines is a handful of
  // updateMany statements rather than a thousand updates (M26).
  const moves = new Map<string, string[]>();
  for (const line of lines) {
    const t = line.journalEntry.transaction;
    if (!t || line.keptUncategorized) continue;
    // Direction is the one the booking used, which the bucket keeps: a card
    // refund is a credit in 6900 but still an OUT relationship with the
    // vendor (M20), and so is a bank row booked as a purchase undone — a
    // Wise or Mercury card refund, a Mercury return — though its sign says
    // money in. Reading the sign moved those into revenue. A refund carries
    // no amount, so it can't be taken for repaying a founder.
    const accountId =
      line.accountId === outBucket
        ? categorizer.outflow(t.description, undefined, line.debitCents > 0 ? Math.abs(t.amountCents) : undefined)
        : categorizer.inflow(t.description);
    if (accountId === line.accountId || bucketIds.includes(accountId)) continue;
    // Not onto the entry's own bank — a rule onto an account with no feed
    // meeting a statement imported there: DR bank / CR bank erases the row
    // (sweep S3, R-L44).
    if (line.journalEntry.lines.some((l) => l.accountId === accountId)) continue;
    // A payment to a founder left here was more than was owed when it booked,
    // or booked before they were known: what it repays depends on what was
    // owed on its day, which this pass, out of date order against today's
    // 2600, can't know. A person splits it (R-M19).
    if (line.accountId === outBucket && founderIds.has(accountId) && namesAFounder(t.description, founders)) continue;
    const ids = moves.get(accountId) ?? [];
    ids.push(line.id);
    moves.set(accountId, ids);
  }
  // The moves in one transaction that reads the close itself, so a close
  // committed while the pass worked waits for it or is seen by it; and each
  // write re-checks the entry, so a reversal or a match made meanwhile isn't
  // moved under (R-M15). The lines' rows are locked first, as every edit
  // takes them: without, a reversal still in flight had read the line in its
  // bucket and mirrored that while this moved it. A first import can match
  // thousands of lines, which Prisma's five seconds would roll back whole.
  const recategorized = await db.$tx(async (tx) => {
    await lockForEdit(tx, { lineIds: [...moves.values()].flat() });
    const lockedNow = await booksLockedThrough(tx);
    let n = 0;
    for (const [accountId, ids] of moves) {
      // Only lines still in a bucket: a person who picked a category while this
      // pass ran keeps their choice (sweep S2).
      const r = await tx.journalLine.updateMany({
        where: {
          id: { in: ids },
          accountId: { in: bucketIds },
          keptUncategorized: false,
          journalEntry: {
            reversedBy: { is: null },
            reversesId: null,
            transaction: { is: { transferPairId: null } },
            ...(lockedNow ? { date: { gt: lockedNow } } : {}),
          },
        },
        data: { accountId },
      });
      n += r.count;
    }
    return n;
  }, { timeout: 30_000 });
  return { recategorized, remaining: lines.length - recategorized };
}
