import type { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { accountOption, bankOfAccount, categorySide, DUE_TO_FOUNDERS_CODE, isCashAccount, isFeedBank, pickBankLine, UNCATEGORIZED_CODES } from "@/lib/accounts";
import { apportion, type Share } from "@/lib/documentMath";
import { MONEY_OUT } from "@/lib/feedSigns";
import { deleteEntry, otherSideProblem, splitTransactionIn } from "@/lib/journalEdits";
import { lockForEdit } from "@/lib/journal";
import { booksLockedThrough, isLocked, lockError } from "@/lib/lock";
import { addTransactionIn, manualDateError } from "@/lib/manual";
import { formatUSD, parseMoneyInput } from "@/lib/money";
import { DAY_MS } from "@/lib/period";
import { likeText } from "@/lib/likeText";
import { Refused, fail } from "@/lib/result";
import { paidByDocument, payableLines, PAYING_TRANSACTION, type PayingTransaction, type Settlement, type Way } from "@/lib/settlements";
import { clearingAmong } from "@/lib/tools/accounts";

// Paying an invoice or a bill: the same rules both ways round. Either points
// at bank money the books already have (matchPayment, which books nothing) or
// at a transaction typed in here for money no bank will report
// (recordPayment). What a payment is worth is lib/settlements.ts.

// ── What writing one checks, either kind ─────────────────────────────────────

/** Optional words, trimmed; refused when longer than `max`. */
export function trimmed(s: string | null | undefined, max: number, what: string): string | null {
  const t = s?.trim() || null;
  if (t && t.length > max) throw new Refused(`${what} is too long: ${max.toLocaleString("en-US")} characters at most.`);
  return t;
}

/** A document's own day is one the books take by hand (`today` is the company's own, lib/companyClock.ts), and it falls due on or after it, within five years. */
export function checkDates(noun: DocumentKind["noun"], date: Date, dueDate: Date, today: Date): void {
  const bad = manualDateError(date, today);
  if (bad) throw new Refused(bad);
  if (Number.isNaN(dueDate.getTime()) || dueDate.getTime() < date.getTime()) throw new Refused(`The due date can't be before the ${noun}'s own date.`);
  if (dueDate.getTime() - date.getTime() > 5 * 366 * DAY_MS) throw new Refused("That due date is more than five years away. Check the year.");
}

/**
 * Two people with the same document open: the second to save would write
 * over what the first changed without having seen it. `seen` is the row's
 * `updatedAt` as the form loaded it; a caller that sends none (an assistant,
 * the API) is taken at its word.
 */
export function refuseChangedSince(noun: DocumentKind["noun"], updatedAt: Date, seen: Date | undefined): void {
  if (seen && seen.getTime() !== updatedAt.getTime()) {
    throw new Refused(`This ${noun} has been changed since you opened it. Reload to see it as it is now, then make your change again.`);
  }
}

// Above this many documents, naming each one costs more than reading every payment.
const SETTLE_BY_ID_MOST = 1000;

/**
 * The payments behind a list of documents. `narrowed`: the list is a few of
 * the company's (one, a customer's, a page), so only theirs are read; the
 * whole register reads them all in one go.
 */
export function settledFor(k: DocumentKind, db: TenantDb, rows: Array<{ id: string }>, narrowed: boolean): Promise<Settlement[]> {
  return narrowed && rows.length <= SETTLE_BY_ID_MOST ? k.settlements(db, rows.map((r) => r.id)) : k.settlements(db);
}

// ── Paying one ───────────────────────────────────────────────────────────────

/** One document, its row locked: every change to it, and every payment on it, waits its turn there. */
type LockedDocument = {
  id: string;
  status: string;
  totalCents: number;
  shares: Share[];
  /** What a payment typed in for it is called in the books. */
  label: string;
};

/** What differs between an invoice and a bill: lib/invoices.ts and lib/bills.ts each give one. */
export type DocumentKind = {
  way: Way;
  noun: "invoice" | "bill";
  /** The bank row that pays it. */
  money: "deposit" | "payment";
  /** A payment typed in here names its entry with this, so taking it off takes the money with it. */
  recorded: string;
  lock(tx: TenantDb, id: string): Promise<LockedDocument>;
  /** `apart`: accounts whose share has to be filed to them, whatever the bank row was: the sales tax, the goods for stock. */
  read(db: TenantDb, id: string): Promise<{ date: Date; totalCents: number; shares: Share[]; apart: string[] } | null>;
  settlements(db: TenantDb, ids?: string[]): Promise<Settlement[]>;
  /** The documents each of these transactions pays. */
  paidBy(db: TenantDb, transactionIds: string[]): Promise<string[]>;
  notPaying(id: string): Prisma.TransactionWhereInput;
  add(tx: TenantDb, id: string, transactionId: string, amountCents: number, feeCents: number): Promise<string>;
  transactionOf(db: TenantDb, paymentId: string): Promise<string | null>;
  remove(tx: TenantDb, paymentId: string): Promise<void>;
};

export async function paidOn(k: DocumentKind, db: TenantDb, id: string): Promise<number> {
  return paidByDocument(await k.settlements(db, [id])).get(id) ?? 0;
}

/** An account the document is booked to may have been archived since: nothing more can be filed there, and this says which one to bring back. */
export async function refuseArchived(k: DocumentKind, tx: TenantDb, shares: Share[]): Promise<void> {
  const a = await tx.account.findFirst({ where: { id: { in: shares.map((s) => s.accountId) }, isArchived: true }, select: { code: true, name: true } });
  if (a) throw new Refused(`${a.code} ${a.name}, which this ${k.noun} is booked to, is archived. Restore it on the Chart of accounts first.`);
}

function refuseUnpayable(k: DocumentKind, status: string): void {
  if (status === "VOID") throw new Refused("It's void, so it can't be paid.");
  if (status !== "ISSUED") throw new Refused(`Issue it before matching a ${k.money} to it.`);
}

/**
 * The category side a bank row is left with once a payment's `parts` are
 * filed by the document's accounts: the parts, what the payment didn't take
 * of the lines that can pay, and, whole, the lines that pay nothing (money
 * that went to a card or back to an owner). A split replaces the whole side,
 * so leaving those out would come to less than the row and be refused.
 */
export function refiledLines(t: PayingTransaction, way: Way, takes: Settlement["takes"], parts: Share[]): Share[] {
  const taken = new Map(takes.map((x) => [x.lineId, x.amountCents]));
  const paying = payableLines(t, way);
  const pays = new Set(paying.map((l) => l.id));
  const lines = t.journalEntry?.lines ?? [];
  const aside = categorySide(lines, pickBankLine(t.source, lines, t.amountCents))
    .filter((l) => !pays.has(l.id))
    .map((l) => ({ accountId: l.accountId, amountCents: way === "IN" ? l.creditCents : l.debitCents }));
  const rest = paying.map((l) => ({ accountId: l.accountId, amountCents: l.amountCents - (taken.get(l.id) ?? 0) }));
  return [...[...aside, ...rest].filter((r) => r.amountCents > 0), ...parts];
}

/** Files what the bank row brought by the document's own accounts, leaving any of it that paid something else where it was. */
async function refile(k: DocumentKind, tx: TenantDb, transactionId: string, takes: Settlement["takes"], parts: Share[]): Promise<void> {
  const t = await tx.transaction.findUniqueOrThrow({ where: { id: transactionId }, select: PAYING_TRANSACTION });
  await splitTransactionIn(tx, transactionId, refiledLines(t, k.way, takes, parts));
}

/**
 * Says bank money in the books paid a document, or `amountCents` of it. Books
 * nothing: it was filed when the bank sent it, and stays the one record of
 * the money. `refile` also moves it to the accounts the document is booked to,
 * for a row nobody had categorised, or one that holds sales tax. `feeCents`:
 * what the processor kept, for a payout whose sales were imported, so that
 * the rest of the invoice isn't owed for ever (lib/settlements.ts).
 */
export async function matchPayment(
  k: DocumentKind,
  db: WorkspaceDb,
  input: { documentId: string; transactionId: string; amountCents?: number; feeCents?: number; refile?: boolean }
): Promise<{ ok: true; amountCents: number; openCents: number } | { ok: false; error: string }> {
  try {
    return await db.$tx(async (tx) => {
      // The transaction first, as every edit of one takes it; the document after.
      await lockForEdit(tx, { transactionIds: [input.transactionId] });
      const doc = await k.lock(tx, input.documentId);
      refuseUnpayable(k, doc.status);
      const t = await tx.transaction.findUnique({ where: { id: input.transactionId }, select: PAYING_TRANSACTION });
      if (!t) throw new Refused(k.way === "IN" ? "Deposit not found." : "Payment not found.");
      const lines = payableLines(t, k.way);
      if (lines.length === 0) {
        throw new Refused(
          k.way === "IN"
            ? "That isn't a deposit that can pay an invoice: it was money out, a transfer, still pending, or reversed."
            : "That isn't a payment that can pay a bill: it was money in, a transfer, still pending, or reversed."
        );
      }
      const locked = await lockError(tx, t.journalEntry!.date);
      if (locked) throw new Refused(locked);
      const others = await k.paidBy(tx, [t.id]);
      if (others.includes(doc.id)) throw new Refused(`That ${k.money} is already matched to this ${k.noun}. Take it off to change the amount.`);
      const settled = await k.settlements(tx, [doc.id, ...others]);
      const open = doc.totalCents - (paidByDocument(settled).get(doc.id) ?? 0);
      if (open <= 0) throw new Refused("It's already paid in full.");
      const available = lines.reduce((s, l) => s + l.amountCents, 0) - settled.filter((s) => s.transaction.id === t.id).reduce((n, s) => n + s.bankCents, 0);
      if (available <= 0) throw new Refused(`All of that ${k.money} is already matched to other ${k.noun}s.`);
      const amountCents = input.amountCents ?? Math.min(open, available);
      if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Refused("Enter an amount above zero.");
      if (amountCents > open) throw new Refused(`Only ${formatUSD(open)} of it is still owed.`);
      if (amountCents > available) throw new Refused(`Only ${formatUSD(available)} of that ${k.money} is left to match.`);
      const feeCents = input.feeCents ?? 0;
      const clearing = input.refile || feeCents !== 0 ? await clearingAmong(tx, lines.map((l) => l.accountId)) : new Set<string>();
      if (feeCents !== 0) {
        if (!Number.isInteger(feeCents) || feeCents < 0) throw new Refused("A fee is an amount above zero.");
        if (k.way !== "IN" || !lines.every((l) => clearing.has(l.accountId))) {
          throw new Refused("Only a payout whose sales were imported can have had a fee kept from it: the import is what put the fee in the books. Split this deposit into the sale and the fee instead.");
        }
        if (amountCents < available) throw new Refused(`${formatUSD(available)} of that deposit is free, so nothing was kept from it. Match more of it first.`);
        if (amountCents + feeCents > open) throw new Refused(`Only ${formatUSD(open)} of it is still owed, the fee included.`);
      }
      if (input.refile) {
        await refuseArchived(k, tx, doc.shares);
        if (clearing.size > 0) {
          throw new Refused(`That ${k.money} is on the clearing account of a tool whose file was imported, which already counted it. Match it without filing it by this ${k.noun}'s lines.`);
        }
      }
      const made = await k.add(tx, doc.id, t.id, amountCents, feeCents);
      if (input.refile) {
        const mine = (await k.settlements(tx, [doc.id])).find((s) => s.paymentId === made)!;
        await refile(k, tx, t.id, mine.takes, apportion(doc.shares, doc.totalCents - open, amountCents));
      }
      return { ok: true as const, amountCents, openCents: open - amountCents - feeCents };
    });
  } catch (e) {
    return fail(e);
  }
}

/**
 * Records money no bank will report: cash, a check on an account Frac doesn't
 * see, an owner who paid or was paid personally. This one does write to the
 * books, the only thing on an invoice or a bill that does, because nothing
 * else will: a transaction for the money, filed to the document's accounts.
 * Refused for a bank that is connected, whose own row will arrive.
 */
export async function recordPayment(
  k: DocumentKind,
  db: WorkspaceDb,
  input: { documentId: string; date: Date; amountCents: number; fundsAccountId: string; clientReference: string }
): Promise<{ ok: true; openCents: number } | { ok: false; error: string }> {
  const clientReference = `${k.recorded}${input.clientReference}`;
  try {
    return await db.$tx(async (tx) => {
      const doc = await k.lock(tx, input.documentId);
      const settled = await k.settlements(tx, [doc.id]);
      const paid = paidByDocument(settled).get(doc.id) ?? 0;
      const open = doc.totalCents - paid;
      // Read under the document's lock, so a second press waits for the first and finds it.
      const entries = settled.flatMap((s) => (s.transaction.journalEntry ? [s.transaction.journalEntry.id] : []));
      if ((await tx.journalEntry.count({ where: { id: { in: entries }, clientReference } })) > 0) return { ok: true as const, openCents: Math.max(0, open) };
      refuseUnpayable(k, doc.status);
      if (open <= 0) throw new Refused("It's already paid in full.");
      if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) throw new Refused("Enter an amount above zero.");
      if (input.amountCents > open) throw new Refused(`Only ${formatUSD(open)} of it is still owed.`);
      await refuseFedBank(k, tx, input.fundsAccountId);
      await refuseArchived(k, tx, doc.shares);
      const transactionId = await addTransactionIn(tx, {
        direction: k.way,
        date: input.date,
        description: doc.label.slice(0, 200),
        fundsAccountId: input.fundsAccountId,
        parts: apportion(doc.shares, paid, input.amountCents),
        clientReference,
      });
      await k.add(tx, doc.id, transactionId, input.amountCents, 0);
      return { ok: true as const, openCents: open - input.amountCents };
    });
  } catch (e) {
    return fail(e);
  }
}

/**
 * Where a payment typed in here may have come from or gone to: cash and the
 * banks, in US dollars, and what an owner is owed back when they paid (or
 * kept) it personally. Both the invoice's page and the bill's offer these.
 */
export async function paymentFunds(db: TenantDb) {
  const accounts = await db.account.findMany({
    where: { isArchived: false, currency: "USD", OR: [{ type: "ASSET" }, { code: DUE_TO_FOUNDERS_CODE }] },
    orderBy: { code: "asc" },
    select: { id: true, code: true, name: true, type: true, isCash: true },
  });
  return accounts.filter((a) => a.type !== "ASSET" || isCashAccount(a)).map(accountOption);
}

/** A payment whose money moved in closed books, whose accrual figures have it. */
export const paidInClosed = (lockedThrough: Date) => ({ transaction: { journalEntry: { date: { lte: lockedThrough } } } });

/** A card whose own feed is connected: its charge arrives by itself, as a connected bank's payment does. */
async function cardIsFed(tx: TenantDb, account: { code: string; name: string; type: string; isCash: boolean }): Promise<boolean> {
  if (account.type !== "LIABILITY") return false;
  const bank = bankOfAccount(account.code, account);
  if (bank !== "brex" && bank !== "ramp" && bank !== "mercury") return false;
  const s = await tx.workspaceSettings.findFirst({ select: { brexUserToken: true, rampClientSecret: true, mercuryApiToken: true } });
  return Boolean(bank === "brex" ? s?.brexUserToken : bank === "ramp" ? s?.rampClientSecret : s?.mercuryApiToken);
}

/** A bank or card whose own feed will bring this money in: typing it in as well books it twice. */
async function refuseFedBank(k: DocumentKind, tx: TenantDb, accountId: string): Promise<void> {
  const account = await tx.account.findUnique({ where: { id: accountId }, select: { id: true, code: true, name: true, type: true, isCash: true, isArchived: true, currency: true } });
  if (!account) throw new Refused(k.way === "IN" ? "Pick where the money went." : "Pick what it was paid from.");
  // The shared rule knows every connected bank, a SimpleFIN link's included.
  // It is asked only of a US-dollar bank: it also refuses another currency,
  // which isn't a feed's doing and is refused in its own words when the
  // transaction is written (lib/manual.ts).
  const dollars = (account.currency || "USD").toUpperCase() === "USD";
  const fed =
    (dollars && (isFeedBank(account) || isCashAccount(account)) && (await otherSideProblem(tx, account, undefined, "MANUAL")) !== null) ||
    (await cardIsFed(tx, account));
  if (fed && !account.isArchived) {
    throw new Refused(`${account.name} is connected, so this will arrive by itself and would be counted twice. Match it once the bank sends it.`);
  }
}

/**
 * Takes a payment off. Bank money stays in the books as it is. A payment that
 * was typed in here goes altogether, its transaction with it: left behind, it
 * would count a second time when the right one is put in.
 */
export async function removePayment(k: DocumentKind, db: WorkspaceDb, paymentId: string): Promise<{ ok: true; deletedTransaction: boolean } | { ok: false; error: string }> {
  try {
    const transactionId = await k.transactionOf(db, paymentId);
    if (!transactionId) throw new Refused("Payment not found. It may have been taken off already.");
    const t = await db.transaction.findUniqueOrThrow({
      where: { id: transactionId },
      select: { source: true, journalEntry: { select: { id: true, clientReference: true } } },
    });
    if (t.source === "MANUAL" && t.journalEntry?.clientReference?.startsWith(k.recorded) && (await k.paidBy(db, [transactionId])).length === 1) {
      const r = await deleteEntry(db, t.journalEntry.id);
      return r.ok ? { ok: true, deletedTransaction: true } : r;
    }
    await db.$tx(async (tx) => {
      await lockForEdit(tx, { transactionIds: [transactionId] });
      const now = await tx.transaction.findUnique({ where: { id: transactionId }, select: { date: true, journalEntry: { select: { date: true } } } });
      const locked = now ? await lockError(tx, now.journalEntry?.date ?? now.date) : null;
      if (locked) throw new Refused(locked);
      await k.remove(tx, paymentId);
    });
    return { ok: true, deletedTransaction: false };
  } catch (e) {
    return fail(e);
  }
}

/** Bank money a document could be matched to. */
export type Candidate = {
  id: string;
  date: Date;
  description: string;
  /** What of it isn't matched to another yet. */
  availableCents: number;
  accounts: string[];
  /** Comes to exactly what is owed. */
  exact: boolean;
  /** Whether it can be filed by the document's own accounts, and whether that would change anything. */
  refile: "no" | "offer" | "suggest";
  /** On the clearing account of a tool whose sales were imported: what is missing from it can be the fee it kept. */
  imported: boolean;
};

const CANDIDATES_READ = 400;
const CANDIDATES_SHOWN = 40;

/**
 * Bank rows that could have paid a document: the ones for exactly what is
 * owed first, however old, then the newest. `search`: words on the bank's
 * line, or an amount, for one further back than the list goes.
 */
export async function candidatesFor(k: DocumentKind, db: TenantDb, documentId: string, search?: string): Promise<Candidate[]> {
  const doc = await k.read(db, documentId);
  if (!doc) return [];
  const [lockedThrough, paid] = await Promise.all([booksLockedThrough(db, { view: true }), paidOn(k, db, documentId)]);
  const open = doc.totalCents - paid;
  const could: Prisma.TransactionWhereInput = {
    AND: [k.way === "OUT" ? MONEY_OUT : { NOT: MONEY_OUT }, k.notPaying(documentId)],
    isIgnored: false,
    isPending: false,
    transferPairId: null,
    journalEntry: { reversedBy: { is: null }, ...(lockedThrough ? { date: { gt: lockedThrough } } : {}) },
    // It may be paid before it is written up; a quarter is early enough.
    date: { gte: new Date(doc.date.getTime() - 92 * DAY_MS) },
  };
  const read = (where: Prisma.TransactionWhereInput, take: number) =>
    db.transaction.findMany({ where: { AND: [could, where] }, orderBy: [{ date: "desc" }, { id: "desc" }], take, select: PAYING_TRANSACTION });
  // Either sign: which one is money out is the feed's business, and `could` has asked.
  const of = (cents: number): Prisma.TransactionWhereInput => ({ amountCents: { in: [cents, -cents] } });
  const words = search?.trim();
  const amount = words ? parseMoneyInput(words) : null;
  // The newest, and the exact ones on their own: a busy shop's February deposit is thousands of rows down by December.
  const [exact, newest] = await Promise.all([
    words ? [] : read(of(open), CANDIDATES_SHOWN),
    read(words ? { OR: [{ description: { contains: likeText(words), mode: "insensitive" } }, ...(amount ? [of(amount)] : [])] } : {}, CANDIDATES_READ),
  ]);
  const rows = [...new Map([...exact, ...newest].map((t) => [t.id, t])).values()];
  const used = new Map<string, number>();
  for (const s of await k.settlements(db, await k.paidBy(db, rows.map((t) => t.id)))) {
    used.set(s.transaction.id, (used.get(s.transaction.id) ?? 0) + s.bankCents);
  }
  const names = new Map((await db.account.findMany({ select: { id: true, code: true, name: true } })).map((a) => [a.id, a]));
  const own = new Set(doc.shares.map((s) => s.accountId));
  const payable = new Map(rows.map((t) => [t.id, payableLines(t, k.way)]));
  const clearing = await clearingAmong(db, [...payable.values()].flatMap((lines) => lines.map((l) => l.accountId)));
  const out: Candidate[] = [];
  for (const t of rows) {
    if (isLocked(t.journalEntry!.date, lockedThrough)) continue;
    const lines = payable.get(t.id)!;
    const availableCents = lines.reduce((s, l) => s + l.amountCents, 0) - (used.get(t.id) ?? 0);
    if (availableCents <= 0) continue;
    // A split can only replace categories that are all on one side.
    const otherSide = t.journalEntry!.lines.filter((l) => (k.way === "IN" ? l.debitCents : l.creditCents) > 0).length > 1;
    const filed = own.size === 1 && lines.every((l) => own.has(l.accountId));
    const undecided = lines.some((l) => UNCATEGORIZED_CODES.has(names.get(l.accountId)?.code ?? ""));
    const missing = doc.apart.some((id) => !lines.some((l) => l.accountId === id));
    // A payout whose sales were imported: filed as sales, they would be in the books twice.
    const imported = lines.some((l) => clearing.has(l.accountId));
    out.push({
      id: t.id,
      date: t.date,
      description: t.description,
      availableCents,
      accounts: [...new Set(lines.map((l) => `${names.get(l.accountId)?.code} ${names.get(l.accountId)?.name}`))],
      exact: availableCents === open,
      refile: otherSide || filed || imported ? "no" : undecided || missing ? "suggest" : "offer",
      imported: lines.every((l) => clearing.has(l.accountId)),
    });
  }
  return out.sort((a, b) => Number(b.exact) - Number(a.exact)).slice(0, CANDIDATES_SHOWN);
}

export type PaymentRow = {
  id: string;
  transactionId: string;
  date: Date;
  description: string;
  matchedCents: number;
  /** Less than was matched when the transaction changed since; nothing when it no longer counts. */
  amountCents: number;
  /** Of that, what the processor kept. */
  feeCents: number;
  recorded: boolean;
  /** On the transaction, which taking off a recorded payment deletes. */
  notes: number;
  locked: boolean;
};

export async function paymentsOn(k: DocumentKind, db: TenantDb, id: string): Promise<PaymentRow[]> {
  const [settled, lockedThrough] = await Promise.all([k.settlements(db, [id]), booksLockedThrough(db, { view: true })]);
  const entries = settled.flatMap((s) => (s.transaction.journalEntry ? [s.transaction.journalEntry.id] : []));
  const recorded = new Set(
    (await db.journalEntry.findMany({ where: { id: { in: entries }, clientReference: { startsWith: k.recorded } }, select: { id: true } })).map((e) => e.id)
  );
  const notes = new Map(
    (await db.transactionNote.groupBy({ by: ["transactionId"], where: { transactionId: { in: settled.map((s) => s.transaction.id) } }, _count: { _all: true } })).map((n) => [n.transactionId, n._count._all])
  );
  return settled.map((s) => ({
    id: s.paymentId, transactionId: s.transaction.id, date: s.date, description: s.transaction.description,
    matchedCents: s.matchedCents, amountCents: s.amountCents, feeCents: s.amountCents - s.bankCents,
    recorded: s.transaction.source === "MANUAL" && recorded.has(s.transaction.journalEntry?.id ?? ""),
    notes: notes.get(s.transaction.id) ?? 0,
    locked: isLocked(s.date, lockedThrough),
  }));
}
