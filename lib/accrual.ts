import type { TenantDb } from "@/lib/db";
import type { AccountType } from "@/lib/types";
import { correctionsOf } from "@/lib/reclassify";
import { apportion, type Share } from "@/lib/documentMath";
import { billSettlements, invoiceSettlements, invoiceShares, settle, type Settlement, type Way } from "@/lib/settlements";
import { clearingAmong } from "@/lib/tools/accounts";

// The accrual view of cash books. See docs/accrual.md.
//
// Nothing here is stored and no entry is booked for it. The books stay cash
// books; asked for accrual, lib/balances.ts adds what this file works out from
// the invoices and bills at that moment: income on the day it was invoiced and
// cost on the day it was billed, with a receivable or a payable until the
// money moves, and the same income or cost taken back out of the day the cash
// books have it on. Every amount is put on two accounts at once, so whatever
// the documents say, the statements balance.

export type Basis = "cash" | "accrual";

/** The `basis` in a URL or a tool call. Anything but accrual is cash, the basis the books are kept on. */
export const basisOf = (s: string | null | undefined): Basis => (s === "accrual" ? "accrual" : "cash");

/**
 * What only the accrual view has. They aren't in the chart of accounts, so
 * they have no code; `at` is where they sort among those that do. A chart moved in
 * from elsewhere can hold an Accounts Receivable of its own, hence the names.
 */
export const ACCRUAL_ACCOUNTS = [
  { id: "accrual:receivable", name: "Receivable on invoices", type: "ASSET", at: "1200", href: "/invoices/owed" },
  { id: "accrual:prepaid-bills", name: "Prepaid bills", type: "ASSET", at: "1300", href: "/bills" },
  { id: "accrual:payable", name: "Payable on bills", type: "LIABILITY", at: "2000", href: "/bills/owed" },
  { id: "accrual:prepayments", name: "Customer prepayments", type: "LIABILITY", at: "2050", href: "/invoices" },
] as const satisfies ReadonlyArray<{ id: string; name: string; type: AccountType; at: string; href: string }>;

type Synthetic = (typeof ACCRUAL_ACCOUNTS)[number]["id"];

/** Where an accrual row's detail is, or null for an account of the chart. */
export const accrualHref = (id: string): string | null => ACCRUAL_ACCOUNTS.find((a) => a.id === id)?.href ?? null;

/** One side of a pair: debits above zero, credits below. */
export type Posting = { date: Date; accountId: string; cents: number };

type Doc = {
  id: string;
  date: Date;
  /** Set for a void one: it counts from its own day until this. */
  voidedOn: Date | null;
  shares: Array<{ accountId: string; cents: number }>;
};

/** A document's balance: its total less what is paid, so above zero is still open and below was paid early. */
type Leg = { date: Date; accountId: string; cents: number };

/**
 * One kind of document. `sign` is +1 for an invoice, whose receivable is a
 * debit, and −1 for a bill, whose payable is a credit; the rest is the same.
 *
 * Each document is a small ledger of its own: every leg moves its balance and
 * an account of the books by the same amount. What the balance comes to at the end
 * of each day is the receivable while it is above zero, and money received
 * early while it is below, however the dates fall.
 *
 * `clearing`: the accounts imported sales and payrolls clear through
 * (lib/tools/). A payment filed there was counted by the import, as the same
 * income or cost the document has, so it takes the document's own back out
 * and leaves the clearing account to the import it settles.
 */
export function postingsOf(
  docs: Doc[],
  settlements: Settlement[],
  corrections: Awaited<ReturnType<typeof correctionsOf>>,
  kind: { way: Way; sign: 1 | -1; open: Synthetic; early: Synthetic },
  clearing: Set<string> = new Set()
): Posting[] {
  const out: Posting[] = [];
  const post = (date: Date, accountId: string, cents: number) => {
    if (cents !== 0) out.push({ date, accountId, cents: cents * kind.sign });
  };

  const legs = new Map<string, Leg[]>(docs.map((d) => [d.id, []]));
  const byId = new Map(docs.map((d) => [d.id, d]));
  for (const d of docs) {
    for (const s of d.shares) {
      legs.get(d.id)!.push({ date: d.date, accountId: s.accountId, cents: s.cents });
      if (d.voidedOn) legs.get(d.id)!.push({ date: d.voidedOn, accountId: s.accountId, cents: -s.cents });
    }
  }

  const total = new Map(docs.map((d) => [d.id, d.shares.reduce((t, s) => t + s.cents, 0)]));
  const left = new Map(total);
  const take = (s: Settlement, undoneOn: Date | null) => {
    const d = byId.get(s.documentId);
    if (!d) return;
    const until = d.voidedOn && undoneOn && d.voidedOn < undoneOn ? d.voidedOn : undoneOn;
    if (until && until <= s.date) return;
    for (const t of s.takes) {
      const already = total.get(d.id)! - left.get(d.id)!;
      // Past what the document came to, the money stays where the cash books
      // have it: nothing was invoiced or billed for it to clear.
      const cents = until ? t.amountCents : Math.min(t.amountCents, left.get(d.id)!);
      if (cents <= 0) continue;
      if (!until) left.set(d.id, left.get(d.id)! - cents);
      const own = apportion(d.shares.map((x) => ({ accountId: x.accountId, amountCents: x.cents })), already, cents);
      /** The account, or the document's own in its place. One for nothing has none. */
      const on = (accountId: string): Share[] => (clearing.has(accountId) && own.length > 0 ? own : [{ accountId, amountCents: cents }]);
      for (const x of on(t.accountId)) {
        legs.get(d.id)!.push({ date: s.date, accountId: x.accountId, cents: -x.amountCents });
        if (until) legs.get(d.id)!.push({ date: until, accountId: x.accountId, cents: x.amountCents });
      }
      // Moved to another account after its books were closed: the correction
      // moved income or cost this document has already counted, until it was
      // itself reversed.
      for (const c of corrections.get(t.lineId) ?? []) {
        const move = (date: Date, accountId: string, way: 1 | -1) => on(accountId).forEach((x) => post(date, x.accountId, x.amountCents * way));
        move(c.date, c.to.accountId, 1);
        move(c.date, c.from.accountId, -1);
        if (!c.reversedOn) continue;
        move(c.reversedOn, c.from.accountId, 1);
        move(c.reversedOn, c.to.accountId, -1);
      }
    }
  };
  for (const s of settlements) take(s, null);

  // A payment that was later reversed is worth nothing now, but until that day
  // the cash books had the money, and so must this: a check that bounced in
  // January was paid in December's statements.
  const bounced = settlements.filter((s) => s.transaction.journalEntry?.reversedBy);
  const asTheyWere = settle(
    bounced.map((s) => ({
      id: s.paymentId,
      documentId: s.documentId,
      amountCents: s.matchedCents - s.fee.cents,
      fee: s.fee,
      transaction: { ...s.transaction, journalEntry: { ...s.transaction.journalEntry!, reversedBy: null } },
    })),
    kind.way,
    (id) => byId.get(id)?.shares.map((s) => ({ accountId: s.accountId, amountCents: s.cents }))
  );
  asTheyWere.forEach((s, i) => take(s, bounced[i].transaction.journalEntry!.reversedBy!.date));

  for (const own of legs.values()) {
    own.sort((a, b) => a.date.getTime() - b.date.getTime());
    let balance = 0;
    let before = 0;
    own.forEach((l, i) => {
      post(l.date, l.accountId, -l.cents);
      balance += l.cents;
      if (own[i + 1]?.date.getTime() === l.date.getTime()) return;
      post(l.date, kind.open, Math.max(balance, 0) - Math.max(before, 0));
      post(l.date, kind.early, Math.min(balance, 0) - Math.min(before, 0));
      before = balance;
    });
  }
  return out;
}

/** Everything accrual adds to the cash books, of every date. Drafts are nobody's debt and never count. */
export async function accrualPostings(db: TenantDb): Promise<Posting[]> {
  const [invoices, bills, paidIn, paidOut] = await Promise.all([
    db.invoice.findMany({
      where: { status: { not: "DRAFT" } },
      select: { id: true, date: true, voidedOn: true, taxAccountId: true, taxCents: true, lines: { select: { accountId: true, amountCents: true } } },
    }),
    db.bill.findMany({ select: { id: true, date: true, voidedOn: true, lines: { select: { accountId: true, amountCents: true } } } }),
    invoiceSettlements(db),
    billSettlements(db),
  ]);
  const corrections = await correctionsOf(db, [...new Set([...paidIn, ...paidOut].flatMap((s) => s.transaction.journalEntry?.lines.map((l) => l.id) ?? []))], { reversed: true });
  const clearing = await clearingAmong(db, [
    ...[...paidIn, ...paidOut].flatMap((s) => s.transaction.journalEntry?.lines.map((l) => l.accountId) ?? []),
    ...[...corrections.values()].flat().flatMap((c) => [c.to.accountId, c.from.accountId]),
  ]);
  const shares = (of: Share[]) => of.map((s) => ({ accountId: s.accountId, cents: s.amountCents }));
  return [
    ...postingsOf(
      invoices.map((i) => ({ id: i.id, date: i.date, voidedOn: i.voidedOn, shares: shares(invoiceShares(i)) })),
      paidIn,
      corrections,
      { way: "IN", sign: 1, open: "accrual:receivable", early: "accrual:prepayments" },
      clearing
    ),
    ...postingsOf(
      bills.map((b) => ({ id: b.id, date: b.date, voidedOn: b.voidedOn, shares: shares(b.lines) })),
      paidOut,
      corrections,
      { way: "OUT", sign: -1, open: "accrual:payable", early: "accrual:prepaid-bills" },
      clearing
    ),
  ];
}
