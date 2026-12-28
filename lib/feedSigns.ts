import type { Prisma } from "@prisma/client";
import type { Direction } from "@/lib/categorize/decide";

// The sign convention every reader of `Transaction.amountCents` has to know
// about, on its own so a client component can read it without pulling the
// booking code (lib/feedBooking.ts) into the browser.
//
// SIGN CONVENTION (deep review 2026-09-30, M15). Every feed stores money-out
// as NEGATIVE cents and money-in as positive — banks, statements, and Ramp's
// and Mercury's cards — but two (POSITIVE_IS_OUT below). The Brex card: a
// PURCHASE is stored POSITIVE (the liability grows) and a REFUND negative,
// because that is how Brex's card feed signs them. And a Ramp card payment,
// below. Neither is normalised here because flipping the stored rows is a
// data migration on a live ledger, so instead:
//   - directionOf(), moneyWentOut() and MONEY_OUT below are the only places
//     the exceptions are spelled out, and every reader (the rule learner, the
//     post-sync pass, the MCP tools) goes through them;
//   - both transfer matchers exclude card charges outright (CARD_CHARGE_SOURCES)
//     — a card purchase is never one half of a bank-to-bank transfer, and the
//     paydown rows the Brex card feed carries (COLLECTION / PAYMENT) are
//     skipped at sync time in favour of the bank side.
// Follow-up, when convenient: one migration that negates amountCents WHERE
// source = 'BREX_CARD', then delete the special case in all three.
//
// Ramp is signed like a bank, not like the Brex card: a purchase is stored
// NEGATIVE (money out of the company) and a refund or cashback positive. Its
// card payments are their own source, RAMP_PAYMENT, booked from Ramp's side
// against 1095 clearing because the bank that paid usually isn't connected;
// they — unlike the charges — are transfer halves, so a connected bank's
// outflow (or a CSV statement's) pairs with them (lib/syncRamp.ts).
//
// Mercury's IO card (MERCURY_CARD) is signed like Ramp's: a charge negative.
// Its payments are booked from checking only (DR 2020 / CR 1070), so the
// card has no payment source of its own (lib/syncMercury.ts).

/** CSV: a statement imported by hand for a bank without a feed (lib/csvImport.ts). SIMPLEFIN: SimpleFIN Bridge's rows (lib/syncSimplefin.ts). Both signed like a bank. */
export type FeedSource =
  | "BREX_CARD"
  | "BREX_CASH"
  | "MEOW_CHECKING"
  | "WISE_BALANCE"
  | "CSV"
  | "RAMP_CARD"
  | "RAMP_PAYMENT"
  | "MERCURY_CHECKING"
  | "MERCURY_CARD"
  | "SIMPLEFIN";

/** Card charges, refunds and credits: never one half of a transfer between the company's own banks. */
export const CARD_CHARGE_SOURCES = ["BREX_CARD", "RAMP_CARD", "MERCURY_CARD"];

/** Every row the Ramp feed books (lib/syncRamp.ts). */
export const RAMP_SOURCES = ["RAMP_CARD", "RAMP_PAYMENT"];

/**
 * Which way the money went, as the categoriser was asked at booking time. A
 * card refund is still an OUT relationship with that vendor (cardLinesFor
 * books it through `outflow`), so a rule learned from it applies to the
 * purchases too rather than to nothing.
 */
export function directionOf(source: string, amountCents: number): Direction {
  if (CARD_CHARGE_SOURCES.includes(source)) return "OUT";
  return amountCents >= 0 ? "IN" : "OUT";
}

// Stored positive, read as money out: the Brex card's purchases, and a Ramp
// card payment — positive on the card it pays, but to the company it is cash
// leaving the bank that paid, usually one Frac doesn't see (lib/syncRamp.ts).
export const POSITIVE_IS_OUT = ["BREX_CARD", "RAMP_PAYMENT"];

/**
 * Which way the money itself went — unlike directionOf, a card refund is
 * money in. For telling a person (or an assistant) what happened.
 */
export function moneyWentOut(source: string, amountCents: number): boolean {
  return POSITIVE_IS_OUT.includes(source) ? amountCents > 0 : amountCents < 0;
}

/** The amount signed the way a person reads it — negative is money out — whatever the feed. */
export function displayCents(source: string, amountCents: number): number {
  const abs = Math.abs(amountCents);
  return moneyWentOut(source, amountCents) ? -abs : abs;
}

/** moneyWentOut as a Prisma filter. Its NOT is money in. */
export const MONEY_OUT = {
  OR: [
    { source: { in: POSITIVE_IS_OUT }, amountCents: { gt: 0 } },
    { source: { notIn: POSITIVE_IS_OUT }, amountCents: { lt: 0 } },
  ],
} satisfies Prisma.TransactionWhereInput;

/**
 * Whether a bank row's words say it pays the Brex card: both "brex" and
 * "card". "Brex" alone is as likely a transfer to Brex Checking, which the
 * transfer matcher pairs with the deposit — booking that to the card would
 * leave the deposit unmatched. Meow and Wise ask this; Brex Checking also has
 * the row's type (lib/sync.ts). A paydown worded otherwise ("BREX INC
 * DES:PAYMENT") is taught once by categorising it to 2000 Brex Card.
 */
export function paysBrexCard(text: string): boolean {
  return /\bbrex\b/i.test(text) && /\bcard\b/i.test(text);
}
