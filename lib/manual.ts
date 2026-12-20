import { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { createJournalEntry, type JournalLineInput } from "@/lib/journal";
import { lockError } from "@/lib/lock";
import { isCashAccount, RAMP_CARD_CODE } from "@/lib/accounts";
import { Refused, fail } from "@/lib/result";
import { FAR_PAST } from "@/lib/period";
import { reservedPrefix } from "@/lib/ownEntries";
import { otherSideProblem } from "@/lib/journalEdits";

// What the bank feeds cannot carry, written by hand. See docs/bookkeeping.md → "The books,
// beyond the feeds". Both take a Date already parsed by the action
// (lib/period.ts → parseInputDate), never a string.

type Created = { ok: true; id: string; repeated?: boolean } | { ok: false; error: string };

/**
 * The entry a caller already booked under `clientReference`, if any — a
 * retried call gets it back instead of booking twice (S70). Also called after
 * a unique-index clash, when two retries raced.
 */
async function alreadyBooked(db: WorkspaceDb, clientReference: string | undefined) {
  if (!clientReference) return null;
  return db.journalEntry.findFirst({
    where: { clientReference },
    select: { id: true, transaction: { select: { id: true } } },
  });
}

// The app's own entries are found by theirs (lib/ownEntries.ts): a caller's
// reference like one would be read as it.
function referenceError(clientReference: string | undefined): string | null {
  const prefix = reservedPrefix(clientReference);
  return prefix ? `References starting with "${prefix}" are reserved — pick another.` : null;
}

function isReferenceClash(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

/**
 * Why a hand-entered date can't be used, or null (S51). Not before 2000 —
 * "All time" starts there, so the balance sheet and the P&L would disagree —
 * and not after tomorrow: a future-dated row is saved and then listed nowhere
 * until its day comes. Tomorrow, because a founder east of UTC is already in it.
 */
export function manualDateError(date: Date): string | null {
  const now = new Date();
  if (Number.isNaN(date.getTime())) return "That isn't a date.";
  if (date.getTime() < FAR_PAST.getTime()) return "That's before 2000 — check the year.";
  const tomorrow = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 23, 59, 59, 999);
  if (date.getTime() > tomorrow) return "That date is in the future. Add it on the day it happens.";
  return null;
}

export type ManualEntryInput = {
  date: Date;
  memo: string;
  clientReference?: string;
  lines: Array<{ accountId: string; debitCents: number; creditCents: number; memo?: string | null }>;
};

/** The debit/credit grid: opening balances, a SAFE converting, a correction. */
export async function createManualEntry(db: WorkspaceDb, input: ManualEntryInput): Promise<Created> {
  const badDate = manualDateError(input.date) ?? referenceError(input.clientReference);
  if (badDate) return { ok: false, error: badDate };
  const before = await alreadyBooked(db, input.clientReference);
  if (before) return { ok: true, id: before.id, repeated: true };
  try {
    return { ok: true, id: await db.$tx((tx) => createManualEntryIn(tx, input)) };
  } catch (e) {
    const raced = isReferenceClash(e) ? await alreadyBooked(db, input.clientReference) : null;
    if (raced) return { ok: true, id: raced.id, repeated: true };
    return fail(e);
  }
}

/**
 * createManualEntry inside the caller's transaction: what a recurring entry
 * books (lib/recurring.ts). Its reference is the app's own, so a reserved one
 * is fine here. Returns the entry's id; throws Refused for what it refuses.
 */
export async function createManualEntryIn(tx: TenantDb, input: ManualEntryInput): Promise<string> {
  const badDate = manualDateError(input.date);
  if (badDate) throw new Refused(badDate);
  const locked = await lockError(tx, input.date);
  if (locked) throw new Refused(locked);
  await checkEntryAccounts(tx, input.lines.map((l) => l.accountId));
  const je = await createJournalEntry(
    {
      date: input.date,
      memo: input.memo,
      clientReference: input.clientReference,
      lines: input.lines.map((l) => ({
        accountId: l.accountId,
        debitCents: l.debitCents,
        creditCents: l.creditCents,
        memo: l.memo || null,
      })),
    },
    tx
  );
  return je.id;
}

/** Refuses accounts a hand-written entry can't be on: gone, archived, or not in dollars. */
export async function checkEntryAccounts(tx: TenantDb, accountIds: string[]): Promise<void> {
  const ids = [...new Set(accountIds)];
  const accounts = await tx.account.findMany({
    where: { id: { in: ids } },
    select: { id: true, code: true, name: true, isArchived: true, currency: true },
  });
  if (accounts.length !== ids.length) throw new Refused("One or more accounts not found.");
  const archived = accounts.find((a) => a.isArchived);
  if (archived) throw new Refused(`Account ${archived.code} ${archived.name} is archived.`);
  // The grid is US dollars: a line on a foreign-currency account would
  // carry no native amount, and the account would drift from the bank's
  // own balance — as for addTransaction (A5-30, R-L54).
  const foreign = accounts.find((a) => (a.currency || "USD").toUpperCase() !== "USD");
  if (foreign) {
    throw new Refused(`${foreign.code} ${foreign.name} holds ${foreign.currency}, and a journal entry here is in US dollars — let its feed bring the transaction in.`);
  }
}

export type AddTransactionInput = {
  direction: "OUT" | "IN";
  date: Date;
  description: string;
  amountCents: number;
  /** A bank, the card, or 2600 Due to Founders when a founder paid personally. */
  fundsAccountId: string;
  /** What it was for: usually an expense or income account. */
  categoryAccountId: string;
  /** The caller's reference: a repeat returns the transaction already added (S70). */
  clientReference?: string;
};

/**
 * A transaction the feeds don't have, in founder language: money out or in,
 * what for, from where. Books DR category / CR funds (money out) or the
 * reverse, and records a MANUAL transaction beside the feed's, so it shows up
 * on the Transactions page like everything else. The founder-paid case is the
 * one that matters most: incorporation, the registered agent, the domain —
 * paid personally before the bank account existed — land in Due to Founders
 * until the company pays them back.
 */
export async function addTransaction(db: WorkspaceDb, input: AddTransactionInput): Promise<Created> {
  const { categoryAccountId, amountCents, ...rest } = input;
  const before = await alreadyBooked(db, input.clientReference);
  if (before?.transaction) return { ok: true, id: before.transaction.id, repeated: true };
  if (before) return { ok: false, error: "That reference is already used by a journal entry — pick another." };
  const reserved = referenceError(input.clientReference);
  if (reserved) return { ok: false, error: reserved };
  try {
    const id = await db.$tx((tx) => addTransactionIn(tx, { ...rest, parts: [{ accountId: categoryAccountId, amountCents }] }));
    return { ok: true, id };
  } catch (e) {
    const raced = isReferenceClash(e) ? await alreadyBooked(db, input.clientReference) : null;
    if (raced?.transaction) return { ok: true, id: raced.transaction.id, repeated: true };
    return fail(e);
  }
}

/** Refuses accounts money can't move between by hand: what a transaction went through, and what it was for. */
export async function checkTransactionAccounts(
  tx: TenantDb,
  { direction, fundsAccountId, parts }: { direction: "OUT" | "IN"; fundsAccountId: string; parts: Array<{ accountId: string }> }
): Promise<void> {
  if (parts.some((p) => p.accountId === fundsAccountId)) throw new Refused("Pick a different account for what it was for.");
  const partIds = [...new Set(parts.map((p) => p.accountId))];
  const accounts = await tx.account.findMany({
    where: { id: { in: [fundsAccountId, ...partIds] }, isArchived: false },
    select: { id: true, type: true, code: true, name: true, isCash: true, isArchived: true, currency: true },
  });
  const funds = accounts.find((a) => a.id === fundsAccountId);
  const categories = accounts.filter((a) => a.id !== fundsAccountId);
  if (!funds || categories.length !== partIds.length) throw new Refused("One or more accounts not found.");
  // A bank (a cash account), a card or other liability, or 2600 Due to
  // Founders — what the dialog offers. A non-cash asset is not somewhere
  // money moves through, and the entry would have no bank side.
  const throughMoney = (funds.type === "ASSET" && isCashAccount(funds)) || funds.type === "LIABILITY";
  if (!throughMoney) {
    throw new Refused("Money moves through a bank, a card, or a founder — not that account.");
  }
  // Money onto the Ramp card is a payment, which Ramp books itself while
  // connected (lib/syncRamp.ts): one by hand pays the card twice (R-L49).
  // A charge by hand is offered for merging with Ramp's (lib/duplicates.ts).
  const ontoRampCard = categories.some((c) => c.code === RAMP_CARD_CODE) || (funds.code === RAMP_CARD_CODE && direction === "IN");
  if (ontoRampCard && (await tx.workspaceSettings.findFirst({ select: { rampClientSecret: true } }))?.rampClientSecret) {
    throw new Refused("Ramp is connected and books its card's payments itself — this would pay the card twice.");
  }
  // The amount is US dollars; in a foreign-currency account — either
  // side — it would carry no native amount, and the account would drift
  // from the bank's own balance (A5-30).
  const foreign = [funds, ...categories].find((a) => (a.currency || "USD").toUpperCase() !== "USD");
  if (foreign) {
    throw new Refused(`${foreign.name} holds ${foreign.currency}, and this takes US dollars — let its feed bring the transaction in.`);
  }
  // What it was for, by the rule a category pick on a feed row obeys: not
  // a bank whose feed is connected — "SVB → Mercury" typed here counted
  // the money twice once Mercury's feed brought its side in.
  for (const c of categories) {
    const problem = await otherSideProblem(tx, c, funds.id, "MANUAL");
    if (problem) throw new Refused(problem);
  }
}

/**
 * addTransaction inside the caller's transaction, with what it was for in one
 * or more parts: a payment recorded against an invoice is its sales and its
 * sales tax (lib/invoices.ts). Its reference is the app's own, so a reserved
 * one is fine here. Returns the transaction's id; throws Refused
 * for what it refuses.
 */
export async function addTransactionIn(
  tx: TenantDb,
  input: Omit<AddTransactionInput, "categoryAccountId" | "amountCents"> & { parts: Array<{ accountId: string; amountCents: number }> }
): Promise<string> {
  const { direction, date, description, fundsAccountId, parts } = input;
  const badDate = manualDateError(date);
  if (badDate) throw new Refused(badDate);
  const locked = await lockError(tx, date);
  if (locked) throw new Refused(locked);
  await checkTransactionAccounts(tx, input);
  const amountCents = parts.reduce((s, p) => s + p.amountCents, 0);
  const fundsLine: JournalLineInput = direction === "OUT" ? { accountId: fundsAccountId, creditCents: amountCents } : { accountId: fundsAccountId, debitCents: amountCents };
  const partLines = parts.map((p) => (direction === "OUT" ? { accountId: p.accountId, debitCents: p.amountCents } : { accountId: p.accountId, creditCents: p.amountCents }));
  const je = await createJournalEntry(
    {
      date,
      memo: description,
      lines: direction === "OUT" ? [...partLines, fundsLine] : [fundsLine, ...partLines],
      clientReference: input.clientReference,
    },
    tx
  );
  const t = await tx.transaction.create({
    data: {
      source: "MANUAL",
      date,
      description,
      amountCents: direction === "OUT" ? -amountCents : amountCents,
      rawPayload: null,
      journalEntryId: je.id,
    },
    select: { id: true },
  });
  return t.id;
}
