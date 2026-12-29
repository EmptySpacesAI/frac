import { Prisma } from "@prisma/client";
import type { TenantDb } from "@/lib/db";
import { Refused } from "@/lib/result";
import { formatUSD } from "@/lib/money";

export type JournalLineInput = {
  accountId: string;
  // Always the USD reporting amount — this is what the entry balances on.
  debitCents?: number;
  creditCents?: number;
  memo?: string | null;
  // Foreign-currency lines only. Omit entirely for USD-denominated lines;
  // null there means "native == reporting". See docs/wise.md.
  nativeCurrency?: string | null;
  nativeDebitCents?: number | null;
  nativeCreditCents?: number | null;
  fxRateToUsd?: number | null;
};

class UnbalancedJournalError extends Refused {
  constructor(public debits: number, public credits: number) {
    super(`Journal not balanced: debits ${formatUSD(debits)}, credits ${formatUSD(credits)}`);
  }
}

// Both journal errors are refusals: their words are for the person (lib/result.ts).
export class InvalidJournalLineError extends Refused {}

/**
 * The shape every line must have before it reaches the database: a `-100`
 * debit against a `-100` credit "balances". The schema's CHECK constraints on
 * the cents and native columns refuse the same shapes, but with a database
 * error; this throws InvalidJournalLineError with a message fit for a toast.
 */
export function validateJournalLines(lines: JournalLineInput[]): void {
  if (lines.length < 2) {
    throw new InvalidJournalLineError("A journal entry needs at least two lines.");
  }
  for (const l of lines) {
    const debit = l.debitCents ?? 0;
    const credit = l.creditCents ?? 0;
    if (!Number.isInteger(debit) || !Number.isInteger(credit)) {
      throw new InvalidJournalLineError("Amounts must be whole cents.");
    }
    if (debit < 0 || credit < 0) {
      throw new InvalidJournalLineError("Amounts can't be negative — swap the side instead.");
    }
    if (debit > 0 && credit > 0) {
      throw new InvalidJournalLineError("A line is either a debit or a credit, not both.");
    }
    if (debit === 0 && credit === 0) {
      throw new InvalidJournalLineError("Each line needs a debit or a credit.");
    }
    const hasNative =
      l.nativeDebitCents != null || l.nativeCreditCents != null || l.fxRateToUsd != null;
    if (hasNative !== (l.nativeCurrency != null)) {
      throw new InvalidJournalLineError(
        "A foreign-currency line needs its currency and its native amount together."
      );
    }
    if (hasNative) {
      const nd = l.nativeDebitCents ?? 0;
      const nc = l.nativeCreditCents ?? 0;
      if (!Number.isInteger(nd) || !Number.isInteger(nc) || nd < 0 || nc < 0) {
        throw new InvalidJournalLineError("Native amounts must be whole, non-negative minor units.");
      }
      if ((nd > 0) !== (debit > 0) || (nc > 0) !== (credit > 0)) {
        throw new InvalidJournalLineError("A native amount must sit on the same side as its USD amount.");
      }
    }
  }
}

// Creates a balanced journal entry. Throws if debits != credits.
//
// Balance is checked on the USD reporting amounts only — a journal entry cannot
// balance across currencies, so the native amounts ride along as metadata and
// are deliberately not summed.
//
// `db` is the workspace's client, or the `tx` inside its $tx when the entry has
// to commit together with something else. `createdAt` is for the rebuild,
// which replaces an entry and must not make it look newly landed
// (lib/lock.ts → landedSince).
export async function createJournalEntry(
  input: {
    date: Date;
    memo?: string | null;
    lines: JournalLineInput[];
    createdAt?: Date;
    /** The caller's reference, unique per company (lib/manual.ts, S70). */
    clientReference?: string | null;
  },
  db: TenantDb
) {
  validateJournalLines(input.lines);
  let debits = 0;
  let credits = 0;
  for (const l of input.lines) {
    debits += l.debitCents ?? 0;
    credits += l.creditCents ?? 0;
  }
  if (debits !== credits || debits === 0) {
    throw new UnbalancedJournalError(debits, credits);
  }

  return db.journalEntry.create({
    data: {
      date: input.date,
      memo: input.memo ?? null,
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
      ...(input.clientReference ? { clientReference: input.clientReference } : {}),
      lines: {
        create: input.lines.map((l) => ({
          accountId: l.accountId,
          debitCents: l.debitCents ?? 0,
          creditCents: l.creditCents ?? 0,
          memo: l.memo ?? null,
          nativeCurrency: l.nativeCurrency ?? null,
          nativeDebitCents: l.nativeDebitCents ?? null,
          nativeCreditCents: l.nativeCreditCents ?? null,
          fxRateToUsd: l.fxRateToUsd ?? null,
        })),
      },
    },
    select: { id: true },
  });
}

/**
 * Row locks for an edit, taken inside its transaction before it reads what it
 * will change (R-M14): the transactions first, in id order, then the entries —
 * the order every edit takes them in, so two can't deadlock. A second edit of
 * the same rows then waits for the first and reads what it wrote (READ
 * COMMITTED reads afresh each statement), instead of both acting on what was
 * there before — a delete removing the entry a pairing had just made the
 * transfer's, a split rewriting lines a pairing had replaced, a reversal
 * mirroring lines a recategorize had moved. `entryIds` brings in the
 * transactions booked on them; `lineIds` the entries they belong to.
 */
export async function lockForEdit(
  tx: TenantDb,
  rows: { transactionIds?: string[]; entryIds?: string[]; lineIds?: string[] }
): Promise<void> {
  const lineIds = [...new Set(rows.lineIds ?? [])];
  const viaLines = lineIds.length
    ? await tx.$queryRaw<Array<{ id: string }>>`SELECT DISTINCT "journalEntryId" AS "id" FROM "JournalLine" WHERE "JournalLine"."workspaceId" = current_workspace_id() AND "id" IN (${Prisma.join(lineIds)})`
    : [];
  const entryIds = [...new Set([...(rows.entryIds ?? []), ...viaLines.map((r) => r.id)])].sort();
  const viaEntries = entryIds.length
    ? await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Transaction" WHERE "Transaction"."workspaceId" = current_workspace_id() AND "journalEntryId" IN (${Prisma.join(entryIds)})`
    : [];
  const transactionIds = [...new Set([...(rows.transactionIds ?? []), ...viaEntries.map((r) => r.id)])].sort();
  if (transactionIds.length) {
    await tx.$queryRaw`SELECT 1 FROM "Transaction" WHERE "Transaction"."workspaceId" = current_workspace_id() AND "id" IN (${Prisma.join(transactionIds)}) ORDER BY "id" FOR UPDATE`;
  }
  if (entryIds.length) {
    await tx.$queryRaw`SELECT 1 FROM "JournalEntry" WHERE "JournalEntry"."workspaceId" = current_workspace_id() AND "id" IN (${Prisma.join(entryIds)}) ORDER BY "id" FOR UPDATE`;
  }
}

/**
 * lockForEdit for a rule's sweep of bank-feed lines that runs inside an edit
 * already holding its own row locks (lib/categorize/rules.ts): the same rows,
 * transactions then entries, but those another edit holds are passed over
 * rather than waited for. Waiting, out of lockForEdit's order, would
 * deadlock two people teaching the same counterparty at once, each sweeping
 * the other's line; and a line someone is editing is theirs to decide.
 * Returns the lines whose transaction and entry are now locked.
 */
export async function lockFreeLines(tx: TenantDb, lineIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(lineIds)];
  if (ids.length === 0) return new Set();
  const lines = await tx.$queryRaw<Array<{ id: string; entryId: string }>>`
    SELECT "id", "journalEntryId" AS "entryId" FROM "JournalLine" WHERE "JournalLine"."workspaceId" = current_workspace_id() AND "id" IN (${Prisma.join(ids)})`;
  const entryIds = [...new Set(lines.map((l) => l.entryId))];
  if (entryIds.length === 0) return new Set();
  // A feed line's entry has its transaction; one whose transaction another
  // edit holds is left out here, before its entry is tried.
  const txnLocked = await tx.$queryRaw<Array<{ entryId: string }>>`
    SELECT "journalEntryId" AS "entryId" FROM "Transaction" WHERE "Transaction"."workspaceId" = current_workspace_id() AND "journalEntryId" IN (${Prisma.join(entryIds)})
    ORDER BY "id" FOR UPDATE SKIP LOCKED`;
  const free = [...new Set(txnLocked.map((t) => t.entryId))].sort();
  if (free.length === 0) return new Set();
  const entryLocked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "JournalEntry" WHERE "JournalEntry"."workspaceId" = current_workspace_id() AND "id" IN (${Prisma.join(free)}) ORDER BY "id" FOR UPDATE SKIP LOCKED`;
  const locked = new Set(entryLocked.map((e) => e.id));
  return new Set(lines.filter((l) => locked.has(l.entryId)).map((l) => l.id));
}
