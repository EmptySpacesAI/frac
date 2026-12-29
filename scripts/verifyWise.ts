// Verifies the Wise booking rules against realistic statement payloads.
//
//   pnpm run verify:wise
//
// This repo has no test framework, so this script is what stops the booking
// rules in lib/syncWise.ts drifting from the contract in docs/wise.md. It is
// pure — no DB, no network, no token — so it runs anywhere, and it encodes the
// properties that actually matter for double-entry: every entry balances in
// USD, cross-balance legs net to zero through clearing, foreign lines carry
// their native amount, and the two guards against silent mis-booking fire.
//
// Several fixtures encode the real statement shapes the 2026-09-03 live probe
// returned (docs/wise.md → "First live probe"); the multi-currency ones are
// still docs-only, and should be updated when the first EUR or GBP line lands.
import {
  wiseLinesFor,
  descriptionOf,
  isInflow,
  directionConflict,
  isFeeLine,
  categorizableDescription,
  resolveWiseExternalId,
  statementGap,
  storedWiseInstant,
  closedBalances,
  type WiseCtx,
} from "@/lib/syncWise";
import { pickWiseProfile, statementWindows, type WiseStatementTxn } from "@/lib/wise";
import { Refused } from "@/lib/result";
import { toMinorUnits, toUsdCents, formatMoney } from "@/lib/currency";
import type { JournalLineInput } from "@/lib/journal";
import { makeCategorizer } from "@/lib/categorize";

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}

const ctx: WiseCtx = {
  byCurrency: new Map([["USD", "acc_usd"], ["EUR", "acc_eur"], ["JPY", "acc_jpy"]]),
  clearing: "acc_clearing",
  categorizer: makeCategorizer(
    new Map([
      ["4990", "acc_uncat_income"], ["4900", "acc_other_income"], ["4100", "acc_cashback"],
      ["5900", "acc_fees"], ["6900", "acc_uncat"], ["5000", "acc_saas"],
    ]),
    { rules: new Map(), people: [] }
  ),
  cashback: "acc_cashback",
  bankFees: "acc_fees",
  brexCard: "acc_brex_card",
};

function txn(p: Partial<WiseStatementTxn>): WiseStatementTxn {
  return {
    referenceNumber: "REF-1", type: "DEBIT", date: "2026-05-04T10:00:00.000Z",
    amount: { value: -10, currency: "USD" }, ...p,
  } as WiseStatementTxn;
}

const balanced = (lines: JournalLineInput[]) =>
  lines.reduce((s, l) => s + (l.debitCents ?? 0), 0) ===
  lines.reduce((s, l) => s + (l.creditCents ?? 0), 0);

console.log("\n— currency minor units —");
check("USD 2dp", toMinorUnits(12.34, "USD") === 1234);
check("JPY 0dp: 1500 yen is 1500 units not 150000", toMinorUnits(1500, "JPY") === 1500, String(toMinorUnits(1500, "JPY")));
check("KWD 3dp", toMinorUnits(1.234, "KWD") === 1234);
check("JPY→USD: 150000 yen @0.0064 = $960", toUsdCents(150000, "JPY", 0.0064) === 96000, String(toUsdCents(150000, "JPY", 0.0064)));
check("EUR→USD: 10000 cents @1.085 = $108.50", toUsdCents(10000, "EUR", 1.085) === 10850, String(toUsdCents(10000, "EUR", 1.085)));
check("USD passthrough ignores rate", toUsdCents(5000, "USD", 999) === 5000);
check("formatMoney JPY has no decimals", formatMoney(1500, "JPY").includes("1,500") && !formatMoney(1500,"JPY").includes(".00"), formatMoney(1500,"JPY"));
check("formatMoney unknown code degrades", formatMoney(1234, "ZZZ").includes("ZZZ"), formatMoney(1234,"ZZZ"));

console.log("\n— a stored row's identity is Wise's timestamp, not the booked day (S36) —");
{
  const payload = JSON.stringify({ referenceNumber: "REF-9", date: "2026-10-12T15:22:11.000Z" });
  const stored = { date: new Date("2026-10-12T00:00:00.000Z"), rawPayload: payload };
  const instant = storedWiseInstant(stored);
  check("read from the rawPayload JSON string", instant === Date.parse("2026-10-12T15:22:11.000Z"), String(instant));
  const known = new Map([["wise_1_REF-9", instant]]);
  check("…so the same row pulled again is a skip, not a second booking", resolveWiseExternalId("wise_1_REF-9", Date.parse("2026-10-12T15:22:11.000Z"), known) === null);
  check("a row stored before S36 (its date is the instant) still matches", storedWiseInstant({ date: new Date("2026-03-01T09:00:00Z"), rawPayload: null }) === Date.parse("2026-03-01T09:00:00Z"));
  check("unreadable JSON falls back to the date", storedWiseInstant({ date: new Date("2026-03-01T09:00:00Z"), rawPayload: "{nope" }) === Date.parse("2026-03-01T09:00:00Z"));
}

console.log("\n— which profile (S41) —");
{
  const pick = (ps: Array<{ id: number; type?: string; fullName?: string }>) => {
    try { return pickWiseProfile(ps); } catch (e) { return e instanceof Error ? e.message : String(e); }
  };
  check("the one business profile is chosen", pick([{ id: 1, type: "PERSONAL" }, { id: 2, type: "BUSINESS" }]) === 2);
  check("two business profiles: refused, naming both", /2 business profiles.*Acme.*Old Co/.test(String(pick([{ id: 2, type: "BUSINESS", fullName: "Acme Inc" }, { id: 3, type: "BUSINESS", fullName: "Old Co" }]))));
  check("a lone personal profile is never assumed", /no business profile/.test(String(pick([{ id: 1, type: "PERSONAL", fullName: "Jo" }]))));
  let thrown: unknown;
  try { pickWiseProfile([]); } catch (e) { thrown = e; }
  check("its refusals are refusals: the only errors whose words reach the connect dialog", thrown instanceof Refused);
}

console.log("\n— a currency the books hold that Wise shows no balance for —");
check("the held currencies no balance answered for, whatever their case", closedBalances(["USD", "eur", "GBP", "EUR"], ["usd", "GBP"]).join() === "EUR");
check("none when every held currency still has its balance, or none is held", closedBalances(["USD"], ["USD", "JPY"]).length === 0 && closedBalances([], ["USD"]).length === 0);

console.log("\n— statement windows (469-day cap) —");
const w1 = statementWindows(new Date("2026-01-01"), new Date("2026-06-01"));
check("365-day pull is a single window", w1.length === 1, `${w1.length}`);
const w2 = statementWindows(new Date("2023-01-01"), new Date("2026-01-01"));
check("3-year pull splits", w2.length === 3, `${w2.length}`);
check("no window exceeds 469 days", w2.every(w => (w.to.getTime()-w.from.getTime())/86400000 <= 469));
check("windows are contiguous", w2.every((w,i) => i===0 || w.from.getTime() - w2[i-1].to.getTime() === 1));
check("windows cover the full span", w2[0].from.getTime() === new Date("2023-01-01").getTime() && w2[w2.length-1].to.getTime() === new Date("2026-01-01").getTime());

console.log("\n— booking: USD outflow —");
{
  const t = txn({ amount: { value: -42.5, currency: "USD" }, details: { type: "CARD", description: "GitHub" } });
  const r = wiseLinesFor(t, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 4250, nativeUnits: 4250, rate: 1 });
  check("books", r.ok === true);
  if (r.ok) {
    check("balances", balanced(r.lines));
    check("credits the Wise USD account", r.lines.some(l => l.accountId === "acc_usd" && l.creditCents === 4250));
    check("no native metadata on a USD line", r.lines.every(l => !l.nativeCurrency));
    check("categorized to SaaS via description", r.lines.some(l => l.accountId === "acc_saas" && l.debitCents === 4250));
  }
}

console.log("\n— booking: EUR outflow carries native + rate —");
{
  const t = txn({ referenceNumber: "CARD-9", amount: { value: -100, currency: "EUR" }, details: { type: "CARD", description: "Figma" } });
  const r = wiseLinesFor(t, ctx, { wiseAccountId: "acc_eur", currency: "EUR", usdCents: 10850, nativeUnits: 10000, rate: 1.085 });
  check("books", r.ok === true);
  if (r.ok) {
    check("balances in USD", balanced(r.lines));
    const eur = r.lines.find(l => l.accountId === "acc_eur")!;
    check("USD reporting amount on the EUR line", eur.creditCents === 10850);
    check("native EUR amount alongside", eur.nativeCreditCents === 10000 && eur.nativeCurrency === "EUR");
    check("rate recorded", eur.fxRateToUsd === 1.085);
    const contra = r.lines.find(l => l.accountId !== "acc_eur")!;
    check("contra P&L line is USD-only (no native)", !contra.nativeCurrency);
  }
}

console.log("\n— booking: inflows —");
{
  const cash = txn({ type: "CREDIT", amount: { value: 12.5, currency: "USD" }, details: { type: "CARD_CASHBACK", description: "Cashback" } });
  const r = wiseLinesFor(cash, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 1250, nativeUnits: 1250, rate: 1 });
  check("cashback → 4100, not revenue", r.ok && r.lines.some(l => l.accountId === "acc_cashback" && l.creditCents === 1250));
  const dep = txn({ type: "CREDIT", amount: { value: 5000, currency: "USD" }, details: { type: "DEPOSIT", senderName: "ACME" } });
  const r2 = wiseLinesFor(dep, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 500000, nativeUnits: 500000, rate: 1 });
  check("deposit debits the bank account", r2.ok && r2.lines.some(l => l.accountId === "acc_usd" && l.debitCents === 500000));
  check("an unknown deposit is Uncategorized Income, not revenue", r2.ok && r2.lines.some(l => l.accountId === "acc_uncat_income"));
  const refund = txn({ type: "CREDIT", amount: { value: 42.5, currency: "USD" }, details: { type: "CARD", description: "Notion Labs" } });
  const r3 = wiseLinesFor(refund, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 4250, nativeUnits: 4250, rate: 1 });
  check("a card refund reverses the purchase's category, not income (S40)", r3.ok && r3.lines.some(l => l.accountId === "acc_saas" && l.creditCents === 4250) && balanced(r3.lines));
}

console.log("\n— booking: paying the Brex card from Wise (S35) —");
{
  const pay = txn({ amount: { value: -3500, currency: "USD" }, details: { type: "TRANSFER", description: "Brex card payment", recipient: { name: "Brex Inc" } } as WiseStatementTxn["details"] });
  const r = wiseLinesFor(pay, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 350000, nativeUnits: 350000, rate: 1 });
  check("a payment naming the Brex card pays it down: DR 2000", r.ok && r.lines.some(l => l.accountId === "acc_brex_card" && l.debitCents === 350000));
  const toChecking = txn({ amount: { value: -3500, currency: "USD" }, details: { type: "TRANSFER", description: "To Brex Inc" } as WiseStatementTxn["details"] });
  const r2 = wiseLinesFor(toChecking, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 350000, nativeUnits: 350000, rate: 1 });
  check("…'Brex' alone is not (a transfer to Brex Checking)", r2.ok && !r2.lines.some(l => l.accountId === "acc_brex_card"));
}

console.log("\n— booking: cross-balance conversion nets through clearing —");
{
  const out = txn({ referenceNumber: "CONV-1", type: "DEBIT", amount: { value: -100, currency: "EUR" }, details: { type: "OUTGOING_CROSS_BALANCE", description: "To USD" } });
  const inc = txn({ referenceNumber: "CONV-2", type: "CREDIT", amount: { value: 108.5, currency: "USD" }, details: { type: "INCOMING_CROSS_BALANCE", description: "From EUR" } });
  const ro = wiseLinesFor(out, ctx, { wiseAccountId: "acc_eur", currency: "EUR", usdCents: 10850, nativeUnits: 10000, rate: 1.085 });
  const ri = wiseLinesFor(inc, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 10850, nativeUnits: 10850, rate: 1 });
  check("both legs book", ro.ok && ri.ok);
  if (ro.ok && ri.ok) {
    check("both balance", balanced(ro.lines) && balanced(ri.lines));
    const clr = [...ro.lines, ...ri.lines].filter(l => l.accountId === "acc_clearing");
    const net = clr.reduce((s,l) => s + (l.debitCents ?? 0) - (l.creditCents ?? 0), 0);
    check("clearing nets to zero when both legs present", net === 0, `net=${net}`);
    check("neither leg touches income or expense", ![...ro.lines, ...ri.lines].some(l => l.accountId === "acc_other_income" || l.accountId === "acc_saas" || l.accountId === "acc_uncat"));
  }
  // Rate drift between legs is the realized FX gain/loss, and must land in clearing.
  const ri2 = wiseLinesFor(inc, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 10900, nativeUnits: 10900, rate: 1 });
  if (ro.ok && ri2.ok) {
    const net = [...ro.lines, ...ri2.lines].filter(l => l.accountId === "acc_clearing")
      .reduce((s,l) => s + (l.debitCents ?? 0) - (l.creditCents ?? 0), 0);
    check("FX difference surfaces as a clearing residual", net === -50, `net=${net}`);
  }
}

console.log("\n— totalFees is informational, not a second fee (verified live 2026-09-03) —");
{
  // The real statement pairs TRANSFER-1000000001 (-1200.00, totalFees 6.10)
  // with FEE-TRANSFER-1000000001 (-6.10). Summing amount.value over both
  // reproduces the running balance exactly, so totalFees must not be booked.
  const parent = txn({
    referenceNumber: "TRANSFER-1000000001",
    amount: { value: -1200, currency: "USD" },
    totalFees: { value: 6.1, currency: "USD" },
    details: { type: "TRANSFER", description: "Sent money to Lantern Events Limited (fee: 6.10 USD)" },
  });
  const r = wiseLinesFor(parent, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 120000, nativeUnits: 120000, rate: 1 });
  check("a parent line carrying totalFees still books", r.ok);
  if (r.ok) {
    const total = r.lines.reduce((s, l) => s + (l.debitCents ?? 0), 0);
    check("books amount.value only, never amount+totalFees", total === 120000, `debits=${total}`);
    check(
      "a vendor payment whose memo says \"(fee: …)\" is NOT a bank fee",
      !r.lines.some((l) => l.accountId === "acc_fees"),
      JSON.stringify(r.lines.map((l) => l.accountId))
    );
  }
}

console.log("\n— fee lines are keyed FEE-<parent>, and carry the PARENT's details.type —");
{
  check("isFeeLine spots the reference prefix", isFeeLine(txn({ referenceNumber: "FEE-TRANSFER-1000000001" })));
  check("an ordinary transfer is not a fee line", !isFeeLine(txn({ referenceNumber: "TRANSFER-1000000001" })));
  // The live fee line is typed TRANSFER, not any member of FEE_TYPES — so
  // details.type alone would misfile it.
  const fee = txn({
    referenceNumber: "FEE-TRANSFER-1000000001",
    amount: { value: -6.1, currency: "USD" },
    details: { type: "TRANSFER", description: "Wise Charges for: TRANSFER-1000000001" },
  });
  const r = wiseLinesFor(fee, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 610, nativeUnits: 610, rate: 1 });
  check("a FEE- line books to Bank & Card Fees", r.ok && r.lines.some((l) => l.accountId === "acc_fees"));
  check("MONEY_ADDED-typed fee line also books to fees", (() => {
    const f2 = txn({
      referenceNumber: "FEE-TRANSFER-1000000002",
      amount: { value: -3.31, currency: "USD" },
      details: { type: "MONEY_ADDED", description: "Wise Charges for: TRANSFER-1000000002" },
    });
    const rr = wiseLinesFor(f2, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 331, nativeUnits: 331, rate: 1 });
    return rr.ok && rr.lines.some((l) => l.accountId === "acc_fees");
  })());
  // A conversion's fee is typed CONVERSION like its parent: before S10 it took
  // the cross-balance branch and sat in 1090 clearing, counted as cash.
  const convFee = wiseLinesFor(
    txn({
      referenceNumber: "FEE-BALANCE-4011223344",
      amount: { value: -2.15, currency: "USD" },
      details: { type: "CONVERSION", description: "Wise Charges for: BALANCE-4011223344" },
    }),
    ctx,
    { wiseAccountId: "acc_usd", currency: "USD", usdCents: 215, nativeUnits: 215, rate: 1 }
  );
  check("a CONVERSION-typed fee line books to fees, not clearing (S10)", convFee.ok && convFee.lines.some((l) => l.accountId === "acc_fees" && (l.debitCents ?? 0) === 215) && !convFee.lines.some((l) => l.accountId === ctx.clearing));
  const refunded = wiseLinesFor(
    txn({
      type: "CREDIT",
      referenceNumber: "FEE-TRANSFER-2330000001",
      amount: { value: 3.31, currency: "USD" },
      details: { type: "TRANSFER", description: "Wise Charges for: TRANSFER-2330000001" },
    }),
    ctx,
    { wiseAccountId: "acc_usd", currency: "USD", usdCents: 331, nativeUnits: 331, rate: 1 }
  );
  check("a credited fee line is the fee refunded", refunded.ok && refunded.lines.some((l) => l.accountId === "acc_fees" && (l.creditCents ?? 0) === 331));
}

console.log("\n— the \"(fee: …)\" suffix is stripped before categorizing —");
{
  check("strips the parenthetical", categorizableDescription("Sent money to Lantern Events Limited (fee: 6.10 USD)") === "Sent money to Lantern Events Limited");
  check("leaves an ordinary description alone", categorizableDescription("Wise bank details acquisition") === "Wise bank details acquisition");
  check("never returns empty", categorizableDescription("(fee: 1.00 USD)").length > 0);
}

console.log("\n— a reused referenceNumber is a second movement, reported once (S44) —");
{
  const known = new Map<string, number>();
  const first = resolveWiseExternalId("wise_1_A", Date.parse("2026-05-01T10:00:00Z"), known);
  const refund = resolveWiseExternalId("wise_1_A", Date.parse("2026-05-09T10:00:00Z"), known);
  check("the refund reusing its original's reference is booked as a repeat", first?.repeat === false && refund?.repeat === true);
  check("…and re-reading the window books and reports nothing again", resolveWiseExternalId("wise_1_A", Date.parse("2026-05-09T10:00:00Z"), known) === null);
}

console.log("\n— sign handling (Wise is signed; Meow is not) —");
{
  const t = txn({ type: "CREDIT", amount: { value: 50, currency: "USD" }, details: { type: "DEPOSIT" } });
  const r = wiseLinesFor(t, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 5000, nativeUnits: 5000, rate: 1 });
  check("CREDIT is an inflow (debits the asset)", r.ok && r.lines.some(l => l.accountId === "acc_usd" && (l.debitCents ?? 0) > 0));
  const t2 = txn({ type: "DEBIT", amount: { value: -50, currency: "USD" }, details: { type: "CARD" } });
  const r2 = wiseLinesFor(t2, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 5000, nativeUnits: 5000, rate: 1 });
  check("DEBIT is an outflow (credits the asset)", r2.ok && r2.lines.some(l => l.accountId === "acc_usd" && (l.creditCents ?? 0) > 0));
  check("zero amount is skipped, not booked", !wiseLinesFor(txn({}), ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 0, nativeUnits: 0, rate: 1 }).ok);
  // 1 yen at 0.0064 is 0.64 of a cent: nothing in USD, but the JPY account moves.
  const tiny = wiseLinesFor(txn({ amount: { value: -1, currency: "JPY" } }), ctx, { wiseAccountId: "acc_jpy", currency: "JPY", usdCents: 0, nativeUnits: 1, rate: 0.0064 });
  check(
    "money worth less than a cent in USD is said, not dropped: the currency's account differs from Wise's by it",
    !tiny.ok && "error" in tiny && /1 JPY is less than a cent/.test(tiny.error),
    JSON.stringify(tiny)
  );
}

console.log("\n— a statement's rows account for its balance's move —");
{
  const rows = [txn({ amount: { value: -10.25, currency: "USD" } }), txn({ referenceNumber: "REF-2", type: "CREDIT", amount: { value: 3.1, currency: "USD" } })];
  const statement = (end: number, more: Partial<Parameters<typeof statementGap>[0]> = {}) => ({
    transactions: rows,
    rejected: [] as string[],
    startOfStatementBalance: { value: 100, currency: "USD" },
    endOfStatementBalance: { value: end, currency: "USD" },
    ...more,
  });
  check("opening plus every row is the closing balance: nothing said", statementGap(statement(92.85), "USD") === null);
  const gap = statementGap(statement(82.85), "USD");
  check("a row missing from the window is said, with both figures", !!gap && /moved by -17\.15/.test(gap) && /add up to -7\.15/.test(gap), String(gap));
  check("nothing to check against without both ends", statementGap(statement(0, { startOfStatementBalance: undefined }), "USD") === null);
  check("…nor when a row didn't parse (that one is said already)", statementGap(statement(0, { rejected: ["row X: unreadable date"] }), "USD") === null);
}

console.log("\n— a card row passes the categoriser no amount —");
{
  // A company that owes its founder; a merchant that shares her name.
  const owing: WiseCtx = {
    ...ctx,
    categorizer: makeCategorizer(
      new Map([["4990", "acc_uncat_income"], ["6900", "acc_uncat"], ["2600", "acc_due"], ["5210", "acc_comp"]]),
      { rules: new Map(), people: ["Priya Raman"], owedToFoundersCents: 100_000 }
    ),
  };
  const opts = { wiseAccountId: "acc_usd", currency: "USD", usdCents: 2000, nativeUnits: 2000, rate: 1 };
  const repays = (r: ReturnType<typeof wiseLinesFor>) => r.ok && r.lines.some((l) => l.accountId === "acc_due");
  check(
    "a card charge or refund at a merchant with a founder's name doesn't touch what the company owes her",
    !repays(wiseLinesFor(txn({ amount: { value: -20, currency: "USD" }, details: { type: "CARD", description: "Priya Raman" } }), owing, opts)) &&
      !repays(wiseLinesFor(txn({ type: "CREDIT", amount: { value: 20, currency: "USD" }, details: { type: "CARD", description: "Priya Raman" } }), owing, opts))
  );
  check("…while a transfer to her repays it", repays(wiseLinesFor(txn({ amount: { value: -20, currency: "USD" }, details: { type: "TRANSFER", description: "Priya Raman" } }), owing, opts)));
}

console.log("\n— direction: `type` is authoritative, sign is only a fallback —");
{
  // The dangerous case: if Wise ever reports absolute amounts (as Meow does),
  // a `type === "CREDIT" || value > 0` test books every outflow as income.
  check("explicit DEBIT wins over a positive amount", isInflow(txn({ type: "DEBIT", amount: { value: 42.5, currency: "USD" } })) === false);
  check("explicit CREDIT wins over a negative amount", isInflow(txn({ type: "CREDIT", amount: { value: -42.5, currency: "USD" } })) === true);
  check("falls back to sign when type is absent", isInflow(txn({ type: undefined as unknown as WiseStatementTxn["type"], amount: { value: 5, currency: "USD" } })) === true);
  check("a DEBIT/positive disagreement is flagged", directionConflict(txn({ type: "DEBIT", amount: { value: 42.5, currency: "USD" } })));
  check("a CREDIT/negative disagreement is flagged", directionConflict(txn({ type: "CREDIT", amount: { value: -42.5, currency: "USD" } })));
  check("the documented convention is not flagged", !directionConflict(txn({ type: "DEBIT", amount: { value: -42.5, currency: "USD" } })));
  check("zero carries no sign, so never conflicts", !directionConflict(txn({ type: "DEBIT", amount: { value: 0, currency: "USD" } })));
  const r = wiseLinesFor(txn({ type: "DEBIT", amount: { value: 42.5, currency: "USD" }, details: { type: "CARD" } }), ctx,
    { wiseAccountId: "acc_usd", currency: "USD", usdCents: 4250, nativeUnits: 4250, rate: 1 });
  check("a conflicting line is refused, not booked on a guess", !r.ok && "error" in r);
}

console.log("\n— unvalidated JSON shapes —");
{
  // Live values arrive as JSON numbers (verified 2026-09-03), so the num()
  // coercions are belt-and-braces rather than load-bearing — but the shape is
  // still unvalidated, so a stringified amount must not flip a direction.
  const t = txn({ amount: { value: -20, currency: "USD" }, totalFees: { value: "0.35" as unknown as number, currency: "USD" }, details: { type: "CARD" } });
  check("a stringified totalFees is ignored like any other", wiseLinesFor(t, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 2000, nativeUnits: 2000, rate: 1 }).ok);
  check("a string amount still reads as an inflow", isInflow(txn({ type: undefined as unknown as WiseStatementTxn["type"], amount: { value: "5.00" as unknown as number, currency: "USD" } })) === true);
}

console.log("\n— interest is declared by the feed, so it books to Other Income —");
{
  const t = txn({ type: "CREDIT", amount: { value: 3.21, currency: "USD" }, details: { type: "BALANCE_INTEREST" } });
  const r = wiseLinesFor(t, ctx, { wiseAccountId: "acc_usd", currency: "USD", usdCents: 321, nativeUnits: 321, rate: 1 });
  check("interest lands in Other Income", r.ok && r.lines.some(l => l.accountId === "acc_other_income" && l.creditCents === 321));
}

console.log("\n— description fallback chain —");
check("prefers details.description", descriptionOf(txn({ details: { description: "D", merchant: { name: "M" } } })) === "D");
check("falls back to merchant", descriptionOf(txn({ details: { merchant: { name: "M" } } })) === "M");
check("falls back to sender for deposits", descriptionOf(txn({ details: { senderName: "S" } })) === "S");
check("never returns empty", descriptionOf(txn({ details: {} })).length > 0);

console.log("\n— a repeated referenceNumber across incremental pulls —");
{
  const d1 = Date.parse("2026-05-04T10:00:00Z");
  const d2 = Date.parse("2026-06-12T09:30:00Z");
  const known = new Map<string, number>();
  const first = resolveWiseExternalId("wise_1_R", d1, known);
  check("the first movement books under the plain id", first?.externalId === "wise_1_R" && first.repeat === false);
  check("the same row on a later pull is a skip", resolveWiseExternalId("wise_1_R", d1, known) === null);
  const refund = resolveWiseExternalId("wise_1_R", d2, known);
  check("a later movement with the same reference books under a date-suffixed id", refund?.externalId === `wise_1_R#${new Date(d2).toISOString()}` && refund.repeat === true);
  check("…and that one is a skip on the next pull too", resolveWiseExternalId("wise_1_R", d2, known) === null);
  const stored = new Map([["wise_1_R", d1]]);
  check("with only the original in the window's store, the refund still gets its own id (not skipped)", resolveWiseExternalId("wise_1_R", d2, stored)?.repeat === true);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
