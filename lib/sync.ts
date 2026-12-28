import type { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import {
  brex,
  type BrexAmount,
  type BrexCardTxn,
  type BrexCashTxn,
  type BrexExpense,
} from "@/lib/brex";
import { createJournalEntry, lockForEdit, type JournalLineInput } from "@/lib/journal";
import { buildCategorizer, type Categorizer } from "@/lib/categorize";
import { bookFeedTransaction, bookFeedTransactions, type FeedBooking } from "@/lib/feedBooking";
import { merchantKey } from "@/lib/categorize/normalize";
import { HAS_ATTACHED, moveAttached } from "@/lib/documents";
import { moveLabels } from "@/lib/labels";
import { bankDay, DAY_MS } from "@/lib/period";
import { PAST_PULL_CAP } from "@/lib/http";
import { companyTimeZone } from "@/lib/settings";
import { booksLockedThrough, isLocked, lockError } from "@/lib/lock";
import { companyToday } from "@/lib/companyClock";
import { bookReversal } from "@/lib/journalEdits";
import { publicMessage, Refused } from "@/lib/result";

// Brex sign conventions, verified against real data:
//   CARD feed:
//     - PURCHASE: positive cents (money flows OUT of the card → liability grows)
//     - REFUND: negative cents (money flows BACK to the card → liability shrinks)
//     - COLLECTION ("Payment – Thank you!") / PAYMENT: mirror of a bank-side payment
//       to the card. SKIPPED on this feed; the bank side does the booking to avoid
//       double-counting.
//   CASH feed:
//     - inflow (revenue, customer ACH, rewards): positive cents
//     - outflow (vendor, payroll, card paydown): negative cents
//     - type=PAYMENT with description matching "Brex Card": this IS the card paydown
//       (mirror of card-side COLLECTION). Book DR Brex Card / CR Brex Cash.
// The card feed's positive-for-purchase is the one exception to the ledger's
// money-out-is-negative rule; lib/feedBooking.ts has the consequences.

export type SyncResult = {
  cardCreated: number;
  cashCreated: number;
  cardSkipped: number;
  cashSkipped: number;
  // Pending (still-authorized) card charges from the Expenses API: provisional
  // entries created, updated in place, and pruned once they leave PROCESSING.
  pendingCreated: number;
  pendingUpdated: number;
  pendingRemoved: number;
  errors: string[];
  /**
   * When every fetch succeeded, the moment the pull covered up to — what
   * lastSyncAt is set to. Null when a feed failed to fetch, so the next sync
   * pulls the same window again rather than skipping past a gap (M16).
   */
  fetchedThrough: Date | null;
  /** What the bank says the ledger accounts it feeds hold now (lib/reconcile.ts). */
  reported?: ReportedBalance[];
};

/** A bank's own figure for one ledger account, in that account's currency's minor units. */
export type ReportedBalance = { accountId: string; cents: number; currency: string; asOf: string };

export type SyncOptions = {
  /** Pull rows from this instant on; omitted means the whole history. */
  since?: Date;
  /**
   * Whether the credential this sync was started with is still the saved one
   * (lib/syncWorkspace.ts builds it). Left out by a caller that has none saved
   * to compare with: a script, a test.
   */
  current?: () => Promise<boolean>;
};

/**
 * Whether the credential a sync was started with has been replaced or removed
 * since. Every feed asks just before it books, and says so and holds its
 * cursor when it has: a pull runs for minutes on a first import, and an owner
 * who pasted another company's token and disconnected on noticing must not
 * find that company's history booked into these books all the same. A read
 * that fails counts as changed: nothing books on a credential nobody can vouch for.
 */
export async function credentialChanged(
  opts: SyncOptions,
  res: { errors: string[]; fetchedThrough: Date | null },
  credential: string
): Promise<boolean> {
  if (!opts.current) return false;
  if (await opts.current().catch(() => false)) return false;
  res.errors.push(`The ${credential} changed while this sync ran; nothing was booked from it.`);
  res.fetchedThrough = null;
  return true;
}

export type BrexCtx = {
  brexCard: string;
  brexCash: string;
  categorizer: Categorizer;
};

/** A chart row as the feeds' booking contexts read it; type and isCash where a feed checks an account's shape. */
export type AccountRow = { id: string; code: string; currency: string; type?: string; isCash?: boolean };

/** The Brex booking context from an already-loaded chart; throws if the chart lacks its accounts. */
export function brexCtxFrom(accounts: AccountRow[], categorizer: Categorizer): BrexCtx {
  const byCode = new Map(accounts.map((a) => [a.code, a.id]));
  for (const c of ["2000", "1010"]) {
    if (!byCode.get(c)) throw new Error(`Missing required account code: ${c}`);
  }
  return { brexCard: byCode.get("2000")!, brexCash: byCode.get("1010")!, categorizer };
}

export async function loadAccountsAndCategorizer(
  db: WorkspaceDb,
  opts: { owedToFoundersCents?: number } = {}
): Promise<{ accounts: AccountRow[]; categorizer: Categorizer }> {
  const [accounts, categorizer] = await Promise.all([
    db.account.findMany({
      select: { id: true, code: true, currency: true, type: true, isCash: true },
      orderBy: { code: "asc" },
    }),
    buildCategorizer(db, opts),
  ]);
  return { accounts, categorizer };
}

async function loadContext(db: WorkspaceDb): Promise<BrexCtx> {
  const { accounts, categorizer } = await loadAccountsAndCategorizer(db);
  return brexCtxFrom(accounts, categorizer);
}

// A row with no date is refused (thrown, caught per row below; a Refused, so
// its words reach the Integrations row) rather than stamped with the moment it
// was imported — that made a first import
// non-deterministic and a rebuild unable to reproduce it (L16).
//
// A cash row is dated when it posted: that is when the bank balance moved. A
// card charge is dated when it was made (initiated), as its pending entry is
// and as a card statement lists it — the deduction date on a cash basis —
// so a charge made on Dec 30 that posts on Jan 2 stays in December instead of
// leaving the closed year when it settles (sweep S29).
function dateOf(t: { id: string; posted_at_date?: string | null; initiated_at_date?: string | null }, prefer: "posted" | "initiated" = "posted"): Date {
  const s = prefer === "initiated" ? t.initiated_at_date || t.posted_at_date : t.posted_at_date || t.initiated_at_date;
  if (!s) throw new Refused(`${t.id}: no posted or initiated date`);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new Refused(`${t.id}: unreadable date ${s}`);
  return d;
}

/**
 * Throws for an amount in another currency than USD: Brex's ledger accounts
 * are USD, and its minor units booked as cents would be off by the rate
 * (R-L38). Thrown per row, so the row is said and not booked.
 */
function usdOnly(amount: { currency?: string | null } | null | undefined, id: string): void {
  const currency = (amount?.currency || "USD").toUpperCase();
  if (currency !== "USD") throw new Refused(`${id}: in ${currency}, not USD — not booked; record it by hand.`);
}

export function cardLinesFor(t: BrexCardTxn, ctx: BrexCtx): JournalLineInput[] | null {
  const cents = t.amount?.amount ?? 0;
  if (cents === 0) return null;
  const type = (t.type || "PURCHASE").toUpperCase();
  const desc = t.description || t.merchant?.raw_descriptor || type;
  const abs = Math.abs(cents);

  // A payment onto the card is always booked from the bank that paid it: Brex
  // cash's PAYMENT feed (cashLinesFor) or Meow's paydown detection (syncMeow).
  // Booking it here too would count it twice.
  if (type === "COLLECTION" || type === "PAYMENT") return null;

  if (type === "REFUND" || type === "CHARGEBACK") {
    // A refund reverses the purchase, so it goes back to the purchase's
    // category — and so does a disputed charge Brex gave back (S40).
    const exp = ctx.categorizer.outflow(desc);
    return [
      { accountId: ctx.brexCard, debitCents: abs },
      { accountId: exp, creditCents: abs },
    ];
  }
  // No amount to the categoriser on the card, as for Ramp's and Mercury's
  // card rows: a merchant that shares a founder's name is not the company
  // repaying that founder, nor a credit from one a loan (makeCategorizer → owed).
  if (cents < 0) {
    // Money onto the card that Brex doesn't call a refund: a rewards credit, a
    // statement adjustment. Money in, so the inflow table decides (cashback →
    // 4100, else 4990 for a person) rather than a vendor lookup that can't
    // match (L16).
    return [
      { accountId: ctx.brexCard, debitCents: abs },
      { accountId: ctx.categorizer.inflow(desc), creditCents: abs },
    ];
  }

  const exp = ctx.categorizer.outflow(desc, type === "FEE" ? "5900" : undefined);
  return [
    { accountId: exp, debitCents: abs },
    { accountId: ctx.brexCard, creditCents: abs },
  ];
}

export function cashLinesFor(t: BrexCashTxn, ctx: BrexCtx): JournalLineInput[] | null {
  const cents = t.amount?.amount ?? 0;
  if (cents === 0) return null;
  const type = (t.type || "").toUpperCase();
  const desc = t.description || type || "Brex Checking";
  const abs = Math.abs(cents);

  // Brex types the autopay BREX_CARD_PAYMENT; a payment typed PAYMENT says
  // so in its words (S35).
  if (type === "BREX_CARD_PAYMENT" || (type === "PAYMENT" && /brex\s*card/i.test(desc))) {
    // Money out of checking onto the card pays it down; money back from the
    // card to checking (a credit balance returned) runs the other way. Before,
    // both were booked as a paydown, misstating each by twice the amount (A3-19).
    return cents < 0
      ? [
          { accountId: ctx.brexCard, debitCents: abs },
          { accountId: ctx.brexCash, creditCents: abs },
        ]
      : [
          { accountId: ctx.brexCash, debitCents: abs },
          { accountId: ctx.brexCard, creditCents: abs },
        ];
  }

  if (cents > 0) {
    return [
      { accountId: ctx.brexCash, debitCents: abs },
      { accountId: ctx.categorizer.inflow(desc, undefined, abs), creditCents: abs },
    ];
  }

  const exp = ctx.categorizer.outflow(desc, undefined, abs);
  return [
    { accountId: exp, debitCents: abs },
    { accountId: ctx.brexCash, creditCents: abs },
  ];
}

// The card amount in the card's billing currency — what belongs on the Brex
// Card liability. Falls back to the purchase/original amount if absent.
function expenseAmount(e: BrexExpense): BrexAmount | null {
  return e.billing_amount ?? e.purchased_amount ?? e.original_amount ?? null;
}

function expenseDescription(e: BrexExpense): string {
  return e.merchant?.raw_descriptor || e.memo || "Pending card charge";
}

// The day the card was used, in the company's zone (S36): Brex gives an
// instant here, where the settled feed gives a calendar date.
function expenseDateOf(e: BrexExpense, timeZone: string): Date {
  const s = e.purchased_at || e.updated_at;
  if (!s) throw new Refused(`${e.id}: no purchased or updated date`);
  if (Number.isNaN(Date.parse(s))) throw new Refused(`${e.id}: unreadable date ${s}`);
  return bankDay(s, timeZone);
}

/**
 * How long a pending charge is kept when the Expenses pull can't say whether
 * it is still pending (S39). Charges settle in days; a pending row past this
 * is almost certainly settled, and keeping it would count it twice beside the
 * settled one. A charge that really is still pending simply reappears.
 */
const PENDING_MAX_DAYS = 14;

/**
 * Settles what can no longer be checked: the pending rows older than
 * PENDING_MAX_DAYS — or all of them (`maxDays` 0), when Brex is disconnected.
 * Files move to the settled charge, as on any settle.
 */
export async function pruneStalePendingCardRows(
  db: WorkspaceDb,
  res: Pick<SyncResult, "pendingRemoved" | "errors">,
  maxDays = PENDING_MAX_DAYS,
  now = new Date()
): Promise<void> {
  const rows = await db.transaction.findMany({
    where: { source: "BREX_CARD", isPending: true, isIgnored: false },
    select: { externalId: true, date: true },
  });
  const cutoff = now.getTime() - maxDays * DAY_MS;
  const keep = new Set(rows.filter((t) => maxDays > 0 && t.date.getTime() >= cutoff).map((t) => t.externalId!));
  await settlePendingCardRows(db, keep, res);
}

// A pending card charge is always authorized spend — book it like a settled
// PURCHASE in cardLinesFor: DR the expense category, CR the Brex Card liability,
// and with no amount to the categoriser, as there.
export function pendingCardLinesFor(e: BrexExpense, ctx: BrexCtx): JournalLineInput[] | null {
  const cents = expenseAmount(e)?.amount ?? 0;
  if (cents <= 0) return null;
  const exp = ctx.categorizer.outflow(expenseDescription(e));
  return [
    { accountId: exp, debitCents: cents },
    { accountId: ctx.brexCard, creditCents: cents },
  ];
}

export async function existingExternalIds(db: TenantDb, externalIds: string[]): Promise<Set<string>> {
  if (externalIds.length === 0) return new Set();
  const rows = await db.transaction.findMany({
    where: { externalId: { in: externalIds } },
    select: { externalId: true },
  });
  return new Set(rows.map((r) => r.externalId!));
}

// Pending card charges come from the Expenses API, not the transactions feed —
// the latter only ever returns settled transactions. Each PROCESSING card
// expense gets a provisional `isPending` entry, booked like a normal purchase.
// Every sync re-reconciles: amounts are updated in place, and once a charge
// leaves PROCESSING — it settled, or was declined / canceled — its provisional
// entry is dropped. A settled charge is then re-booked, permanently, by the
// settled-transactions feed, so it is never double-counted.
//
// Tombstoned rows (isIgnored) are left out entirely: neither re-booked nor
// pruned. Before that filter, a deleted pending charge came back on the next
// sync as an entry with no visible row (deep review C1); and one still
// pending at Brex, booked again under the tombstone's externalId, failed on
// the unique key at every sync, with the database's words on the row. Except
// the ones settlePendingCardRows hid to hold somebody's files or labels: if
// Brex still lists the charge (it was disconnected and came back, or a failed
// pull aged it out), the row returns with what it holds.
async function syncPendingCardExpenses(
  db: WorkspaceDb,
  token: string,
  ctx: BrexCtx,
  res: SyncResult,
  timeZone: string,
  opts: SyncOptions = {}
): Promise<void> {
  let expenses: BrexExpense[];
  try {
    const pulled = await brex.listPendingCardExpenses(token);
    // A disconnect meanwhile has settled the pending rows for good
    // (disconnectBrex prunes them all): none is booked again after it.
    if (await credentialChanged(opts, res, "Brex token")) return;
    expenses = pulled.items;
    res.errors.push(...pulled.rejected.map((r) => `pending ${r}`));
    // A truncated pending list would prune every charge past the cap as
    // "settled"; leave the set alone in that case.
    if (pulled.truncated) {
      res.errors.push("pending card expenses: more than the pull cap; left as they were.");
      await pruneStalePendingCardRows(db, res);
      return;
    }
  } catch (e) {
    // Leave recent pending entries alone on a fetch failure — pruning them
    // would wipe every pending charge on a transient API error — but not the
    // old ones: a token without the expenses scope fails every time, and
    // those would otherwise stand beside their settled rows for good (S39).
    res.errors.push(
      `pending card expenses: ${e instanceof Error ? e.message : String(e)}`
    );
    await pruneStalePendingCardRows(db, res);
    return;
  }

  const existing = await db.transaction.findMany({
    where: { source: "BREX_CARD", isPending: true, AND: { OR: [{ isIgnored: false }, HELD] } },
    select: { id: true, externalId: true, journalEntryId: true, amountCents: true, date: true, description: true },
  });
  const priorByExternalId = new Map(existing.map((t) => [t.externalId!, t]));
  // Every row already stored for these charges, tombstones included.
  const stored = await existingExternalIds(db, expenses.map((e) => `brex_card_pending_${e.id}`));
  const seen = new Set<string>();
  const lockedThrough = await booksLockedThrough(db);

  for (const e of expenses) {
    if ((e.expense_type ?? "CARD").toUpperCase() !== "CARD") continue;
    const externalId = `brex_card_pending_${e.id}`;
    try {
      usdOnly(expenseAmount(e), e.id);
      const lines = pendingCardLinesFor(e, ctx);
      // Nothing to book — an authorisation cut to $0 — so a row booked for
      // it earlier is not still pending at its old amount: left out of
      // `seen`, it goes the way of a settled one below.
      if (!lines) continue;
      seen.add(externalId);
      const date = expenseDateOf(e, timeZone);
      const description = expenseDescription(e);
      const amount = expenseAmount(e);
      const amountCents = amount?.amount ?? 0;
      const currency = amount?.currency ?? "USD";
      const prior = priorByExternalId.get(externalId);
      if (!prior && stored.has(externalId)) continue; // a tombstone

      if (!prior) {
        await bookFeedTransaction(db, {
          externalId,
          source: "BREX_CARD",
          date,
          description,
          amountCents,
          currency,
          rawPayload: e,
          isPending: true,
          lines,
        });
        res.pendingCreated++;
        continue;
      }

      const unchanged =
        !!prior.journalEntryId &&
        prior.amountCents === amountCents &&
        prior.date.getTime() === date.getTime() &&
        prior.description === description;
      if (unchanged) continue;
      // Not rewritten inside the closed period: a pending charge's amount
      // there waits for the settled row, which replaces it (R-M35, S29).
      if (isLocked(prior.date, lockedThrough) || isLocked(date, lockedThrough)) continue;

      // Update in place: keep the Transaction row stable, rebuild its entry.
      await db.$tx(async (tx) => {
        const je = await createJournalEntry({ date, memo: description, lines }, tx);
        await tx.transaction.update({
          where: { id: prior.id },
          data: {
            date,
            description,
            amountCents,
            currency,
            rawPayload: JSON.stringify(e),
            journalEntryId: je.id,
            isIgnored: false,
          },
        });
        if (prior.journalEntryId) {
          await tx.journalEntry.delete({ where: { id: prior.journalEntryId } });
        }
      });
      res.pendingUpdated++;
    } catch (err) {
      // A refusal (a currency, a date, a line) in its words; a database
      // error is logged and said plainly, not shown as Prisma's text (S58).
      res.errors.push(`pending ${e.id}: ${publicMessage(err, `[sync] brex pending ${e.id}`)}`);
    }
  }

  await settlePendingCardRows(db, seen, res);
}

/**
 * The second half of a pending sync, on its own so verify:ledger can drive it
 * without Brex: every provisional row whose charge is not in `stillPending`
 * leaves the books.
 */
export async function settlePendingCardRows(
  db: WorkspaceDb,
  stillPending: Set<string>,
  res: Pick<SyncResult, "pendingRemoved" | "errors">,
  // The clock the 45-day window below is measured from; verify:ledger passes
  // a fixed one so its dated rows don't age out of the window one day.
  now = new Date()
): Promise<void> {
  const priorByExternalId = new Map(
    (
      await db.transaction.findMany({
        where: { source: "BREX_CARD", isPending: true, isIgnored: false },
        select: { id: true, externalId: true, journalEntryId: true, amountCents: true, date: true, description: true },
      })
    ).map((t) => [t.externalId!, t])
  );
  // Drop provisional entries whose charge is no longer pending (settled,
  // declined, or canceled) — they're absent from the current PROCESSING set.
  // Paperwork attached while the charge was pending (the moment the receipt
  // is in hand) moves to the settled card row; Documents hang off the
  // Transaction with ON DELETE CASCADE, so deleting the row first would take
  // the files with it (sweep S1). When no settled row is found yet, the
  // pending row stays as a hidden tombstone, without its entry, holding the
  // files until a later sync finds the settled row (below).
  //
  // Inside the closed period a pending row leaves only for the settled row
  // that takes its place, dated the same day (card rows are dated when made,
  // S29). With none — declined, cancelled — the closed period keeps it, and a
  // reversal dated today takes it off the books, as any correction there is
  // made; the row is hidden, keeping its files (R-M35).
  //
  // `taken`: settled rows that took a pending one's place in this run. Two
  // rides of one price, settled together, are two rows, each due its own
  // class and files.
  const taken = new Set<string>();
  for (const [externalId, prior] of priorByExternalId) {
    if (stillPending.has(externalId)) continue;
    let replacedBy: string | undefined;
    try {
      await db.$tx(async (tx) => {
        const found = await settledTwinOf(tx, { ...prior, externalId }, taken);
        // Both held, so a class being set on either right now is waited for, not lost.
        await lockForEdit(tx, { transactionIds: [prior.id, ...(found ? [found.id] : [])] });
        const lockedThrough = await booksLockedThrough(tx);
        // In the closed period a pending row is deleted only for the settled
        // row that is its own: one that already took another pending charge's
        // place in this run is another purchase from the same merchant, and a
        // declined charge matched to it would leave the closed period without
        // the reversal that says so.
        const twin = found && isLocked(prior.date, lockedThrough) && found.claimed ? null : found;
        replacedBy = twin?.id;
        if (isLocked(prior.date, lockedThrough) && !twin) {
          const today = await companyToday(tx);
          const locked = await lockError(tx, today);
          if (locked) throw new Refused(locked);
          if (prior.journalEntryId) {
            const entry = await tx.journalEntry.findUniqueOrThrow({ where: { id: prior.journalEntryId }, include: { lines: true } });
            await bookReversal(tx, entry, today);
          }
          await tx.transaction.update({ where: { id: prior.id }, data: { isIgnored: true } });
          return;
        }
        // Files, notes, or a class, location or tag someone put on it (lib/labels.ts).
        const kept = await tx.transaction.count({ where: { id: prior.id, ...HOLDS_WORK } });
        if (kept > 0) {
          if (!twin) {
            await tx.transaction.update({
              where: { id: prior.id },
              data: { isIgnored: true, journalEntryId: null },
            });
            if (prior.journalEntryId) {
              await tx.journalEntry.delete({ where: { id: prior.journalEntryId } });
            }
            return;
          }
          await moveAttached(tx, prior.id, twin.id);
          if (twin.sure) await moveLabels(tx, prior.id, twin.id);
        }
        await tx.transaction.delete({ where: { id: prior.id } });
        if (prior.journalEntryId) {
          await tx.journalEntry.delete({ where: { id: prior.journalEntryId } });
        }
      });
      if (replacedBy) taken.add(replacedBy);
      res.pendingRemoved++;
    } catch (err) {
      res.errors.push(`pending prune ${externalId}: ${publicMessage(err, `[sync] brex pending prune ${externalId}`)}`);
    }
  }

  // Tombstones from the step above, still holding files, notes or labels: the
  // settled row may have posted since. Give up after 45 days (a declined charge
  // never posts); they then stay on the hidden row, recoverable by an operator.
  const orphans = await db.transaction.findMany({
    where: {
      source: "BREX_CARD",
      isPending: true,
      date: { gte: new Date(now.getTime() - 45 * DAY_MS) },
      ...HELD,
    },
    select: { id: true, externalId: true, amountCents: true, date: true, description: true },
  });
  for (const orphan of orphans) {
    let replacedBy: string | undefined;
    try {
      await db.$tx(async (tx) => {
        const twin = await settledTwinOf(tx, { ...orphan, externalId: orphan.externalId ?? "" }, taken);
        if (!twin) return;
        replacedBy = twin.id;
        await lockForEdit(tx, { transactionIds: [orphan.id, twin.id] });
        await moveAttached(tx, orphan.id, twin.id);
        if (twin.sure) await moveLabels(tx, orphan.id, twin.id);
        await tx.transaction.delete({ where: { id: orphan.id } });
      });
      if (replacedBy) taken.add(replacedBy);
    } catch (err) {
      res.errors.push(`pending files ${orphan.externalId}: ${publicMessage(err, `[sync] brex pending files ${orphan.externalId}`)}`);
    }
  }
}

/** A pending charge with something of a person's on it, which the settled row must get. */
const HOLDS_WORK = {
  OR: [...HAS_ATTACHED.OR, { classId: { not: null } }, { locationId: { not: null } }, { tags: { some: {} } }],
} satisfies Prisma.TransactionWhereInput;

/** One hidden until its settled row posts, holding that. Nobody can delete a pending charge, so a hidden one with work on it is only ever this. */
const HELD = { isIgnored: true, journalEntryId: null, ...HOLDS_WORK } satisfies Prisma.TransactionWhereInput;

/**
 * The settled card transaction a pending charge became, or null when none can
 * be told apart. Brex gives the settled row a new id and posts it at the
 * posting date, often for a different amount (a tip, a hotel hold), so the
 * match is: the expense id when the card row carries one; otherwise the same
 * merchant within 30 % of the amount, closest first; otherwise the only
 * settled charge of exactly that amount in the window. `sure` is false for
 * that last one more than a week off: it may be another purchase altogether.
 * A file or a note can be moved off it again; a class would have moved money on a report.
 * Of one merchant's, a row not in `taken` comes first, however close the amounts;
 * `claimed` says the one returned is in it all the same (an expense-id match never is:
 * that row is this charge's own).
 */
async function settledTwinOf(
  tx: TenantDb,
  pending: { externalId: string; amountCents: number; date: Date; description: string },
  taken: ReadonlySet<string>
): Promise<{ id: string; sure: boolean; claimed: boolean } | null> {
  const expenseId = pending.externalId.replace(/^brex_card_pending_/, "");
  const candidates = await tx.transaction.findMany({
    where: {
      source: "BREX_CARD",
      isPending: false,
      isIgnored: false,
      amountCents: { gt: 0 },
      date: {
        gte: new Date(pending.date.getTime() - 3 * DAY_MS),
        lte: new Date(pending.date.getTime() + 30 * DAY_MS),
      },
    },
    select: { id: true, amountCents: true, date: true, description: true, rawPayload: true },
    take: 1000,
  });

  const byExpense = candidates.find((c) => {
    try {
      return c.rawPayload !== null && (JSON.parse(c.rawPayload) as { expense_id?: unknown }).expense_id === expenseId;
    } catch {
      return false;
    }
  });
  if (byExpense) return { id: byExpense.id, sure: true, claimed: false };

  const key = merchantKey(pending.description);
  const tolerance = Math.max(100, Math.round(pending.amountCents * 0.3));
  const sameMerchant = key
    ? candidates
        .filter((c) => merchantKey(c.description) === key && Math.abs(c.amountCents - pending.amountCents) <= tolerance)
        .sort(
          (a, b) =>
            Number(taken.has(a.id)) - Number(taken.has(b.id)) ||
            Math.abs(a.amountCents - pending.amountCents) - Math.abs(b.amountCents - pending.amountCents) ||
            Math.abs(a.date.getTime() - pending.date.getTime()) - Math.abs(b.date.getTime() - pending.date.getTime())
        )
    : [];
  if (sameMerchant.length > 0) return { id: sameMerchant[0].id, sure: true, claimed: taken.has(sameMerchant[0].id) };

  const exact = candidates.filter((c) => c.amountCents === pending.amountCents);
  return exact.length === 1
    ? { id: exact[0].id, sure: Math.abs(exact[0].date.getTime() - pending.date.getTime()) <= 7 * DAY_MS, claimed: taken.has(exact[0].id) }
    : null;
}

export async function syncBrex(db: WorkspaceDb, token: string, opts: SyncOptions = {}): Promise<SyncResult> {
  const startedAt = new Date();
  const res: SyncResult = {
    cardCreated: 0,
    cashCreated: 0,
    cardSkipped: 0,
    cashSkipped: 0,
    pendingCreated: 0,
    pendingUpdated: 0,
    pendingRemoved: 0,
    errors: [],
    fetchedThrough: startedAt,
  };
  const ctx = await loadContext(db);
  // Holds the cursor (lastSyncAt) where it was, so the next sync pulls the
  // same window again: a feed that failed to fetch, or a row that failed to
  // book for a reason that may pass (sweep S11). Once lastSyncAt moved past a
  // row, nothing would ever pull it again.
  const fetchFailed = () => {
    res.fetchedThrough = null;
  };

  const [cardTxnsResult, cashAccountsResult] = await Promise.allSettled([
    brex.listCardTransactions(token, opts.since),
    brex.listCashAccounts(token),
  ]);

  const cardTxns = cardTxnsResult.status === "fulfilled" ? cardTxnsResult.value.items : [];
  if (cardTxnsResult.status === "rejected") {
    fetchFailed();
    res.errors.push(
      `card txns: ${cardTxnsResult.reason instanceof Error ? cardTxnsResult.reason.message : String(cardTxnsResult.reason)}`
    );
  } else {
    res.errors.push(...cardTxnsResult.value.rejected.map((r) => `card ${r}`));
    if (cardTxnsResult.value.truncated) {
      fetchFailed();
      res.errors.push(`card txns: ${PAST_PULL_CAP}`);
    }
  }

  const cashAccounts =
    cashAccountsResult.status === "fulfilled" ? cashAccountsResult.value : [];
  // Every Brex cash account books to 1010, so the bank's figure for 1010 is
  // their sum — when every one of them reported a USD balance (sweep S9).
  if (
    cashAccounts.length > 0 &&
    cashAccounts.every((a) => a.current_balance && a.current_balance.currency.toUpperCase() === "USD")
  ) {
    res.reported = [
      {
        accountId: ctx.brexCash,
        cents: cashAccounts.reduce((sum, a) => sum + a.current_balance!.amount, 0),
        currency: "USD",
        asOf: startedAt.toISOString(),
      },
    ];
  }
  if (cashAccountsResult.status === "rejected") {
    fetchFailed();
    res.errors.push(
      `cash accounts: ${cashAccountsResult.reason instanceof Error ? cashAccountsResult.reason.message : String(cashAccountsResult.reason)}`
    );
  }

  const cardExisting = await existingExternalIds(
    db,
    cardTxns.map((t) => `brex_card_${t.id}`)
  );
  const cardBookings: FeedBooking[] = [];
  for (const t of cardTxns) {
    const externalId = `brex_card_${t.id}`;
    if (cardExisting.has(externalId)) {
      res.cardSkipped++;
      continue;
    }
    // The same id twice in one pull (a page shifting under a long cursor
    // walk) is one row, not a duplicate-key error (A3-25).
    cardExisting.add(externalId);
    try {
      usdOnly(t.amount, t.id);
      const lines = cardLinesFor(t, ctx);
      if (!lines) {
        res.cardSkipped++;
        continue;
      }
      cardBookings.push({
        externalId,
        source: "BREX_CARD",
        date: dateOf(t, "initiated"),
        description: t.description || t.merchant?.raw_descriptor || t.type || "Card txn",
        amountCents: t.amount?.amount ?? 0,
        currency: t.amount?.currency ?? "USD",
        rawPayload: t,
        lines,
      });
    } catch (e) {
      res.errors.push(`card ${t.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (await credentialChanged(opts, res, "Brex token")) return res;
  const cardWrite = await bookFeedTransactions(db, cardBookings);
  res.cardCreated += cardWrite.created;
  res.errors.push(...cardWrite.errors.map((e) => `card ${e.externalId}: ${e.error}`));
  if (cardWrite.retry) fetchFailed();

  const cashTxnLists = await Promise.all(
    cashAccounts.map(async (a) => {
      try {
        const pulled = await brex.listCashTransactions(token, a.id, opts.since);
        res.errors.push(...pulled.rejected.map((r) => `cash ${r}`));
        if (pulled.truncated) {
          fetchFailed();
          res.errors.push(`cash ${a.id}: ${PAST_PULL_CAP}`);
        }
        return { id: a.id, items: pulled.items };
      } catch (e) {
        fetchFailed();
        res.errors.push(`cash ${a.id}: ${e instanceof Error ? e.message : String(e)}`);
        return { id: a.id, items: [] as BrexCashTxn[] };
      }
    })
  );

  const allCashTxns = cashTxnLists.flatMap((l) => l.items.map((t) => ({ ...t, cash_account_id: t.cash_account_id ?? l.id })));
  const cashExisting = await existingExternalIds(
    db,
    allCashTxns.map((t) => `brex_cash_${t.id}`)
  );
  const cashBookings: FeedBooking[] = [];
  for (const t of allCashTxns) {
    const externalId = `brex_cash_${t.id}`;
    if (cashExisting.has(externalId)) {
      res.cashSkipped++;
      continue;
    }
    cashExisting.add(externalId);
    try {
      usdOnly(t.amount, t.id);
      const lines = cashLinesFor(t, ctx);
      if (!lines) {
        res.cashSkipped++;
        continue;
      }
      cashBookings.push({
        externalId,
        source: "BREX_CASH",
        providerAccountId: t.cash_account_id,
        date: dateOf(t),
        description: t.description || t.type || "Cash txn",
        amountCents: t.amount?.amount ?? 0,
        currency: t.amount?.currency ?? "USD",
        rawPayload: t,
        lines,
      });
    } catch (e) {
      res.errors.push(`cash ${t.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (await credentialChanged(opts, res, "Brex token")) return res;
  const cashWrite = await bookFeedTransactions(db, cashBookings);
  res.cashCreated += cashWrite.created;
  res.errors.push(...cashWrite.errors.map((e) => `cash ${e.externalId}: ${e.error}`));
  if (cashWrite.retry) fetchFailed();

  await syncPendingCardExpenses(db, token, ctx, res, await companyTimeZone(db), opts);

  return res;
}
