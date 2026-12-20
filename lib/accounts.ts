import type { AccountType, NormalBalance, TxnSource } from "@/lib/types";
import type { SyncTarget } from "@/lib/syncWorkspace";

export const NORMAL_BALANCE: Record<AccountType, NormalBalance> = {
  ASSET: "DEBIT",
  EXPENSE: "DEBIT",
  LIABILITY: "CREDIT",
  EQUITY: "CREDIT",
  INCOME: "CREDIT",
};

export const ACCOUNT_TYPE_LABEL: Record<AccountType, string> = {
  ASSET: "Asset",
  LIABILITY: "Liability",
  EQUITY: "Equity",
  INCOME: "Income",
  EXPENSE: "Expense",
};

const CATEGORY_TYPES = ["EXPENSE", "INCOME"] as const satisfies readonly AccountType[];
export type CategoryType = (typeof CATEGORY_TYPES)[number];

export function isCategoryType(t: string): t is CategoryType {
  return t === "EXPENSE" || t === "INCOME";
}

export function isBalanceSheetType(t: string): t is "ASSET" | "LIABILITY" | "EQUITY" {
  return t === "ASSET" || t === "LIABILITY" || t === "EQUITY";
}

// "Nobody has decided yet" — one bucket per direction, so an unknown deposit
// is never silently counted as income. lib/categorize decides what goes here.
export const UNCATEGORIZED_CODE = "6900";
export const UNCATEGORIZED_INCOME_CODE = "4990";
export const UNCATEGORIZED_CODES = new Set([UNCATEGORIZED_CODE, UNCATEGORIZED_INCOME_CODE]);
/** What the company owes its founders for what they paid personally (lib/categorize/decide.ts). */
export const DUE_TO_FOUNDERS_CODE = "2600";
/** Every earlier year's net income, plus whatever is booked to it (lib/reports.ts). */
export const RETAINED_EARNINGS_CODE = "3900";

// Wise holds one balance per currency, and we mirror that with one account per
// currency rather than collapsing them. 1030 (Wise USD) is seeded; the rest are
// allocated on demand from this band the first time a currency is seen.
// See docs/wise.md → "One account per currency".
export const WISE_CODE_MIN = 1030;
export const WISE_CODE_MAX = 1069;

export function isWiseAccountCode(code: string): boolean {
  if (!/^\d+$/.test(code)) return false;
  const n = Number(code);
  return n >= WISE_CODE_MIN && n <= WISE_CODE_MAX;
}

// Where the two legs of a Wise balance-to-balance move land. Each leg arrives in
// a different statement and neither names the other side, so both book against
// clearing; a non-zero balance here means a leg is unsynced or unmatched.
export const WISE_CLEARING_CODE = "1090";

// Treasury and money-market holdings: a cash equivalent, seeded as a bank
// account (isCash) so a sweep into T-bills is neither burn nor investing (S12).
export const TREASURY_CODE = "1200";

// Notes and coins: the till, the petty cash box. A cash sale or a petty cash
// purchase is added by hand with this as where the money moved; taking cash
// out of the bank is that bank row filed here. Seeded as cash (isCash), since
// it is, and not reserved: a company that never holds cash may delete it.
export const CASH_ON_HAND_CODE = "1080";

// The Ramp card, and where Ramp's own record of each payment onto it lands.
// Ramp is paid from a bank outside Ramp — for most of our companies one Frac
// doesn't see yet — so the card side books every payment DR 2010 / CR 1095,
// and the paying bank's outflow, when it is connected (or imported from a
// statement), is matched against it as a transfer. Unlike 1090 the clearing
// is NOT cash: a balance here is money that left a bank Frac doesn't hold,
// and counting it would understate the cash Frac can see. lib/syncRamp.ts.
export const RAMP_CARD_CODE = "2010";
export const RAMP_CLEARING_CODE = "1095";

// Mercury's checking and savings, all on one ledger account, as Meow's
// (lib/syncMercury.ts). Not a reserved code, and not a bank by its code: a
// company may hold its own account at 1070 (an SVB account, a prepaid
// expense), and one not on Mercury may delete the seeded one. The seeded row
// is marked as a bank (isCash); isFeedBank tells Mercury's from a company's
// own — by its name, and by whether Mercury is live yet — for the guards that
// keep a feed's other side off its own bank. mercuryAccountsProblem (lib/syncMercury.ts) refuses to book into an
// account that isn't Mercury's, and lib/accountEdits.ts holds it once
// Mercury has.
export const MERCURY_CHECKING_CODE = "1070";

// Mercury's IO card: what is owed on it. Its charges book from the card's
// own account; its payments from checking. Not reserved, like Ramp's 2010: a
// company's own card may sit at 2020 — lib/syncMercury.ts → mercuryCardProblem
// refuses to book the IO card into it, and lib/accountEdits.ts holds it once
// the card has booked.
export const MERCURY_CARD_CODE = "2020";

// The accounts the feeds book into count as "cash" for the cash-flow
// statement by their code. Add new codes here when you connect another bank;
// Wise's per-currency accounts are covered by the band check below instead,
// since they're created on demand. A bank without a feed is marked on the
// account itself (Account.isCash).
//
// 1090 clearing is included, which looks wrong for a suspense account but
// isn't. The two legs of a balance-to-balance move arrive in two different
// statements, so between syncs the full leg amount sits in clearing — real
// money, in transit between two cash accounts. Excluding it would drop that
// money out of cash on hand and, because the cash-flow report files a non-cash
// asset's movement as a flow (1090, a current asset, under operating —
// lib/reports.ts → sectionFor), would report an ordinary transfer between two
// Wise balances as cash spent and received. Once both legs land only the FX
// residual remains.
const FEED_CASH_CODES = new Set(["1010", "1020", WISE_CLEARING_CODE]);

/** A bank account one of the feeds books into by its code: Brex, Meow, Wise's band and its clearing account. Mercury's is isFeedBank. */
export function isFeedCashCode(code: string): boolean {
  return FEED_CASH_CODES.has(code) || isWiseAccountCode(code);
}

/**
 * A bank a feed books into, judged on the account: the feeds' codes, and
 * 1070 when Mercury feeds it — connected or already booked (`mercuryLive`,
 * lib/settings.ts → mercuryIsLive) — and its name says Mercury (a company's
 * own account at 1070 is its own). What the guards ask that keep a rule or a
 * re-categorisation from booking a feed row's other side onto a fed bank,
 * which books the money twice (deep review H4). Pass the name, and whether
 * Mercury is live, where they're at hand; without them, 1070 counts as Mercury's.
 */
export function isFeedBank(account: { code: string; type: string; name?: string | null }, mercuryLive = true): boolean {
  if (account.type !== "ASSET") return false;
  if (isFeedCashCode(account.code)) return true;
  return account.code === MERCURY_CHECKING_CODE && mercuryLive && (account.name == null || /\bmercury\b/i.test(account.name));
}

/**
 * What a picker needs of an account, and all a page should hand a client
 * component: the rows carry workspace ids, timestamps and descriptions the
 * browser has no use for (A5-27).
 */
export function accountOption(a: { id: string; code: string; name: string; type: string }) {
  return { id: a.id, code: a.code, name: a.name, type: a.type as AccountType };
}

/**
 * Money in a bank: the feeds' own accounts, plus any asset a person marked as
 * a bank account — the Mercury or SVB account Frac has no feed for (sweep S7).
 * Callers check the type is ASSET; this says only whether it is a bank.
 */
export function isCashAccount(account: { code: string; isCash?: boolean | null }): boolean {
  return account.isCash === true || isFeedCashCode(account.code);
}

// Codes the code itself books to — the sync (1010, 1020, 1030, 1090, 2000,
// 4100, 4900, 4990, 5900, 6900), the categoriser (2600, 5210), the transfer
// matcher (4950), the reports' retained earnings (3900), opening balances
// (3950, lib/reconcile.ts) and the Wise band
// (1030–1069, allocated on demand). Archiving or
// re-coding one orphans its history and makes the next sync throw or book
// into a freshly seeded empty account, so Accounts refuses both; creating a
// user account inside the Wise band is refused too, since isCashAccount and
// syncWise would adopt it as a Wise balance. Ramp's two (2010, 1095) and
// Mercury's 1070 and 2020 are not here: a company not on that feed may delete them,
// and one that held its own account at one keeps it — rampAccountsProblem and
// mercuryAccountsProblem refuse to book into it, and lib/accountEdits.ts
// holds them once the feed has.
/** What marks a journal entry as imported from another ledger — QuickBooks first, and the others since (GnuCash, Xero, Wave), under the same mark: its reference starts with this (lib/quickbooks.ts → referenceOf). */
export const QBO_REFERENCE_PREFIX = "qbo:";

export const RESERVED_CODES: ReadonlySet<string> = new Set([
  "1010", "1020", "1090", "2000", "2600", "3900", "3950", "4000", "4100", "4900", "4950", "4990", "5210", "5900", "6900",
]);

export function isReservedCode(code: string): boolean {
  return RESERVED_CODES.has(code) || isWiseAccountCode(code);
}

// Which account a feed's transactions move money through. Wise is per
// currency (1030–1069), so its bank line is found by the band instead; MANUAL
// has no fixed bank, so it falls back to the cash accounts, then the first
// balance-sheet line.
const BANK_CODE_BY_SOURCE: Record<string, string | undefined> = {
  BREX_CASH: "1010",
  MEOW_CHECKING: "1020",
  MERCURY_CHECKING: MERCURY_CHECKING_CODE,
  MERCURY_CARD: MERCURY_CARD_CODE,
  BREX_CARD: "2000",
  RAMP_CARD: RAMP_CARD_CODE,
  // A payment onto the card, seen from the card: its own side is the card.
  RAMP_PAYMENT: RAMP_CARD_CODE,
};

/** The connection a feed's rows come from; null for a transaction typed in by hand or imported from a statement. */
const BANK_BY_SOURCE: Record<TxnSource, SyncTarget | null> = {
  MANUAL: null,
  CSV: null,
  BREX_CARD: "brex",
  BREX_CASH: "brex",
  MEOW_CHECKING: "meow",
  WISE_BALANCE: "wise",
  RAMP_CARD: "ramp",
  RAMP_PAYMENT: "ramp",
  MERCURY_CHECKING: "mercury",
  MERCURY_CARD: "mercury",
  SIMPLEFIN: "simplefin",
};

export function bankOfSource(source: string): SyncTarget | null {
  return (BANK_BY_SOURCE as Record<string, SyncTarget | null>)[source] ?? null;
}

/**
 * The bank an account's money sits at, for its logo: a feed's own account, or
 * Wise's and Ramp's clearing. Ramp's and Mercury's codes aren't reserved, so a
 * company's own account there — a bank at 1095, an asset at 2010, an SVB
 * account at 1070 — is its own, not theirs; pass the account's shape where it
 * is at hand to tell them apart.
 */
export function bankOfAccount(
  code: string,
  shape?: { type?: string; isCash?: boolean | null; name?: string; mercuryLive?: boolean }
): SyncTarget | null {
  if (isWiseAccountCode(code) || code === WISE_CLEARING_CODE) return "wise";
  if (code === MERCURY_CHECKING_CODE && shape) {
    if (shape.mercuryLive === false) return null;
    if ((shape.type !== undefined && shape.type !== "ASSET") || (shape.name !== undefined && !/\bmercury\b/i.test(shape.name))) return null;
  }
  if (code === MERCURY_CARD_CODE && shape) {
    if (shape.isCash || (shape.type !== undefined && shape.type !== "LIABILITY") || (shape.name !== undefined && !/\bmercury\b/i.test(shape.name))) return null;
  }
  if (code === RAMP_CARD_CODE || code === RAMP_CLEARING_CODE) {
    const rampType = code === RAMP_CARD_CODE ? "LIABILITY" : "ASSET";
    if (shape && (shape.isCash || (shape.type !== undefined && shape.type !== rampType))) return null;
  }
  if (code === RAMP_CLEARING_CODE) return "ramp";
  const source = Object.keys(BANK_CODE_BY_SOURCE).find((s) => BANK_CODE_BY_SOURCE[s] === code);
  return source ? bankOfSource(source) : null;
}

/**
 * The line of `lines` that is the transaction's own bank side — the one that
 * must not be re-categorised, split, or paired away. Decided from the
 * Transaction's `source`, not from "the first asset/liability line": a Brex
 * Card paydown from Meow has 2000 first and 1020 second, and picking 2000 as
 * the bank was how C2 (deep review 2026-09-30) credited the wrong account.
 *
 * A hand-added transaction has no fixed bank. With its signed amount (money
 * out is negative) and the lines' sides, its bank is the balance-sheet line
 * on the side the money moved through — credited when it went out, debited
 * when it came in — so a move from 1010 to 1020 reads from 1010, whichever
 * line Postgres returns first (sweep S3).
 */
export function pickBankLine<
  L extends {
    account: { code: string; type: string; isCash?: boolean | null };
    debitCents?: number;
    creditCents?: number;
  },
>(source: string, lines: L[], amountCents?: number): L | undefined {
  const fixed = BANK_CODE_BY_SOURCE[source];
  if (fixed) return lines.find((l) => l.account.code === fixed);
  if (source === "WISE_BALANCE") {
    return (
      lines.find((l) => isWiseAccountCode(l.account.code)) ??
      lines.find((l) => l.account.code === WISE_CLEARING_CODE)
    );
  }
  const balanceSheet = lines.filter((l) => isBalanceSheetType(l.account.type));
  const sided =
    amountCents === undefined || amountCents === 0
      ? []
      : balanceSheet.filter((l) => (amountCents < 0 ? (l.creditCents ?? 0) > 0 : (l.debitCents ?? 0) > 0));
  const pool = sided.length > 0 ? sided : balanceSheet;
  return (
    pool.find((l) => isCashAccount(l.account)) ??
    pool.find((l) => l.account.code === "2000" || l.account.code === RAMP_CARD_CODE) ??
    pool.find((l) => l.account.type === "ASSET" || l.account.type === "LIABILITY")
  );
}

// Foreign-currency cash accounts carry a USD value that is the sum of entries
// each frozen at the rate on its own transaction date — there is no period-end
// revaluation (see docs/wise.md, "Not built"). Any headline that sums cash
// should say so when a foreign balance is actually contributing, rather than
// present a figure that matches no single rate.
export function foreignCashNote(
  balances: Array<{ type: string; code: string; isCash?: boolean; currency: string; signedCents: number }>
): string | null {
  const foreign = balances.filter(
    (b) =>
      b.type === "ASSET" &&
      isCashAccount(b) &&
      (b.currency || "USD").toUpperCase() !== "USD" &&
      b.signedCents !== 0
  );
  if (foreign.length === 0) return null;
  const codes = [...new Set(foreign.map((b) => (b.currency || "").toUpperCase()))].sort();
  return `Includes ${codes.join(", ")} converted at each transaction's own rate — not revalued to today's.`;
}

// Liability accounts NOT due within the next year — excluded from current
// liabilities and from working capital. 2500 Loans Payable, which a company
// with a business type has (lib/companyProfile.ts): a mortgage or a term loan
// isn't paid out of this year's cash, and counted as current it put a
// landlord's whole mortgage against the Overview's cash. SAFEs are
// equity (3200), and 2600 Due to Founders is deliberately current — a founder
// can call the loan whenever the company can afford it, so it reduces working
// capital, which is the honest picture. Add codes here as the chart grows
// (a venture-debt facility, a long-term note). Not the cash-flow statement's
// 2500-and-up band (lib/reports.ts → sectionFor): that splits operating
// from financing, a different question — 2600 is financing and current.
export const LOANS_PAYABLE_CODE = "2500";
const LONG_TERM_LIABILITY_CODES = new Set<string>([LOANS_PAYABLE_CODE]);

// Codes 4000–4099 are sales. Cashback (4100), other income (4900), FX (4950)
// and the uncategorised bucket (4990) are income, not revenue — a "Revenue"
// headline that summed them would show a customer where there was a rebate (M6).
export function isRevenueCode(code: string): boolean {
  return /^40\d\d$/.test(code);
}

/** A card by its code: 2000 Brex Card and any 2000s-range card a company added, which is what runway takes off cash (lib/runway.ts → cardOwedCents). */
export function isCardCode(code: string): boolean {
  return /^20\d\d$/.test(code);
}

/**
 * A current asset by its code band: 1000–1499 (cash, receivables, prepaids),
 * as the cash-flow statement already splits operating from investing. 1500
 * and up — equipment, deposits — isn't spendable in the near term (A6-21).
 */
export function isCurrentAsset(code: string): boolean {
  return Number(code.slice(0, 2)) < 15;
}

/** 2500 and the rest of its band, 2501–2599: where a move from QuickBooks puts its long-term liabilities (lib/quickbooks.ts → BANDS). */
export function isLongTermLiability(code: string): boolean {
  return LONG_TERM_LIABILITY_CODES.has(code) || (code > "2500" && code <= "2599");
}

export function signedBalanceCents(
  type: AccountType,
  debitCents: number,
  creditCents: number
): number {
  return NORMAL_BALANCE[type] === "DEBIT"
    ? debitCents - creditCents
    : creditCents - debitCents;
}

/** signedBalanceCents the other way: the debit or credit that moves the balance by `deltaCents`. */
export function asDebitCredit(type: AccountType, deltaCents: number): { debitCents: number; creditCents: number } {
  const debit = NORMAL_BALANCE[type] === "DEBIT" ? deltaCents > 0 : deltaCents < 0;
  const abs = Math.abs(deltaCents);
  return debit ? { debitCents: abs, creditCents: 0 } : { debitCents: 0, creditCents: abs };
}

/**
 * A bank transaction's category side: every line but its bank line, less the
 * ones a feed books for itself — another bank, Wise's 1090 or Ramp's 1095
 * clearing, which a split or a merge must not rewrite. Any account type: a
 * payment to a founder is 2600 and 5210, a loan payment principal and
 * interest (R-H6). Pure, so the Transactions row reads it as the server does.
 */
export function categorySide<L extends { id: string; account: { code: string; isCash?: boolean | null } }>(
  lines: L[],
  bankLine: { id: string } | undefined
): L[] {
  return lines.filter((l) => l.id !== bankLine?.id && !isCashAccount(l.account) && l.account.code !== RAMP_CLEARING_CODE);
}
