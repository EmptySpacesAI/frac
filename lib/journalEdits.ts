import { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { lockError, booksLockedThrough, isLocked, lockedMessage } from "@/lib/lock";
import { companyToday } from "@/lib/companyClock";
import { keptByRegister } from "@/lib/ownEntries";
import { bankOfAccount, categorySide, isFeedBank, MERCURY_CHECKING_CODE, pickBankLine, RAMP_CARD_CODE, UNCATEGORIZED_CODES } from "@/lib/accounts";
import { mercuryIsLive } from "@/lib/settings";
import { learnFromRecategorization, type LearnResult } from "@/lib/categorize/rules";
import { loadFounders } from "@/lib/categorize";
import type { Knowledge } from "@/lib/categorize/decide";
import { simplefinFeeds } from "@/lib/simplefinLinks";
import { lockForEdit, validateJournalLines } from "@/lib/journal";
import { correctionsOf, nextReclassN, reclassifiedLineId, reclassRef } from "@/lib/reclassify";
import { formatUSD } from "@/lib/money";
import { Refused, fail, type Result } from "@/lib/result";
import { bankLineIds } from "@/lib/transactions";

// Edits to a booked entry that a person makes from the Transactions and
// Journal pages: re-categorise a line, reverse an entry, delete one, fix its
// memo. Each is one transaction, checks the books lock inside it, and refuses
// the states that would corrupt the ledger — deep review H5 (pending charges),
// H6 (reversed entries), H7 (matched transfers).

const PENDING =
  "That's a pending card charge. It will be replaced when it settles — categorise it if you like, but wait to do anything else.";

/**
 * Rewrites an entry's memo. Refused in the closed period — the filed books
 * keep their words as well as their numbers — and on a pending card charge,
 * whose entry is replaced when it settles and would take the memo with it.
 * The pages hide the button in both states; this is the rule itself.
 */
export async function editEntryMemo(db: WorkspaceDb, entryId: string, memo: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      await lockForEdit(tx, { entryIds: [entryId] });
      const entry = await tx.journalEntry.findUnique({
        where: { id: entryId },
        select: { date: true, transaction: { select: { isPending: true } } },
      });
      if (!entry) throw new Refused("Entry not found — it may have been deleted.");
      if (entry.transaction?.isPending) throw new Refused(PENDING);
      const locked = await lockError(tx, entry.date);
      if (locked) throw new Refused(locked);
      await tx.journalEntry.update({ where: { id: entryId }, data: { memo } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Repoints one line of a bank-feed entry to another account. The line's
 * cents are preserved — only which account they land on changes — so the
 * entry stays balanced. Any account is allowed except the entry's own bank
 * line (that is the fact the feed reported; a transfer is recorded with
 * "Match transfer"). Refused for a matched transfer's entry (both of its
 * lines are banks; unmatch first) and for an entry with a reversal standing
 * against it (the reversal would stop netting to zero) — the same states
 * delete and split refuse. Teaches a rule where it can —
 * lib/categorize/rules.ts says when it can't — in the same transaction as
 * the move.
 */
export async function recategorizeLine(
  db: WorkspaceDb,
  lineId: string,
  accountId: string,
  opts: { learn?: boolean } = {}
): Promise<(LearnResult & { ok: true; from?: string }) | { ok: false; error: string }> {
  try {
    // Read before the transaction opens: the founders come from the global
    // tables on a pooled connection of their own (loadFounders).
    const founders = opts.learn === false ? NO_FOUNDERS : await loadFounders(db.workspaceId);
    return await db.$tx((tx) => recategorizeLineIn(tx, founders, lineId, accountId, opts), SWEEP_TX);
  } catch (e) {
    return fail(e);
  }
}

type Founders = Pick<Knowledge, "people" | "workspaceName">;
const NO_FOUNDERS: Founders = { people: [] };

// A pick that teaches a rule also sweeps the counterparty's uncategorised
// backlog inside the same transaction (lib/categorize/rules.ts). After a big
// first import that is thousands of rows, and Prisma's five seconds rolled the
// pick back.
const SWEEP_TX = { timeout: 30_000 };

/**
 * recategorizeLine inside the caller's transaction; throws Refused for what
 * it refuses. `undoing`: the move puts a pick back, so a line going back to
 * Uncategorized is undecided again, not held there by a person.
 */
async function recategorizeLineIn(
  tx: TenantDb,
  founders: Founders,
  lineId: string,
  accountId: string,
  opts: { learn?: boolean; undoing?: boolean }
): Promise<LearnResult & { ok: true; from?: string }> {
  await lockForEdit(tx, { lineIds: [lineId] });
  const [line, target] = await Promise.all([
    tx.journalLine.findUnique({
      where: { id: lineId },
      select: {
        id: true,
        accountId: true,
        journalEntry: {
          select: {
            date: true,
            reversedBy: { select: { id: true } },
            reversesId: true,
            transaction: { select: { source: true, description: true, amountCents: true, transferPairId: true } },
            lines: {
              select: {
                id: true,
                accountId: true,
                debitCents: true,
                creditCents: true,
                account: { select: { code: true, type: true, isCash: true } },
              },
            },
          },
        },
      },
    }),
    tx.account.findUnique({ where: { id: accountId }, select: { isArchived: true, code: true, name: true, type: true, currency: true } }),
  ]);
  if (!line) throw new Refused("Line not found.");
  if (!target) throw new Refused("Account not found.");
  if (target.isArchived) throw new Refused("That account is archived.");
  const txn = line.journalEntry.transaction;
  if (!txn) {
    // A journal entry typed by hand, or a reversal: it is edited by
    // reversing it and writing it again (L1).
    throw new Refused(
      line.journalEntry.reversesId
        ? "That's a reversal — it mirrors the entry it reverses. Delete it and reverse again instead."
        : "That's a journal entry typed by hand — reverse it and write it again on the Journal page."
    );
  }
  if (txn.transferPairId) {
    throw new Refused("This is a matched transfer — both of its lines are banks. Unmatch it first.");
  }
  if (line.journalEntry.reversedBy) {
    throw new Refused("This entry has been reversed; changing it would leave the reversal un-netted. Delete the reversal first.");
  }
  const bankLine = pickBankLine(txn.source, line.journalEntry.lines, txn.amountCents);
  if (bankLine?.id === line.id) {
    throw new Refused("That's the bank side of the entry — the feed says where the money moved. Change the other line.");
  }
  const problem = await otherSideProblem(tx, { id: accountId, ...target }, bankLine?.accountId, txn.source);
  if (problem) throw new Refused(problem);
  const lockedThrough = await booksLockedThrough(tx);
  if (isLocked(line.journalEntry.date, lockedThrough)) throw new Refused(lockedMessage(lockedThrough!));
  if (line.accountId === accountId) return { ok: true as const, learned: false, siblingsFixed: 0, from: line.accountId };

  // A person who moves a line back to Uncategorized means it to wait there
  // (for an accountant, say): the post-sync pass would otherwise file it again
  // on the next sync (lib/categorize/recategorize.ts).
  const keptUncategorized = UNCATEGORIZED_CODES.has(target.code) && !opts.undoing;
  await tx.journalLine.update({ where: { id: line.id }, data: { accountId, keptUncategorized } });
  if (opts.learn === false) return { ok: true as const, learned: false, siblingsFixed: 0, from: line.accountId };
  const fromType = line.journalEntry.lines.find((l) => l.id === line.id)?.account.type;
  const learned = await learnFromRecategorization(tx, { id: line.id, accountId }, txn, lockedThrough, founders, fromType);
  return { ok: true as const, ...learned, from: line.accountId };
}

type Categorized = LearnResult & { ok: true; from?: string; repeated?: boolean };

/**
 * Says what a transaction was for, by its id: finds the category line of its
 * entry and moves it (recategorizeLine). For a caller that has a transaction
 * and not a line: categorize_transaction (MCP) and the REST API.
 *
 * With a clientReference a retried call gets the first one's answer and
 * changes nothing, even if a person has re-picked the category since: the
 * reference is kept in the same transaction as the move (ApiCategorization).
 */
export async function categorizeTransaction(
  db: WorkspaceDb,
  input: { transactionId: string; accountId: string; lineId?: string; clientReference?: string }
): Promise<Categorized | { ok: false; error: string }> {
  const { transactionId, accountId, lineId, clientReference } = input;
  try {
    const before = await categorizedBefore(db, input);
    if (before) return before;
    const founders = await loadFounders(db.workspaceId);
    return await db.$tx(async (tx) => {
      const txn = await tx.transaction.findUnique({
        where: { id: transactionId },
        select: {
          source: true,
          amountCents: true,
          transferPairId: true,
          journalEntry: {
            select: {
              lines: {
                select: { id: true, debitCents: true, creditCents: true, account: { select: { code: true, name: true, type: true, isCash: true } } },
              },
            },
          },
        },
      });
      if (!txn?.journalEntry) throw new Refused("Transaction not found.");
      const banks = bankLineIds(txn);
      const categoryLines = txn.journalEntry.lines.filter((l) => !banks.has(l.id));
      // A matched transfer has no category line; the move itself says why not.
      let line = categoryLines[0] ?? txn.journalEntry.lines[0];
      if (lineId) {
        const chosen = txn.journalEntry.lines.find((l) => l.id === lineId);
        if (!chosen) throw new Refused("That line isn't part of this transaction.");
        line = chosen;
      } else if (categoryLines.length > 1) {
        throw new Refused(
          `This transaction is split across ${categoryLines.length} lines. Say which line to move, by its id: ` +
            categoryLines.map((l) => `${l.id} (${l.account.code} ${l.account.name})`).join(", ")
        );
      }
      const r = await recategorizeLineIn(tx, founders, line.id, accountId, {});
      if (clientReference) {
        await tx.apiCategorization.create({
          data: { reference: clientReference, transactionId, accountId, lineId: lineId ?? null, learned: r.learned, siblingsFixed: r.siblingsFixed },
          select: { reference: true },
        });
      }
      return r;
    }, SWEEP_TX);
  } catch (e) {
    // Two retries raced: the other one's committed, and this one rolled back.
    if (clientReference && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      try {
        const raced = await categorizedBefore(db, input);
        if (raced) return raced;
      } catch (again) {
        return fail(again);
      }
    }
    return fail(e);
  }
}

/** What a categorization sent with this reference already did, or null. Refused when the reference was for something else. */
async function categorizedBefore(
  db: WorkspaceDb,
  input: { transactionId: string; accountId: string; lineId?: string; clientReference?: string }
): Promise<Categorized | null> {
  if (!input.clientReference) return null;
  const r = await db.apiCategorization.findFirst({
    where: { reference: input.clientReference },
    select: { transactionId: true, accountId: true, lineId: true, learned: true, siblingsFixed: true },
  });
  if (!r) return null;
  if (r.transactionId !== input.transactionId || r.accountId !== input.accountId || r.lineId !== (input.lineId ?? null)) {
    throw new Refused("That reference was already used to categorize something else. Pick another.");
  }
  return { ok: true, learned: r.learned, siblingsFixed: r.siblingsFixed, repeated: true };
}

/** What a category pick changed, handed back to undo it (S57). */
export type RecategorizeUndo = {
  lineId: string;
  /** The line's account before, and the one it was moved to. */
  from: string;
  to: string;
  swept: Array<{ id: string; from: string }>;
  rule: { matchKey: string; direction: "IN" | "OUT"; before: string | null } | null;
};

/**
 * Puts back what one category pick did: the line to where it was, the
 * siblings its rule swept to their Uncategorized bucket, and the rule to what
 * it was (or gone, if it was new) — the toast's Undo (S57). Only what is still
 * as the pick left it moves: a line someone has since re-picked keeps that
 * pick, and the closed period is left alone. The swept lines can only go back
 * to an Uncategorized bucket, whatever the request says. All in one
 * transaction: when the line's own move is refused, nothing is undone, and
 * the refusal is what's said — not "undo failed" over a half-done undo.
 */
export async function undoRecategorization(
  db: WorkspaceDb,
  undo: RecategorizeUndo
): Promise<{ ok: true; restored: number } | { ok: false; error: string }> {
  try {
    const restored = await db.$tx(async (tx) => {
      const [buckets, to] = await Promise.all([
        tx.account.findMany({ where: { code: { in: [...UNCATEGORIZED_CODES] } }, select: { id: true } }),
        tx.account.findUnique({ where: { id: undo.to }, select: { type: true, code: true, name: true } }),
      ]);
      const bucketIds = new Set(buckets.map((b) => b.id));
      let n = 0;
      // The request comes from the browser, so the sweep is re-bounded here to
      // what a rule's sweep can have moved: onto an account a rule may target
      // (anything but a bank with a feed — 2600, 3200, a card, an unfed bank
      // all are; lib/categorize/rules.ts), and only lines that aren't their
      // entry's bank side, of ordinary entries — not a transfer, a reversal or
      // a reversed entry, whose lines must keep netting (re-sweep #2, #3).
      const ruleTarget =
        !!to &&
        !isFeedBank(to, to.code === MERCURY_CHECKING_CODE ? await mercuryIsLive(tx) : true) &&
        !(to.type === "ASSET" && (await simplefinFeeds(tx, undo.to)));
      const asked = ruleTarget ? undo.swept.filter((l) => bucketIds.has(l.from)) : [];
      // The line and every swept one locked before any is read, in one go and
      // in lockForEdit's order: the write's own check alone let a reversal in
      // flight mirror a line this was moving back.
      await lockForEdit(tx, { lineIds: [undo.lineId, ...asked.map((l) => l.id)] });
      const lockedThrough = await booksLockedThrough(tx);
      const candidates = asked.length
        ? await tx.journalLine.findMany({
            where: {
              id: { in: asked.map((l) => l.id) },
              accountId: undo.to,
              journalEntry: {
                ...(lockedThrough ? { date: { gt: lockedThrough } } : {}),
                reversesId: null,
                reversedBy: { is: null },
                transaction: { is: { transferPairId: null } },
              },
            },
            select: {
              id: true,
              journalEntry: {
                select: {
                  transaction: { select: { source: true, amountCents: true } },
                  lines: { select: { id: true, debitCents: true, creditCents: true, account: { select: { code: true, type: true, isCash: true } } } },
                },
              },
            },
          })
        : [];
      const notBank = new Set(
        candidates
          .filter((c) => {
            const t = c.journalEntry.transaction;
            return !!t && pickBankLine(t.source, c.journalEntry.lines, t.amountCents)?.id !== c.id;
          })
          .map((c) => c.id)
      );
      for (const from of bucketIds) {
        const ids = asked.filter((l) => l.from === from && notBank.has(l.id)).map((l) => l.id);
        if (ids.length === 0) continue;
        // The entry's state again in the write itself: a reversal or a match
        // committed since the read above must not be moved under (re-sweep #4).
        const r = await tx.journalLine.updateMany({
          where: {
            id: { in: ids },
            accountId: undo.to,
            journalEntry: {
              ...(lockedThrough ? { date: { gt: lockedThrough } } : {}),
              reversesId: null,
              reversedBy: { is: null },
              transaction: { is: { transferPairId: null } },
            },
          },
          data: { accountId: from },
        });
        n += r.count;
      }
      if (undo.rule) {
        const rule = await tx.categoryRule.findFirst({
          where: { matchKey: undo.rule.matchKey, direction: undo.rule.direction },
          select: { id: true, accountId: true },
        });
        if (rule && rule.accountId === undo.to) {
          const before = undo.rule.before
            ? await tx.account.findFirst({ where: { id: undo.rule.before, isArchived: false }, select: { id: true } })
            : null;
          if (before) await tx.categoryRule.update({ where: { id: rule.id }, data: { accountId: before.id } });
          else await tx.categoryRule.delete({ where: { id: rule.id } });
        }
      }
      // The line itself through the same checks as any pick, and without
      // learning — the rule was just put back. Counted only when it moves:
      // one a person has moved on since isn't (R-L50).
      const line = await tx.journalLine.findUnique({ where: { id: undo.lineId }, select: { accountId: true } });
      if (line?.accountId === undo.to) {
        await recategorizeLineIn(tx, NO_FOUNDERS, undo.lineId, undo.from, { learn: false, undoing: true });
        n++;
      }
      return n;
    });
    return { ok: true, restored };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Ramp books its own card payments (lib/syncRamp.ts), so a bank row filed to
 * the Ramp card pays it a second time: it is the other half of a Ramp
 * payment row, for Match transfer. Unlike 2000 Brex Card, whose paydowns are
 * booked — and taught — from the bank side.
 */
async function paysRampTwice(tx: TenantDb, targetCode: string, source: string): Promise<string | null> {
  if (targetCode !== RAMP_CARD_CODE || source === "RAMP_CARD") return null;
  const s = await tx.workspaceSettings.findFirst({ select: { rampClientSecret: true } });
  return s?.rampClientSecret
    ? "Ramp is connected and books its own card payments. Open the row and use Match transfer to pair it with Ramp's payment."
    : null;
}

/**
 * Why `target` can't be the other side of a bank transaction whose bank line
 * is `bankAccountId`, or null. Not the bank the money moved through: DR bank /
 * CR bank erases the row (sweep S3). Not a connected bank: its own feed books
 * its side, so filing one half there books the money twice — that is a
 * transfer, for Match transfer. A connected bank is one of the feeds' own
 * accounts while that feed is connected, or any account a SimpleFIN link
 * points at — which can be any bank account on the chart, so its code says
 * nothing. Not an account in another currency: the amount is US dollars, and
 * the line would carry no native amount, so the account's own-currency balance
 * drifts from the bank's (as lib/manual.ts refuses). Not the Ramp card while
 * Ramp books its own payments. One rule for a category pick, a split's parts
 * and a twin merge (R-H5, R-H6).
 *
 * `currency`, where the caller has read it; otherwise it is read here.
 */
export async function otherSideProblem(
  tx: TenantDb,
  target: { id: string; code: string; name: string; type: string; isArchived: boolean; currency?: string | null },
  bankAccountId: string | undefined,
  source: string
): Promise<string | null> {
  if (target.isArchived) return `${target.code} ${target.name} is archived.`;
  if (bankAccountId === target.id) return "That's the account the money moved through. Pick what it was for.";
  const connectedBank =
    "That bank is connected, so its own feed books its side. Money between your own banks is a transfer — " +
    "open the row and use Match transfer.";
  if (target.type === "ASSET" && (await simplefinFeeds(tx, target.id))) return connectedBank;
  if (isFeedBank(target)) {
    const bank = bankOfAccount(target.code, target);
    const settings = await tx.workspaceSettings.findFirst({
      select: { brexUserToken: true, meowApiKey: true, wiseApiToken: true, mercuryApiToken: true },
    });
    const connected =
      (bank === "brex" && !!settings?.brexUserToken) ||
      (bank === "meow" && !!settings?.meowApiKey) ||
      (bank === "mercury" && !!settings?.mercuryApiToken) ||
      (bank === "wise" && !!settings?.wiseApiToken);
    if (connected) return connectedBank;
  }
  const currency =
    target.currency !== undefined
      ? target.currency
      : (await tx.account.findUnique({ where: { id: target.id }, select: { currency: true } }))?.currency;
  if ((currency || "USD").toUpperCase() !== "USD") {
    return `${target.code} ${target.name} holds ${currency}, and this amount is in US dollars. Money between your own accounts is a transfer — open the row and use Match transfer.`;
  }
  return paysRampTwice(tx, target.code, source);
}

/**
 * Moves what a transaction was for to another account with a correcting entry
 * dated today — DR the new account / CR the old one (or the reverse for money
 * in) — leaving the bank line, and the original entry, exactly as they are
 * (S34). The way to fix a category inside a closed period: "Reverse" would
 * cancel the bank movement too, and leave the bank off by the amount until
 * someone wrote the replacement by hand. Learns nothing: it's a correction of
 * one transaction, not a statement about its counterparty.
 *
 * "The old one" is where the amount sits now: after an earlier reclassify,
 * that is the earlier correction's account, not the original. A latest
 * correction still in the open period is rewritten in place (or dropped, when
 * the pick puts the amount back where it came from) instead of stacking a
 * second; a pick of where it already sits returns that correction, so a
 * retried call books nothing twice (re-sweep #2).
 */
export async function reclassifyLine(
  db: WorkspaceDb,
  lineId: string,
  toAccountId: string,
  now = new Date()
): Promise<{ ok: true; entryId: string | null } | { ok: false; error: string }> {
  try {
    return await db.$tx(async (tx) => {
      await lockForEdit(tx, { lineIds: [lineId] });
      const [line, target, lockedThrough] = await Promise.all([
        tx.journalLine.findUnique({
          where: { id: lineId },
          select: {
            id: true,
            accountId: true,
            debitCents: true,
            creditCents: true,
            journalEntry: {
              select: {
                date: true,
                reversedBy: { select: { id: true } },
                transaction: { select: { source: true, description: true, amountCents: true, transferPairId: true, isPending: true } },
                lines: {
                  select: { id: true, accountId: true, debitCents: true, creditCents: true, account: { select: { code: true, type: true, isCash: true } } },
                },
              },
            },
          },
        }),
        tx.account.findUnique({ where: { id: toAccountId }, select: { id: true, code: true, name: true, type: true, isArchived: true, isCash: true } }),
        booksLockedThrough(tx),
      ]);
      if (!line) throw new Refused("Line not found.");
      if (!target || target.isArchived) throw new Refused("Account not found.");
      const txn = line.journalEntry.transaction;
      if (!txn) throw new Refused("Only a transaction's category is reclassified; reverse a journal entry instead.");
      // Settling replaces a pending charge's entry, lines and all: the
      // correction would be left naming a line that's gone (R-M18).
      if (txn.isPending) throw new Refused(PENDING);
      if (txn.transferPairId) throw new Refused("A matched transfer has no category to move.");
      if (line.journalEntry.reversedBy) throw new Refused("This entry has been reversed already.");
      if (!isLocked(line.journalEntry.date, lockedThrough)) {
        throw new Refused("It's in the open period — change its category directly instead.");
      }
      const bank = pickBankLine(txn.source, line.journalEntry.lines, txn.amountCents);
      if (bank?.id === line.id) throw new Refused("That's the bank side — the feed says where the money moved.");
      if (bank && bank.accountId === target.id) throw new Refused("That's the account the money moved through. Pick what it was for.");
      if (target.type === "ASSET" && (target.isCash || isFeedBank(target))) {
        throw new Refused("A bank isn't what money was for — money between your own banks is a transfer.");
      }
      const paysRamp = await paysRampTwice(tx, target.code, txn.source);
      if (paysRamp) throw new Refused(paysRamp);

      const chain = (await correctionsOf(tx, [line.id])).get(line.id) ?? [];
      const latest = chain.at(-1);
      const sitsOn = latest?.to.accountId ?? line.accountId;
      if (target.id === sitsOn) {
        if (latest) return { ok: true as const, entryId: latest.id };
        throw new Refused("It's already there.");
      }
      const memo = (from: { code: string; name: string } | null) =>
        `Reclassified: ${txn.description} — from ${from?.code ?? "?"} ${from?.name ?? ""} to ${target.code} ${target.name}`;

      // The latest correction is still open: rewrite it rather than stack another.
      if (latest && !isLocked(latest.date, lockedThrough)) {
        if (latest.from.accountId === target.id) {
          await tx.journalEntry.delete({ where: { id: latest.id } });
          return { ok: true as const, entryId: null };
        }
        const prev = await tx.account.findUnique({ where: { id: latest.from.accountId }, select: { code: true, name: true } });
        await tx.journalLine.update({ where: { id: latest.to.id }, data: { accountId: target.id } });
        await tx.journalEntry.update({ where: { id: latest.id }, data: { memo: memo(prev) } });
        return { ok: true as const, entryId: latest.id };
      }

      // Dated the company's today, a ledger day like every other (R-M16).
      const today = await companyToday(tx, now);
      if (isLocked(today, lockedThrough)) throw new Refused(lockedMessage(lockedThrough!));
      const fromAccount = await tx.account.findUnique({ where: { id: sitsOn }, select: { code: true, name: true } });
      const amount = Math.max(line.debitCents, line.creditCents);
      const wasDebit = line.debitCents > 0;
      const je = await tx.journalEntry.create({
        data: {
          date: today,
          memo: memo(fromAccount),
          clientReference: reclassRef(line.id, await nextReclassN(tx, line.id)),
          lines: {
            create: wasDebit
              ? [
                  { accountId: target.id, debitCents: amount, creditCents: 0 },
                  { accountId: sitsOn, debitCents: 0, creditCents: amount },
                ]
              : [
                  { accountId: sitsOn, debitCents: amount, creditCents: 0 },
                  { accountId: target.id, debitCents: 0, creditCents: amount },
                ],
          },
        },
        select: { id: true },
      });
      return { ok: true as const, entryId: je.id };
    });
  } catch (e) {
    return fail(e);
  }
}

/**
 * Locks an entry for a reverse or a delete, and — when it is a
 * reclassification's correction, or the reversal of one — the line it
 * corrects too, in one lockForEdit (its order). reclassifyLine locks that
 * line, so the two serialize: locking the correction alone let a reclassify
 * rewrite it while it was being reversed or deleted.
 */
async function lockEntryAndCorrected(tx: TenantDb, entryId: string): Promise<void> {
  const refs = await tx.journalEntry.findUnique({
    where: { id: entryId },
    select: { clientReference: true, reverses: { select: { clientReference: true } } },
  });
  const corrected = reclassifiedLineId(refs?.clientReference ?? null) ?? reclassifiedLineId(refs?.reverses?.clientReference ?? null);
  await lockForEdit(tx, { entryIds: [entryId], lineIds: corrected ? [corrected] : [] });
}

type Reversible = {
  id: string;
  memo: string | null;
  lines: Array<{
    accountId: string;
    debitCents: number;
    creditCents: number;
    memo: string | null;
    nativeCurrency: string | null;
    nativeDebitCents: number | null;
    nativeCreditCents: number | null;
    fxRateToUsd: number | null;
  }>;
};

/** Books `original`'s mirror image on `date`, linked by reversesId. The caller has checked it may. */
export async function bookReversal(tx: TenantDb, original: Reversible, date: Date): Promise<string> {
  // A 0/0 line (only older data has them) has nothing to mirror.
  const lines = original.lines.filter((l) => l.debitCents > 0 || l.creditCents > 0).map((l) => ({
    accountId: l.accountId,
    debitCents: l.creditCents,
    creditCents: l.debitCents,
    memo: l.memo,
    nativeCurrency: l.nativeCurrency,
    nativeDebitCents: l.nativeCurrency ? l.nativeCreditCents ?? 0 : null,
    nativeCreditCents: l.nativeCurrency ? l.nativeDebitCents ?? 0 : null,
    fxRateToUsd: l.fxRateToUsd,
  }));
  validateJournalLines(lines);
  const mirror = await tx.journalEntry.create({
    data: {
      date,
      memo: `Reversal of: ${original.memo ?? "(no memo)"}`,
      reversesId: original.id,
      lines: { create: lines },
    },
    select: { id: true },
  });
  return mirror.id;
}

/**
 * Reverses an entry with a mirror-image entry dated today — the proper way
 * to correct something in a closed period. Native-currency metadata is
 * carried over, sides swapped, so a Wise EUR line's reversal is still a EUR
 * line (M8).
 */
export async function reverseEntry(
  db: WorkspaceDb,
  entryId: string
): Promise<{ ok: true; reversedId: string } | { ok: false; error: string }> {
  try {
    return await db.$tx(async (tx) => {
      await lockEntryAndCorrected(tx, entryId);
      const original = await tx.journalEntry.findUnique({
        where: { id: entryId },
        include: {
          lines: true,
          reversedBy: { select: { id: true } },
          transaction: { select: { isPending: true } },
        },
      });
      if (!original) throw new Refused("Entry not found.");
      const kept = keptByRegister(original.clientReference);
      if (kept) throw new Refused(kept);
      if (original.transaction?.isPending) throw new Refused(PENDING);
      if (original.reversedBy) throw new Refused("Entry is already reversed.");
      if (original.reversesId) throw new Refused("Cannot reverse a reversal.");
      // A reclassified line's amount has moved on: mirroring the original
      // would take it off an account it no longer sits on.
      if ((await correctionsOf(tx, original.lines.map((l) => l.id))).size > 0) {
        throw new Refused("This transaction was reclassified — reverse its correcting entry first (on the Journal page), then this.");
      }
      // A correction from the middle of a chain: the next one moves the amount
      // on from where this one put it, so reversing this alone would leave it
      // counted twice. Latest first (re-sweep #3).
      const corrected = reclassifiedLineId(original.clientReference);
      if (corrected) {
        const chain = (await correctionsOf(tx, [corrected])).get(corrected) ?? [];
        if (chain.length > 0 && chain[chain.length - 1].id !== original.id) {
          throw new Refused("A later reclassification moved this amount on — reverse that one first.");
        }
      }
      // The reversal is dated today, so reversing an entry in a closed period
      // is allowed — that is the point. Only a lock set into the future bites.
      // Dated the company's today, a ledger day like every other (R-M16).
      const today = await companyToday(tx);
      const locked = await lockError(tx, today);
      if (locked) throw new Refused(locked);

      const reversedId = await bookReversal(tx, original, today);
      return { ok: true as const, reversedId };
    });
  } catch (e) {
    return fail(e);
  }
}

/**
 * Removes an entry from the books.
 *   - A bank-feed transaction stays as a tombstone (isIgnored, no entry) so
 *     the sync's dedupe keeps it out, and the rebuild skips it.
 *   - A hand-added transaction goes with its entry: no feed to keep it out of.
 *   - A plain manual entry is just deleted.
 * Refused for a pending charge (settlement would resurrect it), for an entry
 * with a reversal standing against it (delete the reversal first, or the
 * reversal moves the books alone), for a matched transfer's entry (unmatch
 * first — the other half is a real bank movement that would be stranded
 * hidden forever), and while the transaction has files attached (remove
 * them first). A wrong category isn't a delete: recategorize, or
 * reclassify in a closed period; reverseEntry undoes the bank's side too.
 */
export async function deleteEntry(db: WorkspaceDb, entryId: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      await lockEntryAndCorrected(tx, entryId);
      const entry = await tx.journalEntry.findUnique({
        where: { id: entryId },
        select: {
          date: true,
          clientReference: true,
          reversedBy: { select: { id: true } },
          reverses: { select: { clientReference: true } },
          transaction: {
            select: {
              id: true,
              rawPayload: true,
              isPending: true,
              transferPairId: true,
              _count: { select: { documents: true } },
            },
          },
        },
      });
      if (!entry) throw new Refused("Entry not found.");
      const kept = keptByRegister(entry.clientReference);
      if (kept) throw new Refused(kept);
      if (entry.transaction?.isPending) throw new Refused(PENDING);
      if (entry.reversedBy) {
        throw new Refused("This entry has been reversed. Delete the reversal first, or the reversal would stand on its own.");
      }
      if (entry.transaction?.transferPairId) {
        throw new Refused("This is a matched transfer. Unmatch it first — the other half is a real bank movement.");
      }
      // Deleting the reversal of a reclassification stands that correction up
      // again. Past a newer correction of the same line, which moved the
      // amount from where it was before, both would move it (R-M13).
      const restored = entry.reverses?.clientReference ?? null;
      const corrected = reclassifiedLineId(restored);
      if (corrected) {
        const n = Number(restored!.slice(restored!.lastIndexOf(":") + 1));
        const chain = (await correctionsOf(tx, [corrected])).get(corrected) ?? [];
        if (chain.some((c) => c.n > n)) {
          throw new Refused("The line was reclassified again since — deleting this would count the amount twice. Reverse or delete the newer correction first.");
        }
      }
      const locked = await lockError(tx, entry.date);
      if (locked) throw new Refused(locked);

      // A hand-added row goes, and its paperwork would go with it (ON DELETE
      // CASCADE); a feed row's tombstone is hidden, and its paperwork with it.
      // Either way the files would be lost from sight without a word.
      const files = entry.transaction?._count.documents ?? 0;
      if (files > 0) {
        throw new Refused(
          `It has ${files === 1 ? "a file" : `${files} files`} attached. Remove ${files === 1 ? "it" : "them"} first, or reverse the entry instead.`
        );
      }
      if (entry.transaction && entry.transaction.rawPayload === null) {
        await tx.transaction.delete({ where: { id: entry.transaction.id } });
      } else if (entry.transaction) {
        await tx.transaction.update({
          where: { id: entry.transaction.id },
          data: { isIgnored: true, journalEntryId: null },
        });
      }
      await tx.journalEntry.delete({ where: { id: entryId } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

type SplitInput = Array<{ accountId: string; amountCents: number }>;

/**
 * Re-books a transaction's category side (categorySide) across several
 * accounts — any a category pick may take, so a founder's payment splits into
 * what repays 2600 and what is 5210 (R-H6). The bank side is untouched (which
 * is where any native-currency metadata lives), so the entry stays balanced by
 * construction as long as the splits total what the category lines did.
 * Refused for a pending charge:
 * settlement replaces the entry and the split would silently vanish. Refused
 * for a matched transfer: its only income/expense line is the FX or fee
 * difference pairTransfer booked, and splitting would turn that into
 * expenses (the Split button is hidden there; this is the rule itself).
 */
export async function splitTransaction(
  db: WorkspaceDb,
  transactionId: string,
  splits: SplitInput
): Promise<Result> {
  try {
    await db.$tx((tx) => splitTransactionIn(tx, transactionId, splits));
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** splitTransaction inside the caller's transaction; throws Refused for what it refuses. */
export async function splitTransactionIn(tx: TenantDb, transactionId: string, splits: SplitInput): Promise<void> {
  await lockForEdit(tx, { transactionIds: [transactionId] });
  const txn = await tx.transaction.findUnique({
    where: { id: transactionId },
    select: {
      source: true,
      amountCents: true,
      isPending: true,
      transferPairId: true,
      journalEntry: {
        select: {
          id: true,
          date: true,
          reversedBy: { select: { id: true } },
          lines: {
            select: { id: true, accountId: true, debitCents: true, creditCents: true, account: { select: { code: true, type: true, isCash: true } } },
          },
        },
      },
    },
  });
  if (!txn || !txn.journalEntry) throw new Refused("Transaction not found.");
  if (txn.isPending) throw new Refused(PENDING);
  if (txn.transferPairId) {
    throw new Refused("This is a matched transfer — there is nothing to split. Unmatch it first.");
  }
  if (txn.journalEntry.reversedBy) throw new Refused("This entry has been reversed; delete the reversal first.");
  const locked = await lockError(tx, txn.journalEntry.date);
  if (locked) throw new Refused(locked);

  // The parts' shape is checked here, not only by the callers' schemas (D5-3).
  if (splits.length === 0) throw new Refused("Give at least one part.");
  if (splits.some((p) => !Number.isInteger(p.amountCents) || p.amountCents <= 0)) {
    throw new Refused("Each part needs an amount above zero, in whole cents.");
  }
  const bankLine = pickBankLine(txn.source, txn.journalEntry.lines, txn.amountCents);
  const categoryLines = categorySide(txn.journalEntry.lines, bankLine);
  if (categoryLines.length === 0) throw new Refused("There's no category line to split.");
  const isDebitSide = categoryLines.some((l) => l.debitCents > 0);
  // Every category line is replaced on one side; lines on both would lose
  // the other side's amount (A4-17).
  if (isDebitSide && categoryLines.some((l) => l.creditCents > 0)) {
    throw new Refused("This entry has categories on both sides — reverse it and write it again instead.");
  }
  const originalAmount = categoryLines.reduce(
    (s, l) => s + (isDebitSide ? l.debitCents : l.creditCents),
    0
  );
  const splitTotal = splits.reduce((s, p) => s + p.amountCents, 0);
  if (splitTotal !== originalAmount) {
    throw new Refused(`Splits must total ${formatUSD(originalAmount)} — got ${formatUSD(splitTotal)}.`);
  }
  const ids = [...new Set(splits.map((s) => s.accountId))];
  const accounts = await tx.account.findMany({
    where: { id: { in: ids } },
    select: { id: true, code: true, name: true, type: true, isArchived: true, currency: true },
  });
  if (accounts.length !== ids.length) throw new Refused("One or more split accounts not found.");
  for (const a of accounts) {
    const problem = await otherSideProblem(tx, a, bankLine?.accountId, txn.source);
    if (problem) throw new Refused(`${a.code} ${a.name}: ${problem}`);
  }

  // One line per account: two parts on the same account are one amount,
  // and a single part is the transaction back to one category (S53).
  const byAccount = new Map<string, number>();
  for (const p of splits) byAccount.set(p.accountId, (byAccount.get(p.accountId) ?? 0) + p.amountCents);
  await tx.journalLine.deleteMany({ where: { id: { in: categoryLines.map((l) => l.id) } } });
  await tx.journalLine.createMany({
    data: [...byAccount].map(([accountId, amountCents]) => ({
      journalEntryId: txn.journalEntry!.id,
      accountId,
      debitCents: isDebitSide ? amountCents : 0,
      creditCents: isDebitSide ? 0 : amountCents,
    })),
  });
  // The entry still balances, or nothing is written.
  const after = await tx.journalLine.aggregate({
    where: { journalEntryId: txn.journalEntry.id },
    _sum: { debitCents: true, creditCents: true },
  });
  if (Number(after._sum.debitCents) !== Number(after._sum.creditCents)) {
    throw new Error(`Split left entry ${txn.journalEntry.id} out of balance.`);
  }
}
