import type { TenantDb } from "@/lib/db";
import { categorySide, DUE_TO_FOUNDERS_CODE, pickBankLine } from "@/lib/accounts";
import { CARD_PAYMENT_CODES } from "@/lib/categorize/decide";
import { moneyWentOut } from "@/lib/feedSigns";

// Which bank money paid which invoice or bill, and how much of it counts.
//
// A payment row only points at a transaction. The transaction stays the one
// record of the money: it was booked when the bank sent it (or someone typed
// it in), and pointing an invoice at it books nothing, so the income can't
// be counted twice. How much a payment is worth is worked out here every time
// rather than stored as settled, because the transaction can change after: a
// split, a reversal, a deposit matched as a transfer instead. Every reader
// (an invoice's status, "Who owes you", the accrual statements) takes the
// figure from here, so they can't disagree.

/** What a payment needs to know of its transaction. */
export const PAYING_TRANSACTION = {
  id: true,
  source: true,
  date: true,
  description: true,
  amountCents: true,
  isIgnored: true,
  isPending: true,
  transferPairId: true,
  journalEntry: {
    select: {
      id: true,
      date: true,
      reversedBy: { select: { id: true } },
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
} as const;

export type PayingLine = {
  id: string;
  accountId: string;
  debitCents: number;
  creditCents: number;
  account: { code: string; type: string; isCash: boolean };
};

export type PayingTransaction = {
  id: string;
  source: string;
  date: Date;
  description: string;
  amountCents: number;
  isIgnored: boolean;
  isPending: boolean;
  transferPairId: string | null;
  journalEntry: { id: string; date: Date; reversedBy: { id: string } | null; lines: PayingLine[] } | null;
};

/** IN pays an invoice, OUT pays a bill. */
export type Way = "IN" | "OUT";

/**
 * The lines of a transaction that can pay a document: its category side, on
 * the side the money came (a deposit's credits, a payment's debits). Gross: a
 * card payout of $97 split into $100 of sales and a $3 fee pays $100 of
 * invoices. Empty when the transaction isn't one that pays anything: it is
 * hidden, pending, reversed, a transfer between the company's own banks, or
 * the money went the other way. Nor does money out that pays off a card or
 * an owner: the charge, or the owner's payment, was the spending, and is what
 * paid the bill.
 */
export function payableLines(t: PayingTransaction, way: Way): Array<{ id: string; accountId: string; amountCents: number }> {
  if (t.isIgnored || t.isPending || t.transferPairId || !t.journalEntry || t.journalEntry.reversedBy) return [];
  if (moneyWentOut(t.source, t.amountCents) !== (way === "OUT")) return [];
  const bank = pickBankLine(t.source, t.journalEntry.lines, t.amountCents);
  const owedElsewhere = new Set(t.journalEntry.lines.filter((l) => CARD_PAYMENT_CODES.has(l.account.code) || l.account.code === DUE_TO_FOUNDERS_CODE).map((l) => l.id));
  return categorySide(t.journalEntry.lines, bank)
    .map((l) => ({ id: l.id, accountId: l.accountId, amountCents: way === "IN" ? l.creditCents : l.debitCents }))
    .filter((l) => l.amountCents > 0 && !(way === "OUT" && owedElsewhere.has(l.id)))
    .sort((a, b) => b.amountCents - a.amountCents || a.id.localeCompare(b.id));
}

export type Settlement = {
  paymentId: string;
  documentId: string;
  transaction: PayingTransaction;
  /** The day the money moved, as booked. */
  date: Date;
  /** What was matched, and what of it counts now. */
  matchedCents: number;
  amountCents: number;
  /** The lines of the transaction it takes that from, for the accrual view. */
  takes: Array<{ lineId: string; accountId: string; amountCents: number }>;
};

type PaymentRow = { id: string; documentId: string; amountCents: number; transaction: PayingTransaction };

/**
 * What each payment is worth. A transaction's lines are handed out to its
 * payments oldest first, so two invoices on one deposit can never take the
 * same dollar. `accountsOf` names a document's own accounts: lines already
 * filed to one of them are taken first. `rows` must hold every payment of each
 * transaction in it, in the order they were made.
 */
export function settle(rows: PaymentRow[], way: Way, accountsOf: (documentId: string) => Set<string> | undefined): Settlement[] {
  const left = new Map<string, Array<{ id: string; accountId: string; amountCents: number }>>();
  return rows.map((p) => {
    let lines = left.get(p.transaction.id);
    if (!lines) left.set(p.transaction.id, (lines = payableLines(p.transaction, way)));
    const own = accountsOf(p.documentId);
    const order = own ? [...lines.filter((l) => own.has(l.accountId)), ...lines.filter((l) => !own.has(l.accountId))] : lines;
    let want = p.amountCents;
    const takes: Settlement["takes"] = [];
    for (const l of order) {
      const take = Math.min(want, l.amountCents);
      if (take <= 0) continue;
      takes.push({ lineId: l.id, accountId: l.accountId, amountCents: take });
      l.amountCents -= take;
      want -= take;
    }
    return {
      paymentId: p.id,
      documentId: p.documentId,
      transaction: p.transaction,
      date: p.transaction.journalEntry?.date ?? p.transaction.date,
      matchedCents: p.amountCents,
      amountCents: p.amountCents - want,
      takes,
    };
  });
}

/**
 * Every invoice payment and what it counts for, or those of some invoices: the
 * payments of other invoices on the same deposits are read too, since they
 * decide what is left of it.
 */
export async function invoiceSettlements(db: TenantDb, invoiceIds?: string[]): Promise<Settlement[]> {
  if (invoiceIds && invoiceIds.length === 0) return [];
  const rows = await db.invoicePayment.findMany({
    where: invoiceIds ? { transaction: { invoicePayments: { some: { invoiceId: { in: invoiceIds } } } } } : {},
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      amountCents: true,
      invoiceId: true,
      invoice: { select: { taxAccountId: true, lines: { select: { accountId: true } } } },
      transaction: { select: PAYING_TRANSACTION },
    },
  });
  const accounts = new Map(
    rows.map((r) => [r.invoiceId, new Set([...r.invoice.lines.map((l) => l.accountId), ...(r.invoice.taxAccountId ? [r.invoice.taxAccountId] : [])])])
  );
  const all = settle(
    rows.map((r) => ({ id: r.id, documentId: r.invoiceId, amountCents: r.amountCents, transaction: r.transaction })),
    "IN",
    (id) => accounts.get(id)
  );
  return invoiceIds ? all.filter((s) => invoiceIds.includes(s.documentId)) : all;
}

/** The same for bills, which money out pays. */
export async function billSettlements(db: TenantDb, billIds?: string[]): Promise<Settlement[]> {
  if (billIds && billIds.length === 0) return [];
  const rows = await db.billPayment.findMany({
    where: billIds ? { transaction: { billPayments: { some: { billId: { in: billIds } } } } } : {},
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      amountCents: true,
      billId: true,
      bill: { select: { lines: { select: { accountId: true } } } },
      transaction: { select: PAYING_TRANSACTION },
    },
  });
  const accounts = new Map(rows.map((r) => [r.billId, new Set(r.bill.lines.map((l) => l.accountId))]));
  const all = settle(
    rows.map((r) => ({ id: r.id, documentId: r.billId, amountCents: r.amountCents, transaction: r.transaction })),
    "OUT",
    (id) => accounts.get(id)
  );
  return billIds ? all.filter((s) => billIds.includes(s.documentId)) : all;
}

/** Paid so far, by document. */
export function paidByDocument(settlements: Settlement[]): Map<string, number> {
  const paid = new Map<string, number>();
  for (const s of settlements) paid.set(s.documentId, (paid.get(s.documentId) ?? 0) + s.amountCents);
  return paid;
}

/**
 * Moves what a transaction paid onto another, inside the caller's
 * transaction: a payment typed in by hand whose bank row has since arrived and
 * takes its place (lib/duplicates.ts). One the bank row already pays is
 * dropped with the old row.
 */
export async function movePayments(tx: TenantDb, fromTransactionId: string, toTransactionId: string): Promise<void> {
  const data = { transactionId: toTransactionId };
  const invoices = await tx.invoicePayment.findMany({ where: data, select: { invoiceId: true } });
  await tx.invoicePayment.updateMany({ where: { transactionId: fromTransactionId, invoiceId: { notIn: invoices.map((p) => p.invoiceId) } }, data });
  const bills = await tx.billPayment.findMany({ where: data, select: { billId: true } });
  await tx.billPayment.updateMany({ where: { transactionId: fromTransactionId, billId: { notIn: bills.map((p) => p.billId) } }, data });
}
