import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { DUE_TO_FOUNDERS_CODE } from "@/lib/categorize/decide";
import type { BrexCardTxn, BrexCashTxn, BrexExpense } from "@/lib/brex";
import type { MeowDepositTxn } from "@/lib/meow";
import type { WiseStatementTxn } from "@/lib/wise";
import { createJournalEntry, lockForEdit, type JournalLineInput } from "@/lib/journal";
import {
  brexCtxFrom,
  cardLinesFor,
  cashLinesFor,
  loadAccountsAndCategorizer,
  pendingCardLinesFor,
  type BrexCtx,
} from "@/lib/sync";
import { owedByDay, type Categorizer } from "@/lib/categorize";
import { meowCtxFrom, meowLinesFor, type MeowCtx } from "@/lib/syncMeow";
import { wiseCtxFrom, wiseLinesFor, type WiseCtx } from "@/lib/syncWise";
import { rampCtxFrom, rampLinesFor, type RampCtx, type RampPayload } from "@/lib/syncRamp";
import { mercuryCtxFrom, mercuryLinesFor, type MercuryCtx } from "@/lib/syncMercury";
import type { MercuryTxn } from "@/lib/mercury";
import { toMinorUnits, toUsdCents } from "@/lib/currency";
import { booksLockedThrough, isLocked } from "@/lib/lock";
import { statementLines } from "@/lib/statementLines";
import { MERCURY_CARD_CODE } from "@/lib/accounts";
import { formatUSD } from "@/lib/money";
import { formatDate } from "@/lib/period";

// Re-booking a stored feed transaction from its rawPayload, and the rebuild
// that does it to a whole workspace. Shared with lib/transfers.ts, which
// re-books the two halves of a transfer when it is unmatched.

type FeedCtx = { categorizer: Categorizer; brex: BrexCtx; meow: MeowCtx; wise: WiseCtx; ramp: RampCtx; mercury: MercuryCtx };

/**
 * Every provider's booking context from one read of the chart.
 * `owedToFoundersCents` overrides what the categoriser starts out believing
 * the company owes its founders (rebuildJournalEntries).
 */
export async function loadFeedContext(db: WorkspaceDb, opts: { owedToFoundersCents?: number } = {}): Promise<FeedCtx> {
  // Mercury's IO card payments book onto 2020 once the card is live — the
  // moment its whole history booked (lib/syncMercury.ts) — as in a sync.
  const mercuryCardBooked = !!(await db.workspaceSettings.findFirst({ select: { mercuryCardSince: true } }))?.mercuryCardSince;
  const { accounts, categorizer } = await loadAccountsAndCategorizer(db, opts);
  // Each bank's context is made when a row of that bank's first asks for it:
  // Brex's, Meow's and Wise's throw without their own accounts, which a
  // company that never connected them doesn't have (lib/workspaces.ts →
  // chartFor), and its statement rows replay without any of them.
  const once = <T>(make: () => T): (() => T) => {
    let made: { value: T } | undefined;
    return () => (made ??= { value: make() }).value;
  };
  const brex = once(() => brexCtxFrom(accounts, categorizer));
  const meow = once(() => meowCtxFrom(accounts, categorizer));
  // Wise per-currency accounts are allocated during sync, so a rebuild reads
  // whatever exists rather than creating anything.
  const wise = once(() => wiseCtxFrom(accounts, categorizer));
  const ramp = once(() => rampCtxFrom(accounts, categorizer));
  const mercury = once(() => mercuryCtxFrom(accounts, categorizer, { cardBooked: mercuryCardBooked }));
  return {
    categorizer,
    get brex() {
      return brex();
    },
    get meow() {
      return meow();
    },
    get wise() {
      return wise();
    },
    get ramp() {
      return ramp();
    },
    get mercury() {
      return mercury();
    },
  };
}

type StoredFeedTxn = {
  id: string;
  source: string;
  rawPayload: string | null;
  isPending: boolean;
  currency: string;
  fxRateToUsd: number | null;
};

// Replays one stored Wise transaction. The FX rate comes off the Transaction
// row, never the network — a rebuild makes no API calls, and re-fetching
// rates would silently re-value historical entries at today's rate.
function wiseLinesForStored(
  raw: WiseStatementTxn,
  t: { currency: string; fxRateToUsd: number | null },
  wiseCtx: WiseCtx
): JournalLineInput[] {
  const currency = (t.currency || "USD").toUpperCase();
  const wiseAccountId = wiseCtx.byCurrency.get(currency);
  if (!wiseAccountId) {
    throw new Error(`No Wise account for currency ${currency}; run a Wise sync first.`);
  }
  const rate = currency === "USD" ? 1 : t.fxRateToUsd;
  if (!rate) {
    throw new Error(`No stored FX rate for a ${currency} transaction.`);
  }
  const nativeUnits = Math.abs(toMinorUnits(raw.amount?.value ?? 0, currency));
  if (nativeUnits === 0) {
    throw new Error("Zero amount.");
  }
  const usdCents = Math.abs(toUsdCents(nativeUnits, currency, rate));
  const built = wiseLinesFor(raw, wiseCtx, { wiseAccountId, currency, usdCents, nativeUnits, rate });
  if (!built.ok) {
    if ("error" in built) throw new Error(built.error);
    throw new Error("Skipped by the booking rules.");
  }
  return built.lines;
}

// A statement row (lib/csvImport.ts), and a SimpleFIN row (lib/syncSimplefin.ts),
// carries the bank account it was booked
// onto; the categoriser decides the other side, as on import.
function csvLinesForStored(raw: { accountId?: unknown; description?: unknown; amountCents?: unknown }, ctx: FeedCtx): JournalLineInput[] {
  if (typeof raw.accountId !== "string" || typeof raw.description !== "string" || typeof raw.amountCents !== "number") {
    throw new Error("A statement row without its account, words or amount.");
  }
  return statementLines({ description: raw.description, amountCents: raw.amountCents }, raw.accountId, ctx.categorizer);
}

/**
 * The journal lines a stored feed transaction books to under the current
 * rules. Throws rather than returning null when it cannot book: callers have
 * usually just deleted the old entry, and a silent null would leave the
 * transaction permanently orphaned — absent from every report — while the
 * result said "0 errors".
 */
export function feedLinesFor(t: StoredFeedTxn, ctx: FeedCtx): JournalLineInput[] {
  if (!t.rawPayload) throw new Error("No stored payload to replay from.");
  const raw = JSON.parse(t.rawPayload);
  const lines =
    t.source === "BREX_CARD"
      ? t.isPending
        ? pendingCardLinesFor(raw as BrexExpense, ctx.brex)
        : cardLinesFor(raw as BrexCardTxn, ctx.brex)
      : t.source === "BREX_CASH"
        ? cashLinesFor(raw as BrexCashTxn, ctx.brex)
        : t.source === "MEOW_CHECKING"
          ? meowLinesFor(raw as MeowDepositTxn, ctx.meow)
          : t.source === "WISE_BALANCE"
            ? wiseLinesForStored(raw as WiseStatementTxn, t, ctx.wise)
            : t.source === "CSV" || t.source === "SIMPLEFIN"
              ? csvLinesForStored(raw, ctx)
              : t.source === "RAMP_CARD" || t.source === "RAMP_PAYMENT"
                ? rampLinesFor(raw as RampPayload, ctx.ramp)
                : t.source === "MERCURY_CHECKING" || t.source === "MERCURY_CARD"
                  ? mercuryLinesFor(raw as MercuryTxn, ctx.mercury, t.source === "MERCURY_CARD" ? "card" : "checking")
                  : null;
  if (!lines) throw new Error("Skipped by the booking rules.");
  return lines;
}

type RebuildResult = {
  rebuilt: number;
  /** Feed transactions dated inside the closed period, left exactly as they were. */
  skippedLocked: number;
  /** Feed entries someone reversed, left as they were with their reversal (S38). */
  skippedReversed: number;
  errors: string[];
};

type RebuildRow = StoredFeedTxn & {
  date: Date;
  description: string;
  transferPairId: string | null;
  journalEntryId: string | null;
  journalEntry: { createdAt: Date; reversedBy: { id: string } | null } | null;
};

// Rows that must change together: a transfer's two halves are one unit, so a
// failure on either leaves both exactly as they were rather than one half
// unmatched and the other hidden with no partner.
type Unit = RebuildRow[];

const CHUNK = 50;

// Replaces one feed transaction's entry with a freshly booked one. The old
// entry's createdAt is kept so a rebuilt entry does not read as "landed
// since the books were closed" (lib/lock.ts → landedSince). A reversed entry
// never gets here (rebuildJournalEntries leaves it alone).
async function rebuildOne(tx: TenantDb, t: RebuildRow, ctx: FeedCtx): Promise<void> {
  const lines = feedLinesFor(t, ctx);
  const je = await createJournalEntry(
    { date: t.date, memo: t.description, lines, createdAt: t.journalEntry?.createdAt },
    tx
  );
  await tx.transaction.update({
    where: { id: t.id },
    data: { journalEntryId: je.id, transferPairId: null },
  });
  if (t.journalEntryId) {
    await tx.journalEntry.delete({ where: { id: t.journalEntryId } });
  }
}

// A unit's rows are locked, then booked afresh — unless something moved them
// since the rebuild read them: a pairing, a delete, a reversal, a close. Then
// the unit is left as that left it (R-M14), and the close is read here, in the
// write, not before it (R-M15). Returns how many rows were rebooked.
async function rebuildUnit(tx: TenantDb, unit: Unit, ctx: FeedCtx, beforeRow?: (t: RebuildRow) => void): Promise<number> {
  const ids = unit.map((t) => t.id);
  await lockForEdit(tx, { transactionIds: ids });
  const [lockedThrough, current] = await Promise.all([
    booksLockedThrough(tx),
    tx.transaction.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        isIgnored: true,
        transferPairId: true,
        journalEntryId: true,
        journalEntry: { select: { reversedBy: { select: { id: true } } } },
      },
    }),
  ]);
  const unmoved = unit.every((t) => {
    const now = current.find((c) => c.id === t.id);
    return (
      !!now &&
      !now.isIgnored &&
      now.transferPairId === t.transferPairId &&
      now.journalEntryId === t.journalEntryId &&
      !now.journalEntry?.reversedBy &&
      !isLocked(t.date, lockedThrough)
    );
  });
  if (!unmoved) return 0;
  for (const t of unit) {
    beforeRow?.(t);
    await rebuildOne(tx, t, ctx);
  }
  return unit.length;
}

/**
 * Rebuilds every bank-feed JournalEntry from its stored rawPayload with the
 * current booking rules. That loses what a person did to a feed entry
 * itself (R-L43): a re-categorisation nobody taught as a rule, a split, a
 * memo edited by hand, the category a merged hand-added duplicate brought —
 * the payload knows none of them. What a person typed as its own entry is
 * kept: manual journal entries, transactions added by hand and reversals have
 * no payload to replay from, so they are left exactly as they are.
 *
 * Left alone as well:
 *   - a feed entry someone reversed, with its transfer partner: the reversal
 *     mirrors the entry's lines as they were, and a replacement booked under
 *     today's rules would leave the two offsetting nothing (S38);
 *   - tombstones (isIgnored): a deleted feed entry stays deleted (C1);
 *   - anything dated inside the closed period: the numbers a return was filed
 *     from do not move because a vendor-table entry changed (M19);
 *   - a transfer pair either half of which is protected — hand-added or
 *     locked — since resetting one half would double-count or strand the other.
 *
 * Transfers paired between two replayable feed transactions are unmatched:
 * each half comes back as an ordinary transaction, and the next post-sync
 * pass re-pairs the obvious ones (lib/transfers.ts → autoMatchTransfers).
 *
 * Each transaction is replaced atomically — new entry, repoint, delete old —
 * in chunks of one $tx, so a crash mid-way leaves every row either fully old
 * or fully new; nothing is left with no entry at all. A chunk that fails is
 * retried row by row so one unbookable row costs itself, not its neighbours.
 *
 * "Every" means every feed entry in `db`'s workspace: the deletes are
 * bounded by the workspace (lib/db.ts) as well as by the id lists.
 */
export async function rebuildJournalEntries(db: WorkspaceDb): Promise<RebuildResult> {
  const errors: string[] = [];
  let rebuilt = 0;
  const [lockedThrough, all] = await Promise.all([
    booksLockedThrough(db),
    db.transaction.findMany({
      where: { rawPayload: { not: null }, isIgnored: false },
      select: {
        id: true,
        source: true,
        rawPayload: true,
        isPending: true,
        currency: true,
        fxRateToUsd: true,
        date: true,
        description: true,
        transferPairId: true,
        journalEntryId: true,
        journalEntry: { select: { createdAt: true, reversedBy: { select: { id: true } } } },
      },
      orderBy: { date: "asc" },
    }),
  ]);

  const isLockedRow = (t: { date: Date }) =>
    lockedThrough !== null && t.date.getTime() <= lockedThrough.getTime();

  // Pairs with a half that will not be replayed: hand-added (no payload — not
  // in `all`) or locked. Both halves of such a pair stay as they are.
  const manualPaired = await db.transaction.findMany({
    where: { rawPayload: null, transferPairId: { not: null } },
    select: { transferPairId: true },
  });
  const isReversed = (t: RebuildRow) => !!t.journalEntry?.reversedBy;
  const protectedPairs = new Set<string>(manualPaired.map((t) => t.transferPairId!));
  for (const t of all) if (t.transferPairId && (isLockedRow(t) || isReversed(t))) protectedPairs.add(t.transferPairId);

  const skippedLocked = all.filter(isLockedRow).length;
  const skippedReversed = all.filter((t) => !isLockedRow(t) && isReversed(t)).length;
  const rows: RebuildRow[] = all.filter(
    (t) => !isLockedRow(t) && !isReversed(t) && !(t.transferPairId && protectedPairs.has(t.transferPairId))
  );

  // What the company owes its founders apart from the replayed entries: the
  // lines on 2600 of everything else (typed by hand, closed, reversed), each
  // counted from its own day on. The replay then adds each founder loan and
  // draws each repayment down in date order, as the syncs did — rather than
  // repaying again from a balance already repaid, or repaying in February a
  // cost the founder only paid in June.
  const replayed = new Set(rows.map((t) => t.journalEntryId).filter((id): id is string => !!id));
  const onFounders = await db.journalLine.findMany({
    where: { account: { code: DUE_TO_FOUNDERS_CODE } },
    select: { journalEntryId: true, debitCents: true, creditCents: true, journalEntry: { select: { date: true } } },
  });
  const owedOutsideOn = owedByDay(
    onFounders.filter((l) => !replayed.has(l.journalEntryId)).map((l) => ({ date: l.journalEntry.date, cents: l.creditCents - l.debitCents }))
  );
  const ctx = await loadFeedContext(db, { owedToFoundersCents: 0 });
  const beforeRow = (t: RebuildRow) => ctx.categorizer.owedOutside(owedOutsideOn(t.date));

  // Both halves of a replayable pair are in `rows` (a pair with a protected
  // half was excluded whole above); group them into one unit.
  const byPair = new Map<string, RebuildRow[]>();
  const units: Unit[] = [];
  for (const t of rows) {
    if (!t.transferPairId) {
      units.push([t]);
      continue;
    }
    const pair = byPair.get(t.transferPairId);
    if (pair) pair.push(t);
    else {
      const fresh = [t];
      byPair.set(t.transferPairId, fresh);
      units.push(fresh);
    }
  }

  // What the categoriser has counted as owed to the founders moves as lines
  // are worked out; a rolled-back chunk or row puts it back before the retry,
  // or its loans and repayments would count twice (re-sweep #2).
  const categorizer = ctx.categorizer;
  for (let i = 0; i < units.length; i += CHUNK) {
    const chunk = units.slice(i, i + CHUNK);
    const beforeChunk = categorizer.checkpoint();
    try {
      rebuilt += await db.$tx(
        async (tx) => {
          let n = 0;
          for (const unit of chunk) n += await rebuildUnit(tx, unit, ctx, beforeRow);
          return n;
        },
        { timeout: 30_000 }
      );
    } catch {
      beforeChunk();
      for (const unit of chunk) {
        const beforeUnit = categorizer.checkpoint();
        try {
          rebuilt += await db.$tx((tx) => rebuildUnit(tx, unit, ctx, beforeRow));
        } catch (e) {
          beforeUnit();
          errors.push(`${unit.map((t) => t.id).join(" + ")}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }
  return { rebuilt, skippedLocked, skippedReversed, errors };
}

/**
 * Re-books a few feed rows under the current rules, as a rebuild does every
 * one — for a feed that learns something about rows it booked earlier
 * (lib/syncMercury.ts: payments to Mercury's IO card, once the card's own
 * rows book onto 2020). A row that is reversed, matched, locked or deleted
 * is left as it is.
 */
async function rebookFeedRows(db: WorkspaceDb, ids: string[]): Promise<{ rebooked: number; errors: string[] }> {
  if (ids.length === 0) return { rebooked: 0, errors: [] };
  const [lockedThrough, rows] = await Promise.all([
    booksLockedThrough(db),
    db.transaction.findMany({
      where: { id: { in: ids }, rawPayload: { not: null }, isIgnored: false, transferPairId: null },
      select: {
        id: true,
        source: true,
        rawPayload: true,
        isPending: true,
        currency: true,
        fxRateToUsd: true,
        date: true,
        description: true,
        transferPairId: true,
        journalEntryId: true,
        journalEntry: { select: { createdAt: true, reversedBy: { select: { id: true } } } },
      },
    }),
  ]);
  const ctx = await loadFeedContext(db);
  let rebooked = 0;
  const errors: string[] = [];
  for (const t of rows) {
    if (t.journalEntry?.reversedBy || (lockedThrough && t.date.getTime() <= lockedThrough.getTime())) continue;
    try {
      rebooked += await db.$tx((tx) => rebuildUnit(tx, [t], ctx));
    } catch (e) {
      errors.push(`${t.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { rebooked, errors };
}

/**
 * Payments to Mercury's IO card booked from checking before the card was
 * live — as the spend, then — moved onto the card once its whole history has
 * booked (lib/syncWorkspace.ts), so the spend isn't counted twice: once as
 * the lump payment, once as the card's own charges. Runs after every Mercury
 * sync while the card is live, so one that failed to move is tried again
 * (R-M29). One a person matched, reversed, or that sits in the closed period
 * can't be moved; `stuck` says which and why — its spend counts twice until a
 * person settles it, and one unmatched later moves on the next sync.
 */
export async function rebookMercuryIoPayments(
  db: WorkspaceDb
): Promise<{ rebooked: number; errors: string[]; stuck: string[] }> {
  const live = (await db.workspaceSettings.findFirst({ select: { mercuryCardSince: true } }))?.mercuryCardSince;
  if (!live) return { rebooked: 0, errors: [], stuck: [] };
  const card = await db.account.findFirst({ where: { code: MERCURY_CARD_CODE, type: "LIABILITY" }, select: { id: true } });
  if (!card) return { rebooked: 0, errors: [], stuck: [] };
  const [lockedThrough, stale] = await Promise.all([
    booksLockedThrough(db),
    db.transaction.findMany({
      where: {
        source: "MERCURY_CHECKING",
        isIgnored: false,
        rawPayload: { contains: '"fracIoPayment":true' },
        OR: [
          { journalEntry: { is: { lines: { none: { accountId: card.id } } } } },
          // A matched transfer's hidden half has no entry of its own: stuck,
          // and said, not passed over (R-L51).
          { journalEntryId: null, transferPairId: { not: null } },
        ],
      },
      select: { id: true, date: true, description: true, amountCents: true, transferPairId: true, journalEntry: { select: { reversedBy: { select: { id: true } } } } },
    }),
  ]);
  const stuck: string[] = [];
  const movable: string[] = [];
  for (const t of stale) {
    const why = t.transferPairId
      ? "it is matched as a transfer — unmatch it"
      : t.journalEntry?.reversedBy
        ? "it was reversed"
        : lockedThrough && t.date.getTime() <= lockedThrough.getTime()
          ? "it is in the closed period"
          : null;
    if (why) stuck.push(`${t.description} on ${formatDate(t.date)} (${formatUSD(t.amountCents)}): a payment to the IO card that stays as spend because ${why}; the card's own charges now count that spend too.`);
    else movable.push(t.id);
  }
  const r = await rebookFeedRows(db, movable);
  return { rebooked: r.rebooked, errors: r.errors, stuck };
}
