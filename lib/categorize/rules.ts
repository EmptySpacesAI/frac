import { randomUUID } from "node:crypto";
import type { TenantDb } from "@/lib/db";
import { MERCURY_CHECKING_CODE, RAMP_CARD_CODE, UNCATEGORIZED_CODE, UNCATEGORIZED_CODES, isFeedBank } from "@/lib/accounts";
import { mercuryIsLive } from "@/lib/settings";
import { simplefinFeeds } from "@/lib/simplefinLinks";
import { namesAFounder, ownerDecidedCodes, type Direction, type Knowledge } from "./decide";
import { ownerCodesOf } from "./index";
import { isGenericKey, merchantKey, ruleKeysOf } from "./normalize";
import { directionOf } from "@/lib/feedSigns";
import { lockFreeLines } from "@/lib/journal";
import { fail, type Result } from "@/lib/result";

export { isGenericKey };

/**
 * Whether an account is a bank some feed books into: one of the feeds' own
 * (isFeedBank), or any bank account a SimpleFIN link points at — which can be
 * any cash account on the chart, so its code says nothing. A rule onto either
 * books the other half of every transfer there a second time.
 */
async function isFedBank(tx: TenantDb, account: { id: string; code: string; type: string; name?: string | null }): Promise<boolean> {
  if (isFeedBank(account, account.code === MERCURY_CHECKING_CODE ? await mercuryIsLive(tx) : true)) return true;
  return account.type === "ASSET" && (await simplefinFeeds(tx, account.id));
}

export type LearnResult = {
  learned: boolean;
  /** Why nothing was learned, in words for the toast. */
  reason?: string;
  siblingsFixed: number;
  /**
   * What learning changed, so a wrong click can be undone (S57): the lines it
   * swept and the bucket each came from, and the rule as it was before —
   * null when there was none.
   */
  undo?: { swept: Array<{ id: string; from: string }>; rule: { matchKey: string; direction: Direction; before: string | null } };
};

/**
 * What re-categorising one bank-feed line teaches: "money <direction>
 * <this counterparty> goes to <account>". Saved as the workspace's rule for
 * that counterparty (replacing an earlier one), then applied to every other
 * transaction from the same counterparty that is still sitting in an
 * Uncategorized bucket — those were never decided, so there is nothing to
 * override. Lines someone already categorised by hand are left alone.
 *
 * Nothing is learned from: a manual entry (no counterparty); a description
 * that is only a reference number or bank boilerplate; a target that is a
 * bank (a rule onto a bank would book every future transfer from that
 * counterparty as a second transfer — deep review H4 — the way to record one
 * is "Match transfer"). Direction is the one the booking used: from the
 * account the line sat on when that was an expense or income one — a bank's
 * refund (Wise's, Mercury's) is money in booked as a purchase undone, and
 * learning IN from it filed the merchant's later refunds against the wrong
 * rule (R-L42) — else from the transaction, so a card refund teaches the OUT
 * rule its purchases use (M20). Siblings in a closed period are not touched. Nor
 * from a payment to or from a founder onto 2600 or 5210: which of the two it
 * is depends on what the company owes them that day, which the categoriser
 * works out each time (R-H7) — a rule would book every later one the same way.
 *
 * Runs inside the caller's transaction, so the line move it follows and the
 * rule commit together (M14). `founders` is read before that transaction
 * opens (lib/categorize → loadFounders): it comes from the global tables, on
 * a second pooled connection the transaction must not wait for while it
 * holds its own.
 */
export async function learnFromRecategorization(
  tx: TenantDb,
  line: { id: string; accountId: string },
  transaction: { source: string; description: string; amountCents: number } | null,
  lockedThrough: Date | null,
  founders: Pick<Knowledge, "people" | "workspaceName">,
  /** The type of the account the line was moved off. */
  fromType?: string
): Promise<LearnResult> {
  if (!transaction || transaction.source === "MANUAL") return { learned: false, siblingsFixed: 0 };
  const key = merchantKey(transaction.description);
  if (!key || isGenericKey(key)) {
    return {
      learned: false,
      siblingsFixed: 0,
      reason: "Moved — but not learned: the description is too generic to make a rule from.",
    };
  }
  const target = await tx.account.findUnique({
    where: { id: line.accountId },
    select: { id: true, type: true, name: true, code: true, isCash: true },
  });
  const direction: Direction =
    fromType === "EXPENSE" ? "OUT" : fromType === "INCOME" ? "IN" : directionOf(transaction.source, transaction.amountCents);
  if (target && UNCATEGORIZED_CODES.has(target.code)) {
    // Back to "nobody has decided": that is an undo, so the rule for this
    // counterparty is forgotten rather than a rule to Uncategorized learned.
    // Under the key it was taught by, which for an older rule is the earlier one.
    const forgotten = await tx.categoryRule.deleteMany({ where: { matchKey: { in: ruleKeysOf(transaction.description) }, direction } });
    return {
      learned: false,
      siblingsFixed: 0,
      reason: forgotten.count ? "Moved back — and the rule for this counterparty was forgotten." : undefined,
    };
  }
  // A rule onto a bank with a feed would book every future transfer from that
  // counterparty a second time — the bank's own feed books its side (deep
  // review H4). Any other account is fair, but for a founder's 2600 or 5210
  // (below): 3200 for an investor's next SAFE wire, 2000 for a card paid from
  // Wise (S6), 1200 for a sweep into treasury, an SVB account with no feed (S12).
  if (!target || (await isFedBank(tx, target))) {
    return {
      learned: false,
      siblingsFixed: 0,
      reason: `Moved — but not learned: a rule never points at a connected bank. For money between your own banks, use Match transfer.`,
    };
  }

  if (
    ownerDecidedCodes(ownerCodesOf((await tx.workspaceSettings.findFirst({ select: { entityType: true } }))?.entityType)).includes(target.code) &&
    namesAFounder(transaction.description, founders)
  ) {
    return {
      learned: false,
      siblingsFixed: 0,
      reason: "Moved — not learned: whether a founder's payment repays what's owed or is pay depends on the balance that day, so each is decided on its own.",
    };
  }

  // Row-level security scopes the lookup, so no workspaceId is needed — which
  // matters inside a $tx, whose client has none.
  const existing = await tx.categoryRule.findFirst({ where: { matchKey: key, direction }, select: { id: true, accountId: true } });
  await saveRule(tx, key, direction, line.accountId);
  const swept = await applyRuleToUncategorized(tx, key, direction, line.accountId, line.id, lockedThrough);
  return {
    learned: true,
    siblingsFixed: swept.length,
    undo: { swept, rule: { matchKey: key, direction, before: existing?.accountId ?? null } },
  };
}

/**
 * Writes the rule for a key, replacing the one there. One statement, so two
 * people teaching the same counterparty at once both succeed — last pick
 * wins — rather than the second getting a unique-key error (A4-22). The
 * workspace comes from the transaction's scope, like every tenant insert.
 */
async function saveRule(tx: TenantDb, matchKey: string, direction: Direction, accountId: string): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "CategoryRule" ("id", "workspaceId", "matchKey", "direction", "accountId", "updatedAt")
    VALUES (${randomUUID()}, current_workspace_id(), ${matchKey}, ${direction}, ${accountId}, now())
    ON CONFLICT ("workspaceId", "matchKey", "direction")
    DO UPDATE SET "accountId" = EXCLUDED."accountId", "updatedAt" = now()`;
}

/**
 * Teaches a rule without a transaction to learn it from — "always book AWS to
 * 5100" before the first charge (S73). The same key and limits a learned rule
 * has (lib/categorize/normalize.ts → merchantKey; no bank target, nothing
 * generic), and it sweeps the counterparty's lines still in Uncategorized,
 * outside the closed period, just as learning does.
 */
export async function teachRule(
  tx: TenantDb,
  input: { counterparty: string; direction: Direction; accountId: string },
  lockedThrough: Date | null
): Promise<{ ok: true; matchKey: string; moved: number } | { ok: false; error: string }> {
  const key = merchantKey(input.counterparty);
  if (!key || isGenericKey(key)) {
    return { ok: false, error: "That's too generic to make a rule from — use the counterparty's name as the bank writes it." };
  }
  const target = await tx.account.findUnique({ where: { id: input.accountId }, select: { id: true, type: true, code: true, name: true, isArchived: true } });
  if (!target || target.isArchived) return { ok: false, error: "Account not found." };
  if (UNCATEGORIZED_CODES.has(target.code)) return { ok: false, error: "A rule onto Uncategorized decides nothing." };
  if (await isFedBank(tx, target)) {
    return { ok: false, error: "A rule never points at a connected bank — money between your own banks is a transfer." };
  }
  if (target.code === RAMP_CARD_CODE && (await tx.workspaceSettings.findFirst({ select: { rampClientSecret: true } }))?.rampClientSecret) {
    return { ok: false, error: "Ramp is connected and books its own card payments — a bank's payment to Ramp is Match transfer, not a rule." };
  }
  await saveRule(tx, key, input.direction, input.accountId);
  const moved = await applyRuleToUncategorized(tx, key, input.direction, input.accountId, "", lockedThrough);
  return { ok: true, matchKey: key, moved: moved.length };
}

/**
 * Forgets one rule. Lines it already moved stay where they are — the rule
 * decided them, and undoing it is not the same as unlearning it. The next
 * transaction from that counterparty falls through to the vendor table, or to
 * Uncategorized, and teaches a fresh rule when someone picks its category.
 */
export async function forgetRule(db: TenantDb, id: string): Promise<Result> {
  try {
    const r = await db.categoryRule.deleteMany({ where: { id } });
    return r.count === 0 ? { ok: false, error: "Rule not found" } : { ok: true };
  } catch (e) {
    return fail(e);
  }
}

async function applyRuleToUncategorized(
  db: TenantDb,
  key: string,
  direction: Direction,
  accountId: string,
  exceptLineId: string,
  lockedThrough: Date | null
): Promise<Array<{ id: string; from: string }>> {
  // Direction is the one the booking used, which the bucket keeps: 6900 is
  // money out and 4990 money in. A bank's card refund is positive but booked
  // to 6900 as a purchase undone, and read by its sign an IN rule moved it
  // into income (as lib/categorize/recategorize.ts reads it). So only the one
  // bucket is read, which is also half the backlog this holds the edit's
  // transaction open for.
  const buckets = await db.account.findMany({
    where: { code: { in: [...UNCATEGORIZED_CODES] } },
    select: { id: true, code: true },
  });
  const bucketIds = buckets.filter((b) => (b.code === UNCATEGORIZED_CODE ? "OUT" : "IN") === direction).map((b) => b.id);
  if (bucketIds.length === 0) return [];
  const candidates = await db.journalLine.findMany({
    where: {
      id: { not: exceptLineId },
      accountId: { in: bucketIds },
      // Not a reversed entry: its reversal mirrors the Uncategorized line, and
      // moving only the original would leave the pair no longer netting to
      // zero — the rule recategorizeLine enforces for a person (sweep S2).
      journalEntry: {
        transaction: { isNot: null },
        reversedBy: { is: null },
        reversesId: null,
        // Not a row whose own bank the rule points at: DR bank / CR bank
        // erases it (sweep S3) — a rule onto an account with no feed, a
        // statement imported onto that same account (R-L44).
        lines: { none: { accountId } },
        ...(lockedThrough ? { date: { gt: lockedThrough } } : {}),
      },
    },
    select: {
      id: true,
      accountId: true,
      journalEntry: {
        select: { transaction: { select: { description: true } } },
      },
    },
  });
  const wanted = candidates.filter((c) => {
    const t = c.journalEntry.transaction;
    return t !== null && merchantKey(t.description) === key;
  });
  if (wanted.length === 0) return [];
  // Each line's rows locked before it moves, so a reversal or a match in
  // flight commits first and the write below sees it — the updateMany's own
  // check alone read the entry as it was, and a reversal could mirror the
  // bucket the line had just left. One an edit holds is left to that edit.
  const free = await lockFreeLines(db, wanted.map((c) => c.id));
  const matched = wanted.filter((c) => free.has(c.id));
  // Only lines still in a bucket: one a person moved since the read keeps
  // their choice. Moved bucket by bucket, so the undo knows where each was.
  const moved: Array<{ id: string; from: string }> = [];
  for (const from of bucketIds) {
    const ids = matched.filter((c) => c.accountId === from).map((c) => c.id);
    if (ids.length === 0) continue;
    // The entry's state again in the write: a reversal or a match committed
    // since the read must not be moved under (R-M15).
    await db.journalLine.updateMany({
      where: {
        id: { in: ids },
        accountId: from,
        journalEntry: {
          reversedBy: { is: null },
          reversesId: null,
          transaction: { is: { transferPairId: null } },
          ...(lockedThrough ? { date: { gt: lockedThrough } } : {}),
        },
      },
      data: { accountId },
    });
    const now = await db.journalLine.findMany({ where: { id: { in: ids }, accountId }, select: { id: true } });
    moved.push(...now.map((l) => ({ id: l.id, from })));
  }
  return moved;
}
