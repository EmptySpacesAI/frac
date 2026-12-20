// What a loan's terms say: its monthly payment, its schedule, and how much of
// each payment that actually reached the bank was interest. Pure, and safe in
// a client component. Dates are ledger days, UTC midnight (lib/period.ts), and
// read with the UTC getters, so a browser works them out as the server does.
//
// Two ways lenders charge interest:
//  - MONTHLY: a twelfth of the year's rate on what was owed, each month,
//    whatever day the payment lands. Mortgages and most bank term loans.
//  - DAILY: simple interest for the days since the last payment, over 365.
//    Many vehicle, equipment and SBA loans: paying late costs more interest.

export type InterestMethod = "MONTHLY" | "DAILY";

export type LoanTerms = {
  amountCents: number;
  /** Thousandths of a percent a year: 6.875% is 6875. */
  rateMilli: number;
  termMonths: number;
  startedOn: Date;
  firstPaymentOn: Date;
  /** What the lender asks each month, when it isn't what the terms work out to. */
  paymentCents: number | null;
  interestMethod: InterestMethod;
  /** Owed at the end of openingOn, for a loan already under way when the books began. */
  openingBalanceCents: number | null;
  openingOn: Date | null;
};

const DAY_MS = 86_400_000;

/** `n` months after `d`, on the same day of the month, or the last day of a shorter one. */
export function addMonths(d: Date, n: number): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + n;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay)));
}

/** The day payment `k` is due, from 1. Counted from the first one, so a loan due on the 31st goes back to it after February. */
export function dueOn(terms: Pick<LoanTerms, "firstPaymentOn">, k: number): Date {
  return addMonths(terms.firstPaymentOn, k - 1);
}

/** How many payments have fallen due by the end of `day`. */
export function dueBy(terms: Pick<LoanTerms, "firstPaymentOn">, day: Date): number {
  const first = terms.firstPaymentOn;
  if (day.getTime() < first.getTime()) return 0;
  const months = (day.getUTCFullYear() - first.getUTCFullYear()) * 12 + day.getUTCMonth() - first.getUTCMonth();
  return dueOn(terms, months + 1).getTime() <= day.getTime() ? months + 1 : months;
}

const monthInterest = (balanceCents: number, rateMilli: number) => Math.round((balanceCents * rateMilli) / 100_000 / 12);
const dayInterest = (balanceCents: number, rateMilli: number, days: number) =>
  Math.round((balanceCents * rateMilli * days) / 100_000 / 365);

/** The level payment the terms work out to, or the lender's own figure when it was given. */
export function monthlyPaymentCents(t: Pick<LoanTerms, "amountCents" | "rateMilli" | "termMonths" | "paymentCents">): number {
  if (t.paymentCents !== null) return t.paymentCents;
  const r = t.rateMilli / 100_000 / 12;
  // Rounded up without interest, so the last payment is the odd one, not an extra one.
  if (r === 0) return Math.ceil(t.amountCents / t.termMonths);
  return Math.round((t.amountCents * r) / (1 - Math.pow(1 + r, -t.termMonths)));
}

/** Why these terms can't be a loan that gets paid off, or null. */
export function termsProblem(t: LoanTerms): string | null {
  if (!Number.isSafeInteger(t.amountCents) || t.amountCents <= 0) return "Type what was borrowed, like 25,000.";
  if (!Number.isInteger(t.rateMilli) || t.rateMilli < 0 || t.rateMilli > 100_000) return "The rate is a yearly percentage from 0 to 100, like 6.875.";
  if (!Number.isInteger(t.termMonths) || t.termMonths < 1 || t.termMonths > 600) return "The term is a number of months, 1 to 600.";
  if (t.firstPaymentOn.getTime() < t.startedOn.getTime()) return "The first payment can't be due before the money was borrowed.";
  if (t.openingOn && t.openingOn.getTime() < t.startedOn.getTime()) return "The balance you give is from before the loan began.";
  if (t.openingBalanceCents !== null && t.openingBalanceCents > t.amountCents) return "More can't be owed than was borrowed. Check the two amounts.";
  // Exactly the interest is an interest-only loan, whose last payment is all of it.
  if (monthlyPaymentCents(t) < monthInterest(t.openingBalanceCents ?? t.amountCents, t.rateMilli)) {
    return "That monthly payment doesn't cover the interest, so what is owed would only grow.";
  }
  return null;
}

export type ScheduleRow = {
  /** The payment's number in the loan's term. */
  n: number;
  due: Date;
  paymentCents: number;
  interestCents: number;
  principalCents: number;
  balanceCents: number;
};

/** Where a loan stands: what is owed, the interest charged but not yet paid, and how far it has been charged. */
export type LoanState = {
  balanceCents: number;
  unpaidInterestCents: number;
  /** The last payment number met; MONTHLY, also the last month whose interest has been charged. */
  charged: number;
  /** DAILY: the day interest has been charged through. */
  chargedTo: Date;
};

export function openingState(t: LoanTerms): LoanState {
  return t.openingOn && t.openingBalanceCents !== null
    ? { balanceCents: t.openingBalanceCents, unpaidInterestCents: 0, charged: dueBy(t, t.openingOn), chargedTo: t.openingOn }
    : { balanceCents: t.amountCents, unpaidInterestCents: 0, charged: 0, chargedTo: t.startedOn };
}

/** The payments still to come from `state`, each made on the day it is due. The last of the term takes whatever is left. */
export function remainingSchedule(t: LoanTerms, state: LoanState): ScheduleRow[] {
  const rows: ScheduleRow[] = [];
  const payment = monthlyPaymentCents(t);
  let balance = state.balanceCents;
  let unpaid = state.unpaidInterestCents;
  let from = state.chargedTo;
  for (let n = state.charged + 1; balance > 0; n++) {
    const due = dueOn(t, n);
    if (t.interestMethod === "DAILY") {
      unpaid += dayInterest(balance, t.rateMilli, Math.max(0, Math.round((due.getTime() - from.getTime()) / DAY_MS)));
      if (due.getTime() > from.getTime()) from = due;
    } else {
      unpaid += monthInterest(balance, t.rateMilli);
    }
    const all = balance + Math.max(0, unpaid);
    const paid = n >= t.termMonths ? all : Math.min(payment, all);
    const interest = Math.max(0, Math.min(paid, unpaid));
    const principal = paid - interest;
    balance -= principal;
    unpaid -= interest;
    rows.push({ n, due, paymentCents: paid, interestCents: interest, principalCents: principal, balanceCents: balance });
  }
  return rows;
}

/** The schedule as agreed on day one, or from the opening balance for a loan already under way. */
export function amortizationSchedule(t: LoanTerms): ScheduleRow[] {
  return remainingSchedule(t, openingState(t));
}

export type PaymentFact = {
  id: string;
  date: Date;
  amountCents: number;
  /** How the books already split it; null for one nobody has split. */
  booked: { principalCents: number; interestCents: number } | null;
};

export type PaidRow = PaymentFact & {
  interestCents: number;
  principalCents: number;
  balanceCents: number;
  /** OVERPAID: more than the loan was owed, by more than a month's interest. Nothing here can say what the rest was for. */
  problem: "OVERPAID" | null;
};

// A payment sent up to this many days before it falls due is that month's, if
// it is a whole one: autopay runs early before a weekend. Anything smaller, or
// earlier, is extra principal.
const EARLY_DAYS = 10;

/**
 * Walks the payments in date order and says how much of each was interest:
 * what has been charged and not yet paid comes first, the rest is principal.
 *  - A second payment in a month finds no interest left, so it is all principal.
 *  - A late one covers every month charged since the last (or every day).
 *  - One smaller than the interest is all interest, and the shortfall waits.
 *  - The last one's extra, up to a month's interest, is the payoff's own
 *    interest: a lender's payoff figure runs to the day it is paid.
 * A payment the books have already split counts as they have it. Interest
 * somebody put on the loan by a journal entry is a row of no amount: it settles
 * what was charged, and any beyond that is taken off the next interest.
 */
export function payDown(t: LoanTerms, payments: PaymentFact[]): { rows: PaidRow[]; state: LoanState } {
  const level = monthlyPaymentCents(t);
  const s = openingState(t);
  const rows: PaidRow[] = [];
  for (const p of [...payments].sort((a, b) => a.date.getTime() - b.date.getTime())) {
    let through = dueBy(t, p.date);
    const early = dueOn(t, through + 1).getTime() - p.date.getTime() <= EARLY_DAYS * DAY_MS;
    // One booked as principal alone was somebody saying it isn't the month's;
    // on a 0% loan every one is, and that says nothing.
    if (early && s.charged === through && p.amountCents >= level && (t.rateMilli === 0 || p.booked?.interestCents !== 0)) through++;
    for (; s.charged < through; s.charged++) {
      if (t.interestMethod === "MONTHLY") s.unpaidInterestCents += monthInterest(s.balanceCents, t.rateMilli);
    }
    if (t.interestMethod === "DAILY") {
      const days = Math.max(0, Math.round((p.date.getTime() - s.chargedTo.getTime()) / DAY_MS));
      s.unpaidInterestCents += dayInterest(s.balanceCents, t.rateMilli, days);
      if (days > 0) s.chargedTo = p.date;
    }
    let interest: number;
    let principal: number;
    let problem: PaidRow["problem"] = null;
    if (p.booked) {
      ({ interestCents: interest, principalCents: principal } = p.booked);
    } else {
      interest = Math.max(0, Math.min(p.amountCents, s.unpaidInterestCents));
      principal = Math.min(p.amountCents - interest, s.balanceCents);
      const extra = p.amountCents - interest - principal;
      if (extra > 0) {
        if (principal > 0 && extra <= monthInterest(principal, t.rateMilli)) interest += extra;
        else problem = "OVERPAID";
      }
    }
    s.balanceCents -= principal;
    // Once a booked payment paid interest and went on to principal, the
    // lender counts the interest settled, whatever cents the terms made it: a
    // figure typed from the statement mustn't leave a remainder to add to the
    // next one. One that is all principal says nothing about the interest.
    if (p.amountCents === 0) s.unpaidInterestCents -= interest;
    else if (p.booked && interest > 0 && principal > 0) s.unpaidInterestCents = 0;
    else s.unpaidInterestCents = Math.max(Math.min(0, s.unpaidInterestCents), s.unpaidInterestCents - interest);
    rows.push({ ...p, interestCents: interest, principalCents: principal, balanceCents: s.balanceCents, problem });
  }
  return { rows, state: s };
}

/** "6.875%" from thousandths of a percent. */
export function formatRate(rateMilli: number): string {
  return `${(rateMilli / 1000).toFixed(3).replace(/\.?0+$/, "")}%`;
}

/** A yearly rate as typed ("6.875", "7 %"), in thousandths of a percent; null when it isn't one. */
export function parseRate(raw: string): number | null {
  const s = raw.trim().replace(/\s*%$/, "");
  if (!/^\d{1,3}(\.\d{1,3})?$/.test(s)) return null;
  const milli = Math.round(Number(s) * 1000);
  return milli <= 100_000 ? milli : null;
}
