// The Brex and Meow booking rules, pinned against fixture payloads.
//
//   pnpm run verify:sync
//
// Pure — no DB, no token — like verify:wise is for Wise. Until the deep review
// of 2026-09-30 these were the only booking rules with no check at all (M29),
// which is how a Meow → Brex Checking transfer came to be booked as a card
// paydown (C2). The fixtures are the shapes the feeds return; the properties
// are the ones double-entry cares about: which bank, which side, which
// category, and that each entry balances.
import { cardLinesFor, cashLinesFor, credentialChanged, pendingCardLinesFor, type BrexCtx } from "@/lib/sync";
import { noConnection } from "@/lib/feedBooking";
import { isBrexPaydown, meowAmountCents, meowDollarAccounts, meowLinesFor, syncMeow, type MeowCtx } from "@/lib/syncMeow";
import { directionOf } from "@/lib/feedSigns";
import { pickBankLine } from "@/lib/accounts";
import { meowSince, pullSince, simplefinRests, syncAllProviders, syncProblem, syncProvider, wiseCursor, wiseSeenAt, withinBudget } from "@/lib/syncWorkspace";
import { POST as cronSync } from "@/app/api/cron/sync/route";
import type { WorkspaceDb } from "@/lib/db";
import type { WorkspaceSettingsRow } from "@/lib/settings";
import { counterpartRange, pairKey } from "@/lib/transfers";
import { bankDay, calendarDay, formatInputDate, parseInputDate, formatDate, toInputDate, zonedNow } from "@/lib/period";
import { meowDateOf } from "@/lib/syncMeow";
import { makeCategorizer } from "@/lib/categorize";
import { brex as brexClient, brexPostedAtStart, type BrexCardTxn, type BrexCashTxn, type BrexExpense } from "@/lib/brex";
import { meow as meowClient, type MeowDepositTxn } from "@/lib/meow";
import { Prisma } from "@prisma/client";
import { isTransientError } from "@/lib/errors";
import { fetchJson, HttpError, walkPages } from "@/lib/http";
import { wise } from "@/lib/wise";
import { mercury as mercuryClient } from "@/lib/mercury";
import { mintToken } from "@/lib/ramp";
import { safeNextPath } from "@/lib/auth/constants";
import { withoutEntities } from "@/lib/switchPath";
import { withinTime } from "@/lib/timeBudget";
import { mayEmail } from "@/lib/auth/email";
import { InvalidJournalLineError } from "@/lib/journal";
import { BUSY_MESSAGE, Refused, UNEXPECTED_MESSAGE, fail as failOf } from "@/lib/result";
import type { JournalLineInput } from "@/lib/journal";
import { decodeStatement, detectColumns, parseCsv, parseStatementAmount, parseStatementDate, readStatement, readStatementFile, statementIds, statementIdsAsReadBefore } from "@/lib/csvImport";
import { looksLikeOfx, parseOfxAmount, parseOfxDate, readOfx } from "@/lib/ofx";
import { statementLines } from "@/lib/statementLines";
import { crc32, ZIP_MAX_ENTRIES, ZipTooLarge, ZipWriter } from "@/lib/zip";

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

// A chart by code → id, with ids that read like their codes.
const byCode = new Map([
  ["1010", "a1010"], ["1020", "a1020"], ["2000", "a2000"], ["4000", "a4000"], ["4100", "a4100"], ["4900", "a4900"],
  ["4990", "a4990"], ["5000", "a5000"], ["5100", "a5100"], ["5900", "a5900"], ["6900", "a6900"],
]);
const nameOf = new Map([...byCode].map(([code, id]) => [id, code]));
const categorizer = makeCategorizer(byCode, { rules: new Map([["OUT:figma inc", "a5000"]]), people: [] });
const brex: BrexCtx = { brexCard: "a2000", brexCash: "a1010", categorizer };
const meow: MeowCtx = { meowChecking: "a1020", brexCard: "a2000", categorizer };

const balanced = (lines: JournalLineInput[] | null) =>
  !!lines && lines.reduce((s, l) => s + (l.debitCents ?? 0), 0) === lines.reduce((s, l) => s + (l.creditCents ?? 0), 0);
const debit = (lines: JournalLineInput[] | null, code: string) => lines?.find((l) => nameOf.get(l.accountId) === code && (l.debitCents ?? 0) > 0)?.debitCents;
const credit = (lines: JournalLineInput[] | null, code: string) => lines?.find((l) => nameOf.get(l.accountId) === code && (l.creditCents ?? 0) > 0)?.creditCents;
const show = (lines: JournalLineInput[] | null) => JSON.stringify(lines?.map((l) => [nameOf.get(l.accountId), l.debitCents ?? 0, l.creditCents ?? 0]));

const card = (p: Partial<BrexCardTxn>): BrexCardTxn => ({ id: "c1", description: "VERCEL INC", amount: { amount: 2000, currency: "USD" }, posted_at_date: "2026-03-01", type: "PURCHASE", ...p });
const cash = (p: Partial<BrexCashTxn>): BrexCashTxn => ({ id: "k1", description: "AWS EMEA SARL", amount: { amount: -12000, currency: "USD" }, posted_at_date: "2026-03-02", type: "WITHDRAWAL", ...p });
const expense = (p: Partial<BrexExpense>): BrexExpense => ({ id: "e1", merchant: { raw_descriptor: "FIGMA INC" }, billing_amount: { amount: 1500, currency: "USD" }, purchased_at: "2026-03-03T10:00:00Z", payment_status: "PROCESSING", expense_type: "CARD", ...p });
const meowTxn = (p: Partial<MeowDepositTxn>): MeowDepositTxn => ({ transactionId: "m1", transactionTimestamp: "2026-03-04T12:00:00Z", description: "Transfer", debitCreditMemo: "DEBIT", status: "POSTED", amount: 1000, payee: "Brex Inc", ...p });

console.log("\n— Brex card —");
let l = cardLinesFor(card({}), brex);
check("a purchase debits the vendor's category and credits the card", debit(l, "5100") === 2000 && credit(l, "2000") === 2000 && balanced(l), show(l));
l = cardLinesFor(card({ type: "REFUND", amount: { amount: -2000, currency: "USD" } }), brex);
check("a refund reverses it: DR card / CR the same category", debit(l, "2000") === 2000 && credit(l, "5100") === 2000, show(l));
l = cardLinesFor(card({ description: "BREX REWARDS", type: "CREDIT", amount: { amount: -500, currency: "USD" } }), brex);
check("a negative non-refund is money in: DR card / CR 4100 cashback (L16)", debit(l, "2000") === 500 && credit(l, "4100") === 500, show(l));
l = cardLinesFor(card({ description: "MYSTERY CREDIT", type: "ADJUSTMENT", amount: { amount: -500, currency: "USD" } }), brex);
check("…and an unknown credit is 4990, never revenue", credit(l, "4990") === 500, show(l));
l = cardLinesFor(card({ type: "CHARGEBACK", amount: { amount: -2000, currency: "USD" } }), brex);
check("a chargeback reverses the purchase too, not income (S40)", debit(l, "2000") === 2000 && credit(l, "5100") === 2000, show(l));
check("a COLLECTION (paydown mirror) is skipped — the bank side books it", cardLinesFor(card({ type: "COLLECTION", amount: { amount: -50000, currency: "USD" } }), brex) === null);
check("a PAYMENT is skipped too", cardLinesFor(card({ type: "PAYMENT" }), brex) === null);
l = cardLinesFor(card({ type: "FEE", description: "LATE FEE" }), brex);
check("a FEE lands on 5900 by the feed's word", debit(l, "5900") === 2000, show(l));
l = cardLinesFor(card({ description: "FIGMA INC", type: "FEE" }), brex);
check("…unless the workspace taught a rule for that counterparty (L14)", debit(l, "5000") === 2000, show(l));
check("a zero amount is skipped", cardLinesFor(card({ amount: { amount: 0, currency: "USD" } }), brex) === null);
l = pendingCardLinesFor(expense({}), brex);
check("a pending charge books like a purchase, by the learned rule", debit(l, "5000") === 1500 && credit(l, "2000") === 1500, show(l));
check("a pending charge with no amount is skipped", pendingCardLinesFor(expense({ billing_amount: null, purchased_amount: null, original_amount: null }), brex) === null);
check("card rows are OUT whatever their sign (sign convention)", directionOf("BREX_CARD", 2000) === "OUT" && directionOf("BREX_CARD", -2000) === "OUT");
{
  // A company that owes a founder, and a merchant that shares the founder's name.
  const owing = makeCategorizer(new Map([...byCode, ["2600", "a2600"], ["5210", "a5210"]]), {
    rules: new Map(),
    people: ["Priya Raman"],
    owedToFoundersCents: 100_000,
  });
  const ctx: BrexCtx = { brexCard: "a2000", brexCash: "a1010", categorizer: owing };
  const repays = (lines: JournalLineInput[] | null) => !!lines?.some((x) => x.accountId === "a2600");
  check(
    "a card charge at a merchant with a founder's name doesn't repay the founder, as on Ramp and Mercury",
    !repays(cardLinesFor(card({ description: "Priya Raman" }), ctx)) &&
      !repays(pendingCardLinesFor(expense({ merchant: { raw_descriptor: "Priya Raman" } }), ctx))
  );
  check("…while money from checking to them does", repays(cashLinesFor(cash({ description: "Priya Raman", amount: { amount: -2000, currency: "USD" } }), ctx)));
}

console.log("\n— Brex cash —");
l = cashLinesFor(cash({}), brex);
check("an outflow debits the category and credits checking", debit(l, "5100") === 12000 && credit(l, "1010") === 12000 && balanced(l), show(l));
l = cashLinesFor(cash({ description: "STRIPE PAYOUT", amount: { amount: 30000, currency: "USD" }, type: "DEPOSIT" }), brex);
check("a Stripe deposit is revenue", debit(l, "1010") === 30000 && credit(l, "4000") === 30000, show(l));
l = cashLinesFor(cash({ description: "ACME AI INC - TRANSFER", amount: { amount: 100000, currency: "USD" }, type: "TRANSFER" }), brex);
check("an unknown deposit is 4990 Uncategorized Income, not revenue", debit(l, "1010") === 100000 && credit(l, "4990") === 100000, show(l));
l = cashLinesFor(cash({ description: "Payment to Brex Card", type: "PAYMENT", amount: { amount: -75000, currency: "USD" } }), brex);
check("PAYMENT + 'Brex Card' is the card paydown: DR 2000 / CR 1010", debit(l, "2000") === 75000 && credit(l, "1010") === 75000, show(l));
l = cashLinesFor(cash({ description: "Refund from Brex Card", type: "PAYMENT", amount: { amount: 5000, currency: "USD" } }), brex);
check("…but money back from the card runs the other way: DR 1010 / CR 2000 (A3-19)", debit(l, "1010") === 5000 && credit(l, "2000") === 5000, show(l));
l = cashLinesFor(cash({ description: "Autopay", type: "BREX_CARD_PAYMENT", amount: { amount: -42000, currency: "USD" } }), brex);
check("a BREX_CARD_PAYMENT is a paydown whatever its words (S35)", debit(l, "2000") === 42000 && credit(l, "1010") === 42000, show(l));
l = cashLinesFor(cash({ description: "Payment to Vendor LLC", type: "PAYMENT", amount: { amount: -75000, currency: "USD" } }), brex);
check("a PAYMENT that isn't to the card is an ordinary outflow", debit(l, "6900") === 75000 && credit(l, "1010") === 75000, show(l));
check("cash rows: negative is OUT, positive is IN", directionOf("BREX_CASH", -1) === "OUT" && directionOf("BREX_CASH", 1) === "IN");

console.log("\n— the company's day, not Greenwich's (S36) —");
check("7 pm in New York on Dec 31 is Dec 31", bankDay("2026-01-01T00:00:00Z", "America/New_York").toISOString() === "2025-12-31T00:00:00.000Z");
check("…and Jan 1 in UTC", bankDay("2026-01-01T00:00:00Z", "UTC").toISOString() === "2026-01-01T00:00:00.000Z");
check("10 am in Karachi is that day", bankDay("2026-03-05T05:00:00Z", "Asia/Karachi").toISOString() === "2026-03-05T00:00:00.000Z");
check("a bare date is already a day", bankDay("2026-03-05", "America/Los_Angeles").toISOString() === "2026-03-05T00:00:00.000Z");
check("a Meow row is booked on its New York day", meowDateOf(meowTxn({ postedTimestamp: "2026-07-01T02:30:00Z" }), "America/New_York").toISOString() === "2026-06-30T00:00:00.000Z");
const nyNow = zonedNow("America/New_York", new Date("2026-11-01T03:00:00Z"));
check("at 11 pm on Oct 31 in New York, 'this month' is still October", nyNow.getUTCMonth() === 9 && nyNow.getUTCDate() === 31, nyNow.toISOString());

console.log("\n— reading a CSV statement (S28) —");
check("quoted fields, doubled quotes, CRLF", JSON.stringify(parseCsv('a,"b, c","say ""hi"""\r\n1,2,3\r\n')) === JSON.stringify([["a", "b, c", 'say "hi"'], ["1", "2", "3"]]));
const mercury = detectColumns(["Date (UTC)", "Description", "Amount", "Status", "Source Account", "Bank Description"]);
check("Mercury's header", mercury?.date === 0 && mercury?.description === 1 && mercury?.amount === 2 && mercury?.status === 3, JSON.stringify(mercury));
const chase = detectColumns(["Details", "Posting Date", "Description", "Amount", "Type", "Balance", "Check or Slip #"]);
check("Chase's header", chase?.date === 1 && chase?.description === 2 && chase?.amount === 3, JSON.stringify(chase));
const svb = detectColumns(["Date", "Description", "Debit", "Credit"]);
check("debit and credit columns", svb?.debit === 2 && svb?.credit === 3 && svb?.amount === undefined, JSON.stringify(svb));
check("no amount column: refused", detectColumns(["Date", "Description", "Balance"]) === null);
check("dates: ISO, US slashes, US dashes, two-digit years", [parseStatementDate("2026-03-05"), parseStatementDate("03/05/2026"), parseStatementDate("3-5-2026"), parseStatementDate("3/5/26")].every((d) => d?.toISOString() === "2026-03-05T00:00:00.000Z"));
check("…and not an impossible one", parseStatementDate("02/30/2026") === null);
check("a two-digit year past next year's is last century's (R-L26)", parseStatementDate("3/5/99")?.getUTCFullYear() === 1999);
{
  const odd = readStatement("Date,Description,Amount\n03/05/1999,Old,-1\n03/05/2126,Future,-1\n03/05/2026,Fine,-1\n");
  check("…and a row before 2000 or after tomorrow is counted unreadable, not booked (R-L26)", odd.ok && odd.rows.length === 1 && odd.unreadable === 2);
}
// Day first, judged on the whole file (R-M32).
const dmy = readStatement("Date,Description,Amount\n05/03/2026,Coffee,-4.50\n25/03/2026,Rent,-1000.00\n");
check(
  "a statement with a day over 12 first reads every date day first, not just that one",
  dmy.ok && dmy.unreadable === 0 && dmy.rows.map((r) => r.date.toISOString().slice(0, 10)).join() === "2026-03-05,2026-03-25",
  JSON.stringify(dmy)
);
const usOrder = readStatement("Date,Description,Amount\n03/05/2026,Coffee,-4.50\n03/25/2026,Rent,-1000.00\n");
check("…and one with a day over 12 second reads month first", usOrder.ok && usOrder.rows[0].date.toISOString().startsWith("2026-03-05"));
check("…and one that reads both ways is refused, not guessed", !readStatement("Date,Description,Amount\n25/03/2026,A,-1\n03/25/2026,B,-1\n").ok);
check("amounts: signs, symbols, thousands, parentheses", parseStatementAmount("$1,234.56") === 123456 && parseStatementAmount("-12.5") === -1250 && parseStatementAmount("(80.00)") === -8000 && parseStatementAmount("abc") === null);
const read = readStatement("Date,Description,Amount,Status\n2026-03-01,AWS EMEA,-120.00,Sent\n2026-03-02,Stripe payout,500,Sent\n2026-03-03,Bounced wire,-50,Failed\n2026-03-04,,10,Sent\n");
check("rows read, failed skipped, a row without words counted unreadable", read.ok && read.rows.length === 2 && read.skipped === 1 && read.unreadable === 1, JSON.stringify(read));
if (read.ok) {
  const twice = [...read.rows, read.rows[0]];
  const ids = statementIds("acct", twice);
  check("ids: stable, and two identical rows stay two", ids[0] !== ids[2] && statementIds("acct", read.rows)[0] === ids[0] && ids[2].endsWith("_2"));
}
check("a decimal comma is unreadable, not a hundred times the amount", parseStatementAmount("12,50") === null && parseStatementAmount("-1234,5") === null && parseStatementAmount("1,2345") === null);
check("…while thousands groups still read", parseStatementAmount("1,234,567.89") === 123456789 && parseStatementAmount("(12,000)") === -1200000);
{
  const comma = readStatement('Date,Description,Amount\n2026-03-01,Cafe Lyon,"-12,50"\n2026-03-02,AWS,"-1,250.00"\n');
  check("…and its row is counted unreadable", comma.ok && comma.unreadable === 1 && comma.rows.length === 1 && comma.rows[0].amountCents === -125000, JSON.stringify(comma));
}
{
  // A quote inside a field is a character; only one at a field's start quotes.
  const inches = 'Date,Description,Amount\n2026-03-01,JOE"S PIZZA,-12.00\n2026-03-02,27" MONITOR,-300.00\n2026-03-03,AWS,-5.00\n';
  const table = parseCsv(inches);
  check("a quote inside a field doesn't swallow the rows after it", table.length === 4 && table[1][1] === 'JOE"S PIZZA' && table[2][1] === '27" MONITOR', JSON.stringify(table));
  const r = readStatement(inches);
  check("…and every row books", r.ok && r.rows.length === 3 && r.unreadable === 0, JSON.stringify(r));
  check("padding before an opening quote is not part of the value", JSON.stringify(parseCsv('a, "b, c"\n')) === JSON.stringify([["a", "b, c"]]));
  const unclosed = readStatement('Date,Description,Amount\n2026-03-01,"JOE,-12.00\n2026-03-02,AWS,-5.00\n2026-03-03,GCP,-6.00\n');
  check("a quote never closed counts every row it swallowed, not one", unclosed.ok && unclosed.rows.length === 0 && unclosed.unreadable === 3, JSON.stringify(unclosed));
  const chaseRows = readStatement("Date,Description,Amount\n2026-03-01,AWS,-5.00,\n");
  check("…while a trailing comma on each row (Chase) still reads", chaseRows.ok && chaseRows.rows.length === 1 && chaseRows.unreadable === 0, JSON.stringify(chaseRows));
  const trailingOmitted = readStatement("Date,Description,Amount,Balance,Check\n2026-03-01,AWS,-5.00\n2026-03-02,GCP,-6.00,100.00,\n");
  check("…and so does a row that leaves out empty columns past the ones read", trailingOmitted.ok && trailingOmitted.rows.length === 2 && trailingOmitted.unreadable === 0, JSON.stringify(trailingOmitted));
  const unclosedWide = readStatement('Date,Description,Amount,Balance\n2026-03-01,AWS,"-5.00\n2026-03-02,GCP,-6.00,1\n');
  check("…but not one short of the header with rows swallowed into it", unclosedWide.ok && unclosedWide.rows.length === 0 && unclosedWide.unreadable === 2, JSON.stringify(unclosedWide));
  const split = readStatement("Date,Amount,Description\n2026-03-01,-5.00,ACME, INC\n");
  check("…and a row with words past the header is counted, not booked from the wrong columns", split.ok && split.rows.length === 0 && split.unreadable === 1, JSON.stringify(split));
}
{
  // Newest first, as many banks export: read oldest first, so a founder's
  // loan is booked before the repayment that clears it, as a rebuild does.
  const newestFirst = readStatement("Date,Description,Amount\n2026-03-05,Priya Raman,-100.00\n2026-03-01,Priya Raman,100.00\n");
  check("a statement's rows come back oldest first", newestFirst.ok && newestFirst.rows.map((r) => r.date.toISOString().slice(0, 10)).join() === "2026-03-01,2026-03-05");
  const founders = makeCategorizer(new Map([["6900", "u_out"], ["4990", "u_in"], ["2600", "due"], ["5210", "comp"]]), { rules: new Map(), people: ["Priya Raman"] });
  const booked = newestFirst.ok ? newestFirst.rows.map((r) => statementLines(r, "svb", founders)) : [];
  check("…so the repayment clears the loan rather than counting as pay", booked.length === 2 && booked[1][0].accountId === "due", JSON.stringify(booked));
}
{
  // A rule onto a bank with no feed, met on that bank's own statement: DR
  // bank / CR bank would erase the row (L4).
  const ontoBank = makeCategorizer(new Map([["6900", "u_out"], ["4990", "u_in"]]), {
    rules: new Map([["OUT:acme holdings", "svb"], ["IN:acme holdings", "svb"]]),
    people: [],
  });
  const out = statementLines({ description: "ACME HOLDINGS", amountCents: -5000 }, "svb", ontoBank);
  const inn = statementLines({ description: "ACME HOLDINGS", amountCents: 5000 }, "svb", ontoBank);
  check("a rule onto the statement's own bank leaves the row in Uncategorized", out[0].accountId === "u_out" && inn[1].accountId === "u_in", JSON.stringify([out, inn]));
  check("…and onto another bank, it books there", statementLines({ description: "ACME HOLDINGS", amountCents: -5000 }, "chase", ontoBank)[0].accountId === "svb");
}
{
  // A file of nothing but line breaks is read without an array per line,
  // and a long one stops at the limit rather than after the whole file.
  const started = Date.now();
  check("blank rows are dropped as they are read", parseCsv("\n".repeat(2_000_000)).length === 0 && parseCsv("\r\n\n,\n a ,b\n").length === 1);
  check("…quickly", Date.now() - started < 2_000, `${Date.now() - started} ms`);
  check("reading stops once past the row limit", parseCsv("a,b\n".repeat(1_000), 10).length === 11);
  const long = readStatement("Date,Description,Amount\n" + "2026-03-01,AWS,-1.00\n".repeat(20_001));
  check("…and a statement past it is refused as too long", !long.ok && /over 20,000 rows/.test(long.error), JSON.stringify(long).slice(0, 200));
  const justFits = readStatement("Date,Description,Amount\n" + "2026-03-01,AWS,-1.00\n".repeat(20_000));
  check("…while one at it reads", justFits.ok && justFits.rows.length === 20_000);
}

console.log("\n— reading an OFX, QFX or QBO file —");
{
  // Version 1 (SGML): no closing tags on values, as banks' QBO downloads are.
  const sgml = [
    "OFXHEADER:100", "DATA:OFXSGML", "VERSION:102", "ENCODING:USASCII", "CHARSET:1252", "",
    "<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>20260401120000<LANGUAGE>ENG<INTU.BID>3000</SONRS></SIGNONMSGSRSV1>",
    "<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS><STMTRS><CURDEF>USD",
    "<BANKACCTFROM><BANKID>121000248<ACCTID>000123<ACCTTYPE>CHECKING</BANKACCTFROM>",
    "<BANKTRANLIST><DTSTART>20260301<DTEND>20260331",
    "<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260305120000.000[-5:EST]<TRNAMT>-310.00<FITID>20260305001<NAME>AMAZON WEB SERVICES<MEMO>AMAZON WEB SERVICES AWS.AMAZON.CO WA</STMTTRN>",
    "<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20260302<TRNAMT>1200.00<FITID>20260302001<NAME>STRIPE<MEMO>TRANSFER ST-A1B2C3</STMTTRN>",
    "<STMTTRN><TRNTYPE>CHECK<DTPOSTED>20260310<TRNAMT>-500.00<FITID>20260310001<CHECKNUM>1042</STMTTRN>",
    "<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260311<TRNAMT>-8.25<FITID>20260311001<NAME>JOE&amp;S CAF&#233;</STMTTRN>",
    "<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261340<TRNAMT>-1.00<FITID>bad-date<NAME>NOPE</STMTTRN>",
    "<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20260312<TRNAMT>1,234.56<FITID>bad-amount<NAME>NOPE</STMTTRN>",
    "</BANKTRANLIST><LEDGERBAL><BALAMT>9999.99<DTASOF>20260331</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>",
  ].join("\r\n");
  check("an OFX file is known by what it holds", looksLikeOfx(sgml) && !looksLikeOfx("Date,Description,Amount\n2026-03-01,OFX REFUND,-1\n"));
  const r = readOfx(sgml, 20_000);
  check("version 1 (SGML) rows read, oldest first", r.ok && r.rows.map((x) => `${x.date.toISOString().slice(0, 10)} ${x.amountCents}`).join() === "2026-03-02 120000,2026-03-05 -31000,2026-03-10 -50000,2026-03-11 -825", JSON.stringify(r));
  check("…a row with an impossible date or a grouped amount is counted, not guessed", r.ok && r.unreadable === 2);
  check("…a memo that repeats the name in full is the description", r.ok && r.rows[1].description === "AMAZON WEB SERVICES AWS.AMAZON.CO WA");
  check("…one that adds to the name follows it", r.ok && r.rows[0].description === "STRIPE TRANSFER ST-A1B2C3");
  check("…a check with no payee is named by its number", r.ok && r.rows[2].description === "Check 1042");
  check("…entities are decoded", r.ok && r.rows[3].description === "JOE&S CAFé");
  check("…and the bank's id for each row is kept", r.ok && r.rows[1].fitId === "20260305001");
  check("the posting day is the day the bank wrote, whatever the zone after it", parseOfxDate("20260305000000.000[0:GMT]")?.toISOString() === "2026-03-05T00:00:00.000Z" && parseOfxDate("2026035") === null);
  check("amounts: a period or a comma as the decimal mark, no grouping", parseOfxAmount("-12.5") === -1250 && parseOfxAmount("+12,50") === 1250 && parseOfxAmount("1200") === 120000 && parseOfxAmount("1,234.56") === null && parseOfxAmount("1.234") === null);
  check("…an amount under a dollar with its zero left off reads; a bare sign or mark doesn't", parseOfxAmount("-.50") === -50 && parseOfxAmount(".5") === 50 && parseOfxAmount("-") === null && parseOfxAmount(".") === null && parseOfxAmount("") === null);

  // Version 2 (XML).
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>\n' +
    "<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD</CURDEF><BANKTRANLIST>\n" +
    "<STMTTRN>\n  <TRNTYPE>DEBIT</TRNTYPE>\n  <DTPOSTED>20260305</DTPOSTED>\n  <TRNAMT>-42.00</TRNAMT>\n  <FITID>x1</FITID>\n  <PAYEE><NAME>Gusto</NAME><CITY>SF</CITY></PAYEE>\n</STMTTRN>\n" +
    "<STMTTRN><TRNTYPE>CREDIT</TRNTYPE><DTPOSTED>20260306</DTPOSTED><TRNAMT>10.00</TRNAMT><FITID>x2</FITID><NAME><![CDATA[A & B <Co>]]></NAME></STMTTRN>\n" +
    "</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>";
  const x = readOfx(xml, 20_000);
  check("version 2 (XML) reads the same, a payee block and CDATA included", x.ok && x.rows.length === 2 && x.rows[0].description === "Gusto" && x.rows[0].amountCents === -4200 && x.rows[1].description === "A & B <Co>", JSON.stringify(x));

  const one = (fitid: string, day: string, amt: string, name = "COFFEE") => `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>${day}<TRNAMT>${amt}<FITID>${fitid}<NAME>${name}</STMTTRN>`;
  const file = (body: string, open = "<STMTRS><CURDEF>USD") => `OFXHEADER:100\n<OFX><BANKMSGSRSV1><STMTTRNRS>${open}<BANKTRANLIST>${body}</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  const two = readOfx(file(one("1", "20260301", "-1")) + file(one("2", "20260301", "-2")).replace("OFXHEADER:100\n", ""), 20_000);
  check("a file holding two accounts is refused, not booked onto one", !two.ok && /2 accounts/.test(two.error), JSON.stringify(two));
  const eur = readOfx(file(one("1", "20260301", "-1"), "<STMTRS><CURDEF>EUR"), 20_000);
  check("a statement in another currency is refused", !eur.ok && /EUR/.test(eur.error));
  const card = readStatementFile(`OFXHEADER:100\n<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>USD<BANKTRANLIST>${one("1", "20260301", "-1")}</BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`);
  check("a credit card's file is refused onto a bank account", !card.ok && /credit card/.test(card.error), JSON.stringify(card));
  check("a file with no transactions says so", !readOfx(file(""), 20_000).ok);
  check("more rows than the limit is refused", !readOfx(file(one("1", "20260301", "-1").repeat(4)), 3).ok && readOfx(file(one("1", "20260301", "-1").repeat(3)), 3).ok);
  // A row in a currency of its own isn't dollars; one converted from another is.
  const euroRow = readOfx(
    file(
      one("1", "20260301", "-100.00", "HOTEL PARIS").replace("</STMTTRN>", "<CURRENCY><CURRATE>1.1<CURSYM>EUR</CURRENCY></STMTTRN>") +
        one("2", "20260302", "-110.00", "HOTEL LYON").replace("</STMTTRN>", "<ORIGCURRENCY><CURRATE>1.1<CURSYM>EUR</ORIGCURRENCY></STMTTRN>")
    ),
    20_000
  );
  check("a row in another currency is counted, not booked as dollars; one converted from it books", euroRow.ok && euroRow.unreadable === 1 && euroRow.rows.length === 1 && euroRow.rows[0].description === "HOTEL LYON", JSON.stringify(euroRow));
  const wordless = readOfx(file("<STMTTRN><TRNTYPE>OTHER<DTPOSTED>20260301<TRNAMT>-5.00<FITID>1</STMTTRN><STMTTRN><TRNTYPE>REPEATPMT<DTPOSTED>20260302<TRNAMT>-6.00<FITID>2</STMTTRN>"), 20_000);
  check("a row with no words is named by its type, whichever the format allows", wordless.ok && wordless.unreadable === 0 && wordless.rows.map((x) => x.description).join() === "Other,Repeating payment", JSON.stringify(wordless));

  // Ids: the bank's own, with the day and amount.
  const march = readStatementFile(file(one("1", "20260301", "-4.50") + one("2", "20260301", "-4.50") + one("3", "20260302", "-9.00")));
  const april = readStatementFile(file(one("1", "20260401", "-4.50")));
  const renamed = readStatementFile(file(one("1", "20260301", "-4.50", "COFFEE SHOP #12")));
  if (march.ok && april.ok && renamed.ok) {
    const ids = statementIds("acct", march.rows);
    check("two rows alike but for the bank's id stay two", new Set(ids).size === 3);
    check("…a row keeps its id when the bank rewords it", statementIds("acct", renamed.rows)[0] === ids[0]);
    check("…a bank that numbers each file from 1 doesn't lose April's row 1 to March's", statementIds("acct", april.rows)[0] !== ids[0]);
    check("…and an id made from the bank's is told from a CSV row's", ids.every((id) => id.startsWith("csv_acct_ofx")) && !statementIds("acct", [{ date: new Date("2026-03-01"), description: "COFFEE", amountCents: -450, cells: [] }])[0].startsWith("csv_acct_ofx"));
  } else check("the id files read", false, JSON.stringify([march, april, renamed]));
  check("a CSV still reads as a CSV", readStatementFile("Date,Description,Amount\n2026-03-01,AWS,-5.00\n").ok);

  const cp1252 = new Uint8Array([...Buffer.from("CAF"), 0xe9]);
  check("a Windows-1252 file keeps its accents, and UTF-8 its own", decodeStatement(cp1252) === "CAFé" && decodeStatement(new TextEncoder().encode("CAFé ✓")) === "CAFé ✓");
  // Before decodeStatement the same bytes were read as UTF-8, é lost: a row
  // imported then must still be known, or the next statement books it twice.
  const accented = new Uint8Array([...Buffer.from("Date,Description,Amount\n2026-03-01,CAF"), 0xc9, ...Buffer.from(" MILANO,-4.50\n2026-03-02,AWS,-5.00\n")]);
  const readBefore = readStatement(new TextDecoder().decode(accented));
  const readNow = readStatement(decodeStatement(accented));
  if (readBefore.ok && readNow.ok) {
    const [before, now, nowAsBefore] = [statementIds("acct", readBefore.rows), statementIds("acct", readNow.rows), statementIdsAsReadBefore("acct", readNow.rows)];
    check("a Windows-1252 row imported before its accents were kept is known by the id it had", now[0] !== before[0] && nowAsBefore[0] === before[0] && nowAsBefore[1] === now[1] && now[1] === before[1], JSON.stringify([before, now, nowAsBefore]));
  } else check("the accented statement reads", false, JSON.stringify([readBefore, readNow]));
}

console.log("\n— the year-end ZIP (S26) —");
check("CRC-32 of the standard check string", crc32(new TextEncoder().encode("123456789")) === 0xcbf43926);
{
  const z = new ZipWriter();
  const a = z.add("a.csv", new TextEncoder().encode("x\n"));
  const end = z.finish();
  const v = new DataView(a[0].buffer);
  const e = new DataView(end.buffer, end.length - 22);
  check("a local header, then a central directory naming one entry", v.getUint32(0, true) === 0x04034b50 && e.getUint32(0, true) === 0x06054b50 && e.getUint16(10, true) === 1);
  // L57: a file given in parts is the same entry as the file given whole.
  const enc = new TextEncoder();
  check("CRC-32 continues across parts", crc32(enc.encode("6789"), crc32(enc.encode("12345"))) === 0xcbf43926);
  const whole = new ZipWriter().add("b.csv", enc.encode("123456789"));
  const parts = new ZipWriter().add("b.csv", [enc.encode("1234"), enc.encode("56789")]);
  const head = (x: Uint8Array[]) => [...x[0].subarray(14, 26)].join();
  check("…and its header carries the whole file's CRC and size", head(whole) === head(parts) && parts.length === 3, `${head(whole)} vs ${head(parts)}`);
  // L58: past the plain format's ceilings, a refusal, never a wrapped count.
  const full = new ZipWriter();
  let refused = false;
  try {
    for (let i = 0; i <= ZIP_MAX_ENTRIES; i++) full.add(`${i}`, new Uint8Array(0));
  } catch (err) {
    refused = err instanceof ZipTooLarge;
  }
  check("the 65,536th entry is refused", refused);
}

console.log("\n— Meow —");
l = meowLinesFor(meowTxn({ debitCreditMemo: "CREDIT", payee: "Customer Co", description: "Invoice 12", amount: 250 }), meow);
check("a credit debits Meow checking and credits income", debit(l, "1020") === 25000 && credit(l, "4000") === 25000 && balanced(l), show(l));
check("…and the Transaction row is positive", meowAmountCents(meowTxn({ debitCreditMemo: "CREDIT", amount: 250 })) === 25000);
l = meowLinesFor(meowTxn({ payee: "Vercel Inc", description: "Bill", amount: 20 }), meow);
check("a debit debits the category and credits Meow checking", debit(l, "5100") === 2000 && credit(l, "1020") === 2000, show(l));
check("…and the Transaction row is negative", meowAmountCents(meowTxn({ amount: 20 })) === -2000);
check("a non-POSTED row is skipped", meowLinesFor(meowTxn({ status: "PENDING" }), meow) === null);
check("a MEMO row is skipped", meowLinesFor(meowTxn({ debitCreditMemo: "MEMO" }), meow) === null);
l = meowLinesFor(meowTxn({ transactionType: "FEE", payee: null, description: "Wire fee", amount: 15 }), meow);
check("a FEE lands on 5900", debit(l, "5900") === 1500, show(l));

console.log("\n— the Meow → Brex Checking transfer that was booked as a card paydown (C2) —");
const topUp = meowTxn({ payee: "Brex Inc", description: "Transfer to Brex", amount: 1000 });
check("'Brex' alone is not a card paydown", !isBrexPaydown(topUp));
check("'Brex card' is", isBrexPaydown(meowTxn({ payee: "BREX CARD PAYMENT", description: "" })) && isBrexPaydown(meowTxn({ payee: null, description: "Payment to Brex Card ending 1234" })));
l = meowLinesFor(topUp, meow);
check("the Meow leg credits 1020 against an ordinary outflow category — never 2000", credit(l, "1020") === 100000 && debit(l, "2000") === undefined && debit(l, "6900") === 100000, show(l));
const brexLeg = cashLinesFor(cash({ description: "MEOW TECHNOLOGIES - TRANSFER", type: "TRANSFER", amount: { amount: 100000, currency: "USD" } }), brex);
check("the Brex leg debits 1010 against 4990", debit(brexLeg, "1010") === 100000 && credit(brexLeg, "4990") === 100000, show(brexLeg));
const acct = (id: string) => ({ id, code: nameOf.get(id)!, name: nameOf.get(id)!, type: nameOf.get(id)!.startsWith("1") ? "ASSET" : nameOf.get(id)!.startsWith("2") ? "LIABILITY" : nameOf.get(id)!.startsWith("4") ? "INCOME" : "EXPENSE" });
const withAccounts = (lines: JournalLineInput[]) => lines.map((x) => ({ ...x, account: acct(x.accountId) }));
check("the transfer matcher reads Meow's bank as 1020 by source", pickBankLine("MEOW_CHECKING", withAccounts(l!))?.account.code === "1020");
check("…and Brex cash's as 1010", pickBankLine("BREX_CASH", withAccounts(brexLeg!))?.account.code === "1010");
const paydown = meowLinesFor(meowTxn({ payee: "BREX CARD PAYMENT", amount: 1000 }), meow);
check("a real paydown is DR 2000 / CR 1020, and its bank is still 1020", debit(paydown, "2000") === 100000 && pickBankLine("MEOW_CHECKING", withAccounts(paydown!))?.account.code === "1020", show(paydown));
check("a card row's bank is 2000 even when 2000 is not first", pickBankLine("BREX_CARD", withAccounts([{ accountId: "a5100", debitCents: 1 }, { accountId: "a2000", creditCents: 1 }]))?.account.code === "2000");
check("a MANUAL row's bank is its cash account", pickBankLine("MANUAL", withAccounts([{ accountId: "a2000", debitCents: 1 }, { accountId: "a1010", creditCents: 1 }]))?.account.code === "1010");
check("the two legs are within each other's counterpart range", (() => { const r = counterpartRange(-100000); return r.gte <= 100000 && 100000 <= r.lte && counterpartRange(100000).lte === -75000; })());

console.log("\n— the pull window (M16) —");
const now = new Date("2026-06-15T00:00:00Z");
check("a first sync pulls everything", pullSince(null, now) === undefined);
check("a routine sync reaches 14 days behind the last one", pullSince(new Date("2026-06-14T00:00:00Z"), now)?.toISOString() === "2026-05-31T00:00:00.000Z");
check("a sync after a long gap pulls everything again", pullSince(new Date("2026-01-01T00:00:00Z"), now) === undefined);
{
  // Meow's "everything" is its last 365 days, so a longer gap starts from the cursor instead.
  const at = new Date("2026-06-15T00:00:00Z");
  const routine = new Date("2026-06-01T00:00:00Z");
  check("Meow: a first sync and a routine one start where they always did", meowSince(null, at) === undefined && meowSince(routine, at)?.getTime() === pullSince(routine, at, 45)?.getTime());
  const fourMonths = meowSince(new Date("2026-02-01T00:00:00Z"), at);
  check("Meow: after a gap under a year the pull still reaches a year back", fourMonths?.toISOString() === "2025-06-15T00:00:00.000Z", String(fourMonths?.toISOString()));
  const fourteenMonths = meowSince(new Date("2025-04-15T00:00:00Z"), at);
  check("Meow: after fourteen months it starts behind the cursor, not a year back, so the months between aren't lost", fourteenMonths?.toISOString() === "2025-03-01T00:00:00.000Z", String(fourteenMonths?.toISOString()));
}
{
  const at = new Date("2026-06-15T12:00:00Z");
  const ago = (min: number) => new Date(at.getTime() - min * 60_000);
  const hour = 60 * 60_000;
  check("SimpleFIN rests within the hour of a clean sync", simplefinRests({ simplefinLastSyncAt: ago(20), simplefinLastAttemptAt: ago(20) }, at, hour));
  check("…and within the hour of an attempt that wasn't clean, so a bank stuck on an error isn't asked about on every press", simplefinRests({ simplefinLastSyncAt: ago(3 * 24 * 60), simplefinLastAttemptAt: ago(20) }, at, hour));
  check("…but not after it, nor when an account was just linked (both times cleared)", !simplefinRests({ simplefinLastSyncAt: ago(90), simplefinLastAttemptAt: ago(61) }, at, hour) && !simplefinRests({ simplefinLastSyncAt: null, simplefinLastAttemptAt: null }, at, hour));
}
// Brex 400s on a bare date and on a Z suffix (live probe, 2026-09-30).
check("Brex's posted_at_start is a zoneless date-time at the start of the UTC day", brexPostedAtStart(new Date("2026-09-16T18:45:12.345Z")) === "2026-09-16T00:00:00");
check("…never a bare date, never with a zone", !/Z$|[+-]\d\d:\d\d$/.test(brexPostedAtStart(now)) && brexPostedAtStart(now).includes("T"));

console.log("\n— calendar days never drift by a zone —");
check("a picker value formats as the day it names, whatever the zone", formatInputDate("2026-03-01") === "Mar 1, 2026");
check("an impossible day is refused", parseInputDate("2026-02-31") === undefined && formatInputDate("2026-02-31") === null);
check("a stored UTC-midnight date formats as its day", formatDate(new Date(Date.UTC(2026, 2, 1))) === "Mar 1, 2026");
// A browser's zone, simulated: Node re-reads TZ (sweep S15).
const savedTz = process.env.TZ;
process.env.TZ = "Asia/Karachi";
check("east of UTC, Dec 31's end of day is still Dec 31 (the year-end close default)", toInputDate(new Date("2025-12-31T23:59:59.999Z")) === "2025-12-31");
process.env.TZ = "America/Los_Angeles";
check("west of UTC, Oct 1's UTC midnight is still Oct 1 (the period picker)", toInputDate(new Date("2026-10-01T00:00:00.000Z")) === "2026-10-01");
check("…and a day picked in the browser is that day", calendarDay(new Date(2026, 9, 1)) === "2026-10-01");
process.env.TZ = savedTz;

console.log("\n— a row that failed for a reason that may pass holds the cursor (S11) —");
const prismaErr = (code: string) => new Prisma.PrismaClientKnownRequestError("x", { code, clientVersion: "5.22.0" });
check("a pool timeout is worth retrying", isTransientError(prismaErr("P2024")));
check("so is an expired transaction", isTransientError(prismaErr("P2028")));
check("a unique violation is not", !isTransientError(prismaErr("P2002")));
check("a bank's 429 and 503 are", isTransientError(new HttpError(429, "Too Many", "", "/rates")) && isTransientError(new HttpError(503, "Down", "", "/rates")));
check("a 400 is not", !isTransientError(new HttpError(400, "Bad", "", "/rates")));
const rawErr = (message: string) => new Prisma.PrismaClientKnownRequestError(message, { code: "P2010", clientVersion: "test" });
check(
  "a connection node-postgres lost is, with no code to say so, and a raw query's own mistake is not",
  isTransientError(new Error("Connection terminated unexpectedly")) &&
    isTransientError(rawErr("Raw query failed. Code: `N/A`. Message: `Server has closed the connection.`")) &&
    isTransientError(rawErr("Raw query failed. Code: `57P01`. Message: `FATAL: terminating connection due to administrator command`")) &&
    !isTransientError(rawErr("Raw query failed. Code: `23514`. Message: `violates check constraint`"))
);
check("a timeout is", isTransientError(new Error("Timed out after 30s on /rates")));
check("an unbookable line is not", !isTransientError(new InvalidJournalLineError("bad")));
const unknownErr = (message: string) => new Prisma.PrismaClientUnknownRequestError(message, { clientVersion: "5.22.0" });
check(
  "a Postgres error Prisma has no code for is worth retrying, unless it's the row's: a check, a type or a policy (R1)",
  isTransientError(unknownErr('ConnectorError { kind: QueryError(PostgresError { code: "57P01", message: "terminating connection" }) }')) &&
    !isTransientError(unknownErr('ConnectorError { kind: QueryError(PostgresError { code: "23514", message: "violates check constraint" }) }')) &&
    !isTransientError(unknownErr('ConnectorError { kind: QueryError(PostgresError { code: "22P02", message: "invalid input syntax" }) }')) &&
    !isTransientError(unknownErr('ConnectorError { kind: QueryError(PostgresError { code: "42501", message: "new row violates row-level security policy" }) }'))
);

console.log("\n— what a sync says went wrong, kept for the page (S46) —");
check("no errors, no problem", syncProblem([]) === null);
check("a refused token is said plainly", /refused the saved credentials/.test(syncProblem(["card txns: Brex 401 Unauthorized on /v2/transactions/card/primary: {}"]) ?? ""));
check("otherwise the first error and a count", syncProblem(["a", "b", "c"]) === "a (and 2 more)");
check("a token without the pending-charges scope isn't 'refused credentials'", /can't see pending card charges/.test(syncProblem(["pending card expenses: Brex 403 Forbidden on /v1/expenses: {}"]) ?? ""));

console.log("\n— only a refusal's words leave the server (S58) —");
const quiet = console.error;
console.error = () => {};
check("a refusal keeps its words", failOf(new Refused("The books are closed through Mar 31.")).error === "The books are closed through Mar 31.");
check("so does an unbookable line", failOf(new InvalidJournalLineError("Each line needs a debit or a credit.")).error === "Each line needs a debit or a credit.");
check("a database error naming tables is a fixed sentence", failOf(prismaErr("P2002")).error === UNEXPECTED_MESSAGE);
check("a database waking up says so", failOf(prismaErr("P1001")).error === BUSY_MESSAGE);
console.error = quiet;

(async () => {
  const slowWork = new Promise<number>((r) => setTimeout(() => r(1), 200));
  const budget = await withinBudget(slowWork, 20);
  check("a sync past its budget answers 'still going' and carries on (S21)", !budget.done && (await slowWork) === 1);
  check("one inside it answers with its result", (await withinBudget(Promise.resolve(7), 1000)).done);

  // A bulk pick and its undo stop themselves inside the load balancer's time
  // and hand back what they didn't reach, in order.
  let clock = 0;
  const reached: number[] = [];
  const unreached = await withinTime([1, 2, 3, 4, 5], 25, async (n) => {
    reached.push(n);
    clock += 10;
  }, () => clock);
  check(
    "a long list stops when its time is up and hands back the rest in order",
    reached.join() === "1,2,3" && unreached.join() === "4,5",
    `reached ${reached.join()}, left ${unreached.join()}`
  );
  const slowFirst: number[] = [];
  const afterSlow = await withinTime([1, 2], 5, async (n) => {
    slowFirst.push(n);
    clock += 100;
  }, () => clock);
  check("its first item runs whatever the time, so a repeat always gets somewhere", slowFirst.join() === "1" && afterSlow.join() === "2");
  check("a list inside its time leaves nothing", (await withinTime([1, 2, 3], 1000, async () => {})).length === 0);

  // Where sign-in may send you: in-app paths only, whatever the spelling.
  const hostile = ["//evil.com", "/\\evil.com", "/.//evil.com", "/x/..//evil.com", "https://evil.com", "/\t/evil.com"];
  check(
    "safeNextPath keeps a path in the app, and refuses every way back out to another host (re-sweep #3)",
    safeNextPath("/transactions?status=review") === "/transactions?status=review" && hostile.every((h) => safeNextPath(h) === "/"),
    hostile.map((h) => `${JSON.stringify(h)} → ${safeNextPath(h)}`).join(", ")
  );

  // Where a company switch lands: a page named by a row's id is the other
  // company's not-found, so it falls back to its section; the sections' own
  // fixed pages and the filters stay.
  const switched: Array<[string, string]> = [
    ["/accounts/abc?period=ytd", "/accounts?period=ytd"],
    ["/loans/abc", "/loans"],
    ["/assets/abc", "/assets"],
    ["/reconcile/abc", "/reconcile"],
    ["/invoices/abc", "/invoices"],
    ["/invoices/abc/edit", "/invoices"],
    ["/bills/abc", "/bills"],
    ["/bills/abc/edit", "/bills"],
    ["/inventory/abc", "/inventory"],
    ["/receipts/abc", "/receipts"],
    ["/invoices/new", "/invoices/new"],
    ["/invoices/owed", "/invoices/owed"],
    ["/invoices/customers", "/invoices/customers"],
    ["/bills/new", "/bills/new"],
    ["/bills/owed", "/bills/owed"],
    ["/reports/budget/edit", "/reports/budget/edit"],
    ["/transactions?account=abc&status=review&page=3", "/transactions?status=review"],
    ["/", "/"],
  ];
  const strayed = switched.filter(([from, to]) => withoutEntities(from) !== to);
  check(
    "switching company drops what names a row of the first one, on every section with row pages, and keeps the fixed pages",
    strayed.length === 0,
    strayed.map(([from, to]) => `${from} → ${withoutEntities(from)}, wanted ${to}`).join("; ")
  );

  // One asker can't spend everyone's hour of sign-in emails (verify:auth
  // can't reach ten from one address: Better Auth lets it ask 3 a minute).
  const tenFromOne = Array.from({ length: 10 }, (_, i) => mayEmail(`asker-${i}@example.test`, "203.0.113.7"));
  check(
    "ten sign-in emails an hour per asker; the eleventh isn't sent, while another asker's is",
    tenFromOne.every(Boolean) &&
      !mayEmail("asker-10@example.test", "203.0.113.7") &&
      mayEmail("asker-11@example.test", "203.0.113.8") &&
      mayEmail("asker-12@example.test", null)
  );

  // A 200 that isn't JSON is an HttpError naming the path, not a bare
  // SyntaxError the provider label can't reach (A3-23).
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("<html>proxy</html>", { status: 200 })) as typeof fetch;
  const notJson = await fetchJson("https://example.test/v2/accounts/cash").then(() => null, (e: unknown) => e);
  check("a 200 that isn't JSON names its path", notJson instanceof HttpError && notJson.path === "/v2/accounts/cash" && /not JSON/.test(notJson.message));
  globalThis.fetch = (async () => new Response(JSON.stringify({ items: [1] }), { status: 200 })) as typeof fetch;
  check("JSON comes back parsed", JSON.stringify(await fetchJson("https://example.test/x")) === '{"items":[1]}');
  let calls = 0;
  let asked: RequestInit | undefined;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    calls++;
    asked = init;
    return new Response("", { status: 302, headers: { location: "https://elsewhere.test/steal" } });
  }) as typeof fetch;
  const moved = await fetchJson("https://example.test/x", { headers: { "x-api-key": "k" } }).then(() => null, (e: unknown) => e);
  check(
    "a redirect isn't followed — a key in a custom header would go with it (R-L39)",
    asked?.redirect === "manual" && calls === 1 && moved instanceof HttpError && moved.status === 302 && /elsewhere\.test/.test(moved.message)
  );
  calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return calls < 5 ? new Response("slow down", { status: 429, headers: { "retry-after": "0.01" } }) : new Response('{"ok":1}', { status: 200 });
  }) as typeof fetch;
  check("a rate limit is waited out longer than a 5xx: four 429s, then the answer (R-L29)", JSON.stringify(await fetchJson("https://example.test/x")) === '{"ok":1}' && calls === 5);
  calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response("down", { status: 503, headers: { "retry-after": "0.01" } });
  }) as typeof fetch;
  await fetchJson("https://example.test/x").catch(() => null);
  check("…while a 5xx is tried three times", calls === 3, String(calls));
  // Each bank's client says what failed in words, and keeps the HttpError as
  // the cause: a rate limit that outlasts the waits still holds the cursor.
  globalThis.fetch = (async () => new Response("slow down", { status: 429, headers: { "retry-after": "0.01" } })) as typeof fetch;
  const limited = await Promise.all(
    [
      brexClient.listCashAccounts("t"),
      meowClient.listDepositAccounts("k"),
      mercuryClient.listCreditAccountIds("t"),
      mintToken("id", "secret"),
      wise.resolveProfileId("t"),
    ].map((p) => p.then(() => null, (e: unknown) => e))
  );
  check(
    "a bank's 429, through its client, is still worth retrying (Brex, Meow, Mercury, Ramp, Wise)",
    limited.every((e) => e instanceof Error && !(e instanceof HttpError) && isTransientError(e)),
    limited.map((e) => (e instanceof Error ? e.message : String(e))).join(" | ")
  );
  globalThis.fetch = realFetch;

  console.log("\n— a Wise sync that finds no balances —");
  const settings = {
    wiseApiToken: "fixture-token",
    wiseProfileId: "123",
    wiseLastSyncAt: new Date(),
    wiseLastError: null,
  } as WorkspaceSettingsRow;
  const db = {
    // createMany: a sync makes sure of its bank's own accounts first (lib/syncWorkspace.ts → FEED_ACCOUNT_CODES).
    account: { findMany: async () => [], createMany: async () => ({ count: 0 }) },
    workspaceSettings: {
      findFirst: async () => settings,
      upsert: async ({ update }: { update: Partial<WorkspaceSettingsRow> }) => Object.assign(settings, update),
    },
  } as unknown as WorkspaceDb;
  const checked: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    checked.push(url);
    if (url.endsWith("/multi-currency-account")) return Response.json({ id: 9 });
    if (url.endsWith("/available-currencies")) return Response.json(["USD", "EUR"]);
    return Response.json({ errorCode: "request.invalid.balance_id" }, { status: 422 });
  };
  try {
    const lastSync = settings.wiseLastSyncAt;
    const result = await syncProvider(db, "wise", settings);
    check("only the selected profile is asked about", checked.length === 4 && checked.every((u) => u.includes("/profiles/123/")), checked.join(" "));
    check("no balance found says so, naming the profile", /profile 123 has no open currency balance/.test(result?.wise?.errors[0] ?? ""), result?.wise?.errors[0]);
    check("no balance found preserves the last successful cursor", result?.wise?.fetchedThrough === null && settings.wiseLastSyncAt === lastSync);
  } finally {
    globalThis.fetch = realFetch;
  }

  // The sync of 2026-10-30 → 12-14 moved the cursor on an empty balance list
  // and booked nothing; the pull reaches back to when balances were last seen.
  console.log("\n— the Wise cursor is trusted only as far as balances were seen —");
  const oct30 = new Date("2026-10-30T15:53:53.523Z"), dec14 = new Date("2026-12-14T12:00:23.051Z");
  check("a cursor past the last time balances were seen falls back to then", wiseCursor(dec14, oct30) === oct30);
  check("…so the six weeks it skipped are pulled again", pullSince(wiseCursor(dec14, oct30), dec14)! < new Date("2026-10-30T00:00:00Z"));
  check("a cursor balances were seen at is kept", wiseCursor(dec14, dec14) === dec14);
  check("balances never seen: the whole history", wiseCursor(dec14, null) === null && wiseCursor(null, oct30) === null);
  const seenDb = {
    account: {
      findMany: async () => [
        { id: "wise-usd", code: "1030" },
        { id: "wise-eur", code: "1031" },
        { id: "brex-cash", code: "1010" },
      ],
    },
  } as unknown as WorkspaceDb;
  const seenAt = await wiseSeenAt(seenDb, {
    "wise-usd": { cents: 1377, currency: "USD", asOf: oct30.toISOString() },
    "wise-eur": { cents: 0, currency: "EUR", asOf: "2026-10-29T00:00:00.000Z" },
    "brex-cash": { cents: 254310, currency: "USD", asOf: dec14.toISOString() },
  });
  check("balances were last seen at the latest Wise ledger's asOf, not another bank's", seenAt?.getTime() === oct30.getTime(), String(seenAt));
  check("no reported balances: never seen", (await wiseSeenAt(seenDb, null)) === null);

  // Personal tokens get `[]` from the balance list since ~2026-10-30, so
  // balances are found per currency (lib/wise.ts → findBalances). Shapes are
  // the live probe's of 2026-12-14 (docs/wise.md).
  console.log("\n— finding Wise balances without the balance list —");
  const statementFor = (balanceId: number, value: number, currency: string) =>
    Response.json({ request: { balanceId, currency }, endOfStatementBalance: { value, currency }, transactions: [] });
  const wiseRoutes = (currencies: string[], probe: (currency: string) => Promise<Response>) => {
    const probed: string[] = [];
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/multi-currency-account")) return Response.json({ id: 20000002 });
      if (url.pathname.endsWith("/available-currencies")) return Response.json(currencies);
      const currency = url.searchParams.get("currency")!;
      probed.push(currency);
      return probe(currency);
    };
    return probed;
  };
  try {
    wiseRoutes(["USD", "EUR", "JPY"], async (c) => {
      if (c === "USD") return new Promise((r) => setTimeout(() => r(statementFor(102938475, 48.3, "USD")), 20));
      if (c === "EUR") return statementFor(102938476, 0, "EUR");
      return Response.json({ message: "JPY balance not found for profile 10000001", errorCode: "request.invalid.balance_id" }, { status: 422 });
    });
    const found = await wise.findBalances("t", 10000001);
    check(
      "each held currency's balance ID and amount come from its statement; one not held is skipped; Wise's order, not the answers'",
      JSON.stringify(found) ===
        JSON.stringify([
          { id: 102938475, currency: "USD", amount: { value: 48.3, currency: "USD" } },
          { id: 102938476, currency: "EUR", amount: { value: 0, currency: "EUR" } },
        ]),
      JSON.stringify(found)
    );

    const askedAbout = wiseRoutes(["USD"], async (c) =>
      c === "XAF" ? statementFor(155500001, 3.5, "XAF") : Response.json({ errorCode: "request.invalid.balance_id" }, { status: 422 })
    );
    const withHeld = await wise.findBalances("t", 10000001, new Date(), ["xaf", "USD"]);
    check(
      "a currency the books hold but Wise no longer offers is still looked for, once",
      askedAbout.join() === "USD,XAF" && withHeld?.length === 1 && withHeld[0].id === 155500001,
      `${askedAbout.join()} → ${JSON.stringify(withHeld)}`
    );

    globalThis.fetch = async (input) =>
      String(input).endsWith("/profiles") ? Response.json([{ id: 1, type: "BUSINESS" }]) : Response.json({ error: "Not Found" }, { status: 404 });
    check("a profile with no multi-currency account has no balances to find", (await wise.findBalances("t", 1)) === null);

    const many = ["USD", "EUR", "GBP", "AUD", "CAD", "SGD", "NZD", "JPY", "CHF", "SEK"];
    const notHeld = () => Response.json({ errorCode: "request.invalid.balance_id" }, { status: 422 });
    const probed = wiseRoutes(many, async (c) =>
      c === "USD" ? Response.json({ error: "forbidden" }, { status: 403 }) : new Promise((r) => setTimeout(() => r(notHeld()), 10))
    );
    const refused = await wise.findBalances("t", 1).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 50)); // let the other workers finish what they had started
    check("a 403 is the SCA message, not a missing balance", refused instanceof Error && /Strong Customer Authentication/.test(refused.message), String(refused));
    check("…and stops the asking: what was in flight, not every currency", probed.length < many.length, `${probed.length} of ${many.length}`);

    wiseRoutes(["USD"], async () => Response.json({ errorCode: "request.invalid.interval" }, { status: 422 }));
    const invalid = await wise.findBalances("t", 1).catch((e: unknown) => e);
    check("a 422 for anything but a missing balance is an error, not a currency skipped", invalid instanceof Error && /request\.invalid\.interval/.test(invalid.message), String(invalid));

    wiseRoutes(["USD"], async () => Response.json({ transactions: [] }));
    const unkeyed = await wise.findBalances("t", 1).catch((e: unknown) => e);
    check("a statement that doesn't name its balance is an error, not a balance with no ID", unkeyed instanceof Error && /didn't say which balance/.test(unkeyed.message), String(unkeyed));

    wiseRoutes(["USD"], async () => Response.json({ request: { balanceId: 102938475 }, transactions: [] }));
    const unsized = await wise.findBalances("t", 1).catch((e: unknown) => e);
    check("…and so is one without its closing balance: a found balance always says when it was seen (wiseCursor)", unsized instanceof Error && /what it holds/.test(unsized.message), String(unsized));
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log("\n— the bank clients refuse what they can't use —");
  try {
    let asked = 0;
    // Thrown past any cap, so a walk without one fails here rather than hangs.
    const endless = (page: () => unknown) =>
      (async () => {
        if (++asked > 5000) throw new Error("runaway walk");
        return Response.json(page());
      }) as typeof fetch;
    globalThis.fetch = endless(() => ({ items: [], next_cursor: `c${asked}` }));
    const brexWalk = await brexClient.listCardTransactions("t").catch((e: Error) => e);
    check("Brex: empty pages that each name a new cursor stop at the page cap, as truncated", !(brexWalk instanceof Error) && brexWalk.truncated, String(brexWalk));
    asked = 0;
    globalThis.fetch = endless(() => ({ transactions: [], page: { nextOffset: `o${asked}` } }));
    const meowWalk = await meowClient.listTransactions("k", "acct").catch((e: Error) => e);
    check("Meow: so do its offsets", !(meowWalk instanceof Error) && meowWalk.truncated, String(meowWalk));

    globalThis.fetch = (async () => Response.json({ items: [{ id: "ca1", current_balance: { amount: "12.00", currency: "USD" } }] })) as typeof fetch;
    const unread = await brexClient.listCashAccounts("t");
    check("a Brex cash account whose balance doesn't read is kept, without the balance", unread.length === 1 && unread[0].id === "ca1" && unread[0].current_balance === undefined, JSON.stringify(unread));
    globalThis.fetch = (async () => Response.json({ items: [{ name: "Checking" }] })) as typeof fetch;
    const noId = await brexClient.listCashAccounts("t").catch((e: unknown) => e);
    check("…and one without an id is an error, not a request for /transactions/cash/undefined", noId instanceof Error && /didn't describe/.test(noId.message), String(noId));
    globalThis.fetch = (async () => Response.json({ accounts: [{ depositAccount: { nickname: "Ops" } }] })) as typeof fetch;
    const meowNoId = await meowClient.listDepositAccounts("k").catch((e: unknown) => e);
    check("a Meow deposit account without an id is an error too", meowNoId instanceof Error && /didn't describe/.test(meowNoId.message), String(meowNoId));
    globalThis.fetch = (async () => Response.json({ name: "no id here" })) as typeof fetch;
    const mcaNoId = await wise.findBalances("t", 1).catch((e: unknown) => e);
    check("so is a Wise multi-currency account without one", mcaNoId instanceof Error && /without an ID/.test(mcaNoId.message), String(mcaNoId));

    globalThis.fetch = (async () =>
      Response.json({
        startOfStatementBalance: { value: 100, currency: "USD" },
        endOfStatementBalance: { value: 90, currency: "USD" },
        transactions: [
          { referenceNumber: "CARD-1", type: "DEBIT", date: "2026-05-04T10:00:00Z", amount: { value: -10, currency: "USD" } },
          { referenceNumber: "CARD-2", type: "DEBIT", date: "yesterday-ish", amount: { value: -1, currency: "USD" } },
        ],
      })) as typeof fetch;
    const st = await wise.statement("t", 1, 2, "USD", new Date("2026-05-01T00:00:00Z"), new Date("2026-05-31T00:00:00Z"));
    check(
      "a Wise row whose date doesn't read is reported with the row, the others kept",
      st.transactions.length === 1 && st.rejected.length === 1 && /CARD-2: unreadable date/.test(st.rejected[0]),
      JSON.stringify(st.rejected)
    );
    check("…and the statement's opening and closing balances come through", st.startOfStatementBalance?.value === 100 && st.endOfStatementBalance?.value === 90);
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log("\n— Wise's refusals, each said for what it is —");
  try {
    globalThis.fetch = (async () => Response.json({ errors: [{ code: "not-allowed.action", message: "Not allowed" }] }, { status: 403 })) as typeof fetch;
    const notAllowed = await wise.findBalances("t", 1).catch((e: unknown) => e);
    const said = notAllowed instanceof Error ? notAllowed.message : String(notAllowed);
    check("a 403 not-allowed.action is a call personal tokens may not make, not SCA", /doesn't let a personal API token/.test(said) && !/Strong Customer Authentication/.test(said), said);
    check("…nor read as refused credentials", !/refused the saved credentials/.test(syncProblem([`balances: ${said}`]) ?? ""));
    globalThis.fetch = (async (input: RequestInfo | URL) =>
      String(input).endsWith("/profiles") ? Response.json([{ id: 2, type: "BUSINESS" }]) : Response.json({ error: "Not Found" }, { status: 404 })) as typeof fetch;
    const gone = await wise.findBalances("t", 1).catch((e: unknown) => e);
    check("a 404 for a profile the token no longer sees says so, not 'open a balance'", gone instanceof Error && /can't see profile 1/.test(gone.message), String(gone));
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log("\n— a Meow key that sees no account keeps the cursor —");
  try {
    globalThis.fetch = (async () => Response.json({ accounts: [] })) as typeof fetch;
    const none = await syncMeow({} as WorkspaceDb, "k");
    check("nothing fetched, so fetchedThrough is null and the cursor stays", none.fetchedThrough === null && /no deposit accounts/.test(none.errors[0] ?? ""), JSON.stringify(none));
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log("\n— Sync all reads the settings again before each bank —");
  {
    const live = { meowApiKey: "fixture-meow-key", meowEntityId: null, wiseApiToken: "fixture-wise-token", wiseProfileId: "1" } as WorkspaceSettingsRow;
    const stubDb = {
      // A sync makes sure of its bank's own accounts first (lib/syncWorkspace.ts → FEED_ACCOUNT_CODES).
      account: { createMany: async () => ({ count: 0 }) },
      workspaceSettings: {
        findFirst: async () => ({ ...live }),
        upsert: async ({ update }: { update: Partial<WorkspaceSettingsRow> }) => Object.assign(live, update),
      },
    } as unknown as WorkspaceDb;
    let wiseAsked = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("wise.com")) wiseAsked = true;
      // Wise is disconnected while Meow syncs.
      (live as { wiseApiToken: string | null }).wiseApiToken = null;
      return Response.json({ accounts: [] });
    }) as typeof fetch;
    const quietErr = console.error;
    console.error = () => {};
    try {
      const out = await syncAllProviders(stubDb);
      check("a bank disconnected while an earlier one synced is skipped, not synced with its old token", out.skipped.includes("wise") && !wiseAsked && out.ran.some((r) => r.target === "meow"), JSON.stringify({ skipped: out.skipped, failed: out.failed, wiseAsked }));
    } finally {
      console.error = quietErr;
      globalThis.fetch = realFetch;
    }
  }

  console.log("\n— one page walk for every bank —");
  {
    const Row = { safeParse: (raw: unknown) => (typeof raw === "number" ? { success: true as const, data: raw } : { success: false as const, error: { issues: [{ message: "not a number" }] } }) };
    const pages = (list: Array<{ rows: unknown[]; next: string | null; unreadableNext?: boolean }>) => {
      let i = 0;
      return async () => list[Math.min(i++, list.length - 1)];
    };
    const whole = await walkPages<number>(pages([{ rows: [1, 2], next: "a" }, { rows: [3, { id: "x9" }], next: null }]), Row);
    check("it follows the cursor to the end, and a row that doesn't parse is named and left out", whole.items.join() === "1,2,3" && !whole.truncated && whole.rejected.length === 1 && /row x9: not a number/.test(whole.rejected[0]), JSON.stringify(whole));
    const unread = await walkPages<number>(pages([{ rows: [1], next: null, unreadableNext: true }, { rows: [2], next: null }]), Row);
    check("a next page whose cursor can't be read is truncated, not the end of the list", unread.truncated && unread.items.join() === "1", JSON.stringify(unread));
    const looped = await walkPages<number>(pages([{ rows: [1], next: "a" }, { rows: [2], next: "a" }]), Row);
    check("a cursor already followed stops the walk as truncated", looped.truncated && looped.items.join() === "1,2", JSON.stringify(looped));
    const capped = await walkPages<number>(pages([{ rows: [1, 2], next: "a" }, { rows: [3, 4], next: "b" }, { rows: [5], next: "c" }]), Row, { cap: 3 });
    check("so does the row cap", capped.truncated && capped.items.length === 4, JSON.stringify(capped));
    let asked = 0;
    const empty = await walkPages<number>(async () => ({ rows: [], next: `c${++asked}` }), Row, { pageCap: 7 });
    check("…and the page cap, for empty pages that each name a new cursor", empty.truncated && asked === 7, String(asked));
  }

  console.log("\n— a credential replaced while a sync ran —");
  {
    const res = { errors: [] as string[], fetchedThrough: new Date() as Date | null };
    check("still the saved one: the sync books", !(await credentialChanged({ current: async () => true }, res, "Brex token")) && res.errors.length === 0 && res.fetchedThrough !== null);
    check("no check given (a script's own sync): it books", !(await credentialChanged({}, res, "Brex token")));
    check("replaced or removed: nothing books, it is said, and the cursor is held", (await credentialChanged({ current: async () => false }, res, "Brex token")) && /Brex token changed while this sync ran/.test(res.errors[0] ?? "") && res.fetchedThrough === null, JSON.stringify(res));
    const unreadable = { errors: [] as string[], fetchedThrough: new Date() as Date | null };
    check("a check that can't be read counts as changed", await credentialChanged({ current: async () => { throw new Error("no database"); } }, unreadable, "Meow key"));

    const sorted = meowDollarAccounts([{ accountId: "a1", nickname: "Ops" }, { accountId: "a2", nickname: "Paris", currency: { currencyCode: "eur" } }]);
    check("a Meow account that isn't in US dollars is said and left out, not booked one for one", sorted.dollars.length === 1 && sorted.dollars[0].accountId === "a1" && /Paris is in EUR, not US dollars/.test(sorted.notes[0] ?? ""), JSON.stringify(sorted));
    check("…while a currency in a form nobody has seen from Meow books as it always has", meowDollarAccounts([{ accountId: "a3", currency: { currencyCode: "US Dollar" } }]).dollars.length === 1);
  }

  console.log("\n— a chunk that found no connection isn't tried again row by row —");
  {
    const known = (code: string, message = "x") => new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: "test" });
    check("the pool gave no connection in time", noConnection(known("P2024")) && noConnection(known("P2028", "Transaction API error: Unable to start a transaction in the given time.")));
    check("the server can't be reached", noConnection(known("P1001")) && noConnection(new Prisma.PrismaClientInitializationError("x", "test")));
    check("nor could node-postgres reach it", noConnection(new Error("Connection terminated unexpectedly")) && noConnection(new Error("timeout exceeded when trying to connect")));
    check("a transaction that ran and expired, or a row that broke a rule, is still worth trying in smaller pieces", !noConnection(known("P2028", "Transaction already closed: A commit cannot be executed on an expired transaction.")) && !noConnection(known("P2002")) && !noConnection(new Error("boom")));
  }

  console.log("\n— a transfer pair's key —");
  check("it is the same whichever half comes first, and differs for another pair", pairKey("a", "b") === pairKey("b", "a") && pairKey("a", "b") !== pairKey("a", "c"));

  console.log("\n— the scheduled sync's bearer check —");
  {
    const savedSecret = process.env.CRON_SECRET;
    const cron = (auth?: string) =>
      cronSync(new Request("https://app.test/api/cron/sync", { method: "POST", headers: auth ? { authorization: auth } : {} }));
    try {
      delete process.env.CRON_SECRET;
      check("no CRON_SECRET configured: 500, and nothing runs", (await cron("Bearer anything")).status === 500);
      process.env.CRON_SECRET = "fixture-cron-secret";
      check("no Authorization header: 401", (await cron()).status === 401);
      check("a wrong token: 401", (await cron("Bearer wrong-secret")).status === 401);
      check("the secret without its Bearer: 401", (await cron("fixture-cron-secret")).status === 401);
      // The door has to open for the right secret too: a route that refused
      // everyone would pass the three above. Past it, the route's first act is
      // to list the workspaces, which with no database configured throws: that
      // it got there is the answer. With a database configured this is left
      // out, so a pure suite never reads one.
      if (!process.env.APP_DATABASE_URL) {
        // (Prisma prints the missing URL to stderr on the way: expected here.)
        const reached = await cron("Bearer fixture-cron-secret").then((r) => r.status, () => "the database");
        check("the right secret is let through, as far as the database this suite doesn't have", reached === "the database", String(reached));
      }
    } finally {
      if (savedSecret === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = savedSecret;
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
