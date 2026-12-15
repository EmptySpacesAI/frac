// The Mercury booking rules, held to docs/mercury/spec.yaml, and — when a
// database and a sandbox token are at hand — the rest.
//
//   pnpm run verify:mercury
//
// Three parts. The booking rules are pure, like verify:sync, and run in CI's
// `check`. The guards and the pairing of Mercury's own transfers need a local
// database (CI's db-check has one): a throwaway workspace, a few Mercury rows
// booked from documented shapes, then what the connect check refuses and what
// the post-sync pass pairs. The sandbox part needs a token too
// (MERCURY_SANDBOX, or the same in ~/.mercury-sandbox; sign up at
// sandbox.mercury.com, then Settings → Tokens): it syncs the sandbox and
// checks the property the design rests on — each Mercury account's booked
// rows add up to the balance Mercury reports for it, to the cent — then that
// a second sync books nothing and a rebuild changes nothing. Workspaces are
// deleted afterwards.
//
// Run it after touching lib/mercury.ts or lib/syncMercury.ts.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { makeCategorizer } from "@/lib/categorize";
import { bankOfAccount, bankOfSource, isFeedBank, isReservedCode, pickBankLine } from "@/lib/accounts";
import { moneyWentOut } from "@/lib/feedSigns";
import { differentBankAccounts } from "@/lib/transfers";
import { syncProblem } from "@/lib/syncWorkspace";
import { mercury, normalizeMercuryToken, walkPages, type MercuryTxn } from "@/lib/mercury";
import {
  changedSinceBooked,
  descriptionOf,
  isBookedAccount,
  mercuryAmountCents,
  mercuryDateOf,
  mercuryLinesFor,
  mercuryCardDateOf,
  mercuryCtxFrom,
  mercuryExternalId,
  mercuryWalks,
  misreadLinks,
  type MercuryCtx,
} from "@/lib/syncMercury";
import type { JournalLineInput } from "@/lib/journal";
import type { WorkspaceDb } from "@/lib/db";

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

// The categoriser's map holds what buildCategorizer gives it — category
// accounts and the reserved codes — so 1070 and 1200 reach the lines through
// the context, as in the app, not through the categoriser.
const CHART: Array<[string, string]> = [
  ["1070", "ASSET"], ["1200", "ASSET"], ["2000", "LIABILITY"], ["2020", "LIABILITY"], ["4000", "INCOME"], ["4900", "INCOME"], ["4990", "INCOME"],
  ["5000", "EXPENSE"], ["5100", "EXPENSE"], ["5500", "EXPENSE"], ["5600", "EXPENSE"], ["5900", "EXPENSE"], ["6900", "EXPENSE"],
];
const idOf = (code: string) => `a${code}`;
const byCode = new Map(CHART.filter(([code, type]) => type === "INCOME" || type === "EXPENSE" || isReservedCode(code)).map(([c]) => [c, idOf(c)]));
const nameOf = new Map(CHART.map(([c]) => [idOf(c), c]));
const categorizer = makeCategorizer(byCode, { rules: new Map([["OUT:figma", "a5000"]]), people: [] });
const ctx: MercuryCtx = { checking: "a1070", brexCard: "a2000", treasury: "a1200", ioCard: undefined, byCode: new Map(CHART.map(([c]) => [c, idOf(c)])), categorizer };
// Once the IO card's own rows book onto 2020.
const cardCtx: MercuryCtx = { ...ctx, ioCard: "a2020" };

const balanced = (lines: JournalLineInput[] | null) =>
  !!lines && lines.reduce((s, l) => s + (l.debitCents ?? 0), 0) === lines.reduce((s, l) => s + (l.creditCents ?? 0), 0);
const debit = (lines: JournalLineInput[] | null, code: string) => lines?.find((l) => nameOf.get(l.accountId) === code && (l.debitCents ?? 0) > 0)?.debitCents;
const credit = (lines: JournalLineInput[] | null, code: string) => lines?.find((l) => nameOf.get(l.accountId) === code && (l.creditCents ?? 0) > 0)?.creditCents;
const show = (lines: JournalLineInput[] | null) => JSON.stringify(lines?.map((l) => [nameOf.get(l.accountId), l.debitCents ?? 0, l.creditCents ?? 0]));

// Shapes as Mercury's OpenAPI documents them (2026-10-18; not yet measured).
const txn = (p: Partial<MercuryTxn>): MercuryTxn => ({
  id: "6c1b7c6e-0000-4000-8000-000000000001",
  accountId: "acct-checking",
  amount: -20,
  status: "sent",
  kind: "externalTransfer",
  createdAt: "2026-03-04T15:00:00.123456Z",
  postedAt: "2026-03-05T15:00:00.123456Z",
  counterpartyId: "cp-1",
  counterpartyName: "Vercel Inc",
  bankDescription: "VERCEL INC",
  mercuryCategory: null,
  relatedTransactions: [],
  ...p,
});
const NY = "America/New_York";
const noDb = {} as WorkspaceDb;

async function pure() {
  console.log("\n— signs and amounts —");
  let l = mercuryLinesFor(txn({}), ctx);
  check("money out is DR category / CR 1070", debit(l, "5100") === 2000 && credit(l, "1070") === 2000 && balanced(l), show(l));
  check("…and stored negative, read as money out", mercuryAmountCents(txn({})) === -2000 && moneyWentOut("MERCURY_CHECKING", -2000));
  l = mercuryLinesFor(txn({ amount: 250, kind: "incomingDomesticWire", counterpartyName: "Customer Co", bankDescription: null }), ctx);
  check("money in is DR 1070 / CR category, never revenue by default", debit(l, "1070") === 25000 && credit(l, "4990") === 25000, show(l));
  check("…and stored positive", mercuryAmountCents(txn({ amount: 250 })) === 25000);
  check("dollars to cents without float drift (19.99 → 1999, -0.07 → -7)", mercuryAmountCents(txn({ amount: 19.99 })) === 1999 && mercuryAmountCents(txn({ amount: -0.07 })) === -7);
  check("a zero amount books nothing", mercuryLinesFor(txn({ amount: 0 }), ctx) === null);

  console.log("\n— only sent rows book —");
  for (const status of ["pending", "cancelled", "failed", "reversed", "blocked", "somethingNew"]) {
    check(`${status} books nothing`, mercuryLinesFor(txn({ status }), ctx) === null);
  }
  const refunded = [{ id: "refund", relationKind: "FailedPaymentToPaymentRefund" }];
  l = mercuryLinesFor(txn({ status: "failed", relatedTransactions: refunded }), ctx);
  check("…but a failed payment Mercury refunds in a row of its own moved money: it books", debit(l, "5100") === 2000 && credit(l, "1070") === 2000, show(l));
  l = mercuryLinesFor(txn({ status: "reversed", relatedTransactions: [{ id: "ret", relationKind: "OriginalTransactionToReturn" }] }), ctx);
  check("…so does a reversed one with its return linked", credit(l, "1070") === 2000, show(l));
  check("…not a cancelled one, linked or not", mercuryLinesFor(txn({ status: "cancelled", relatedTransactions: refunded }), ctx) === null);
  check("an IO card charge books nothing (its autopay from checking does)", mercuryLinesFor(txn({ kind: "creditCardTransaction" }), ctx) === null);
  check("…nor an IO card credit", mercuryLinesFor(txn({ kind: "creditCardCredit", amount: 5 }), ctx) === null);

  console.log("\n— what the kind says —");
  for (const kind of ["wireFee", "cardInternationalTransactionFee", "billingEngineSubscriptionFee", "personalBankingSubscriptionFee", "cardInternationalTransactionFeeRebateReversal"]) {
    l = mercuryLinesFor(txn({ kind, amount: -15, counterpartyName: "Slack", bankDescription: null }), ctx);
    check(`${kind} is a bank fee (5900), over the vendor table`, debit(l, "5900") === 1500, show(l));
  }
  l = mercuryLinesFor(txn({ kind: "wireFee", amount: -15, counterpartyName: "Figma", bankDescription: null }), ctx);
  check("…but not over a rule a person taught", debit(l, "5000") === 1500, show(l));
  l = mercuryLinesFor(txn({ kind: "cardInternationalTransactionFeeRebate", amount: 3, counterpartyName: "Mercury", bankDescription: null }), ctx);
  check("a fee rebate credits 5900, not income", debit(l, "1070") === 300 && credit(l, "5900") === 300, show(l));
  l = mercuryLinesFor(txn({ kind: "interestPayment", amount: 12.5, counterpartyName: "Mercury", bankDescription: null }), ctx);
  check("interest is Other Income (4900)", credit(l, "4900") === 1250, show(l));
  l = mercuryLinesFor(txn({ kind: "treasuryTransfer", amount: -50000, counterpartyName: "Mercury Treasury", bankDescription: null }), ctx);
  check("a sweep to Treasury is DR 1200 / CR 1070 — neither burn nor income", debit(l, "1200") === 5000000 && credit(l, "1070") === 5000000, show(l));
  l = mercuryLinesFor(txn({ kind: "treasuryTransfer", amount: 10000, counterpartyName: "Mercury Treasury", bankDescription: null }), ctx);
  check("…and money back from it is DR 1070 / CR 1200", debit(l, "1070") === 1000000 && credit(l, "1200") === 1000000, show(l));
  l = mercuryLinesFor(txn({ kind: "treasuryTransfer", amount: -500, counterpartyName: "Mercury Treasury", bankDescription: null }), { ...ctx, treasury: undefined });
  check("…to the categoriser when the company deleted 1200", debit(l, "6900") === 50000, show(l));
  check("a sweep says no \"Transfer\" it didn't: the matcher has nothing to pair it with", descriptionOf(txn({ kind: "treasuryTransfer", counterpartyName: "Mercury Treasury", bankDescription: null })) === "Mercury Treasury");
  l = mercuryLinesFor(txn({ kind: "outgoingPayment", amount: -1000, counterpartyName: "Brex Card Payment", bankDescription: null }), ctx);
  check("an outflow that names the Brex card pays it down: DR 2000 / CR 1070", debit(l, "2000") === 100000 && credit(l, "1070") === 100000, show(l));
  l = mercuryLinesFor(txn({ kind: "outgoingPayment", amount: -1000, counterpartyName: "Brex Inc", bankDescription: "Transfer to Brex" }), ctx);
  check("…but \"Brex\" alone is a top-up of Brex Checking, left for the matcher", debit(l, "2000") === undefined && credit(l, "1070") === 100000, show(l));

  console.log("\n— card rows are the purchase side, whatever their sign —");
  l = mercuryLinesFor(txn({ kind: "debitCardCredit", amount: 20 }), ctx);
  check("a card refund credits the purchase's category (5100), not income", debit(l, "1070") === 2000 && credit(l, "5100") === 2000, show(l));
  l = mercuryLinesFor(txn({ kind: "debitCardTransaction", amount: 20 }), ctx);
  check("a card row that brings money in does too", debit(l, "1070") === 2000 && credit(l, "5100") === 2000, show(l));
  l = mercuryLinesFor(txn({ kind: "debitCardCredit", amount: -20 }), ctx);
  check("a card credit that takes money out is DR category / CR 1070", debit(l, "5100") === 2000 && credit(l, "1070") === 2000, show(l));
  l = mercuryLinesFor(txn({ kind: "other", amount: 20.99, counterpartyName: "Basil Thai", bankDescription: "BASILTHAI RESTAURANT REF #876544", cardId: "card-1" }), ctx);
  check("a card refund Mercury sends as kind \"other\" (with a cardId) is a card row, not income", credit(l, "4990") === undefined && debit(l, "1070") === 2099, show(l));
  l = mercuryLinesFor({ ...txn({ kind: "other", amount: 17, counterpartyName: "Mercury Credit", bankDescription: null }), fracIoPayment: true }, ctx);
  check("money back from the IO card's account isn't income", credit(l, "4990") === undefined && debit(l, "1070") === 1700, show(l));
  l = mercuryLinesFor(txn({ kind: "cardInternationalTransactionFee", amount: -0.3, counterpartyName: "Mercury", bankDescription: null, cardId: "card-1" }), ctx);
  check("a card's FX fee is still a bank fee (5900), card or not", debit(l, "5900") === 30, show(l));

  console.log("\n— a row that undoes another is the other undone —");
  const returned = [{ id: "orig", accountId: "acct-checking", relationKind: "ReturnToOriginalTransaction", amount: -20 }];
  l = mercuryLinesFor(txn({ amount: 20, kind: "externalTransfer", relatedTransactions: returned }), ctx);
  check("an ACH return credits the payment's category (5100), not income", debit(l, "1070") === 2000 && credit(l, "5100") === 2000, show(l));
  l = mercuryLinesFor(txn({ amount: 20, kind: "externalTransfer", relatedTransactions: [{ id: "o", relationKind: "PaymentRefundToFailedPayment" }] }), ctx);
  check("…so does a failed payment's refund", credit(l, "5100") === 2000, show(l));
  l = mercuryLinesFor(txn({ amount: 20, kind: "currencyCloudReturn", counterpartyName: "Zzyzx GmbH", bankDescription: null }), ctx);
  check("…and a returned international payment, to Uncategorized expense rather than income", credit(l, "6900") === 2000, show(l));
  l = mercuryLinesFor(txn({ amount: -900, kind: "externalTransfer", counterpartyName: "Stripe", bankDescription: null, relatedTransactions: returned }), ctx);
  check("money out that undoes a receipt debits what the receipt credited (4000)", debit(l, "4000") === 90000 && credit(l, "1070") === 90000, show(l));
  l = mercuryLinesFor(txn({ amount: 20, kind: "externalTransfer", relatedTransactions: [{ id: "f", relationKind: "FeeRebateToFeePayment" }] }), ctx);
  check("a link that isn't an undoing changes nothing", credit(l, "4990") === 2000, show(l));
  l = mercuryLinesFor({ ...txn({ amount: 1000, kind: "externalTransfer", counterpartyName: "Brex", bankDescription: "RETURN", relatedTransactions: returned }), fracUndoneCode: "2000" }, ctx);
  check("with the original's account stored on the row, the undoing goes back there (a Brex card paydown → 2000) — a rebuild too", debit(l, "1070") === 100000 && credit(l, "2000") === 100000, show(l));
  l = mercuryLinesFor({ ...txn({ amount: 20, kind: "debitCardCredit", counterpartyName: "Zzyzx Air", bankDescription: null, relatedTransactions: [{ id: "c", relationKind: "MerchantRefundToOriginalCharge" }] }), fracUndoneCode: "5500" }, ctx);
  check("…a linked card refund too, ahead of the card rule", credit(l, "5500") === 2000, show(l));
  l = mercuryLinesFor(txn({ amount: 15, kind: "other", counterpartyName: "Mercury", bankDescription: null, relatedTransactions: [{ id: "f", relationKind: "FeeReversalToFeePayment" }] }), { ...ctx });
  check("a fee reversal is the fee undone, not income", credit(l, "4990") === undefined && debit(l, "1070") === 1500, show(l));
  l = mercuryLinesFor(txn({ kind: "treasuryTransfer", amount: -500, counterpartyName: "Mercury Treasury", bankDescription: null }), mercuryCtxFrom([{ id: "a1070", code: "1070", currency: "USD" }, { id: "a1200", code: "1200", currency: "USD", type: "EXPENSE", isCash: false }], categorizer));
  check("a sweep never books onto a 1200 that isn't a bank any more", debit(l, "1200") === undefined && debit(l, "6900") === 50000, show(l));

  console.log("\n— which end of a link is which —");
  const orig = txn({ id: "o1", createdAt: "2026-05-01T10:00:00Z", status: "failed", relatedTransactions: [{ id: "r1", relationKind: "FailedPaymentToPaymentRefund" }] });
  const refund = txn({ id: "r1", amount: 20, createdAt: "2026-05-03T10:00:00Z", relatedTransactions: [{ id: "o1", relationKind: "PaymentRefundToFailedPayment" }] });
  check("an original before its refund reads right: nothing held back", misreadLinks([orig, refund], new Map([[orig.id, orig], [refund.id, refund]]), () => undefined).size === 0);
  const early = txn({ id: "r2", amount: 20, createdAt: "2026-04-01T10:00:00Z", relatedTransactions: [{ id: "o2", relationKind: "ReturnToOriginalTransaction" }] });
  const late = txn({ id: "o2", createdAt: "2026-05-01T10:00:00Z", relatedTransactions: [{ id: "r2", relationKind: "OriginalTransactionToReturn" }] });
  const held = misreadLinks([early, late], new Map([[early.id, early], [late.id, late]]), () => undefined);
  check("an \"undoing\" older than what it undoes means Frac reads the link backwards: both held, and said", held.has("r2") && held.has("o2") && /other way round/.test(held.get("r2")!));
  check("…against the books too", misreadLinks([early], new Map([[early.id, early]]), () => Date.parse("2026-05-01T10:00:00Z")).has("r2"));

  console.log("\n— the IO card —");
  const charge = txn({ kind: "creditCardTransaction", amount: -100, accountId: "credit", counterpartyName: "Gsuite", bankDescription: null, cardId: "io-1", createdAt: "2026-12-30T20:00:00Z", postedAt: "2027-01-02T15:00:00Z" });
  l = mercuryLinesFor(charge, cardCtx, "card");
  check("a charge on the card is DR its category / CR 2020", credit(l, "2020") === 10000 && debit(l, "1070") === undefined && balanced(l), show(l));
  check("…dated when it was made, as Brex's: a Dec 30 charge settling Jan 2 stays in December", mercuryCardDateOf(charge, NY).toISOString() === "2026-12-30T00:00:00.000Z");
  l = mercuryLinesFor(txn({ kind: "creditCardTransaction", amount: 40, accountId: "credit", counterpartyName: "Basil Thai", bankDescription: null, cardId: "io-1" }), cardCtx, "card");
  check("a refund on the card is DR 2020 / CR the purchase's category, not income", debit(l, "2020") === 4000 && credit(l, "4990") === undefined, show(l));
  l = mercuryLinesFor(txn({ kind: "other", amount: -15, accountId: "credit", counterpartyName: "Billie Jean King", bankDescription: null }), cardCtx, "card");
  check("any other charge-like row on the card is a card row too", credit(l, "2020") === 1500, show(l));
  l = mercuryLinesFor(txn({ kind: "cardInternationalTransactionFee", amount: -0.3, accountId: "credit", counterpartyName: "Mercury", bankDescription: null }), cardCtx, "card");
  check("the card's FX fee is DR 5900 / CR 2020", debit(l, "5900") === 30 && credit(l, "2020") === 30, show(l));
  l = mercuryLinesFor(txn({ kind: "cardInternationalTransactionFeeRebate", amount: 0.22, accountId: "credit", counterpartyName: "Mercury", bankDescription: null }), cardCtx, "card");
  check("…its rebate DR 2020 / CR 5900", debit(l, "2020") === 22 && credit(l, "5900") === 22, show(l));
  const autopay = { ...txn({ kind: "other", amount: -17, counterpartyName: "Mercury Credit", bankDescription: null }), fracIoPayment: true };
  l = mercuryLinesFor(autopay, cardCtx);
  check("the autopay from checking pays the card down: DR 2020 / CR 1070", debit(l, "2020") === 1700 && credit(l, "1070") === 1700, show(l));
  l = mercuryLinesFor({ ...autopay, amount: 17 }, cardCtx);
  check("…and money back from the card is DR 1070 / CR 2020", debit(l, "1070") === 1700 && credit(l, "2020") === 1700, show(l));
  l = mercuryLinesFor(autopay, ctx);
  check("until the card's own rows book, the autopay is the spend (purchase side)", credit(l, "1070") === 1700 && debit(l, "2020") === undefined, show(l));
  check("an IO charge never books on checking", mercuryLinesFor(charge, cardCtx, "checking") === null);
  const noCard = mercuryCtxFrom([{ id: "a1070", code: "1070", currency: "USD" }, { id: "a2020", code: "2020", currency: "USD", type: "LIABILITY", isCash: false }], categorizer);
  check("the card's account is only used once the card books", noCard.ioCard === undefined && mercuryCtxFrom([{ id: "a2020", code: "2020", currency: "USD", type: "LIABILITY" }], categorizer, { cardBooked: true }).ioCard === "a2020");
  check("…and never a 2020 that isn't a liability", mercuryCtxFrom([{ id: "a2020", code: "2020", currency: "USD", type: "ASSET" }], categorizer, { cardBooked: true }).ioCard === undefined);
  check("a company's own card at 2020 isn't Mercury's", bankOfAccount("2020", { type: "LIABILITY", name: "Amex Card" }) === null && bankOfAccount("2020", { type: "LIABILITY", name: "Mercury IO Card" }) === "mercury");

  console.log("\n— Mercury's merchant category is a hint below the vendor table —");
  l = mercuryLinesFor(txn({ kind: "debitCardTransaction", counterpartyName: "Zzyzx Cafe", bankDescription: null, mercuryCategory: "Restaurants" }), ctx);
  check("an unknown merchant takes Mercury's category (Restaurants → 5600)", debit(l, "5600") === 2000, show(l));
  l = mercuryLinesFor(txn({ kind: "debitCardTransaction", counterpartyName: "Zzyzx Air", bankDescription: null, mercuryCategory: null, merchant: { category: "Airlines" } }), ctx);
  check("…or the merchant's, when the top-level one is missing", debit(l, "5500") === 2000, show(l));
  l = mercuryLinesFor(txn({ kind: "debitCardTransaction", counterpartyName: "OpenAI", bankDescription: null, mercuryCategory: "Software" }), ctx);
  check("a merchant the vendor table knows keeps the table's account (OpenAI → 5100)", debit(l, "5100") === 2000, show(l));
  l = mercuryLinesFor(txn({ kind: "debitCardTransaction", counterpartyName: "Figma", bankDescription: null, mercuryCategory: "Airlines" }), ctx);
  check("a learned rule beats both", debit(l, "5000") === 2000, show(l));
  l = mercuryLinesFor(txn({ kind: "debitCardTransaction", counterpartyName: "Zzyzx Mart", bankDescription: null, mercuryCategory: "Grocery" }), ctx);
  check("a category with no home here stays Uncategorized", debit(l, "6900") === 2000, show(l));

  console.log("\n— descriptions and dates —");
  check("the counterparty first, the bank's words when they add something", descriptionOf(txn({ bankDescription: "VERCEL INC SAN FRANCISCO" })) === "Vercel Inc — VERCEL INC SAN FRANCISCO");
  check("…and not when they only repeat it", descriptionOf(txn({})) === "Vercel Inc");
  check("a row with no words is \"Mercury\"", descriptionOf(txn({ counterpartyName: "", bankDescription: null })) === "Mercury");
  check("two Mercury accounts are different banks for the matcher, on one ledger account", differentBankAccounts({ source: "MERCURY_CHECKING", providerAccountId: "acct-checking" }, { source: "MERCURY_CHECKING", providerAccountId: "acct-savings" }));
  check("dated by when it posted, as the company's day (NY)", mercuryDateOf(txn({ postedAt: "2026-07-01T02:30:00.123456Z" }), NY).toISOString() === "2026-06-30T00:00:00.000Z");
  check("…by when it was created, when it hasn't a posted time", mercuryDateOf(txn({ postedAt: null, createdAt: "2026-07-02T15:00:00Z" }), NY).toISOString() === "2026-07-02T00:00:00.000Z");
  check("…and the Events form (+00:00) reads too", mercuryDateOf(txn({ postedAt: "2026-07-03T15:00:00.000000+00:00" }), NY).toISOString() === "2026-07-03T00:00:00.000Z");
  let threw = false;
  try { mercuryDateOf(txn({ postedAt: "not a date" }), NY); } catch { threw = true; }
  check("an unreadable date is refused, not dated today", threw);

  console.log("\n— what a sync asks for —");
  const now = new Date("2026-10-18T12:00:00Z");
  const full = mercuryWalks(undefined, now);
  check("a full pull starts before any Mercury account, a year at a time", full[0].start === "2017-01-01" && full[0].end === "2018-01-01" && full.length === 10);
  check("…the last year open-ended", full[full.length - 1].start === "2026-01-01" && full[full.length - 1].end === undefined);
  const inc = mercuryWalks(new Date("2026-08-19T00:00:00Z"), now);
  check("an incremental pull asks what was created since, and what posted since", inc.length === 2 && inc[0].start === "2026-08-19" && !inc[0].postedStart && inc[1].postedStart === "2026-08-19" && inc[1].start === "2025-08-19", JSON.stringify(inc));

  console.log("\n— accounts and the ledger —");
  check("checking and savings are booked", isBookedAccount({ type: "mercury", kind: "checking" }) && isBookedAccount({ type: "mercury", kind: "Savings" }));
  check("a credit, treasury or unknown kind is not", !isBookedAccount({ type: "mercury", kind: "credit" }) && !isBookedAccount({ type: "mercury", kind: "treasury" }) && !isBookedAccount({ type: "mercury", kind: "" }));
  check("…nor an external or recipient account", !isBookedAccount({ type: "external", kind: "checking" }));
  const withAccounts = (lines: JournalLineInput[]) => lines.map((x) => ({ ...x, account: { code: nameOf.get(x.accountId)!, type: "ASSET" } }));
  check("a Mercury row's own side is 1070", pickBankLine("MERCURY_CHECKING", withAccounts(mercuryLinesFor(txn({}), ctx)!))?.account.code === "1070");
  check("…and its bank is Mercury", bankOfSource("MERCURY_CHECKING") === "mercury" && bankOfAccount("1070") === "mercury");
  check("a company's own 1070 is its own, not Mercury's", bankOfAccount("1070", { type: "ASSET", isCash: true, name: "SVB Checking" }) === null);
  check("…and the seeded one is", bankOfAccount("1070", { type: "ASSET", isCash: true, name: "Mercury Checking" }) === "mercury");
  check("Mercury's 1070 is a fed bank for the guards; a company's own 1070 isn't", isFeedBank({ code: "1070", type: "ASSET", name: "Mercury Checking" }) && !isFeedBank({ code: "1070", type: "ASSET", name: "Prepaid Expenses" }));
  check("…and before Mercury is live, the seeded one is a bank like any other", !isFeedBank({ code: "1070", type: "ASSET", name: "Mercury Checking" }, false) && bankOfAccount("1070", { type: "ASSET", name: "Mercury Checking", mercuryLive: false }) === null);

  console.log("\n— a booked row Mercury tells differently —");
  const before = { amountCents: -2000, date: new Date("2026-03-05"), description: "Vercel Inc", isIgnored: false, transferPairId: null, journalEntry: { reversedBy: null } };
  check("the same row says nothing", (await changedSinceBooked(noDb, txn({}), before)) === null);
  check("now reversed: said, not rewritten", /reversed/.test((await changedSinceBooked(noDb, txn({ status: "reversed" }), before)) ?? ""));
  check("a new amount: said", /\$25\.00/.test((await changedSinceBooked(noDb, txn({ amount: -25 }), before)) ?? ""));
  check("…until a person deletes it", (await changedSinceBooked(noDb, txn({ status: "reversed" }), { ...before, isIgnored: true })) === null);
  check("…or reverses it", (await changedSinceBooked(noDb, txn({ status: "reversed" }), { ...before, journalEntry: { reversedBy: { id: "r" } } })) === null);
  const back = [{ id: "ret", relationKind: "OriginalTransactionToReturn" }];
  check("nothing is said when Mercury returns the money in a row of its own", (await changedSinceBooked(noDb, txn({ status: "reversed", relatedTransactions: back }), before)) === null);
  check("…nor when it reverses a provisional credit in one", (await changedSinceBooked(noDb, txn({ status: "reversed", relatedTransactions: [{ id: "x", relationKind: "ProvisionalCreditToReversal" }] }), before)) === null);
  check("a note with $401.00 in it isn't read as refused credentials", !/refused the saved credentials/.test(syncProblem(["Payroll on Mar 5, 2026 ($401.00): Mercury now says it was reversed."]) ?? ""));
  check("…and Mercury refusing the token is", /refused the saved credentials/.test(syncProblem(["accounts: Mercury refused the token (401 on /accounts). Create a Read Only token…"]) ?? ""));

  console.log("\n— the client —");
  check("the token gets its secret-token: prefix", normalizeMercuryToken("mercury_production_abc") === "secret-token:mercury_production_abc");
  check("…once", normalizeMercuryToken("secret-token:mercury_production_abc") === "secret-token:mercury_production_abc");
  check("…and a pasted \"Bearer \" is dropped", normalizeMercuryToken(" Bearer secret-token:abc ") === "secret-token:abc");
  const Row = z.object({ id: z.string().min(1) }).passthrough();
  const pages: Record<string, { rows: unknown[]; nextPage?: string | null }> = {
    "": { rows: [{ id: "a" }, { id: "b" }], nextPage: "b" },
    b: { rows: [{ id: "c" }, { nope: 1 }], nextPage: "c" },
    c: { rows: [], nextPage: null },
  };
  const walked = await walkPages<{ id: string }>(async (after) => pages[after ?? ""], Row);
  check("the walk follows page.nextPage as start_after to the end", walked.items.map((r) => r.id).join() === "a,b,c" && !walked.truncated);
  check("…and names a row it couldn't read", walked.rejected.length === 1 && /row \?/.test(walked.rejected[0]));
  const stuck = await walkPages(async () => ({ rows: [{ id: "x" }], nextPage: "same" }), Row);
  check("a cursor that repeats ends the walk, as truncated", stuck.truncated);
  const realFetch = globalThis.fetch;
  const row = (id: string, dates: { createdAt: string; postedAt?: string | null }) => ({ id, accountId: "acc-1", amount: -5, status: "sent", kind: "externalTransfer", ...dates });
  globalThis.fetch = (async () =>
    Response.json({
      transactions: [
        row("good", { createdAt: "2026-03-01T10:00:00Z", postedAt: "2026-03-02T10:00:00Z" }),
        row("bad-created", { createdAt: "sometime in March" }),
        row("bad-posted", { createdAt: "2026-03-01T10:00:00Z", postedAt: "not yet" }),
        row("unposted", { createdAt: "2026-03-01T10:00:00Z", postedAt: null }),
      ],
      page: { nextPage: null },
    })) as typeof fetch;
  try {
    const pulled = await mercury.listTransactions("t", { accountIds: ["acc-1"], start: "2026-03-01" });
    check(
      "a row whose date doesn't read is reported with the row, not thrown later for the whole pull",
      pulled.items.map((t) => t.id).join() === "good,unposted" &&
        pulled.rejected.length === 2 &&
        pulled.rejected.every((r) => / on account acc-1: unreadable (createdAt|postedAt)$/.test(r)),
      JSON.stringify(pulled.rejected)
    );
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ── With a local database ────────────────────────────────────────────────────

const local = () => /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.APP_DATABASE_URL ?? "");
const SLUG = "zz-mercury-verify";
const OWNER = "zz-mercury-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return false;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:mercury");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace } = await import("@/lib/workspaces");
  const { bookFeedTransaction } = await import("@/lib/feedBooking");
  const { finishSync } = await import("@/lib/syncWorkspace");
  const { mercuryAccountsProblem, sameMercuryOrganization, statementsThrough } = await import("@/lib/syncMercury");
  const { bookOpeningBalance } = await import("@/lib/reconcile");
  const { updateAccount } = await import("@/lib/accountEdits");
  const { createJournalEntry } = await import("@/lib/journal");
  const { originalsOf, SETTLED } = await import("@/lib/syncMercury");
  const { reverseEntry } = await import("@/lib/journalEdits");
  const { teachRule } = await import("@/lib/categorize/rules");

  const cleanup = async () => {
    const w = await systemDb.workspace.findUnique({ where: { slug: SLUG } });
    if (w) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  const fresh = async () => {
    await cleanup();
    const ws = await createWorkspace({ slug: SLUG, name: "Mercury Verify Inc", ownerEmail: OWNER });
    return workspaceDb(ws.id);
  };

  await cleanup();
  try {
    console.log("\n— database: what the connect check refuses —");
    let db = await fresh();
    const m1070 = await db.account.findFirstOrThrow({ where: { code: "1070" } });
    check("a new company has 1070 Mercury Checking, a bank, and nothing stops Mercury", m1070.name === "Mercury Checking" && m1070.isCash && (await mercuryAccountsProblem(db)) === null);
    await db.account.update({ where: { id: m1070.id }, data: { name: "SVB Checking" } });
    check("an account of the company's own at 1070 stops it, and says why", /SVB Checking/.test((await mercuryAccountsProblem(db)) ?? ""));
    await db.account.update({ where: { id: m1070.id }, data: { name: "Mercury Checking" } });
    const opening = await bookOpeningBalance(db, { accountId: m1070.id, date: new Date("2026-01-01"), statementCents: 100000 });
    check("an opening balance on 1070 stops it: the first sync pulls that history", opening.ok && /already has Mercury history/.test((await mercuryAccountsProblem(db)) ?? ""), JSON.stringify(opening));
    if (opening.ok) await reverseEntry(db, opening.entryId);
    check("…but not once it's reversed: the two are nothing (R-L35)", (await mercuryAccountsProblem(db)) === null);

    db = await fresh();
    const { importStatement } = await import("@/lib/csvImport");
    const { updateWorkspaceSettings } = await import("@/lib/settings");
    const csv = "Date,Description,Amount\n2026-09-01,Opening deposit,1000.00\n2026-09-15,Vercel,-20.00\n";
    const m0 = await db.account.findFirstOrThrow({ where: { code: "1070" } });
    const imported = await importStatement(db, { accountId: m0.id, text: csv });
    check("before Mercury is connected, its statements import onto 1070", imported.ok && imported.created === 2, JSON.stringify(imported));
    check("…and the connect isn't refused for them: the feed starts after the last one", (await mercuryAccountsProblem(db)) === null);
    const taught = await db.$tx((tx) => teachRule(tx, { counterparty: "Zzyzx Holdings", direction: "IN", accountId: m0.id }, null));
    check("…and a rule may point at it", taught.ok, JSON.stringify(taught));
    await updateWorkspaceSettings(db, { mercuryApiToken: "secret-token:mercury_test_not_real" });
    const refusedCsv = await importStatement(db, { accountId: m0.id, text: csv });
    check("once Mercury is connected, a statement onto 1070 is refused — the feed has it", !refusedCsv.ok && /bank feed/.test(refusedCsv.error), JSON.stringify(refusedCsv));
    const taughtLive = await db.$tx((tx) => teachRule(tx, { counterparty: "Zzyzx Other", direction: "IN", accountId: m0.id }, null));
    check("…and so is a new rule onto it", !taughtLive.ok, JSON.stringify(taughtLive));
    const savings = await db.account.create({ data: { code: "1071", name: "Mercury Savings", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const savingsCsv = await importStatement(db, { accountId: savings.id, text: csv });
    check("…and so is one onto another Mercury account: the feed books savings onto 1070 too (R-L27)", !savingsCsv.ok && /count them twice/.test(savingsCsv.error), JSON.stringify(savingsCsv));

    db = await fresh();
    const svb = await db.account.create({ data: { code: "1100", name: "SVB Checking", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const m2 = await db.account.findFirstOrThrow({ where: { code: "1070" } });
    const wire = await importStatement(db, { accountId: svb.id, text: "Date,Description,Amount\n2026-09-20,Wire to Mercury,-500.00\n" });
    const wireRow = await db.transaction.findFirstOrThrow({ where: { source: "CSV" }, select: { journalEntry: { select: { lines: { select: { id: true, accountId: true } } } } } });
    const wireCategory = wireRow.journalEntry!.lines.find((l) => l.accountId !== svb.id)!;
    await db.journalLine.update({ where: { id: wireCategory.id }, data: { accountId: m2.id } });
    check("another bank's statement row filed to 1070 isn't a statement of 1070: the feed doesn't start after it (R-H3)", wire.ok && (await statementsThrough(db, m2.id)) === null);
    await importStatement(db, { accountId: m2.id, text: "Date,Description,Amount\n2026-08-31,Opening deposit,1000.00\n" });
    check("…while one imported onto 1070 itself is", (await statementsThrough(db, m2.id))?.toISOString().slice(0, 10) === "2026-08-31");

    db = await fresh();
    const archived = await db.account.findFirstOrThrow({ where: { code: "1070" } });
    await db.account.update({ where: { id: archived.id }, data: { isArchived: true } });
    check("an archived 1070 stops it: the feed would book into a hidden account", /archived/.test((await mercuryAccountsProblem(db)) ?? ""));

    db = await fresh();
    const seeded = await db.account.findFirstOrThrow({ where: { code: "1070" } });
    await db.account.update({ where: { id: seeded.id }, data: { isCash: false } });
    check("a 1070 not marked as a bank stops it", /isn't marked as a bank/.test((await mercuryAccountsProblem(db)) ?? ""));
    await db.account.update({ where: { id: seeded.id }, data: { name: "Prepaid Expenses" } });
    const ownRule = await db.$tx((tx) => teachRule(tx, { counterparty: "Zzyzx Insurance", direction: "OUT", accountId: seeded.id }, null));
    check("a company's own 1070 (not Mercury's, not a bank) can take a rule", ownRule.ok, JSON.stringify(ownRule));

    db = await fresh();
    const [stmts, equity] = await Promise.all([
      db.account.create({ data: { code: "1100", name: "Mercury (statements)", type: "ASSET", normalBalance: "DEBIT", isCash: true } }),
      db.account.findFirstOrThrow({ where: { code: "3950" } }),
    ]);
    await db.$tx((tx) => createJournalEntry({ date: new Date("2026-01-05"), memo: "opening", lines: [{ accountId: stmts.id, debitCents: 100 }, { accountId: equity.id, creditCents: 100 }] }, tx));
    check("Mercury history on another bank account stops it too", /1100 Mercury \(statements\)/.test((await mercuryAccountsProblem(db)) ?? ""));

    console.log("\n— database: a live IO card the token can't see —");
    {
      const { mercury } = await import("@/lib/mercury");
      const { syncMercury } = await import("@/lib/syncMercury");
      const real = { ...mercury };
      const autopay = txn({ id: "autopay-1", accountId: "chk", kind: "other", amount: -17, counterpartyId: "credit-1", counterpartyName: "Mercury Credit", bankDescription: null });
      Object.assign(mercury, {
        listAccounts: async () => ({ items: [{ id: "chk", type: "mercury", kind: "checking", name: "Checking" }], rejected: [], truncated: false }),
        listCreditAccountIds: async () => ({ ids: [], refused: true }),
        listTransactions: async () => ({ items: [autopay], rejected: [], truncated: false }),
      });
      try {
        db = await fresh();
        const token = "secret-token:mercury_test_not_real";
        await updateWorkspaceSettings(db, { mercuryApiToken: token, mercuryCardSince: new Date("2026-01-01") });
        const held = await syncMercury(db, token);
        const bookedHeld = await db.transaction.count({ where: { source: "MERCURY_CHECKING" } });
        check("once the IO card is live, /credit refusing the token isn't \"no card\": its maybe-payments wait (R-H4)", held.errors.some((e) => /refused this token/.test(e)) && !held.errors.some((e) => /token changed/.test(e)) && held.fetchedThrough === null && bookedHeld === 0, JSON.stringify(held));
        db = await fresh();
        await updateWorkspaceSettings(db, { mercuryApiToken: token });
        const personal = await syncMercury(db, token);
        check("…while for a company whose card never booked it is no card, and the row books", (await db.transaction.count({ where: { source: "MERCURY_CHECKING" } })) === 1, JSON.stringify(personal));

        // Turning the card on doesn't book its history into the closed period (R-M30).
        const charge = (id: string, at: string) =>
          txn({ id, accountId: "credit-1", kind: "creditCardTransaction", amount: -40, cardId: "io-1", counterpartyId: null, counterpartyName: "Gsuite", bankDescription: null, createdAt: at, postedAt: at });
        Object.assign(mercury, {
          listCreditAccountIds: async () => ({ ids: ["credit-1"], refused: false }),
          listTransactions: async () => ({ items: [charge("closed-1", "2026-02-10T15:00:00Z"), charge("open-1", "2026-05-10T15:00:00Z")], rejected: [], truncated: false }),
        });
        db = await fresh();
        await updateWorkspaceSettings(db, { mercuryApiToken: token, booksLockedThrough: new Date("2026-03-31T23:59:59.999Z") });
        const turnedOn = await syncMercury(db, token);
        const cardBooked = await db.transaction.findMany({ where: { source: "MERCURY_CARD" }, select: { externalId: true } });
        check(
          "turning the IO card on books its rows after the close, not those in the closed period",
          turnedOn.cardTurnedOn === true && cardBooked.length === 1 && cardBooked[0].externalId === "mercury_open-1",
          JSON.stringify({ cardBooked, turnedOn })
        );
        check("…and says how many weren't, and why", turnedOn.errors.some((e) => /1 IO card row \(\$40\.00\) dated in the closed period/.test(e)), JSON.stringify(turnedOn.errors));

        // A row that never reads doesn't keep the card off for good (R-L33).
        Object.assign(mercury, {
          listTransactions: async () => ({
            items: [charge("open-2", "2026-05-11T15:00:00Z")],
            rejected: ["row bad-1 on account credit-1: invalid", "row bad-2 on account chk: invalid"],
            truncated: false,
          }),
        });
        db = await fresh();
        await updateWorkspaceSettings(db, { mercuryApiToken: token });
        const pastUnread = await syncMercury(db, token);
        check(
          "an IO card row that can't be read doesn't hold the card back, and is said (R-L33)",
          pastUnread.cardTurnedOn === true &&
            (await db.transaction.count({ where: { source: "MERCURY_CARD" } })) === 1 &&
            // bad-2 is checking's: not the card's to answer for.
            pastUnread.errors.some((e) => /card's row above couldn't be read, so isn't booked/.test(e)),
          JSON.stringify(pastUnread.errors)
        );

        // Connecting: the rules, in lib (R-M34).
        const { connectMercury } = await import("@/lib/syncMercury");
        db = await fresh();
        Object.assign(mercury, { check: async () => ({ ok: true, accounts: [{ id: "tre", type: "mercury", kind: "treasury", name: "Treasury" }] }) });
        const noChecking = await connectMercury(db, "secret-token:mercury_test_not_real");
        check("connecting a token that sees no checking or savings is refused", !noChecking.ok && /no checking or savings/.test(noChecking.ok ? "" : noChecking.error), JSON.stringify(noChecking));
        Object.assign(mercury, { check: async () => ({ ok: true, accounts: [{ id: "chk", type: "mercury", kind: "checking", name: "Checking", legalBusinessName: "Acme Inc" }] }) });
        await updateWorkspaceSettings(db, { mercuryLastSyncAt: new Date("2026-09-01") });
        const connected = await connectMercury(db, "secret-token:mercury_test_not_real");
        const savedM = await db.workspaceSettings.findFirstOrThrow({ select: { mercuryLastSyncAt: true } });
        check("…one that does is saved, the cursor reset for a first history", connected.ok && connected.org === "Acme Inc" && savedM.mercuryLastSyncAt === null, JSON.stringify(connected));

        // Disconnecting takes Mercury's reported balance with it (R-L36).
        const { reportedWithout } = await import("@/lib/syncWorkspace");
        const [m1070r, brex1010] = await Promise.all([
          db.account.findFirstOrThrow({ where: { code: "1070" } }),
          db.account.findFirstOrThrow({ where: { code: "1010" } }),
        ]);
        const fig = { cents: 100, currency: "USD", asOf: "2026-09-01T00:00:00.000Z" };
        await updateWorkspaceSettings(db, { reportedBalances: { [m1070r.id]: fig, [brex1010.id]: fig } });
        const left = await reportedWithout(db, "mercury");
        check("a disconnect drops its own reported balances and keeps the others' (R-L36)", Object.keys((left.reportedBalances ?? {}) as object).join() === brex1010.id, JSON.stringify(left));
      } finally {
        Object.assign(mercury, real);
      }
    }

    console.log("\n— database: Mercury's own transfers pair —");
    db = await fresh();
    const m = await db.account.findFirstOrThrow({ where: { code: "1070" } });
    const unc = await db.account.findFirstOrThrow({ where: { code: "6900" } });
    const uncIn = await db.account.findFirstOrThrow({ where: { code: "4990" } });
    const book = (t: MercuryTxn, on: string) =>
      bookFeedTransaction(db, {
        externalId: mercuryExternalId(t),
        source: "MERCURY_CHECKING",
        providerAccountId: t.accountId,
        date: new Date(on),
        description: descriptionOf(t),
        amountCents: mercuryAmountCents(t),
        rawPayload: t,
        lines: t.amount < 0
          ? [{ accountId: unc.id, debitCents: -mercuryAmountCents(t) }, { accountId: m.id, creditCents: -mercuryAmountCents(t) }]
          : [{ accountId: m.id, debitCents: mercuryAmountCents(t) }, { accountId: uncIn.id, creditCents: mercuryAmountCents(t) }],
      });
    // Checking → savings at another partner bank: the credit lands six days on.
    const out = await book(txn({ id: "it-out", kind: "internalTransfer", amount: -5000, accountId: "chk", counterpartyId: "sav", counterpartyName: "Mercury Savings ••4321", bankDescription: null }), "2026-09-01");
    const inn = await book(txn({ id: "it-in", kind: "internalTransfer", amount: 5000, accountId: "sav", counterpartyId: "chk", counterpartyName: "Mercury Checking ••1234", bankDescription: null }), "2026-09-07");
    // The same amount the other way, from a customer, into checking: no rival for a transfer.
    const customer = await book(txn({ id: "cust", kind: "incomingDomesticWire", amount: 5000, accountId: "chk", counterpartyName: "Customer Co", bankDescription: null }), "2026-09-02");
    const done = await finishSync(db);
    const [o, i, c] = await Promise.all([out, inn, customer].map((id) => db.transaction.findUniqueOrThrow({ where: { id } })));
    check("checking → savings six days apart is paired, though neither says \"transfer\"", !!o.transferPairId && o.transferPairId === i.transferPairId && done.transfersPaired >= 1, JSON.stringify(done));
    check("…and a customer's same-amount wire is left alone", !c.transferPairId);

    const lines = await db.journalLine.findMany({ where: { accountId: m.id } });
    const net1070 = lines.reduce((s, l) => s + Number(l.debitCents) - Number(l.creditCents), 0);
    check("1070 nets to the customer's wire: the transfer moved nothing in the books", net1070 === 500000, `${net1070}; ${JSON.stringify(lines.map((x) => [Number(x.debitCents), Number(x.creditCents)]))}`);

    // A sweep to Treasury is bank-to-bank already; another bank's same-amount
    // deposit that says "transfer" a day later is not its other half.
    const [treasury, meow] = await Promise.all([
      db.account.findFirstOrThrow({ where: { code: "1200" } }),
      db.account.findFirstOrThrow({ where: { code: "1020" } }),
    ]);
    const sweep = await bookFeedTransaction(db, {
      externalId: "mercury_sweep", source: "MERCURY_CHECKING", providerAccountId: "chk", date: new Date("2026-09-10"),
      description: "Mercury Treasury", amountCents: -2500000,
      rawPayload: txn({ id: "sweep", kind: "treasuryTransfer", amount: -25000, accountId: "chk" }),
      lines: [{ accountId: treasury.id, debitCents: 2500000 }, { accountId: m.id, creditCents: 2500000 }],
    });
    const deposit = await bookFeedTransaction(db, {
      externalId: "meow_zz_deposit", source: "MEOW_CHECKING", date: new Date("2026-09-11"), description: "INCOMING WIRE TRANSFER", amountCents: 2500000,
      rawPayload: { transactionId: "zz_deposit", transactionTimestamp: "2026-09-11T12:00:00Z", description: "INCOMING WIRE TRANSFER", debitCreditMemo: "CREDIT", status: "POSTED", amount: 25000 },
      lines: [{ accountId: meow.id, debitCents: 2500000 }, { accountId: uncIn.id, creditCents: 2500000 }],
    });
    await finishSync(db);
    const [sw, dp] = await Promise.all([sweep, deposit].map((id) => db.transaction.findUniqueOrThrow({ where: { id } })));
    check("a sweep to Treasury is never paired with another bank's deposit", !sw.transferPairId && !dp.transferPairId);

    // A half a person reversed (its sibling never came) doesn't stand in the way of the retry.
    const lone = await book(txn({ id: "it-lone", kind: "internalTransfer", amount: -700, accountId: "chk", counterpartyId: "sav", counterpartyName: "Mercury Savings", bankDescription: null }), "2026-09-20");
    const loneEntry = (await db.transaction.findUniqueOrThrow({ where: { id: lone } })).journalEntryId!;
    const rev = await reverseEntry(db, loneEntry);
    const retry = await book(txn({ id: "it-retry", kind: "internalTransfer", amount: -700, accountId: "chk", counterpartyId: "sav", counterpartyName: "Mercury Savings", bankDescription: null }), "2026-09-21");
    const landed = await book(txn({ id: "it-landed", kind: "internalTransfer", amount: 700, accountId: "sav", counterpartyId: "chk", counterpartyName: "Mercury Checking", bankDescription: null }), "2026-09-23");
    await finishSync(db);
    const [rt, ld] = await Promise.all([retry, landed].map((id) => db.transaction.findUniqueOrThrow({ where: { id } })));
    check("a reversed half doesn't block its retry from pairing", rev.ok && !!rt.transferPairId && rt.transferPairId === ld.transferPairId, JSON.stringify({ rev, rt: rt.transferPairId, ld: ld.transferPairId }));

    // Weekly checking → savings of the same amount: each pairs with its own week's half.
    const weeks = ["2026-08-03", "2026-08-10", "2026-08-17"];
    const outs: string[] = [];
    const ins: string[] = [];
    for (const [i, d] of weeks.entries()) {
      outs.push(await book(txn({ id: `wk-out-${i}`, kind: "internalTransfer", amount: -300, accountId: "chk", counterpartyId: "sav", counterpartyName: "Mercury Savings", bankDescription: null }), d));
      ins.push(await book(txn({ id: `wk-in-${i}`, kind: "internalTransfer", amount: 300, accountId: "sav", counterpartyId: "chk", counterpartyName: "Mercury Checking", bankDescription: null }), new Date(Date.parse(d) + 2 * 86_400_000).toISOString().slice(0, 10)));
    }
    await finishSync(db);
    const weekPairs = await Promise.all(outs.map(async (o, i) => {
      const [a, b] = await Promise.all([o, ins[i]].map((id) => db.transaction.findUniqueOrThrow({ where: { id } })));
      return !!a.transferPairId && a.transferPairId === b.transferPairId;
    }));
    check("weekly same-amount moves each pair with their own week's half", weekPairs.every(Boolean), JSON.stringify(weekPairs));

    // A Brex row filed onto 1070 before Mercury was connected, then Mercury's own deposit: one transfer, not two.
    const brexCash = await db.account.findFirstOrThrow({ where: { code: "1010" } });
    const filed = await bookFeedTransaction(db, {
      externalId: "brex_cash_zz_to_mercury", source: "BREX_CASH", date: new Date("2026-10-01"), description: "Transfer to Mercury", amountCents: -400000,
      rawPayload: { id: "zz_to_mercury", description: "Transfer to Mercury", amount: { amount: -400000, currency: "USD" }, posted_at_date: "2026-10-01" },
      lines: [{ accountId: m.id, debitCents: 400000 }, { accountId: brexCash.id, creditCents: 400000 }],
    });
    const arrived = await book(txn({ id: "from-brex", kind: "externalTransfer", amount: 4000, accountId: "chk", counterpartyName: "Brex Inc", bankDescription: "Transfer from Brex" }), "2026-10-02");
    await finishSync(db);
    const [fl, ar] = await Promise.all([filed, arrived].map((id) => db.transaction.findUniqueOrThrow({ where: { id } })));
    check("a Brex row filed onto 1070 pairs with Mercury's own half of it, so 1070 counts it once", !!fl.transferPairId && fl.transferPairId === ar.transferPairId);

    console.log("\n— database: an undoing goes where the original was booked —");
    const brexCard = await db.account.findFirstOrThrow({ where: { code: "2000" } });
    const paydown = txn({ id: "pd", kind: "outgoingPayment", amount: -1000, accountId: "chk", counterpartyName: "Brex Card Payment", bankDescription: null });
    const pdId = await bookFeedTransaction(db, {
      externalId: "mercury_pd", source: "MERCURY_CHECKING", providerAccountId: "chk", date: new Date("2026-09-25"), description: "Brex Card Payment",
      amountCents: -100000, rawPayload: paydown, lines: [{ accountId: brexCard.id, debitCents: 100000 }, { accountId: m.id, creditCents: 100000 }],
    });
    const returnRow = txn({ id: "pd-ret", kind: "externalTransfer", amount: 1000, accountId: "chk", counterpartyName: "Brex", bankDescription: "RETURN", relatedTransactions: [{ id: "pd", relationKind: "ReturnToOriginalTransaction" }] });
    const chart = new Map((await db.account.findMany({ select: { id: true, code: true } })).map((a) => [a.code, a.id]));
    let resolve = await originalsOf(db, [returnRow], { checking: m.id, ioCard: undefined, byCode: chart });
    check("a returned Brex card paydown goes back onto the card (2000)", resolve.of(returnRow, []) === "2000");
    check("…and the original's createdAt is read from the books, for the link check", resolve.createdAtOf("pd") === Date.parse(paydown.createdAt));
    await reverseEntry(db, (await db.transaction.findUniqueOrThrow({ where: { id: pdId } })).journalEntryId!);
    resolve = await originalsOf(db, [returnRow], { checking: m.id, ioCard: undefined, byCode: chart });
    check("…and isn't booked at all once a person reversed the paydown", resolve.of(returnRow, []) === SETTLED);


    console.log("\n— database: the IO card —");
    const { mercuryCardProblem } = await import("@/lib/syncMercury");
    const { rebookMercuryIoPayments } = await import("@/lib/rebuild");
    const card2020 = await db.account.findFirstOrThrow({ where: { code: "2020" } });
    check("a new company has 2020 Mercury IO Card, a liability, and nothing stops the card", card2020.name === "Mercury IO Card" && card2020.type === "LIABILITY" && (await mercuryCardProblem(db)) === null);
    await db.account.update({ where: { id: card2020.id }, data: { name: "Amex Card" } });
    check("a company's own card at 2020 stops the IO card only, and says why", /Amex Card/.test((await mercuryCardProblem(db)) ?? ""));
    await db.account.update({ where: { id: card2020.id }, data: { name: "Mercury IO Card" } });
    // An autopay booked as the spend before the card's rows came (DR 6900 / CR 1070)…
    const earlyPay = await bookFeedTransaction(db, {
      externalId: "mercury_io-pay-1", source: "MERCURY_CHECKING", providerAccountId: "chk", date: new Date("2026-09-28"), description: "Mercury Credit",
      amountCents: -1700, rawPayload: { ...txn({ id: "io-pay-1", kind: "other", amount: -17, accountId: "chk", counterpartyId: "credit", counterpartyName: "Mercury Credit", bankDescription: null }), fracIoPayment: true },
      lines: [{ accountId: unc.id, debitCents: 1700 }, { accountId: m.id, creditCents: 1700 }],
    });
    check("no re-book while the card isn't live", (await rebookMercuryIoPayments(db)).rebooked === 0);
    // …then the card's first charge.
    await bookFeedTransaction(db, {
      externalId: "mercury_io-charge-1", source: "MERCURY_CARD", providerAccountId: "credit", date: new Date("2026-09-20"), description: "Gsuite",
      amountCents: -1700, rawPayload: txn({ id: "io-charge-1", kind: "creditCardTransaction", amount: -17, accountId: "credit", counterpartyName: "Gsuite", bankDescription: null, cardId: "io-1" }),
      lines: [{ accountId: unc.id, debitCents: 1700 }, { accountId: card2020.id, creditCents: 1700 }],
    });
    // …and the card goes live (lib/syncWorkspace.ts stamps it after a complete first pull).
    await (await import("@/lib/settings")).updateWorkspaceSettings(db, { mercuryCardSince: new Date() });
    // A payment someone matched as a transfer meanwhile can't move: said, not skipped quietly.
    const pairedPay = await bookFeedTransaction(db, {
      externalId: "mercury_io-pay-2", source: "MERCURY_CHECKING", providerAccountId: "chk", date: new Date("2026-09-29"), description: "Mercury Credit",
      amountCents: -900, rawPayload: { ...txn({ id: "io-pay-2", kind: "other", amount: -9, accountId: "chk", counterpartyId: "credit", counterpartyName: "Mercury Credit", bankDescription: null }), fracIoPayment: true },
      lines: [{ accountId: unc.id, debitCents: 900 }, { accountId: m.id, creditCents: 900 }],
    });
    await db.transaction.update({ where: { id: pairedPay }, data: { transferPairId: "tp_zz_test" } });
    // …and one that is a pair's hidden half, with no entry of its own (R-L51).
    const hiddenPay = await db.transaction.create({
      data: {
        externalId: "mercury_io-pay-3", source: "MERCURY_CHECKING", providerAccountId: "chk", date: new Date("2026-09-30"), description: "Mercury Credit hidden half",
        amountCents: -500, rawPayload: JSON.stringify({ id: "io-pay-3", fracIoPayment: true }), transferPairId: "tp_zz_hidden",
      },
    });
    const moved = await rebookMercuryIoPayments(db);
    check("a payment that can't move (matched) is said, with why", moved.stuck.some((e) => /matched as a transfer/.test(e)) && moved.errors.length === 0, JSON.stringify(moved));
    check("…a matched pair's hidden half too (R-L51)", moved.stuck.some((e) => /hidden half/.test(e)), JSON.stringify(moved.stuck));
    await db.transaction.update({ where: { id: pairedPay }, data: { transferPairId: null, isIgnored: true } });
    await db.transaction.update({ where: { id: hiddenPay.id }, data: { transferPairId: null, isIgnored: true } });
    const payLines = await db.journalLine.findMany({ where: { journalEntry: { transaction: { id: earlyPay } } }, select: { accountId: true, debitCents: true } });
    check("once it has, the earlier autopay moves onto the card: DR 2020 / CR 1070", moved.rebooked === 1 && payLines.some((x) => x.accountId === card2020.id && Number(x.debitCents) === 1700), JSON.stringify(moved));
    const owedLines = await db.journalLine.findMany({ where: { accountId: card2020.id } });
    check("…so the card nets to nothing owed, and the spend counts once", owedLines.reduce((s, x) => s + Number(x.creditCents) - Number(x.debitCents), 0) === 0);
    check("…and the next pass has nothing left to move", (await rebookMercuryIoPayments(db)).rebooked === 0);
    check("…and a rebuild books the card live too, to the same 2020 balance", await (async () => {
      const { rebuildJournalEntries } = await import("@/lib/rebuild");
      const rb = await rebuildJournalEntries(db);
      const after = await db.journalLine.findMany({ where: { accountId: card2020.id } });
      return rb.errors.length === 0 && after.reduce((s, x) => s + Number(x.creditCents) - Number(x.debitCents), 0) === 0;
    })());
    const renamedCard = await updateAccount(db, { id: card2020.id, code: "2020", name: "Corporate Card", description: null, bank_account: undefined });
    check("once the card has booked, 2020 keeps \"Mercury\" in its name", !renamedCard.ok, JSON.stringify(renamedCard));

    console.log("\n— database: once Mercury has booked —");
    check("the token's own organization is the one booked", await sameMercuryOrganization(db, ["chk", "sav"]));
    check("another organization's accounts are not", !(await sameMercuryOrganization(db, ["00000000-0000-4000-8000-000000000000"])));
    const renamed = await updateAccount(db, { id: m.id, code: "1070", name: "Operating", description: null, bank_account: undefined });
    check("1070 keeps \"Mercury\" in its name", !renamed.ok && /keeps “Mercury”/.test(renamed.ok ? "" : renamed.error), JSON.stringify(renamed));
    const recoded = await updateAccount(db, { id: m.id, code: "1075", name: "Mercury Checking", description: null, bank_account: undefined });
    check("…and its code", !recoded.ok, JSON.stringify(recoded));

    // A statement import refuses the closed period like an edit, reading the
    // close inside each chunk's write, not once before them (L12). The feeds
    // book it regardless (lib/lock.ts).
    console.log("\n— database: rows an import may not book into a closed period —");
    db = await fresh();
    const { bookFeedTransactions } = await import("@/lib/feedBooking");
    const { updateWorkspaceSettings: setSettings } = await import("@/lib/settings");
    const [cash, spend] = await Promise.all([
      db.account.findFirstOrThrow({ where: { code: "1070" } }),
      db.account.findFirstOrThrow({ where: { code: "6900" } }),
    ]);
    const CLOSE = new Date("2026-03-31T23:59:59.999Z");
    const row = (id: string, on: string, lines?: JournalLineInput[]) => ({
      externalId: `zz_l12_${id}`, source: "CSV" as const, date: new Date(on), description: `row ${id}`, amountCents: -100, rawPayload: { id },
      lines: lines ?? [{ accountId: spend.id, debitCents: 100 }, { accountId: cash.id, creditCents: 100 }],
    });
    // The close commits after the first chunk's write: the second chunk must see it.
    let closedMidway = false;
    const racing = {
      $tx: async (fn: never, o: never) => {
        const r = await db.$tx(fn, o);
        if (!closedMidway) {
          closedMidway = true;
          await setSettings(db, { booksLockedThrough: CLOSE });
        }
        return r;
      },
    } as unknown as WorkspaceDb;
    const first = Array.from({ length: 100 }, (_, i) => row(`a${i}`, "2026-02-01"));
    const raced = await bookFeedTransactions(racing, [...first, row("late", "2026-02-15")], { refuseClosed: true });
    check(
      "a close that commits mid-import stops the rows after it, in its period",
      raced.created === 100 && raced.closed === 1 && raced.errors.length === 0 &&
        (await db.transaction.count({ where: { externalId: "zz_l12_late" } })) === 0,
      JSON.stringify(raced)
    );
    const retried = await bookFeedTransactions(
      db,
      [row("shut", "2026-03-31"), row("open", "2026-04-01"), row("bad", "2026-04-02", [{ accountId: spend.id, debitCents: 100 }, { accountId: cash.id, creditCents: 99 }])],
      { refuseClosed: true }
    );
    check(
      "…and a chunk retried row by row refuses it too, each row reading the close",
      retried.created === 1 && retried.closed === 1 && retried.errors.length === 1 && retried.errors[0].externalId === "zz_l12_bad",
      JSON.stringify(retried)
    );
    const feed = await bookFeedTransactions(db, [row("feed", "2026-03-01")]);
    check("…while a bank feed, not asking, books a late posting into it", feed.created === 1 && feed.closed === 0, JSON.stringify(feed));
  } finally {
    await cleanup().catch((e) => console.error("cleanup failed:", e));
  }
  return true;
}

// ── Live, against the sandbox ────────────────────────────────────────────────

function sandboxToken(): string | null {
  const file = join(homedir(), ".mercury-sandbox");
  const raw = (process.env.MERCURY_SANDBOX ?? (existsSync(file) ? readFileSync(file, "utf8") : "")).trim();
  return raw || null;
}

async function live(haveDb: boolean) {
  const token = sandboxToken();
  if (!token || !haveDb) {
    console.log(`\n— sandbox: skipped (${!token ? "no MERCURY_SANDBOX or ~/.mercury-sandbox" : "no local database"}) —`);
    return;
  }
  // Must be set before lib/mercury reads it for the live calls.
  process.env.MERCURY_API_BASE = "https://api-sandbox.mercury.com/api/v1";
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace } = await import("@/lib/workspaces");
  const { updateWorkspaceSettings, workspaceSettings } = await import("@/lib/settings");
  const { syncOne, finishSync } = await import("@/lib/syncWorkspace");
  const { mercury } = await import("@/lib/mercury");
  const { rebuildJournalEntries } = await import("@/lib/rebuild");

  const cleanup = async () => {
    const w = await systemDb.workspace.findUnique({ where: { slug: SLUG } });
    if (w) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };

  await cleanup();
  try {
    console.log("\n— sandbox: connect check —");
    const checked = await mercury.check(token);
    check("the sandbox token passes the connect check", checked.ok, checked.ok ? undefined : checked.error);
    const bad = await mercury.check("secret-token:mercury_sandbox_not_a_real_token");
    check("a wrong token is refused with what to do", !bad.ok && /Read Only token/.test(bad.ok ? "" : bad.error), bad.ok ? "" : bad.error);
    const accounts = checked.ok ? checked.accounts.filter(isBookedAccount) : [];
    console.log(`  (the sandbox lists ${checked.ok ? checked.accounts.map((a) => `${a.kind}/${a.type}/${a.status}`).join(", ") : "nothing"})`);

    console.log("\n— sandbox: a whole sync —");
    const ws = await createWorkspace({ slug: SLUG, name: "Mercury Verify Inc", ownerEmail: OWNER });
    const db = workspaceDb(ws.id);
    await updateWorkspaceSettings(db, { mercuryApiToken: normalizeMercuryToken(token) });
    const first = await syncOne(db, "mercury");
    check("the first sync runs", first.ok, first.ok ? undefined : first.error);
    const r1 = first.ok ? first.result.mercury! : null;
    check("…books the history with no errors", !!r1 && r1.created > 0 && r1.errors.length === 0, JSON.stringify(r1?.errors.slice(0, 5)));
    check("…and advances the cursor", !!(await workspaceSettings(db)).mercuryLastSyncAt);

    // The tie-out, per Mercury account: Σ booked = what Mercury says it holds.
    for (const a of accounts) {
      const sum = await db.transaction.aggregate({
        where: { source: "MERCURY_CHECKING", providerAccountId: a.id, isIgnored: false },
        _sum: { amountCents: true },
      });
      const booked = Number(sum._sum.amountCents ?? 0);
      const theirs = Math.round((a.currentBalance ?? NaN) * 100);
      check(`${a.name || a.id} (${a.kind}): booked rows add up to Mercury's balance, to the cent`, booked === theirs, `${booked} vs Mercury ${theirs}`);
    }
    const reported = ((await workspaceSettings(db)).reportedBalances ?? {}) as Record<string, { cents: number }>;
    const m1070 = await db.account.findFirstOrThrow({ where: { code: "1070" } });
    check("Mercury's balance is stored for Books against the bank", typeof reported[m1070.id]?.cents === "number");

    const second = await syncOne(db, "mercury");
    check(
      "a second sync — the incremental pull — books nothing new, with no errors",
      second.ok && second.result.mercury!.created === 0 && second.result.mercury!.errors.length === 0,
      JSON.stringify(second.ok ? second.result.mercury : second)
    );

    console.log("\n— sandbox: what landed where —");
    const booked = await db.transaction.findMany({
      where: { source: { in: ["MERCURY_CHECKING", "MERCURY_CARD"] } },
      select: { description: true, amountCents: true, transferPairId: true, rawPayload: true, journalEntry: { select: { lines: { select: { account: { select: { code: true, type: true } } } } } } },
    });
    const payloadOf = (t: { rawPayload: string | null }) => JSON.parse(t.rawPayload ?? "{}") as MercuryTxn & { fracIoPayment?: boolean; attachments?: Array<Record<string, unknown>> };
    const internal = booked.filter((t) => payloadOf(t).kind === "internalTransfer");
    if (internal.length >= 2) check("a move between two of the sandbox's own accounts is paired", internal.every((t) => !!t.transferPairId), `${internal.filter((t) => t.transferPairId).length} of ${internal.length}`);
    const intoIncome = booked.filter((t) => {
      const p = payloadOf(t);
      return (p.cardId || p.fracIoPayment) && t.journalEntry?.lines.some((l) => l.account.type === "INCOME");
    });
    check("no card refund or IO card payment is booked as income", intoIncome.length === 0, intoIncome.map((t) => `${t.description} ${t.amountCents}`).join(", "));
    if ((await mercury.listCreditAccountIds(token)).ids.length > 0) {
      check("the IO card's payments from checking are known as such", booked.some((t) => payloadOf(t).fracIoPayment));
    }
    check("no attachment link (a signed S3 URL) is stored", booked.every((t) => (payloadOf(t).attachments ?? []).every((a) => !("url" in a))));
    const creditAccounts = await mercury.listCreditAccountIds(token);
    if (creditAccounts.ids.length > 0) {
      const cardRows = await db.transaction.count({ where: { source: "MERCURY_CARD" } });
      const card = await db.account.findFirstOrThrow({ where: { code: "2020" } });
      const owed = await db.journalLine.aggregate({ where: { accountId: card.id }, _sum: { debitCents: true, creditCents: true } });
      const owedCents = Number(owed._sum.creditCents ?? 0) - Number(owed._sum.debitCents ?? 0);
      const r = await fetch(`${process.env.MERCURY_API_BASE}/credit`, { headers: { Authorization: `Bearer ${normalizeMercuryToken(token)}` } });
      const theirs = ((await r.json()) as { accounts: Array<{ currentBalance: number }> }).accounts.reduce((s, a) => s + Math.round(a.currentBalance * 100), 0);
      check("the IO card's charges book onto 2020", cardRows > 0, String(cardRows));
      check("2020 Mercury IO Card owes what Mercury says the card's balance is, to the cent", owedCents === -theirs, `${owedCents} owed vs Mercury ${theirs}`);
      const asSpend = booked.filter((t) => payloadOf(t).fracIoPayment && !t.journalEntry?.lines.some((l) => l.account.code === "2020"));
      check("every autopay from checking pays the card, none is booked as spend", asSpend.length === 0, asSpend.map((t) => `${t.description} ${t.amountCents} [${t.journalEntry?.lines.map((l) => l.account.code).join("/") ?? "no entry"}] pair:${t.transferPairId ?? "-"}`).join(", "));
    }
    const byCode = new Map<string, number>();
    for (const t of booked) for (const l of t.journalEntry?.lines ?? []) if (l.account.code !== "1070") byCode.set(l.account.code, (byCode.get(l.account.code) ?? 0) + 1);
    console.log(`  (other sides: ${[...byCode].sort().map(([c, n]) => `${c}×${n}`).join(", ")})`);

    console.log("\n— sandbox: an IO card that joins a company already syncing —");
    if ((await mercury.listCreditAccountIds(token)).ids.length > 0) {
      check("the first sync made the card live", !!(await workspaceSettings(db)).mercuryCardSince);
      const late = await (async () => {
        const w = await systemDb.workspace.findUnique({ where: { slug: `${SLUG}-late` } });
        if (w) {
          await workspaceDb(w.id).journalLine.deleteMany({});
          await systemDb.workspace.delete({ where: { id: w.id } });
        }
        const ws2 = await createWorkspace({ slug: `${SLUG}-late`, name: "Late Card Co", ownerEmail: OWNER });
        return workspaceDb(ws2.id);
      })();
      try {
        await updateWorkspaceSettings(late, { mercuryApiToken: normalizeMercuryToken(token) });
        const own = await late.account.findFirstOrThrow({ where: { code: "2020" } });
        await late.account.update({ where: { id: own.id }, data: { name: "Amex Card" } });
        const first = await syncOne(late, "mercury");
        const held = first.ok ? first.result.mercury! : null;
        check("with 2020 someone else's card, checking syncs and the card waits, said", !!held && held.created > 0 && held.card === 0 && held.errors.some((e) => /Amex Card/.test(e)), JSON.stringify(held?.errors.slice(0, 2)));
        const spend = await late.transaction.count({ where: { source: "MERCURY_CHECKING", rawPayload: { contains: '"fracIoPayment":true' }, journalEntry: { lines: { none: { accountId: own.id } } } } });
        check("…its autopays book as the spend meanwhile", spend > 0, String(spend));
        await late.account.update({ where: { id: own.id }, data: { name: "Mercury IO Card" } });
        const second = await syncOne(late, "mercury");
        const r2 = second.ok ? second.result.mercury! : null;
        check("once 2020 is free, an incremental sync brings the card's whole history", !!r2 && r2.card > 0 && !!(await workspaceSettings(late)).mercuryCardSince, JSON.stringify(r2?.errors.slice(0, 3)));
        const stillSpend = await late.transaction.count({ where: { source: "MERCURY_CHECKING", rawPayload: { contains: '"fracIoPayment":true' }, journalEntry: { lines: { none: { accountId: own.id } } } } });
        check("…and every earlier autopay moves onto the card", stillSpend === 0, String(stillSpend));
        const owed = await late.journalLine.aggregate({ where: { accountId: own.id }, _sum: { debitCents: true, creditCents: true } });
        const r = await fetch(`${process.env.MERCURY_API_BASE}/credit`, { headers: { Authorization: `Bearer ${normalizeMercuryToken(token)}` } });
        const theirs = ((await r.json()) as { accounts: Array<{ currentBalance: number }> }).accounts.reduce((s, a) => s + Math.round(a.currentBalance * 100), 0);
        check("…so 2020 owes Mercury's card balance to the cent, the late way round too", Number(owed._sum.creditCents ?? 0) - Number(owed._sum.debitCents ?? 0) === -theirs);
      } finally {
        const w = await systemDb.workspace.findUnique({ where: { slug: `${SLUG}-late` } });
        if (w) {
          await workspaceDb(w.id).journalLine.deleteMany({});
          await systemDb.workspace.delete({ where: { id: w.id } });
        }
      }
    }

    console.log("\n— sandbox: a rebuild replays Mercury from the stored payloads —");
    const balanceOf = async (code: string) => {
      const a = await db.account.findFirst({ where: { code }, select: { id: true } });
      if (!a) return 0;
      const s = await db.journalLine.aggregate({ where: { accountId: a.id }, _sum: { debitCents: true, creditCents: true } });
      return Number(s._sum.debitCents ?? 0) - Number(s._sum.creditCents ?? 0);
    };
    const before = [await balanceOf("1070"), await balanceOf("2020")];
    const rb = await rebuildJournalEntries(db);
    check("every row re-books", rb.errors.length === 0, JSON.stringify(rb.errors.slice(0, 3)));
    await finishSync(db);
    check("…to the same 1070 and 2020 balances", (await balanceOf("1070")) === before[0] && (await balanceOf("2020")) === before[1], JSON.stringify({ before, after: [await balanceOf("1070"), await balanceOf("2020")] }));
  } finally {
    await cleanup().catch((e) => console.error("cleanup failed:", e));
  }
}

pure()
  .then(withDatabase)
  .then(live)
  .catch((e) => {
    console.error(e);
    fail++;
  })
  .finally(async () => {
    console.log(`\n${pass} passed, ${fail} failed`);
    if (local()) await (await import("@/lib/db")).systemDb.$disconnect().catch(() => {});
    process.exit(fail ? 1 : 0);
  });
