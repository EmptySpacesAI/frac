import { Prisma } from "@prisma/client";
import { firstFiscalYear, fiscalYearDays, fiscalYearOf, fiscalYearStart } from "@/lib/fiscalYear";
import { fiscalStartMonth } from "@/lib/settings";
import { onOneSnapshot, type TenantDb } from "@/lib/db";
import type { Basis } from "@/lib/accrual";
import { accountBalances, STATEMENT_ENTRY_SQL, statementEntries, windowedBalances, type AccountBalance } from "@/lib/balances";
import { asDebitCredit, DUE_TO_FOUNDERS_CODE, foreignCashNote, isCardCode, isCashAccount, isCurrentAsset, isLongTermLiability, RAMP_CLEARING_CODE, RETAINED_EARNINGS_CODE, signedBalanceCents, UNCATEGORIZED_CODE, UNCATEGORIZED_INCOME_CODE, WISE_CLEARING_CODE } from "@/lib/accounts";
import { needsReview } from "@/lib/transactions";
import { likeText } from "@/lib/likeText";
import { merchantKey } from "@/lib/categorize/normalize";
import { ACCOUNT_TYPES, asAccountType, type AccountType } from "@/lib/types";
import { endOfDay } from "@/lib/period";
import { CARD_CHARGE_SOURCES } from "@/lib/feedSigns";
import { OPENING_BALANCE_CODE } from "@/lib/reconcile";
import { RECLASS_PREFIX, reclassifiedLineId } from "@/lib/reclassify";

// The five statements, computed once. The report pages render these and
// lib/exports.ts writes them to CSV, so the two cannot drift (deep review M7;
// H2 was the third copy). Every figure is integer USD cents.

export type ReportRow = { id: string; code: string; name: string; amountCents: number };

const row = (b: AccountBalance): ReportRow => ({ id: b.id, code: b.code, name: b.name, amountCents: b.signedCents });

// ── Profit & loss ────────────────────────────────────────────────────────────

type ProfitAndLoss = {
  income: ReportRow[];
  expense: ReportRow[];
  totalIncome: number;
  totalExpense: number;
  netIncome: number;
};

function profitAndLossFrom(balances: AccountBalance[]): ProfitAndLoss {
  const income: ReportRow[] = [];
  const expense: ReportRow[] = [];
  for (const b of balances) {
    if (b.signedCents === 0) continue;
    if (b.type === "INCOME") income.push(row(b));
    else if (b.type === "EXPENSE") expense.push(row(b));
  }
  const totalIncome = income.reduce((s, r) => s + r.amountCents, 0);
  const totalExpense = expense.reduce((s, r) => s + r.amountCents, 0);
  return { income, expense, totalIncome, totalExpense, netIncome: totalIncome - totalExpense };
}

export async function profitAndLoss(db: TenantDb, from: Date, to: Date, basis?: Basis): Promise<ProfitAndLoss> {
  return profitAndLossFrom(await accountBalances(db, { from, to, basis }));
}

/** One account across a P&L's columns: months, or classes and locations (lib/labels.ts). */
export type ColumnRow = { id: string; code: string; name: string; amounts: number[]; total: number };

export type MonthlyProfitAndLoss = {
  /** The first day of each month shown, oldest first. */
  months: Date[];
  /** True when the period was longer than MAX_PNL_MONTHS and only its last months are shown. */
  truncated: boolean;
  income: ColumnRow[];
  expense: ColumnRow[];
  totals: { income: number[]; expense: number[]; net: number[] };
};

/** A board deck's trailing two years; more would be unreadable as columns. */
const MAX_PNL_MONTHS = 24;

/**
 * The P&L with a column per calendar month — what an investor update and a
 * board deck want (sweep S84). The first and last months are clipped to the
 * period, so the columns add up to the single-period P&L. One query for every
 * month (lib/balances.ts → windowedBalances).
 */
export async function profitAndLossByMonth(
  db: TenantDb,
  from: Date,
  to: Date,
  /** The most recent this many months; a CSV passes Infinity — a file isn't a screen (L65). */
  maxMonths = MAX_PNL_MONTHS,
  basis?: Basis
): Promise<MonthlyProfitAndLoss> {
  const starts: Date[] = [];
  for (let m = new Date(from.getFullYear(), from.getMonth(), 1); m.getTime() <= to.getTime(); m = new Date(m.getFullYear(), m.getMonth() + 1, 1)) {
    starts.push(m);
  }
  const truncated = starts.length > maxMonths;
  const months = truncated ? starts.slice(-maxMonths) : starts;
  const windows = months.map((m, i) => ({
    key: `m${i}`,
    from: i === 0 && !truncated && from.getTime() > m.getTime() ? from : m,
    to: endOfDay(new Date(Math.min(to.getTime(), endOfDay(new Date(m.getFullYear(), m.getMonth() + 1, 0)).getTime()))),
  }));
  const byWindow = await windowedBalances(db, windows, basis);

  const rows = new Map<string, ColumnRow & { type: string }>();
  windows.forEach((w, i) => {
    for (const b of byWindow[w.key] ?? []) {
      if ((b.type !== "INCOME" && b.type !== "EXPENSE") || b.signedCents === 0) continue;
      let r = rows.get(b.id);
      if (!r) {
        r = { id: b.id, code: b.code, name: b.name, type: b.type, amounts: months.map(() => 0), total: 0 };
        rows.set(b.id, r);
      }
      r.amounts[i] = b.signedCents;
      r.total += b.signedCents;
    }
  });
  const sorted = [...rows.values()].sort((a, b) => a.code.localeCompare(b.code));
  const strip = ({ type: _type, ...r }: ColumnRow & { type: string }): ColumnRow => r;
  const income = sorted.filter((r) => r.type === "INCOME").map(strip);
  const expense = sorted.filter((r) => r.type === "EXPENSE").map(strip);
  const sum = (rs: ColumnRow[]) => months.map((_, i) => rs.reduce((s, r) => s + r.amounts[i], 0));
  const incomeTotals = sum(income);
  const expenseTotals = sum(expense);
  return {
    months,
    truncated,
    income,
    expense,
    totals: { income: incomeTotals, expense: expenseTotals, net: incomeTotals.map((v, i) => v - expenseTotals[i]) },
  };
}

// ── Payments by payee (1099s) ───────────────────────────────────────────────

/** Contractors and professional fees: who may need a 1099-NEC. */
const PAYEE_ACCOUNT_CODES = ["5300", "5800"];
/** The payee of a payment whose description says nothing: anyone's, so nobody's. */
export const NO_PAYEE = "(no description)";

export type PayeeTotal = {
  /** The counterparty as the categoriser keys it (merchantKey): stable across months. */
  payee: string;
  /** One of its descriptions as the bank wrote it, for recognising it. */
  example: string;
  totalCents: number;
  payments: number;
  /** The accounts it was paid from, by code. */
  codes: string[];
  /**
   * How much of the total wasn't paid on the day it was booked: a bill against a
   * payable (imported history keeps those), a prepayment being used up. Nothing
   * here says when, or whether, the money went.
   */
  billedCents: number;
};

/** The accounts whose payments count toward a 1099-NEC, by code. */
export async function payeeAccountCodes(db: TenantDb): Promise<string[]> {
  // The default chart's two, and any account a chart or a person put on the
  // contract-labor or professional-services tax line (a trade's 6010
  // Subcontractors): its code alone says nothing, 6010 being Beverage Cost
  // on a restaurant's chart.
  const tagged = await db.account.findMany({ where: { taxLine: { in: ["contract_labor", "legal_professional"] } }, select: { code: true } });
  return [...new Set([...PAYEE_ACCOUNT_CODES, ...tagged.map((a) => a.code)])];
}

type Side = { code: string; type: string; name: string };

/** A credit card by its code, or by its name where a company numbered one outside the cards' range — or a payable inside it. */
const isCardLiability = (a: Side) =>
  a.type === "LIABILITY" && !/\bpayable\b/i.test(a.name) && (isCardCode(a.code) || /\b(card|visa|amex|american express|mastercard|discover)\b/i.test(a.name));

/** Not a bank account, and the money had still gone: an owner paid it, or it is between two of the company's own accounts. */
const isPaidFrom = (a: Side) => a.type === "EQUITY" || [DUE_TO_FOUNDERS_CODE, WISE_CLEARING_CODE, RAMP_CLEARING_CODE].includes(a.code);

type SideLine = { debitCents: bigint | number; creditCents: bigint | number; account: Side & { isCash: boolean } };

/**
 * How much of a `cents` line of this entry no bank account and no owner paid:
 * all of it on a plain bill, and the rest of one paid in part as it was booked
 * ($4,000 of work: $1,000 from the bank, $3,000 on a payable). What the entry's
 * other expenses could account for is left to them.
 */
function unpaidPart(lines: SideLine[], cents: number): number {
  const isExpense = (a: Side) => a.type === "EXPENSE" || a.type === "INCOME";
  const isPaid = (a: SideLine["account"]) => isCashAccount(a) || isPaidFrom(a);
  const others = lines.filter((l) => !isExpense(l.account));
  if (others.length === 0) return 0;
  if (!others.some((l) => isPaid(l.account))) return cents;
  const size = Math.abs(cents);
  const net = (l: SideLine) => Number(l.debitCents) - Number(l.creditCents);
  const owed = others.reduce((s, l) => s - (isPaid(l.account) ? 0 : net(l)), 0);
  const otherExpenses = lines.reduce((s, l) => s + (isExpense(l.account) ? Math.max(net(l), 0) : 0), 0) - size;
  return Math.sign(cents) * Math.min(Math.max(owed - Math.max(otherExpenses, 0), 0), size);
}

/** Wise's card: a card network's payment like any other, on a feed that has no card source of its own. */
const WISE_CARD = /^card transaction of\b/i;

/**
 * What each payee was paid on the contractor and professional-fee accounts in
 * a period, largest first — the list a January 1099-NEC filing starts from
 * (sweep S85). Payees are grouped by the same key a learned rule uses, so
 * "ACH JANE DOE 0412" and "ACH JANE DOE 0517" are one person. A refund nets
 * against them, and so does a reversal — under the payee and in the year of
 * the payment it reverses (R-M22). Card payments are left out: the card
 * network reports those (1099-K), whichever feed or hand they were entered by, so they don't count toward the
 * threshold (lib/form1099Fields.ts). Who
 * actually needs a form (a US person, not a corporation) is for the founder
 * or their CPA to say.
 */
export async function paymentsByPayee(
  db: TenantDb,
  from: Date,
  to: Date,
  given?: string[],
  /** What makes two payments one payee's. A tax form asks for more than a rule does (personKey). */
  keyOf: (description: string) => string = merchantKey
): Promise<PayeeTotal[]> {
  const sides = { select: { debitCents: true, creditCents: true, account: { select: { code: true, type: true, name: true, isCash: true } } } } as const;
  const codes = given ?? (await payeeAccountCodes(db));
  // A reclassification's correcting entry (and a reversal of one) is dated
  // the day it was booked, and has no transaction of its own: it belongs to the
  // payment it moves — that payee, and that payment's year. Counted by its own
  // date it put an earlier year's payment into this year's 1099 total, or
  // took one out (re-sweep #2, #3).
  const [corrections, notClosing] = await Promise.all([
    db.journalEntry.findMany({
      where: { clientReference: { startsWith: RECLASS_PREFIX } },
      select: { id: true, clientReference: true },
    }),
    statementEntries(db),
  ]);
  const correctedLine = new Map(corrections.map((c) => [c.id, reclassifiedLineId(c.clientReference)]));
  const correctionIds = [...correctedLine.keys()];
  const lines = await db.journalLine.findMany({
    where: {
      account: { code: { in: codes } },
      OR: [
        {
          journalEntry: {
            date: { gte: from, lte: to },
            AND: [notClosing],
            id: { notIn: correctionIds },
            reversesId: null,
          },
        },
        // A reversal goes with the payment it reverses: its payee, its year
        // (R-M22). Keyed by its own memo ("Reversal of: …") it was another
        // payee, and the reversed payment still counted.
        {
          journalEntry: {
            reverses: { date: { gte: from, lte: to }, AND: [notClosing], id: { notIn: correctionIds } },
          },
        },
        { journalEntryId: { in: correctionIds } },
        { journalEntry: { reversesId: { in: correctionIds } } },
      ],
    },
    select: {
      id: true,
      debitCents: true,
      creditCents: true,
      account: { select: { code: true } },
      journalEntry: {
        select: {
          id: true,
          reversesId: true,
          memo: true,
          lines: sides,
          transaction: { select: { description: true, source: true } },
          reverses: { select: { memo: true, lines: sides, transaction: { select: { description: true, source: true } } } },
        },
      },
    },
  });
  const lineOf = (e: { id: string; reversesId: string | null }) =>
    correctedLine.get(e.id) ?? (e.reversesId ? correctedLine.get(e.reversesId) : undefined) ?? null;
  const originalIds = [...new Set(lines.map((l) => lineOf(l.journalEntry)).filter((id): id is string => !!id))];
  const original = new Map(
    (
      await db.journalLine.findMany({
        where: { id: { in: originalIds } },
        select: { id: true, journalEntry: { select: { date: true, memo: true, lines: sides, transaction: { select: { description: true, source: true } } } } },
      })
    ).map((l) => [l.id, { date: l.journalEntry.date, memo: l.journalEntry.memo, lines: l.journalEntry.lines, description: l.journalEntry.transaction?.description, source: l.journalEntry.transaction?.source }])
  );
  const byPayee = new Map<string, PayeeTotal>();
  // A payment is counted once, by the line that first put it on these
  // accounts. The entry that corrects a line debits one of them again, and so
  // does each correction after it: counted as well, one payment moved from
  // 5300 to 5800 read "2 payments" on the 1099 list.
  const counted = new Set<string>();
  for (const l of lines) {
    const ofLine = lineOf(l.journalEntry);
    const moved = ofLine ? original.get(ofLine) : undefined;
    if (ofLine && (!moved || moved.date < from || moved.date > to)) continue;
    const reversed = ofLine ? null : l.journalEntry.reverses;
    const source = l.journalEntry.transaction?.source ?? reversed?.transaction?.source ?? moved?.source;
    if (source && CARD_CHARGE_SOURCES.includes(source)) continue;
    const text =
      l.journalEntry.transaction?.description ??
      moved?.description ??
      moved?.memo ??
      reversed?.transaction?.description ??
      reversed?.memo ??
      l.journalEntry.memo ??
      "";
    // The payment itself, when this line corrects or reverses one: what it was
    // paid from. A card, whichever way it was entered, is the card network's to
    // report; a payable is a bill, not a payment.
    const paidBy = (moved ?? reversed ?? l.journalEntry).lines;
    const accounts = paidBy.map((x) => x.account);
    const other = accounts.some(isCashAccount) ? [] : accounts.filter((a) => a.type !== "EXPENSE" && a.type !== "INCOME");
    if (WISE_CARD.test(text) || other.some(isCardLiability)) continue;
    const payee = keyOf(text) || NO_PAYEE;
    let t = byPayee.get(payee);
    if (!t) {
      t = { payee, example: text, totalCents: 0, payments: 0, codes: [], billedCents: 0 };
      byPayee.set(payee, t);
    }
    const cents = Number(l.debitCents) - Number(l.creditCents);
    t.totalCents += cents;
    t.billedCents += unpaidPart(paidBy, cents);
    const payment = ofLine ?? l.id;
    if (Number(l.debitCents) > 0 && !counted.has(payment)) {
      counted.add(payment);
      t.payments++;
    }
    if (!t.codes.includes(l.account.code)) t.codes.push(l.account.code);
  }
  return [...byPayee.values()]
    .filter((t) => t.totalCents !== 0)
    .sort((a, b) => b.totalCents - a.totalCents || a.payee.localeCompare(b.payee));
}

// ── Balance sheet ────────────────────────────────────────────────────────────

export type BalanceSheet = {
  asOf: Date;
  assets: ReportRow[];
  currentLiabilities: ReportRow[];
  longTermLiabilities: ReportRow[];
  /** Booked equity accounts other than 3900 Retained Earnings. */
  equity: ReportRow[];
  /**
   * Retained earnings: every prior fiscal year's net income (whether or not a
   * closing entry ever posted it to 3900), plus whatever is booked on 3900.
   * The preparer's Schedule L wants this apart from the current year (M1).
   */
  retainedEarningsCents: number;
  /** Net income from the first day of asOf's fiscal year through asOf. */
  currentYearEarningsCents: number;
  totalAssets: number;
  /** Assets in the 1000–1499 band (lib/accounts.ts → isCurrentAsset). */
  totalCurrentAssets: number;
  totalCurrentLiabilities: number;
  totalLongTermLiabilities: number;
  totalLiabilities: number;
  totalEquity: number;
  totalLiabilitiesAndEquity: number;
  workingCapital: number;
  drift: number;
  balanced: boolean;
  /** Set when a foreign-currency bank is in the assets: each line at its own day's rate, not revalued (L68). */
  fxNote: string | null;
};

export { RETAINED_EARNINGS_CODE };

export async function balanceSheet(db: TenantDb, asOf: Date, basis?: Basis): Promise<BalanceSheet> {
  const yearStart = fiscalYearStart(asOf, await fiscalStartMonth(db));
  // Both windows in one aggregate (D3-12); closing entries are left out of
  // both (lib/balances.ts → statementEntries), so the split needs no help.
  const { asOf: balances, prior: priorYears } = await windowedBalances(db, [
    { key: "asOf", to: asOf },
    { key: "prior", to: new Date(yearStart.getTime() - 1) },
  ], basis);
  const netIncome = (bs: AccountBalance[]) =>
    bs.reduce((s, b) => s + (b.type === "INCOME" ? b.signedCents : b.type === "EXPENSE" ? -b.signedCents : 0), 0);

  const assets: ReportRow[] = [];
  const currentLiabilities: ReportRow[] = [];
  const longTermLiabilities: ReportRow[] = [];
  const equity: ReportRow[] = [];
  let bookedRetained = 0;
  for (const b of balances) {
    if (b.type === "INCOME" || b.type === "EXPENSE") continue;
    if (b.type === "EQUITY" && b.code === RETAINED_EARNINGS_CODE) {
      bookedRetained = b.signedCents;
      continue;
    }
    if (b.signedCents === 0) continue;
    if (b.type === "ASSET") assets.push(row(b));
    else if (b.type === "LIABILITY") (isLongTermLiability(b.code) ? longTermLiabilities : currentLiabilities).push(row(b));
    else if (b.type === "EQUITY") equity.push(row(b));
  }
  const priorNet = netIncome(priorYears);
  const retainedEarningsCents = bookedRetained + priorNet;
  const currentYearEarningsCents = netIncome(balances) - priorNet;

  const sum = (rows: ReportRow[]) => rows.reduce((s, r) => s + r.amountCents, 0);
  const totalAssets = sum(assets);
  const totalCurrentAssets = sum(assets.filter((a) => isCurrentAsset(a.code)));
  const totalCurrentLiabilities = sum(currentLiabilities);
  const totalLongTermLiabilities = sum(longTermLiabilities);
  const totalLiabilities = totalCurrentLiabilities + totalLongTermLiabilities;
  const totalEquity = sum(equity) + retainedEarningsCents + currentYearEarningsCents;
  const totalLiabilitiesAndEquity = totalLiabilities + totalEquity;
  const drift = totalAssets - totalLiabilitiesAndEquity;
  return {
    asOf,
    assets,
    currentLiabilities,
    longTermLiabilities,
    equity,
    retainedEarningsCents,
    currentYearEarningsCents,
    totalAssets,
    totalCurrentAssets,
    totalCurrentLiabilities,
    totalLongTermLiabilities,
    totalLiabilities,
    totalEquity,
    totalLiabilitiesAndEquity,
    // Current assets only: equipment or a deposit isn't money to pay near-term
    // dues with (A6-21).
    workingCapital: totalCurrentAssets - totalCurrentLiabilities,
    drift,
    balanced: drift === 0,
    fxNote: foreignCashNote(balances),
  };
}

// ── The chart of accounts ────────────────────────────────────────────────────

/**
 * Every account with its balance, closed at each year end as the trial balance
 * and the balance sheet are (R-M23): income and expense show this fiscal year,
 * 3900 every earlier year's net income besides what's booked to it. On the
 * account's normal side, so positive is the usual state for its type.
 */
export async function chartBalances(db: TenantDb, asOf: Date): Promise<Array<AccountBalance & { balanceCents: number }>> {
  const { all, prior } = await windowedBalances(db, [
    { key: "all", to: asOf },
    { key: "prior", to: new Date(fiscalYearStart(asOf, await fiscalStartMonth(db)).getTime() - 1) },
  ]);
  const pnl = (b: { type: string }) => b.type === "INCOME" || b.type === "EXPENSE";
  const priorById = new Map(prior.map((b) => [b.id, b]));
  const priorNetIncome = prior.filter(pnl).reduce((t, b) => t + b.creditCents - b.debitCents, 0);
  return all.map((b) => ({
    ...b,
    balanceCents: pnl(b)
      ? b.signedCents - (priorById.get(b.id)?.signedCents ?? 0)
      : b.code === RETAINED_EARNINGS_CODE
        ? b.signedCents + priorNetIncome
        : b.signedCents,
  }));
}

// ── Trial balance ────────────────────────────────────────────────────────────

export type TrialBalanceRow = ReportRow & { type: AccountType; debitBal: number; creditBal: number };
type TrialBalance = {
  sections: Array<{ type: AccountType; rows: TrialBalanceRow[] }>;
  totalDebit: number;
  totalCredit: number;
  balanced: boolean;
};

export async function trialBalance(db: TenantDb, asOf: Date, basis?: Basis): Promise<TrialBalance> {
  // The books close at each year end (sweep S4): income and expense show this
  // fiscal year's activity, and every earlier year's net income sits in
  // retained earnings — what a preparer's tax software expects, and the same
  // split the balance sheet makes. The totals still tie: the prior years' P&L
  // lines move onto 3900, they don't vanish.
  const yearStart = fiscalYearStart(asOf, await fiscalStartMonth(db));
  const { all, prior } = await windowedBalances(db, [
    { key: "all", to: asOf },
    { key: "prior", to: new Date(yearStart.getTime() - 1) },
  ], basis);
  const priorById = new Map(prior.map((b) => [b.id, b]));
  // Σ (debit − credit) of every P&L line before this year: a profit is negative.
  let priorPnlNet = 0;
  for (const b of prior) {
    if (b.type === "INCOME" || b.type === "EXPENSE") priorPnlNet += b.debitCents - b.creditCents;
  }

  const byType = new Map<AccountType, TrialBalanceRow[]>(ACCOUNT_TYPES.map((t) => [t, []]));
  let totalDebit = 0;
  let totalCredit = 0;
  let retainedDone = false;
  const push = (b: AccountBalance, net: number) => {
    if (net === 0 && b.debitCents === 0 && b.creditCents === 0) return;
    const r: TrialBalanceRow = {
      ...row(b),
      amountCents: signedBalanceCents(b.type, Math.max(net, 0), Math.max(-net, 0)),
      type: b.type,
      debitBal: net > 0 ? net : 0,
      creditBal: net < 0 ? -net : 0,
    };
    totalDebit += r.debitBal;
    totalCredit += r.creditBal;
    byType.get(b.type)!.push(r);
  };
  for (const b of all) {
    let net = b.debitCents - b.creditCents;
    if (b.type === "INCOME" || b.type === "EXPENSE") {
      const p = priorById.get(b.id);
      if (p) net -= p.debitCents - p.creditCents;
      if (net === 0) continue;
      push(b, net);
      continue;
    }
    if (b.type === "EQUITY" && b.code === RETAINED_EARNINGS_CODE) {
      retainedDone = true;
      net += priorPnlNet;
      if (net === 0 && b.debitCents === 0 && b.creditCents === 0) continue;
      push({ ...b, debitCents: net > 0 ? net : 0, creditCents: net < 0 ? -net : 0 }, net);
      continue;
    }
    if (b.debitCents === 0 && b.creditCents === 0) continue;
    push(b, net);
  }
  if (!retainedDone && priorPnlNet !== 0) {
    // No 3900 on the chart (the seed puts one back): the closed years still
    // need a line, or the totals stop tying.
    push(
      {
        id: "retained-earnings",
        code: RETAINED_EARNINGS_CODE,
        name: "Retained Earnings",
        description: null,
        type: "EQUITY",
        currency: "USD",
        isCash: false,
        isArchived: false,
        taxLine: null,
        debitCents: priorPnlNet > 0 ? priorPnlNet : 0,
        creditCents: priorPnlNet < 0 ? -priorPnlNet : 0,
        signedCents: -priorPnlNet,
      },
      priorPnlNet
    );
  }
  return {
    sections: ACCOUNT_TYPES.map((type) => ({ type, rows: byType.get(type)! })).filter((s) => s.rows.length > 0),
    totalDebit,
    totalCredit,
    balanced: totalDebit === totalCredit,
  };
}

// ── The fiscal year ──────────────────────────────────────────────────────────


/** Income less expense of every entry dated before `before` — what the year ends have closed into retained earnings. */
async function netIncomeBefore(db: TenantDb, before: Date): Promise<number> {
  const rows = await db.$queryRaw<Array<{ net: bigint | number | null }>>`
    SELECT SUM(jl."creditCents" - jl."debitCents") AS net
    FROM "JournalLine" jl
    JOIN "Account" a       ON a."workspaceId" = current_workspace_id() AND a."id" = jl."accountId"
    JOIN "JournalEntry" je ON je."workspaceId" = current_workspace_id() AND je."id" = jl."journalEntryId"
    WHERE jl."workspaceId" = current_workspace_id() AND a."type" IN ('INCOME', 'EXPENSE') AND je."date" < ${before} AND ${STATEMENT_ENTRY_SQL}
  `;
  return Number(rows[0]?.net ?? 0);
}

/**
 * An account's balance carried into `from`, with the books closed at every
 * year end (sweep S4): an income or expense account opens each fiscal year at
 * zero, so it carries in only this year's activity before `from`; 3900
 * Retained Earnings carries in every earlier year's net income on top of
 * what is booked to it; everything else carries its balance. The account
 * ledger page, get_account_ledger and the general ledger all open this way.
 */
export async function openingBalance(
  db: TenantDb,
  account: { id: string; code: string; type: string },
  from: Date,
  /** The closing-entry filter, when the caller already has it (lib/balances.ts → statementEntries). */
  known?: Prisma.JournalEntryWhereInput
): Promise<number> {
  const type = asAccountType(account.type);
  const pnl = type === "INCOME" || type === "EXPENSE";
  const yearStart = fiscalYearStart(from, await fiscalStartMonth(db));
  const notClosing = known ?? (await statementEntries(db));
  const [own, closed] = await Promise.all([
    db.journalLine.aggregate({
      _sum: { debitCents: true, creditCents: true },
      where: { accountId: account.id, journalEntry: { date: pnl ? { gte: yearStart, lt: from } : { lt: from }, AND: [notClosing] } },
    }),
    account.code === RETAINED_EARNINGS_CODE ? netIncomeBefore(db, yearStart) : Promise.resolve(0),
  ]);
  return signedBalanceCents(type, Number(own._sum.debitCents ?? 0), Number(own._sum.creditCents ?? 0)) + closed;
}

/**
 * The year ends inside a period: the first day of each fiscal year after
 * `from`'s, up to `to`. The statements close the books there (sweep S4), so a ledger that
 * runs over one closes them too — an income or expense account back to zero,
 * the year's net income onto 3900 — or its closing balance isn't the trial
 * balance's (R-H8).
 */
function yearEndsWithin(from: Date, to: Date, startMonth: number): Date[] {
  const out: Date[] = [];
  const first = fiscalYearStart(from, startMonth);
  for (let b = new Date(first.getFullYear() + 1, first.getMonth(), 1); b.getTime() <= to.getTime(); b = new Date(b.getFullYear() + 1, b.getMonth(), 1)) {
    out.push(b);
  }
  return out;
}

/**
 * yearEndsWithin, less those that close a year before the books' first
 * entry: they move nothing, and each is a query of its own. "All time" starts
 * at FAR_PAST, so it was 26 aggregates at once, more than the pool has
 * connections, for a company whose books began last year.
 */
async function yearEndsOfBooks(db: TenantDb, from: Date, to: Date): Promise<Date[]> {
  const ends = yearEndsWithin(from, to, await fiscalStartMonth(db));
  if (ends.length <= 1) return ends;
  const first = await db.journalEntry.findFirst({ orderBy: { date: "asc" }, select: { date: true } });
  // A year end closes the year before it, so the first that can move anything
  // is the first one after the first entry.
  return first ? ends.filter((b) => b.getTime() > first.date.getTime()) : [];
}

/**
 * What each year end inside the period does to one account (R-H8): an income
 * or expense account gives up the year's balance, 3900 takes the year's net
 * income, any other account is untouched. Oldest first; years that moved
 * nothing are left out. `periodEnds`: the period's year ends (yearEndsOfBooks).
 */
async function yearClosesOf(
  db: TenantDb,
  account: { id: string; code: string },
  type: AccountType,
  periodEnds: Date[],
  notClosing: Prisma.JournalEntryWhereInput
): Promise<Array<YearClose & { boundary: Date }>> {
  const pnl = type === "INCOME" || type === "EXPENSE";
  const retained = account.code === RETAINED_EARNINGS_CODE;
  const ends = pnl || retained ? periodEnds : [];
  if (ends.length === 0) return [];
  const cents = pnl
    ? await Promise.all(
        ends.map(async (b) => {
          const year = await db.journalLine.aggregate({
            _sum: { debitCents: true, creditCents: true },
            where: { accountId: account.id, journalEntry: { date: { gte: yearBefore(b), lt: b }, AND: [notClosing] } },
          });
          return -signedBalanceCents(type, Number(year._sum.debitCents ?? 0), Number(year._sum.creditCents ?? 0));
        })
      )
    : await (async () => {
        const before = await Promise.all([yearBefore(ends[0]), ...ends].map((d) => netIncomeBefore(db, d)));
        return ends.map((_, i) => before[i + 1] - before[i]);
      })();
  return ends
    .map((b, i) => ({ boundary: b, ...yearClosedAt(b), cents: cents[i] }))
    .filter((c) => c.cents !== 0);
}

/** The first day of the fiscal year before the one starting on `boundary`. */
function yearBefore(boundary: Date): Date {
  return new Date(boundary.getFullYear() - 1, boundary.getMonth(), 1);
}

/** The year a boundary closes: it ends the day before, and is named for that day's year. */
function yearClosedAt(boundary: Date): { date: Date; year: number } {
  const date = new Date(boundary.getFullYear(), boundary.getMonth(), 0);
  return { date, year: date.getFullYear() };
}

/** What a year end does to an account's balance. */
type YearClose = {
  /** The last day of the year closed. */
  date: Date;
  year: number;
  cents: number;
};

function yearCloseLabel(type: AccountType, year: number): { description: string; contra: string } {
  return type === "INCOME" || type === "EXPENSE"
    ? { description: `${year} closed to retained earnings`, contra: `${RETAINED_EARNINGS_CODE} Retained Earnings` }
    : { description: `${year} net income closed in`, contra: "Income and expense" };
}

// ── One account's ledger ─────────────────────────────────────────────────────

type AccountLedgerRow = {
  id: string;
  date: Date;
  entryId: string;
  /** The entry's memo (a feed entry's is its bank description). */
  memo: string | null;
  /** The bank's description when the entry came from a transaction, else the memo. */
  description: string;
  transactionId: string | null;
  debitCents: number;
  creditCents: number;
  nativeCurrency: string | null;
  nativeDebitCents: number | null;
  nativeCreditCents: number | null;
  fxRateToUsd: number | null;
  /** The entry's other accounts. */
  contra: Array<{ code: string; name: string }>;
  /** The account's balance after this line; null while searching (a balance after only the matches is none). */
  balanceAfter: number | null;
};

type AccountLedgerPage = {
  openingCents: number;
  debitTotal: number;
  creditTotal: number;
  closingCents: number;
  /** Lines in the period (or matching the search). */
  total: number;
  /** Newest first. */
  lines: AccountLedgerRow[];
  hasMore: boolean;
  /**
   * The year ends inside the period, oldest first, and what each did to the
   * balance (R-H8): opening, debits and credits come to the closing balance
   * with these added.
   */
  yearCloses: YearClose[];
};

/**
 * One account's history for a period, newest first: the balance carried in
 * (openingBalance), each line with the balance after it, the balance carried
 * out. The figures are the period's whatever the search: a search narrows the
 * rows, not the balance (M11). The account ledger page and get_account_ledger
 * both render this (D5-2), so their figures can't disagree.
 */
export async function accountLedger(
  db: TenantDb,
  account: { id: string; code: string; type: string },
  from: Date,
  to: Date,
  opts: { q?: string; skip?: number; take: number }
): Promise<AccountLedgerPage> {
  // On one snapshot, like cashFlow: the closing balance, the period's sums and
  // the lines are separate reads, and a sync committing between them left the
  // balance after the newest line disagreeing with the closing balance.
  return onOneSnapshot(db, (tx) => accountLedgerOn(tx, account, from, to, opts));
}

async function accountLedgerOn(
  db: TenantDb,
  account: { id: string; code: string; type: string },
  from: Date,
  to: Date,
  opts: { q?: string; skip?: number; take: number }
): Promise<AccountLedgerPage> {
  const type = asAccountType(account.type);
  const q = opts.q?.trim() || undefined;
  const [notClosing, ends] = await Promise.all([statementEntries(db), yearEndsOfBooks(db, from, to)]);
  const inPeriod: Prisma.JournalLineWhereInput = { accountId: account.id, journalEntry: { date: { gte: from, lte: to }, AND: [notClosing] } };
  const where: Prisma.JournalLineWhereInput = q
    ? {
        accountId: account.id,
        journalEntry: {
          date: { gte: from, lte: to },
          AND: [notClosing],
          OR: [
            // `%` and `_` as typed, not wildcards (R-L78).
            { memo: { contains: likeText(q), mode: "insensitive" } },
            { transaction: { description: { contains: likeText(q), mode: "insensitive" } } },
          ],
        },
      }
    : inPeriod;
  // Same-day rows by createdAt then id, so they and their balances keep their order between loads.
  const order: Prisma.JournalLineOrderByWithRelationInput[] = [
    { journalEntry: { date: "desc" } },
    { journalEntry: { createdAt: "desc" } },
    { id: "desc" },
  ];
  const skip = opts.skip ?? 0;
  const [openingCents, sums, matched, lines, closes, newer] = await Promise.all([
    openingBalance(db, account, from, notClosing),
    db.journalLine.aggregate({ _sum: { debitCents: true, creditCents: true }, _count: true, where: inPeriod }),
    q ? db.journalLine.count({ where }) : null,
    db.journalLine.findMany({
      where,
      orderBy: order,
      skip,
      take: opts.take + 1,
      select: {
        id: true,
        debitCents: true,
        creditCents: true,
        nativeCurrency: true,
        nativeDebitCents: true,
        nativeCreditCents: true,
        fxRateToUsd: true,
        journalEntry: {
          select: {
            id: true,
            date: true,
            memo: true,
            transaction: { select: { id: true, description: true } },
            lines: { select: { accountId: true, account: { select: { code: true, name: true } } } },
          },
        },
      },
    }),
    yearClosesOf(db, account, type, ends, notClosing),
    // What the earlier (newer) pages took off the closing balance.
    !q && skip > 0
      ? db.journalLine.aggregate({ _sum: { debitCents: true, creditCents: true }, where, orderBy: order, take: skip })
      : null,
  ]);
  const debitTotal = Number(sums._sum.debitCents ?? 0);
  const creditTotal = Number(sums._sum.creditCents ?? 0);
  const closingCents =
    openingCents + signedBalanceCents(type, debitTotal, creditTotal) + closes.reduce((t, c) => t + c.cents, 0);
  const hasMore = lines.length > opts.take;
  const page = hasMore ? lines.slice(0, opts.take) : lines;

  // The balance after the newest line is the closing balance; walking down,
  // each line's balance is the one after it, and a year end crossed takes
  // back what it closed. On a later page, start from the closing balance less
  // the lines on the earlier (newer) pages.
  let running: number | null = null;
  const newestFirst = [...closes].reverse();
  let k = 0;
  if (!q) {
    running = closingCents;
    if (newer) running -= signedBalanceCents(type, Number(newer._sum.debitCents ?? 0), Number(newer._sum.creditCents ?? 0));
  }
  return {
    openingCents,
    debitTotal,
    creditTotal,
    closingCents,
    total: matched ?? sums._count,
    hasMore,
    yearCloses: closes.map(({ date, year, cents }) => ({ date, year, cents })),
    lines: page.map((l) => {
      if (running !== null) {
        for (; k < newestFirst.length && newestFirst[k].boundary > l.journalEntry.date; k++) running -= newestFirst[k].cents;
      }
      const balanceAfter = running;
      if (running !== null) running -= signedBalanceCents(type, l.debitCents, l.creditCents);
      const e = l.journalEntry;
      return {
        id: l.id,
        date: e.date,
        entryId: e.id,
        memo: e.memo,
        description: e.transaction?.description ?? e.memo ?? "",
        transactionId: e.transaction?.id ?? null,
        debitCents: l.debitCents,
        creditCents: l.creditCents,
        nativeCurrency: l.nativeCurrency,
        nativeDebitCents: l.nativeDebitCents,
        nativeCreditCents: l.nativeCreditCents,
        fxRateToUsd: l.fxRateToUsd,
        contra: e.lines.filter((x) => x.accountId !== account.id).map((x) => x.account),
        balanceAfter,
      };
    }),
  };
}

// ── General ledger ───────────────────────────────────────────────────────────

type LedgerLine = {
  id: string;
  date: Date;
  description: string;
  memo: string;
  source: string | null;
  contra: string;
  debitCents: number;
  creditCents: number;
  running: number;
  /** A year end the ledger closes, not a line in the books (R-H8). */
  yearEnd?: true;
};
type LedgerAccount = {
  account: { id: string; code: string; name: string; type: AccountType };
  openingCents: number;
  /** The period's closing balance — from an aggregate, so right even when `cap` cut the lines short. */
  closingCents: number;
  lines: LedgerLine[];
  /** Lines in the period, year ends included; more than `lines.length` when `cap` cut them short. */
  lineTotal: number;
};
type GeneralLedger = {
  sections: Array<{ type: AccountType; accounts: LedgerAccount[] }>;
  /** Lines returned. */
  lineCount: number;
  /** Lines in the period. */
  lineTotal: number;
  /** True when `cap` cut the lines short. Every closing balance is still the period's; the rows stop early. */
  truncated: boolean;
};

/**
 * Every account's activity for the period with the balance carried in and
 * running through, each year end inside the period a line of its own. `cap` bounds what a page will render; the CSV passes
 * none. When it bites, `truncated` says so; the closing balances come from an
 * aggregate, so they stay the period's (M5). Contra names are read once per
 * entry, not copied onto every line (sweep S20).
 */
export async function generalLedger(
  db: TenantDb,
  from: Date,
  to: Date,
  /**
   * `accountIds`: only these accounts' lines — the CSV export walks the ledger
   * a few accounts at a time (S91), and passes the whole ledger's `totals`
   * (ledgerTotals), read once rather than again for every few accounts.
   */
  opts: { cap?: number; accountIds?: string[]; notClosing?: Prisma.JournalEntryWhereInput; totals?: LedgerTotals } = {}
): Promise<GeneralLedger> {
  // On one snapshot, like cashFlow: a closing balance (from the period's
  // aggregate) and the lines running up to it are separate reads.
  return onOneSnapshot(db, (tx) => generalLedgerOn(tx, from, to, opts));
}

/** What the general ledger sums over every account: what it opens and closes on. */
type LedgerTotals = Awaited<ReturnType<typeof ledgerTotals>>;

/**
 * Every account, and per account its lines before the period, before the
 * period's fiscal year, in the period (summed and counted), and in each year
 * that ends inside it. Whole-ledger aggregates, whichever accounts are shown.
 */
export async function ledgerTotals(db: TenantDb, from: Date, to: Date, notClosing: Prisma.JournalEntryWhereInput) {
  // Opening balances close the books at each year end (sweep S4): income and
  // expense carry in only this fiscal year's activity before `from`, and 3900
  // carries every earlier year's net income — openingBalance's rule, for every
  // account in two aggregates. One when `from` starts a year: they're the same sum.
  const yearStart = fiscalYearStart(from, await fiscalStartMonth(db));
  const before = (lt: Date) =>
    db.journalLine.groupBy({
      by: ["accountId"],
      _sum: { debitCents: true, creditCents: true },
      where: { journalEntry: { date: { lt }, AND: [notClosing] } },
    });
  const ends = await yearEndsOfBooks(db, from, to);
  const [accounts, opening, closedYears, inPeriod, endedYears] = await Promise.all([
    db.account.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true, type: true } }),
    before(from),
    yearStart.getTime() === from.getTime() ? null : before(yearStart),
    db.journalLine.groupBy({
      by: ["accountId"],
      _sum: { debitCents: true, creditCents: true },
      _count: { _all: true },
      where: { journalEntry: { date: { gte: from, lte: to }, AND: [notClosing] } },
    }),
    // Each year that ends inside the period, per account: what its year end
    // closes (R-H8).
    Promise.all(
      ends.map((b) =>
        db.journalLine.groupBy({
          by: ["accountId"],
          _sum: { debitCents: true, creditCents: true },
          where: { journalEntry: { date: { gte: yearBefore(b), lt: b }, AND: [notClosing] } },
        })
      )
    ),
  ]);
  return { accounts, opening, closedYears: closedYears ?? opening, inPeriod, ends, endedYears };
}

async function generalLedgerOn(
  db: TenantDb,
  from: Date,
  to: Date,
  opts: { cap?: number; accountIds?: string[]; notClosing?: Prisma.JournalEntryWhereInput; totals?: LedgerTotals }
): Promise<GeneralLedger> {
  const only = opts.accountIds ? new Set(opts.accountIds) : null;
  const notClosing = opts.notClosing ?? (await statementEntries(db));
  const [{ accounts, opening, closedYears, inPeriod, ends, endedYears }, lines] = await Promise.all([
    opts.totals ?? ledgerTotals(db, from, to, notClosing),
    db.journalLine.findMany({
      where: { journalEntry: { date: { gte: from, lte: to }, AND: [notClosing] }, ...(only ? { accountId: { in: [...only] } } : {}) },
      select: {
        id: true,
        accountId: true,
        journalEntryId: true,
        debitCents: true,
        creditCents: true,
        memo: true,
        journalEntry: {
          select: {
            date: true,
            memo: true,
            transaction: { select: { description: true, source: true } },
          },
        },
      },
      orderBy: [{ journalEntry: { date: "asc" } }, { journalEntry: { createdAt: "asc" } }, { id: "asc" }],
      ...(opts.cap ? { take: opts.cap + 1 } : {}),
    }),
  ]);
  const truncated = !!opts.cap && lines.length > opts.cap;
  const kept = truncated ? lines.slice(0, opts.cap) : lines;
  // A year end past the last line a capped ledger shows is past where it stops.
  const shownThrough = truncated ? kept[kept.length - 1]?.journalEntry.date ?? from : to;

  // Each entry's accounts, once: the contra column names the others.
  const nameById = new Map(accounts.map((a) => [a.id, a.name]));
  const entryAccounts = new Map<string, string[]>();
  const entryIds = [...new Set(kept.map((l) => l.journalEntryId))];
  for (let i = 0; i < entryIds.length; i += 5000) {
    const rows = await db.journalLine.findMany({
      where: { journalEntryId: { in: entryIds.slice(i, i + 5000) } },
      select: { journalEntryId: true, accountId: true },
    });
    for (const r of rows) {
      const list = entryAccounts.get(r.journalEntryId) ?? [];
      list.push(r.accountId);
      entryAccounts.set(r.journalEntryId, list);
    }
  }
  const periodByAccount = new Map(inPeriod.map((p) => [p.accountId, p]));

  const openingByAccount = new Map(opening.map((o) => [o.accountId, o._sum]));
  const closedByAccount = new Map(closedYears.map((o) => [o.accountId, o._sum]));
  const typeById = new Map(accounts.map((a) => [a.id, a.type]));
  let closedNetIncome = 0;
  for (const [accountId, sum] of closedByAccount) {
    const t = typeById.get(accountId);
    if (t === "INCOME" || t === "EXPENSE") closedNetIncome += Number(sum.creditCents ?? 0) - Number(sum.debitCents ?? 0);
  }
  // Per year end: each income and expense account's year, and the year's net income.
  const yearByEnd = endedYears.map((rows) => new Map(rows.map((r) => [r.accountId, r._sum])));
  const netIncomeByEnd = endedYears.map((rows) =>
    rows.reduce((t, r) => {
      const ty = typeById.get(r.accountId);
      return ty === "INCOME" || ty === "EXPENSE" ? t + Number(r._sum.creditCents ?? 0) - Number(r._sum.debitCents ?? 0) : t;
    }, 0)
  );
  const linesByAccount = new Map<string, typeof kept>();
  for (const l of kept) {
    const list = linesByAccount.get(l.accountId) ?? [];
    list.push(l);
    linesByAccount.set(l.accountId, list);
  }

  const sections = ACCOUNT_TYPES.map((type) => ({
    type,
    accounts: accounts
      .filter((a) => a.type === type && (!only || only.has(a.id)))
      .map((a): LedgerAccount => {
        const o = openingByAccount.get(a.id);
        let openingCents = signedBalanceCents(type, Number(o?.debitCents ?? 0), Number(o?.creditCents ?? 0));
        if (type === "INCOME" || type === "EXPENSE") {
          const closed = closedByAccount.get(a.id);
          openingCents -= signedBalanceCents(type, Number(closed?.debitCents ?? 0), Number(closed?.creditCents ?? 0));
        } else if (a.code === RETAINED_EARNINGS_CODE) {
          openingCents += closedNetIncome;
        }
        const pnl = type === "INCOME" || type === "EXPENSE";
        const closes = ends
          .map((boundary, i) => {
            const year = yearByEnd[i].get(a.id);
            const cents = pnl
              ? -signedBalanceCents(type, Number(year?.debitCents ?? 0), Number(year?.creditCents ?? 0))
              : a.code === RETAINED_EARNINGS_CODE
                ? netIncomeByEnd[i]
                : 0;
            return { boundary, ...yearClosedAt(boundary), cents };
          })
          .filter((c) => c.cents !== 0);
        let running = openingCents;
        let k = 0;
        const acctLines: LedgerLine[] = [];
        // A year end, as a line of its own where it falls among the others.
        const closeThrough = (date: Date) => {
          for (; k < closes.length && closes[k].boundary <= date; k++) {
            const c = closes[k];
            if (c.boundary > shownThrough) continue;
            running += c.cents;
            acctLines.push({
              id: `year-end:${a.id}:${c.year}`,
              date: c.date,
              ...yearCloseLabel(type, c.year),
              memo: "",
              source: null,
              ...asDebitCredit(type, c.cents),
              running,
              yearEnd: true,
            });
          }
        };
        for (const l of linesByAccount.get(a.id) ?? []) {
          closeThrough(l.journalEntry.date);
          running += signedBalanceCents(type, l.debitCents, l.creditCents);
          const t = l.journalEntry.transaction;
          const description = t?.description ?? l.journalEntry.memo ?? "";
          // A feed entry's memo is its description; only say it once.
          const memo = l.memo ?? (l.journalEntry.memo !== description ? l.journalEntry.memo ?? "" : "");
          acctLines.push({
            id: l.id,
            date: l.journalEntry.date,
            description,
            memo,
            source: t?.source ?? null,
            contra: (entryAccounts.get(l.journalEntryId) ?? [])
              .filter((id) => id !== a.id)
              .map((id) => nameById.get(id) ?? "")
              .join(", "),
            debitCents: l.debitCents,
            creditCents: l.creditCents,
            running,
          });
        }
        closeThrough(to);
        const p = periodByAccount.get(a.id);
        const closingCents =
          openingCents +
          signedBalanceCents(type, Number(p?._sum.debitCents ?? 0), Number(p?._sum.creditCents ?? 0)) +
          closes.reduce((t, c) => t + c.cents, 0);
        return {
          account: { ...a, type },
          openingCents,
          closingCents,
          lines: acctLines,
          lineTotal: (p?._count._all ?? 0) + closes.length,
        };
      })
      .filter((x) => x.openingCents !== 0 || x.lineTotal > 0),
  })).filter((s) => s.accounts.length > 0);

  const lineTotal = inPeriod.reduce((n, p) => n + p._count._all, 0);
  return { sections, lineCount: kept.length, lineTotal, truncated };
}

// ── Cash flow ────────────────────────────────────────────────────────────────

export type CashFlowSection = "operating" | "investing" | "financing";
/** The sections in the order a statement shows them, and what each is called: on the page, in the CSV and in the PDF alike. */
export const CASH_FLOW_SECTIONS: CashFlowSection[] = ["operating", "investing", "financing"];
export const CASH_FLOW_LABEL: Record<CashFlowSection, string> = {
  operating: "Operating activities",
  investing: "Investing activities",
  financing: "Financing activities",
};
export type CashFlow = {
  rows: Record<CashFlowSection, ReportRow[]>;
  totals: Record<CashFlowSection, number>;
  openingCash: number;
  closingCash: number;
  netChange: number;
  cashCodes: string[];
};

// Which section a non-cash account's movement files under. Direct method,
// cash basis, by the code's band (sweep S32):
//   - income and expense: operating;
//   - liabilities 2000–2499 — cards, payables, accruals — operating: paying the
//     card bill is paying vendors a month late (ASC 230; deep review M2);
//   - liabilities 2500 and up — 2600 Due to Founders, notes, venture debt —
//     financing: what reaches cash on 2600 is a founder lending the company
//     money or being repaid (a founder's out-of-pocket expense, DR expense /
//     CR 2600, never touches cash, so it isn't here at all);
//   - equity: financing;
//   - non-cash assets 1100–1499 — receivables, prepaid, deposits — operating;
//     1500 and up — equipment, investments — investing.
export function sectionFor(account: { type: AccountType; code: string }): CashFlowSection {
  if (account.type === "INCOME" || account.type === "EXPENSE") return "operating";
  const band = Number(account.code.slice(0, 2));
  if (account.type === "LIABILITY") return band < 25 ? "operating" : "financing";
  if (account.type === "EQUITY") return "financing";
  return isCurrentAsset(account.code) ? "operating" : "investing";
}

/**
 * How cash moved in the period, by the non-cash account on the other side of
 * every cash-touching entry: contribution = credit − debit, so a positive
 * figure is cash in. Inter-cash transfers touch only cash accounts and drop
 * out. Aggregated in SQL (M39): the period's entries never leave Postgres.
 */
export async function cashFlow(db: TenantDb, from: Date, to: Date): Promise<CashFlow> {
  return onOneSnapshot(db, (tx) => cashFlowOn(tx, from, to));
}

async function cashFlowOn(db: TenantDb, from: Date, to: Date): Promise<CashFlow> {
  // The cash accounts from the balances read, not a query of their own: on
  // one snapshot every query is a round trip in turn (R-M66). Read, not
  // hardcoded — Wise's 1030–1069 are allocated on demand — and archived ones
  // included, as the balances include them: opening cash is closing less the
  // period's flow, and the two must agree about every account.
  const balancesAtClose = await accountBalances(db, { to });
  const cashAtClose = balancesAtClose.filter((b) => b.type === "ASSET" && isCashAccount(b));
  const cashCodes = cashAtClose.map((b) => b.code);
  const grouped =
    cashCodes.length === 0
      ? ([] as Array<{ id: string; code: string; name: string; type: string; cents: bigint | number }>)
      : await db.$queryRaw<Array<{ id: string; code: string; name: string; type: string; cents: bigint | number }>>`
          SELECT a."id", a."code", a."name", a."type",
                 SUM(jl."creditCents" - jl."debitCents") AS cents
          FROM "JournalLine" jl
          JOIN "Account" a ON a."workspaceId" = current_workspace_id() AND a."id" = jl."accountId"
          JOIN "JournalEntry" je ON je."workspaceId" = current_workspace_id() AND je."id" = jl."journalEntryId"
          WHERE jl."workspaceId" = current_workspace_id() AND je."date" >= ${from} AND je."date" <= ${to} AND ${STATEMENT_ENTRY_SQL}
            AND a."code" NOT IN (${Prisma.join(cashCodes)})
            -- A bank matched to a statement (CR 3950) is where its cash starts,
            -- not money raised: it goes into opening cash (R-M25).
            AND a."code" <> ${OPENING_BALANCE_CODE}
            AND EXISTS (
              SELECT 1 FROM "JournalLine" c JOIN "Account" ca ON ca."workspaceId" = current_workspace_id() AND ca."id" = c."accountId"
              WHERE c."workspaceId" = current_workspace_id() AND c."journalEntryId" = je."id" AND ca."code" IN (${Prisma.join(cashCodes)})
            )
          GROUP BY a."id", a."code", a."name", a."type"
        `;

  const closingCash = cashAtClose.reduce((s, b) => s + b.signedCents, 0);
  const rows: Record<CashFlowSection, ReportRow[]> = { operating: [], investing: [], financing: [] };
  const totals: Record<CashFlowSection, number> = { operating: 0, investing: 0, financing: 0 };
  let netChange = 0;
  for (const g of grouped) {
    const cents = Number(g.cents);
    if (cents === 0) continue;
    const section = sectionFor({ type: g.type as AccountType, code: g.code });
    rows[section].push({ id: g.id, code: g.code, name: g.name, amountCents: cents });
    totals[section] += cents;
    netChange += cents;
  }
  for (const s of Object.keys(rows) as CashFlowSection[]) {
    rows[s].sort((a, b) => Math.abs(b.amountCents) - Math.abs(a.amountCents));
  }
  return { rows, totals, openingCash: closingCash - netChange, closingCash, netChange, cashCodes };
}

// ── Year end ─────────────────────────────────────────────────────────────────

type YearEnd = {
  year: number;
  from: Date;
  to: Date;
  /** The year's P&L, not since-inception (H2). */
  pnl: ProfitAndLoss;
  totalAssets: number;
  /** As on the balance sheet: foreign cash at each line's own rate (L68). */
  fxNote: string | null;
  /**
   * The year's transactions still waiting for a category, money out and in —
   * counted as "To review" counts them (lib/transactions.ts → needsReview,
   * ignoring the lock: a closed year's leftovers still show), so clearing
   * that view clears this (S47).
   */
  uncategorized: { out: number; in: number };
};

/**
 * The fiscal years the books cover, each named for the calendar year it ends in
 * (lib/fiscalYear.ts): the first entry's to the one `now` is in. What the
 * Year-end page can open.
 */
export async function yearEndYears(db: TenantDb, now: Date, fiscalStart: number): Promise<{ first: number; current: number }> {
  const entry = await db.journalEntry.findFirst({ orderBy: { date: "asc" }, select: { date: true } });
  const current = fiscalYearOf(now, fiscalStart);
  return { first: firstFiscalYear(entry?.date ?? null, current, fiscalStart), current };
}

export async function yearEnd(db: TenantDb, year: number): Promise<YearEnd> {
  const days = fiscalYearDays(year, await fiscalStartMonth(db));
  const from = days.first;
  const to = endOfDay(days.last);
  const waiting = (code: string) =>
    db.transaction.count({
      where: {
        AND: [
          needsReview(null),
          { date: { gte: from, lte: to } },
          { journalEntry: { lines: { some: { account: { code } } } } },
        ],
      },
    });
  // The year and the balances at its end in one scan, not two (R-M66).
  const [{ year: yearBalances, closing }, uncatExpense, uncatIncome] = await Promise.all([
    windowedBalances(db, [{ key: "year", from, to }, { key: "closing", to }]),
    waiting(UNCATEGORIZED_CODE),
    waiting(UNCATEGORIZED_INCOME_CODE),
  ]);
  return {
    year,
    from,
    to,
    pnl: profitAndLossFrom(yearBalances),
    totalAssets: closing.filter((b) => b.type === "ASSET").reduce((s, b) => s + b.signedCents, 0),
    fxNote: foreignCashNote(closing),
    uncategorized: { out: uncatExpense, in: uncatIncome },
  };
}
