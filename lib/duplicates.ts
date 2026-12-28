import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { bankOfAccount, pickBankLine, UNCATEGORIZED_CODES } from "@/lib/accounts";
import { otherSideProblem } from "@/lib/journalEdits";
import { categorySide } from "@/lib/accounts";
import { lockForEdit } from "@/lib/journal";
import { displayCents } from "@/lib/feedSigns";
import { lockError } from "@/lib/lock";
import { moveAttached } from "@/lib/documents";
import { moveLabels } from "@/lib/labels";
import { movePayments } from "@/lib/settlements";
import { moveTick, transactionItem } from "@/lib/statements";
import { Refused, fail } from "@/lib/result";
import { DAY_MS } from "@/lib/period";

// A transaction someone added by hand before the bank was connected — or on a
// bank whose feed imports it later — is booked twice once the feed arrives
// (sweep S95). Not merged on its own: the hand-added row is the founder's
// own entry, so it is flagged, and merging is one click. The pair: a hand-added
// transaction on a bank that has a feed or a statement import, and exactly one
// feed (or statement) transaction on
// that bank for the same amount, the same way, within WINDOW_DAYS — and the
// feed transaction has no other hand-added candidate either.

const WINDOW_DAYS = 3;

const SELECT = {
  id: true,
  source: true,
  date: true,
  amountCents: true,
  transferPairId: true,
  isIgnored: true,
  isPending: true,
  journalEntry: {
    select: {
      reversedBy: { select: { id: true } },
      lines: {
        select: {
          id: true,
          accountId: true,
          debitCents: true,
          creditCents: true,
          account: { select: { code: true, name: true, type: true, isCash: true, isArchived: true } },
        },
      },
    },
  },
} as const;

type Line = {
  id: string;
  accountId: string;
  debitCents: number;
  creditCents: number;
  account: { code: string; name: string; type: string; isCash: boolean; isArchived: boolean };
};

type Row = {
  id: string;
  source: string;
  date: Date;
  amountCents: number;
  transferPairId: string | null;
  isIgnored: boolean;
  isPending: boolean;
  journalEntry: {
    reversedBy: { id: string } | null;
    lines: Line[];
  } | null;
};

const usable = (t: Row) => !t.isIgnored && !t.isPending && !t.transferPairId && !!t.journalEntry && !t.journalEntry.reversedBy;

/**
 * Hand-added transaction id → the feed transaction it duplicates. With
 * `around`, only the pairs of hand-added rows dated in it are sure to be
 * there, and they are exactly the ones the whole books give: their feed rows
 * are within WINDOW_DAYS of them, and any other hand-added row claiming one
 * of those within WINDOW_DAYS of that, so the hand-added rows read reach
 * twice the window past it. A Transactions page asks for its period's, not
 * for every hand-added row ever.
 */
export async function manualTwins(db: TenantDb, around?: { from: Date; to: Date }): Promise<Map<string, string>> {
  const reach = 2 * WINDOW_DAYS * DAY_MS;
  const dated = around
    ? { date: { gte: new Date(around.from.getTime() - reach), lte: new Date(around.to.getTime() + reach) } }
    : {};
  const manual = ((await db.transaction.findMany({ where: { source: "MANUAL", isIgnored: false, ...dated }, select: SELECT })) as Row[])
    .filter(usable)
    .map((t) => ({ t, bank: pickBankLine(t.source, t.journalEntry!.lines, t.amountCents) }))
    // Only a bank can import it a second time: one with a feed, or one whose
    // statements are imported by CSV (lib/csvImport.ts) — any cash account.
    .filter((m) => m.bank && (m.bank.account.isCash || bankOfAccount(m.bank.account.code, m.bank.account) !== null));
  const out = new Map<string, string>();
  if (manual.length === 0) return out;

  // Only feed rows that could be a twin: the amounts hand-added (either sign —
  // a card feed stores a purchase positive), across their dates. Indexed by
  // bank and amount, so each hand-added row looks up its few candidates
  // rather than comparing every pair on every Transactions render (R-M62).
  const from = new Date(Math.min(...manual.map((m) => m.t.date.getTime())) - WINDOW_DAYS * DAY_MS);
  const to = new Date(Math.max(...manual.map((m) => m.t.date.getTime())) + WINDOW_DAYS * DAY_MS);
  const amounts = [...new Set(manual.flatMap((m) => [m.t.amountCents, -m.t.amountCents]))];
  const feed = ((await db.transaction.findMany({
    where: { source: { not: "MANUAL" }, isIgnored: false, date: { gte: from, lte: to }, amountCents: { in: amounts } },
    select: SELECT,
  })) as Row[]).filter(usable);
  const key = (bankId: string, cents: number) => `${bankId}|${cents}`;
  const byBankAndAmount = new Map<string, Row[]>();
  for (const f of feed) {
    const bank = pickBankLine(f.source, f.journalEntry!.lines, f.amountCents);
    if (!bank) continue;
    const k = key(bank.accountId, displayCents(f.source, f.amountCents));
    byBankAndAmount.set(k, [...(byBankAndAmount.get(k) ?? []), f]);
  }

  const near = (a: Row, b: Row) => Math.abs(a.date.getTime() - b.date.getTime()) <= WINDOW_DAYS * DAY_MS;
  const candidatesOf = (m: (typeof manual)[number]) =>
    (byBankAndAmount.get(key(m.bank!.accountId, m.t.amountCents)) ?? []).filter((f) => near(f, m.t));
  const claims = new Map<string, number>();
  const pairs: Array<[string, string]> = [];
  for (const m of manual) {
    const c = candidatesOf(m);
    if (c.length !== 1) continue;
    pairs.push([m.t.id, c[0].id]);
    claims.set(c[0].id, (claims.get(c[0].id) ?? 0) + 1);
  }
  for (const [manualId, feedId] of pairs) if (claims.get(feedId) === 1) out.set(manualId, feedId);
  return out;
}

/**
 * Keeps the bank's transaction and drops the hand-added one: the founder's
 * category goes onto the bank's row (it was a person's decision), the files
 * move with it, and the hand-added entry is deleted. Refused unless the two
 * are still a pair, and in the closed period.
 */
export async function mergeManualIntoFeed(
  db: WorkspaceDb,
  manualId: string
): Promise<{ ok: true; feedId: string } | { ok: false; error: string }> {
  try {
    // Around the row's own day, which gives its pair exactly as the whole
    // books would (manualTwins), without reading every hand-added row ever.
    const row = await db.transaction.findUnique({ where: { id: manualId }, select: { date: true } });
    const feedId = row ? (await manualTwins(db, { from: row.date, to: row.date })).get(manualId) : undefined;
    if (!feedId) return { ok: false, error: "That transaction no longer has a twin from the bank." };
    await db.$tx(async (tx) => {
      await lockForEdit(tx, { transactionIds: [manualId, feedId] });
      const [manual, feed] = (await Promise.all([
        tx.transaction.findUnique({ where: { id: manualId }, select: { ...SELECT, journalEntryId: true } }),
        tx.transaction.findUnique({ where: { id: feedId }, select: { ...SELECT, journalEntryId: true } }),
      ])) as Array<(Row & { journalEntryId: string | null }) | null>;
      if (!manual || !feed || !usable(manual) || !usable(feed)) throw new Refused("One of the two has changed — reload.");
      const locked = await lockError(tx, manual.date, feed.date);
      if (locked) throw new Refused(locked);
      // The founder's category side replaces the bank's — whatever account it
      // is: a SAFE wire on 3200, a repayment on 2600, a split. Only Expense and
      // Income used to be copied, so a hand pick of 3200 was deleted with its
      // row and the wire stayed in 4990 income (R-H5). When the two sides
      // don't line up (the bank booked a transfer in flight, or a fee beside
      // it), nothing is guessed: the merge says so.
      const manualSide = categorySide(manual.journalEntry!.lines, pickBankLine(manual.source, manual.journalEntry!.lines, manual.amountCents));
      const feedBank = pickBankLine(feed.source, feed.journalEntry!.lines, feed.amountCents);
      const feedSide = categorySide(feed.journalEntry!.lines, feedBank);
      const total = (ls: Line[], debit: boolean) => ls.reduce((n, l) => n + (debit ? l.debitCents : l.creditCents), 0);
      const debitSide = manualSide.some((l) => l.debitCents > 0);
      const lineUp =
        manualSide.length > 0 &&
        feedSide.length > 0 &&
        manualSide.every((l) => (debitSide ? l.creditCents === 0 : l.debitCents === 0)) &&
        feedSide.every((l) => (debitSide ? l.creditCents === 0 : l.debitCents === 0)) &&
        total(manualSide, debitSide) === total(feedSide, debitSide);
      // A hand-added row left in Uncategorized decided nothing: the bank's
      // row keeps what the categoriser found.
      const decided = manualSide.some((l) => !UNCATEGORIZED_CODES.has(l.account.code));
      if (decided && !lineUp) {
        throw new Refused(
          "The bank's row is booked differently from yours (a transfer, or a fee beside it), so your category can't be moved onto it. " +
            "Set the bank's row's category yourself, then delete the one you added."
        );
      }
      for (const l of decided ? manualSide : []) {
        const problem = await otherSideProblem(tx, { id: l.accountId, ...l.account }, feedBank?.accountId, feed.source);
        if (problem) throw new Refused(`Your row's ${l.account.code} ${l.account.name} can't go on the bank's row: ${problem}`);
      }
      if (decided) await tx.journalLine.deleteMany({ where: { id: { in: feedSide.map((l) => l.id) } } });
      if (decided) await tx.journalLine.createMany({
        data: manualSide.map((l) => ({
          journalEntryId: feed.journalEntryId!,
          accountId: l.accountId,
          debitCents: l.debitCents,
          creditCents: l.creditCents,
        })),
      });
      await moveAttached(tx, manual.id, feed.id);
      await moveLabels(tx, manual.id, feed.id);
      await movePayments(tx, manual.id, feed.id);
      await moveTick(tx, transactionItem(manual.id), transactionItem(feed.id));
      // What was decided about a loan payment's interest goes with the lines it
      // is about (lib/loans.ts). The bank's row had been split as a second
      // payment that month: that goes with the lines it had.
      if (decided) {
        await tx.loanPayment.deleteMany({ where: { transactionId: feed.id } });
        await tx.loanPayment.updateMany({ where: { transactionId: manual.id }, data: { transactionId: feed.id, entryId: feed.journalEntryId! } });
      }
      await tx.transaction.delete({ where: { id: manual.id } });
      if (manual.journalEntryId) await tx.journalEntry.delete({ where: { id: manual.journalEntryId } });
    });
    return { ok: true, feedId };
  } catch (e) {
    return fail(e);
  }
}
