// Loans: the arithmetic of a payment (lib/loanMath.ts), and splitting the ones
// the bank reports into principal and interest (lib/loans.ts).
//
//   pnpm run verify:loans
//
// The arithmetic is pure and runs in CI's `check`. The rest needs a local
// database (CI's db-check has one). Workspaces are deleted afterwards.
import {
  addMonths,
  amortizationSchedule,
  dueBy,
  dueOn,
  formatRate,
  monthlyPaymentCents,
  openingState,
  parseRate,
  payDown,
  remainingSchedule,
  termsProblem,
  type LoanTerms,
  type PaymentFact,
} from "@/lib/loanMath";
import { toInputDate } from "@/lib/period";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `\n       ${detail}`}`);
}

const on = (s: string) => new Date(`${s}T00:00:00Z`);
const day = (d: Date) => toInputDate(d);
const terms = (over: Partial<LoanTerms> = {}): LoanTerms => ({
  amountCents: 1_000_000,
  rateMilli: 6_000,
  termMonths: 12,
  startedOn: on("2026-01-15"),
  firstPaymentOn: on("2026-02-15"),
  paymentCents: null,
  interestMethod: "MONTHLY",
  openingBalanceCents: null,
  openingOn: null,
  ...over,
});
let n = 0;
const paid = (date: string, cents: number, booked: PaymentFact["booked"] = null): PaymentFact => ({ id: `p${++n}`, date: on(date), amountCents: cents, booked });

function pure() {
  console.log("\n— the schedule —");
  const mortgage = terms({ amountCents: 20_000_000, termMonths: 360 });
  const m = amortizationSchedule(mortgage);
  check("$200,000 at 6% over 30 years is $1,199.10 a month", monthlyPaymentCents(mortgage) === 119_910);
  check("its first payment is $1,000.00 interest and $199.10 principal, its second $999.00 interest", m[0].interestCents === 100_000 && m[0].principalCents === 19_910 && m[1].interestCents === 99_900, JSON.stringify(m.slice(0, 2)));
  check("360 payments, and the last takes what is left to the cent", m.length === 360 && m[359].balanceCents === 0 && m.reduce((s, r) => s + r.principalCents, 0) === 20_000_000 && Math.abs(m[359].paymentCents - 119_910) < 1_000, `${m.length} ${m.at(-1)?.paymentCents}`);
  const free = terms({ amountCents: 100_000, rateMilli: 0, termMonths: 3 });
  const f = amortizationSchedule(free);
  check("at 0% every payment is principal, and the last is the odd cents", f.map((r) => r.paymentCents).join() === "33334,33334,33332" && f.every((r) => r.interestCents === 0), f.map((r) => r.paymentCents).join());
  check("a loan due on the 31st is due on February 28 and goes back to the 31st", day(addMonths(on("2026-01-31"), 1)) === "2026-02-28" && day(dueOn({ firstPaymentOn: on("2026-01-31") }, 3)) === "2026-03-31");
  check("what has fallen due by a day", dueBy(terms(), on("2026-02-14")) === 0 && dueBy(terms(), on("2026-02-15")) === 1 && dueBy(terms(), on("2026-04-20")) === 3 && dueBy({ firstPaymentOn: on("2026-01-31") }, on("2026-02-28")) === 2);
  const balloon = amortizationSchedule(terms({ paymentCents: 20_000 }));
  check("a payment too small for the term leaves the rest for its last month", balloon.length === 12 && balloon[11].paymentCents > 800_000 && balloon[11].balanceCents === 0);
  const under = terms({ openingBalanceCents: 500_000, openingOn: on("2026-07-31") });
  const u = amortizationSchedule(under);
  check("a loan already under way goes on from what was owed, at the same payment", day(u[0].due) === "2026-08-15" && u[0].n === 7 && u[0].paymentCents === monthlyPaymentCents(terms()) && u[0].interestCents === 2_500, JSON.stringify(u[0]));
  const daily = amortizationSchedule(terms({ interestMethod: "DAILY" }));
  check("daily interest counts the days: 31 to the first payment, 28 to the second", daily[0].interestCents === Math.round((1_000_000 * 0.06 * 31) / 365) && daily[1].interestCents === Math.round((daily[0].balanceCents * 0.06 * 28) / 365), `${daily[0].interestCents} ${daily[1].interestCents}`);

  console.log("\n— what each payment was —");
  const t = terms();
  const level = monthlyPaymentCents(t);
  const plan = amortizationSchedule(t);
  const split = (facts: PaymentFact[], tt = t) => payDown(tt, facts);
  const onTime = split(plan.map((r) => paid(day(r.due), r.paymentCents)));
  check("paid on the day, every payment is the schedule's, and nothing is owed at the end", onTime.state.balanceCents === 0 && onTime.rows.every((r, i) => r.interestCents === plan[i].interestCents && r.principalCents === plan[i].principalCents));
  const early = split([paid("2026-02-12", level), paid("2026-03-16", level)]);
  check("a whole payment a few days early is that month's", early.rows[0].interestCents === 5_000 && early.rows[1].interestCents === plan[1].interestCents, `${early.rows.map((r) => r.interestCents)}`);
  const extra = split([paid("2026-02-15", level), paid("2026-02-20", 100_000), paid("2026-03-15", level)]);
  check("a second payment in the month is all principal, and the next month's interest is less", extra.rows[1].interestCents === 0 && extra.rows[1].principalCents === 100_000 && extra.rows[2].interestCents === Math.round((extra.rows[1].balanceCents * 0.06) / 12));
  const extraEarly = split([paid("2026-02-15", level), paid("2026-03-10", 20_000), paid("2026-03-15", level)]);
  check("…one just before a due day too, when it isn't a whole payment", extraEarly.rows[1].interestCents === 0 && extraEarly.rows[2].interestCents > 0);
  const more = split([paid("2026-02-15", level + 50_000)]);
  check("paying more than asked pays the same interest, and the rest off the loan", more.rows[0].interestCents === 5_000 && more.rows[0].principalCents === level + 45_000);
  const late = split([paid("2026-02-15", level), paid("2026-04-17", level)]);
  check("a late one covers both months' interest", late.rows[1].interestCents === 2 * Math.round((late.rows[0].balanceCents * 0.06) / 12));
  const small = split([paid("2026-02-15", 2_000), paid("2026-02-25", level)]);
  check("less than the interest is all interest, and the shortfall comes out of the next", small.rows[0].principalCents === 0 && small.rows[0].interestCents === 2_000 && small.rows[1].interestCents === 3_000);
  const payoff = split([paid("2026-02-15", level), paid("2026-02-25", 1_000_000 - (level - 5_000) + 1_500)]);
  check("a payoff's few days of interest are interest, not more than was owed", payoff.state.balanceCents === 0 && payoff.rows[1].interestCents === 1_500 && payoff.rows[1].problem === null);
  const ahead = split([paid("2026-02-15", level), paid("2026-03-10", 100_000, { principalCents: 100_000, interestCents: 0 }), paid("2026-03-15", level)]);
  check("a large one booked as principal, days before a due day, isn't taken for that month's payment", ahead.rows[2].interestCents === Math.round((ahead.rows[1].balanceCents * 0.06) / 12));
  const over = split([paid("2026-02-15", 1_200_000)]);
  check("far more than was owed is left for a person", over.rows[0].problem === "OVERPAID" && over.rows[0].principalCents === 1_000_000);
  const zero = split([paid("2026-02-15", 40_000), paid("2026-03-15", 60_000)], free);
  check("0%: any payment is principal, and the loan ends when it is paid", zero.state.balanceCents === 0 && zero.rows.every((r) => r.interestCents === 0 && r.problem === null));
  const freeEarly = [null, { principalCents: 33_334, interestCents: 0 }].map((b) => remainingSchedule(free, split([paid("2026-02-10", 33_334, b)], free).state)[0].due);
  check("…and one a few days early is that month's, once it is booked too", freeEarly.map(day).join() === "2026-03-15,2026-03-15", freeEarly.map(day).join());
  const booked = split([paid("2026-02-15", level, { principalCents: level - 4_950, interestCents: 4_950 }), paid("2026-03-15", level)]);
  check("a split already booked is kept, and its few cents' difference isn't charged again", booked.rows[0].interestCents === 4_950 && booked.rows[1].interestCents === Math.round((booked.rows[0].balanceCents * 0.06) / 12));
  const allPrincipal = split([paid("2026-02-15", 10_000, { principalCents: 10_000, interestCents: 0 }), paid("2026-02-16", level)]);
  check("…and one booked as all principal leaves the month's interest for the next", allPrincipal.rows[1].interestCents === 5_000);
  const dl = terms({ interestMethod: "DAILY" });
  const d = split([paid("2026-02-25", level), paid("2026-02-27", 10_000)], dl);
  check("daily interest: ten days late costs ten days more, two days later costs two", d.rows[0].interestCents === Math.round((1_000_000 * 0.06 * 41) / 365) && d.rows[1].interestCents === Math.round((d.rows[0].balanceCents * 0.06 * 2) / 365));
  const left = remainingSchedule(dl, d.state);
  check("…and what is left starts at the next payment due", day(left[0].due) === "2026-03-15" && left.at(-1)?.balanceCents === 0, left[0] && day(left[0].due));
  check("an opening state is the day's balance with nothing unpaid", openingState(under).charged === 6 && openingState(under).balanceCents === 500_000);

  console.log("\n— what is refused, and how it is typed —");
  check("a payment under the interest, a first payment before the loan, more owed than borrowed", /doesn't cover/.test(termsProblem(terms({ paymentCents: 4_000 })) ?? "") && /before the money/.test(termsProblem(terms({ firstPaymentOn: on("2026-01-01") })) ?? "") && /More can't/.test(termsProblem(terms({ openingOn: on("2026-03-01"), openingBalanceCents: 2_000_000 })) ?? "") && termsProblem(t) === null && termsProblem(free) === null);
  check("an interest-only loan is allowed", termsProblem(terms({ paymentCents: 5_000 })) === null && amortizationSchedule(terms({ paymentCents: 5_000 }))[11].paymentCents === 1_005_000);
  check("rates", parseRate("6.875") === 6_875 && parseRate("7 %") === 7_000 && parseRate("0") === 0 && parseRate("six") === null && parseRate("6.8755") === null && parseRate("101") === null && formatRate(6_875) === "6.875%" && formatRate(7_000) === "7%" && formatRate(0) === "0%" && formatRate(10_000) === "10%");
}

const local = () => /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.APP_DATABASE_URL ?? "");
const SLUG = "zz-loans-verify";
const OWNER = "zz-loans-verify@example.invalid";

async function withDatabase() {
  if (!local()) {
    console.log("\n— database: skipped (APP_DATABASE_URL isn't local) —");
    return;
  }
  const { assertLocalDatabase } = await import("./localOnly");
  await assertLocalDatabase("verify:loans");
  const { systemDb, workspaceDb } = await import("@/lib/db");
  const { createWorkspace, setCompanyProfile } = await import("@/lib/workspaces");
  const { saveLoan, removeLoan, splitLoanPayments, setPaymentInterest, loanStandings } = await import("@/lib/loans");
  const { splitTransaction, recategorizeLine, reverseEntry } = await import("@/lib/journalEdits");
  const { reclassifyLine } = await import("@/lib/journalEdits");
  const { importStatement } = await import("@/lib/csvImport");
  const { finishSync } = await import("@/lib/syncWorkspace");
  const { rebuildJournalEntries } = await import("@/lib/rebuild");
  const { removeAccount } = await import("@/lib/accountEdits");
  const { closeChecks } = await import("@/lib/close");
  const { closeBooks, setBooksLock } = await import("@/lib/lock");
  const { createManualEntry, addTransaction } = await import("@/lib/manual");
  const { mergeManualIntoFeed } = await import("@/lib/duplicates");
  const { trialBalance } = await import("@/lib/reports");

  const cleanup = async () => {
    for (const w of await systemDb.workspace.findMany({ where: { slug: { startsWith: SLUG } } })) {
      await workspaceDb(w.id).journalLine.deleteMany({});
      await systemDb.workspace.delete({ where: { id: w.id } });
    }
    await systemDb.user.deleteMany({ where: { email: OWNER } });
  };
  await cleanup();
  try {
    const ws = await createWorkspace({ slug: SLUG, name: "Verify Loans", ownerEmail: OWNER, profile: { entityType: "S_CORP", industry: "TRADES" } });
    const db = workspaceDb(ws.id);
    const bank = await db.account.create({ data: { code: "1100", name: "First Example Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const byCode = (code: string) => db.account.findFirstOrThrow({ where: { code } });
    const [fees, interestAcct, loans2500] = await Promise.all([byCode("5900"), byCode("6140"), byCode("2500")]);
    const t = terms();
    const level = monthlyPaymentCents(t);
    const money = (cents: number) => (cents / 100).toFixed(2);
    const statement = async (...rows: Array<[string, string, number]>) => {
      const r = await importStatement(db, { accountId: bank.id, text: `Date,Description,Amount\n${rows.map(([d, w, c]) => `${d},${w},${money(c)}`).join("\n")}\n` });
      if (!r.ok) throw new Error(r.error);
      return r;
    };
    const txn = (date: string, cents: number) => db.transaction.findFirstOrThrow({ where: { date: on(date), amountCents: cents } });
    /** What a payment was filed to, as "code:cents", without its bank side. */
    const partsOf = async (transactionId: string) => {
      const row = await db.transaction.findUniqueOrThrow({ where: { id: transactionId }, select: { journalEntry: { select: { lines: { select: { debitCents: true, creditCents: true, account: { select: { code: true } } } } } } } });
      return row.journalEntry!.lines.filter((l) => l.account.code !== "1100").map((l) => `${l.account.code}:${l.debitCents - l.creditCents}`).sort().join(" ");
    };
    const lineOf = async (transactionId: string) => (await db.journalLine.findFirstOrThrow({ where: { journalEntry: { transaction: { is: { id: transactionId } } }, accountId: { not: bank.id } } })).id;
    const file = async (transactionId: string, accountId: string) => recategorizeLine(db, await lineOf(transactionId), accountId);
    const input = { ...t, name: "Van loan", autoSplit: true, liabilityAccountId: null, interestAccountId: null };

    console.log("\n— database: the register —");
    const saved = await saveLoan(db, input);
    if (!saved.ok) throw new Error(saved.error);
    const loan = await db.loan.findUniqueOrThrow({ where: { id: saved.id } });
    const owed = await db.account.findUniqueOrThrow({ where: { id: loan.liabilityAccountId } });
    check("a loan gets an account of its own, and the chart's interest account", owed.code === "2501" && owed.name === "Van loan" && owed.type === "LIABILITY" && loan.interestAccountId === interestAcct.id, `${owed.code} ${owed.name}`);
    check("its cents come back as numbers", loan.amountCents === 1_000_000 && loan.paymentCents === null);
    const second = await saveLoan(db, { ...input, name: "Other", liabilityAccountId: owed.id });
    check("two loans can't share an account", !second.ok && /already carries/.test(second.error));
    check("nor one be owed on an expense, a card, or an account the code books to", !(await saveLoan(db, { ...input, liabilityAccountId: fees.id })).ok && !(await saveLoan(db, { ...input, liabilityAccountId: (await byCode("2600")).id })).ok);
    const kept = await removeAccount(db, owed.id);
    check("its account can't be deleted from under it, though nothing is booked there", !kept.ok && /Van loan/.test(kept.error));
    check("half an opening balance is refused", !(await saveLoan(db, { ...input, openingOn: on("2026-03-01") })).ok);

    console.log("\n— database: splitting what the bank reports —");
    await statement(["2026-01-15", "EXAMPLE LENDING LOAN PROCEEDS", 1_000_000], ["2026-02-15", "EXAMPLE LENDING PMT 1", -level]);
    const first = await txn("2026-02-15", -level);
    check("an unfiled payment is nobody's yet", (await splitLoanPayments(db)).split === 0 && (await partsOf(first.id)) === `6900:${level}`);
    const proceeds = await txn("2026-01-15", 1_000_000);
    await file(proceeds.id, owed.id);
    await file(first.id, owed.id);
    const before = (await loanStandings(db, on("2026-02-28"), loan.id))[0];
    check("filed to the loan, the page shows the split before it is booked", before.payments.length === 1 && before.payments[0].status === "OPEN" && before.payments[0].interestCents === 5_000);
    const toClose = async (through: string) => (await closeChecks(db, on("2026-01-01"), on(through))).some((c) => c.id === "loans");
    check("the close checklist asks for it to be split, for a close that takes it in", (await toClose("2026-02-28")) && !(await toClose("2026-01-31")));
    const pass1 = await finishSync(db);
    check("…and not once it is", !(await toClose("2026-02-28")));
    check("the pass after a sync splits it: $50.00 interest, the rest off the loan", pass1.loanPaymentsSplit === 1 && (await partsOf(first.id)) === `2501:${level - 5_000} 6140:5000`, await partsOf(first.id));
    check("…once", (await finishSync(db)).loanPaymentsSplit === 0);
    // The rule taught above files the next payment to the loan as it arrives.
    await statement(["2026-03-15", "EXAMPLE LENDING PMT 2", -level], ["2026-03-20", "EXAMPLE LENDING PMT EXTRA", -100_000]);
    const [march, extra] = [await txn("2026-03-15", -level), await txn("2026-03-20", -100_000)];
    await file(extra.id, owed.id);
    await finishSync(db);
    const marchInterest = Math.round(((1_000_000 - (level - 5_000)) * 0.06) / 12);
    check("a statement import splits too, by the rule that filed it; the extra payment is all principal", (await partsOf(march.id)) === `2501:${level - marchInterest} 6140:${marchInterest}` && (await partsOf(extra.id)) === "2501:100000", `${await partsOf(march.id)} | ${await partsOf(extra.id)}`);
    const standing = (await loanStandings(db, on("2026-03-31"), loan.id))[0];
    check("the books and the loan agree on what is owed", standing.ledgerCents === standing.state.balanceCents && standing.ledgerCents === 1_000_000 - (level - 5_000) - (level - marchInterest) - 100_000, `${standing.ledgerCents} ${standing.state.balanceCents}`);
    check("what is left is paid off sooner for the extra", standing.remaining[0].n === 3 && standing.remaining.at(-1)!.balanceCents === 0 && standing.remaining.length < 10 + 1 && standing.interestPaidCents === 5_000 + marchInterest);

    console.log("\n— database: a person's word —");
    const byHand = await setPaymentInterest(db, loan.id, march.id, 4_000);
    check("the lender's own figure replaces ours", byHand.ok && (await partsOf(march.id)) === `2501:${level - 4_000} 6140:4000`);
    const none = await setPaymentInterest(db, loan.id, march.id, 0);
    check("…or none at all, and no sync splits it again", none.ok && (await partsOf(march.id)) === `2501:${level}` && (await finishSync(db)) && (await partsOf(march.id)) === `2501:${level}`);
    const back = await setPaymentInterest(db, loan.id, march.id, marchInterest);
    check("more interest than was paid is refused", back.ok && !(await setPaymentInterest(db, loan.id, march.id, level + 1)).ok && !(await setPaymentInterest(db, loan.id, march.id, -1)).ok);
    await statement(["2026-04-15", "EXAMPLE LENDING PMT 3", -(level + 2_500)]);
    const april = await txn("2026-04-15", -(level + 2_500));
    const aprilSplit = await splitTransaction(db, april.id, [
      { accountId: owed.id, amountCents: level - 3_000 },
      { accountId: interestAcct.id, amountCents: 3_000 },
      { accountId: fees.id, amountCents: 2_500 },
    ]);
    const aprilParts = await partsOf(april.id);
    await finishSync(db);
    const refusesParts = await setPaymentInterest(db, loan.id, april.id, 1_000);
    check("a split made on Transactions, with a fee in it, is left as it is", aprilSplit.ok && (await partsOf(april.id)) === aprilParts && !refusesParts.ok && /Transactions/.test(refusesParts.error), aprilParts);
    const row = (await loanStandings(db, on("2026-04-30"), loan.id))[0].payments.find((p) => p.transactionId === april.id);
    check("…and counts as it is booked", row?.status === "SPLIT" && row.hasOtherParts && row.interestCents === 3_000 && row.principalCents === level - 3_000);

    console.log("\n— database: a rebuild, a return, a reversal —");
    await rebuildJournalEntries(db);
    check("a rebuild puts the payment back whole", (await partsOf(march.id)) === `2501:${level}`);
    await finishSync(db);
    check("…and the next pass puts back what was decided, not a new sum", (await partsOf(march.id)) === `2501:${level - marchInterest} 6140:${marchInterest}` && (await partsOf(extra.id)) === "2501:100000", await partsOf(march.id));
    const stillPerson = await db.loanPayment.findFirstOrThrow({ where: { transactionId: march.id } });
    check("…still as a person's decision", stillPerson.decidedBy === "PERSON" && stillPerson.entryId === (await db.transaction.findUniqueOrThrow({ where: { id: march.id } })).journalEntryId);
    // The rebuild also undid April's split, which nothing remembers: it is open again, as docs say.
    await setPaymentInterest(db, loan.id, april.id, 3_000);
    await db.loan.update({ where: { id: loan.id }, data: { autoSplit: false } });
    await statement(["2026-05-15", "EXAMPLE LENDING PMT 4", -level], ["2026-05-18", "EXAMPLE LENDING PMT 4 RETURNED", level]);
    const bounced = await txn("2026-05-18", level);
    await file(bounced.id, owed.id);
    check("a loan that doesn't ask for it isn't split by a sync", (await finishSync(db)).loanPaymentsSplit === 0);
    const afterReturn = (await loanStandings(db, on("2026-05-31"), loan.id))[0];
    check("a payment the bank sent back cancels, and neither half is split", !afterReturn.payments.some((p) => p.date >= on("2026-05-01")) && (await splitLoanPayments(db, { loanId: loan.id })).split === 0);
    const may = await txn("2026-05-15", -level);
    await setPaymentInterest(db, loan.id, may.id, null).then((r) => check("…so there is nothing to set on it", !r.ok));
    await splitTransaction(db, may.id, [{ accountId: owed.id, amountCents: level - 2_000 }, { accountId: interestAcct.id, amountCents: 2_000 }]);
    const flagged = (await loanStandings(db, on("2026-05-31"), loan.id))[0];
    check("one split before it came back is pointed out, and the loan is owed again", flagged.payments.at(-1)?.status === "RETURNED" && flagged.state.balanceCents === afterReturn.state.balanceCents);
    await statement(["2026-06-15", "EXAMPLE LENDING PMT 5", -level]);
    const june = await txn("2026-06-15", -level);
    const juneEntry = (await db.transaction.findUniqueOrThrow({ where: { id: june.id } })).journalEntryId!;
    await reverseEntry(db, juneEntry);
    check("a reversed payment isn't one", (await splitLoanPayments(db, { loanId: loan.id })).split === 0 && (await partsOf(june.id)) === `2501:${level}`);

    console.log("\n— database: the closed period —");
    await statement(["2026-07-15", "EXAMPLE LENDING PMT 6", -level]);
    const july = await txn("2026-07-15", -level);
    const closed = await closeBooks(db, on("2026-07-31"));
    const inClosed = await splitLoanPayments(db, { loanId: loan.id });
    const closedByHand = await setPaymentInterest(db, loan.id, july.id, 1_000);
    const locked = (await loanStandings(db, on("2026-08-31"), loan.id))[0].payments.at(-1);
    check("a payment in it is never split, by a pass or by hand, and the page says why", closed.ok && inClosed.split === 0 && !closedByHand.ok && /closed through/.test(closedByHand.error) && locked?.status === "LOCKED" && (await partsOf(july.id)) === `2501:${level}`, JSON.stringify([closed, inClosed, closedByHand, locked?.status]));
    await setBooksLock(db, null);

    console.log("\n— database: the end of the loan —");
    const open = (await loanStandings(db, on("2026-08-31"), loan.id))[0];
    const payoff = open.state.balanceCents + 700;
    await statement(["2026-08-10", "EXAMPLE LENDING PAYOFF", -payoff], ["2026-09-15", "EXAMPLE LENDING PMT 8", -level]);
    await file((await txn("2026-08-10", -payoff)).id, owed.id);
    const byButton = await splitLoanPayments(db, { loanId: loan.id });
    const done = (await loanStandings(db, on("2026-09-30"), loan.id))[0];
    check("the payoff clears it, and a payment after that is left for a person", done.state.balanceCents === 0 && done.remaining.length === 0 && done.payments.at(-1)?.status === "OVERPAID" && byButton.left === 1, JSON.stringify([done.state, byButton, done.payments.at(-1)?.status]));
    const tb = await trialBalance(db, on("2026-12-31"));
    check("the books balance", tb.balanced);

    console.log("\n— database: by hand, merged, and removed —");
    const note = await saveLoan(db, { ...input, name: "Note", rateMilli: 12_000, openingOn: on("2026-06-30"), openingBalanceCents: 600_000, liabilityAccountId: loans2500.id });
    if (!note.ok) throw new Error(note.error);
    const journal = await createManualEntry(db, { date: on("2026-07-10"), memo: "Principal forgiven", lines: [{ accountId: loans2500.id, debitCents: 100_000, creditCents: 0 }, { accountId: (await byCode("4900")).id, debitCents: 0, creditCents: 100_000 }] });
    await addTransaction(db, { direction: "OUT", date: on("2026-06-15"), description: "before the opening day", amountCents: 50_000, fundsAccountId: bank.id, categoryAccountId: loans2500.id });
    const typed = await addTransaction(db, { direction: "OUT", date: on("2026-07-15"), description: "Note payment", amountCents: 88_849, fundsAccountId: bank.id, categoryAccountId: loans2500.id });
    if (!typed.ok || !journal.ok) throw new Error("typed");
    await splitLoanPayments(db, { loanId: note.id });
    check("from the opening balance: what was paid before it doesn't count, a journal entry against the loan does", (await partsOf(typed.id)) === `2500:${88_849 - 5_000} 6140:5000`, await partsOf(typed.id));
    await setPaymentInterest(db, note.id, typed.id, 0);
    await statement(["2026-07-16", "EXAMPLE NOTE HOLDER", -88_849]);
    const twin = await txn("2026-07-16", -88_849);
    const merged = await mergeManualIntoFeed(db, typed.id);
    await splitLoanPayments(db, { loanId: note.id });
    check("merged with the bank's row, the decision goes with it", merged.ok && (await partsOf(twin.id)) === "2500:88849", JSON.stringify(merged));
    const gone = await removeLoan(db, note.id);
    check("taken off the register, its payments stay as they are, and its account is free again", gone.ok && (await partsOf(twin.id)) === "2500:88849" && (await db.loanPayment.count({ where: { transactionId: twin.id } })) === 0 && !(await removeLoan(db, note.id)).ok);

    console.log("\n— database: payments filed out of order, moved and merged —");
    await db.loan.updateMany({ data: { autoSplit: false } });
    const two = async (name: string, over: object = {}) => {
      const r = await saveLoan(db, { ...input, name, ...over });
      if (!r.ok) throw new Error(r.error);
      return db.loan.findUniqueOrThrow({ where: { id: r.id }, include: { liabilityAccount: true } });
    };
    const pay = async (loanAccount: string, date: string, cents = level) => {
      const r = await addTransaction(db, { direction: "OUT", date: on(date), description: `Payment ${date} ${cents}`, amountCents: cents, fundsAccountId: bank.id, categoryAccountId: loanAccount });
      if (!r.ok) throw new Error(r.error);
      return r.id;
    };
    const A = await two("Press A");
    const B = await two("Press B");
    const [a, b] = [A.liabilityAccount, B.liabilityAccount];
    const late4 = await pay(a.id, "2026-05-15");
    await finishSync(db);
    const lump = (await db.loanPayment.findFirstOrThrow({ where: { transactionId: late4 } })).interestCents;
    const older = [await pay(a.id, "2026-02-15"), await pay(a.id, "2026-03-15"), await pay(a.id, "2026-04-15")];
    await finishSync(db);
    const inOrder = amortizationSchedule(t).slice(0, 4).map((r) => r.interestCents);
    const nowBooked = await Promise.all([...older, late4].map(async (id) => (await db.loanPayment.findFirstOrThrow({ where: { transactionId: id } })).interestCents));
    check("older payments filed late put the newest one's interest right", lump === 4 * 5_000 && nowBooked.join() === inOrder.join() && (await partsOf(late4)) === `${a.code}:${level - inOrder[3]} 6140:${inOrder[3]}`, `${lump} ${nowBooked} ${inOrder}`);
    await setPaymentInterest(db, A.id, late4, 1_234);
    await pay(a.id, "2026-04-20", 50_000);
    await finishSync(db);
    check("…but never a person's", (await partsOf(late4)) === `${a.code}:${level - 1_234} 6140:1234`);
    const byTerms = await setPaymentInterest(db, A.id, late4, null);
    const fresh = Math.round(((1_000_000 - amortizationSchedule(t).slice(0, 3).reduce((s, r) => s + r.principalCents, 0) - 50_000) * 0.06) / 12);
    check("asked for the terms' figure, a split payment gets it", byTerms.ok && byTerms.interestCents === fresh, JSON.stringify([byTerms, fresh]));

    const onB = await pay(a.id, "2026-06-15");
    await finishSync(db);
    await splitTransaction(db, onB, [{ accountId: b.id, amountCents: level - 5_000 }, { accountId: interestAcct.id, amountCents: 5_000 }]);
    const [sa, sb] = [(await loanStandings(db, on("2026-06-30"), A.id))[0], (await loanStandings(db, on("2026-06-30"), B.id))[0]];
    check("a payment split to another loan is that loan's alone", !sa.payments.some((p) => p.transactionId === onB) && sb.payments.length === 1 && sb.payments[0].interestCents === 5_000, JSON.stringify(sa.payments.at(-1)));
    const toB = await pay(a.id, "2026-06-16");
    await finishSync(db);
    await splitTransaction(db, toB, [{ accountId: b.id, amountCents: level }]);
    const wholeOnB = (await loanStandings(db, on("2026-06-30"), B.id))[0].payments.find((p) => p.transactionId === toB);
    await finishSync(db);
    const owner = await db.loanPayment.findFirstOrThrow({ where: { transactionId: toB } });
    check("one moved whole to another loan is split by that loan's terms", wholeOnB?.status === "OPEN" && owner.loanId === B.id, `${wholeOnB?.status} ${owner.loanId === B.id}`);

    // Interest somebody books by a journal entry of their own, after the payment and before it.
    const interestEntry = async (account: string, date: string) => {
      const r = await createManualEntry(db, { date: on(date), memo: "Loan interest", lines: [{ accountId: interestAcct.id, debitCents: 5_000, creditCents: 0 }, { accountId: account, debitCents: 0, creditCents: 5_000 }] });
      if (!r.ok) throw new Error(r.error);
    };
    const byHandAfter = await two("Press G");
    const g = byHandAfter.liabilityAccount;
    const g1 = await pay(g.id, "2026-02-15");
    await interestEntry(g.id, "2026-02-28");
    const g2 = await pay(g.id, "2026-03-15");
    await finishSync(db);
    const sg = (await loanStandings(db, on("2026-03-31"), byHandAfter.id))[0];
    check("interest already booked by a journal entry isn't booked again: the payment before it stays whole", (await partsOf(g1)) === `${g.code}:${level}`, await partsOf(g1));
    check("…the next one is split as ever, and the loan stands where the terms say", (await partsOf(g2)) === `${g.code}:${level - inOrder[1]} 6140:${inOrder[1]}` && sg.state.balanceCents === amortizationSchedule(t)[1].balanceCents && sg.interestPaidCents === inOrder[0] + inOrder[1], `${await partsOf(g2)} ${JSON.stringify(sg.state)}`);
    const again = await setPaymentInterest(db, byHandAfter.id, g1, null);
    check("…and splitting that payment by hand is refused, saying why", !again.ok && /count that twice/.test(again.error), JSON.stringify(again));
    const byHandBefore = await two("Press H");
    const h = byHandBefore.liabilityAccount;
    await interestEntry(h.id, "2026-02-01");
    const [h1, h2] = [await pay(h.id, "2026-02-15"), await pay(h.id, "2026-03-15")];
    await finishSync(db);
    // 25 cents is a month's interest on the $50.00 the entry added to what is owed.
    check("booked before the payment, it is taken off that payment's interest", (await partsOf(h1)) === `${h.code}:${level - 25} 6140:25` && (await partsOf(h2)) === `${h.code}:${level - inOrder[1]} 6140:${inOrder[1]}`, `${await partsOf(h1)} | ${await partsOf(h2)}`);

    const other = await db.account.create({ data: { code: "6141", name: "Press interest", type: "EXPENSE", normalBalance: "DEBIT" } });
    const handSplit = await pay(b.id, "2026-07-15");
    await splitTransaction(db, handSplit, [{ accountId: b.id, amountCents: level - 6_500 }, { accountId: interestAcct.id, amountCents: 4_000 }, { accountId: fees.id, amountCents: 2_500 }]);
    const beforeMove = (await loanStandings(db, on("2026-07-31"), B.id))[0];
    const editB = { ...input, name: "Press B", liabilityAccountId: b.id, interestAccountId: other.id };
    const moved = await saveLoan(db, editB, B.id);
    const afterMove = (await loanStandings(db, on("2026-07-31"), B.id))[0];
    check("with another interest account, the interest already split still counts", moved.ok && afterMove.interestPaidCents === beforeMove.interestPaidCents && afterMove.state.balanceCents === beforeMove.state.balanceCents, `${beforeMove.interestPaidCents} ${afterMove.interestPaidCents}`);
    check("its own account can't change once payments are split there", !(await saveLoan(db, { ...editB, liabilityAccountId: loans2500.id }, B.id)).ok);

    // Off: only what was decided before a rebuild is put back.
    await saveLoan(db, { ...editB, autoSplit: false }, B.id);
    const byPencil = await pay(b.id, "2026-08-15");
    const asLeft = await pay(b.id, "2026-09-15");
    await setPaymentInterest(db, B.id, byPencil, 3_210);
    await db.loanPayment.updateMany({ where: { transactionId: byPencil }, data: { entryId: "before-a-rebuild" } });
    await db.journalLine.deleteMany({ where: { journalEntry: { transaction: { is: { id: byPencil } } }, accountId: other.id } });
    await db.journalLine.updateMany({ where: { journalEntry: { transaction: { is: { id: byPencil } } }, accountId: b.id }, data: { debitCents: level } });
    await finishSync(db);
    check("a loan split only by hand gets its figures back after a rebuild, and nothing else", (await partsOf(byPencil)) === `${b.code}:${level - 3_210} 6141:3210` && (await partsOf(asLeft)) === `${b.code}:${level}`, `${await partsOf(byPencil)} | ${await partsOf(asLeft)}`);

    // Two vans, one size of payment: A's January one was really B's.
    const C = await two("Van C");
    const c = C.liabilityAccount;
    const [mistaken, real] = [await pay(c.id, "2026-02-15"), await pay(c.id, "2026-08-15")];
    await closeBooks(db, on("2026-07-31"));
    const re = await reclassifyLine(db, await lineOf(mistaken), b.id, new Date("2026-12-20T18:00:00Z"));
    await finishSync(db);
    const sc = (await loanStandings(db, on("2026-12-31"), C.id))[0];
    check("a misfiled payment reclassified off the loan isn't taken for a return of the next one", re.ok && sc.payments.length === 1 && sc.payments[0].transactionId === real && sc.payments[0].status === "SPLIT", JSON.stringify([re, sc.payments.map((p) => [p.status, p.amountCents])]));
    await setBooksLock(db, null);

    const D = await two("Van D");
    await statement(["2026-02-15", "EXAMPLE VAN D FINANCE", -90_111]);
    const bankRow = await txn("2026-02-15", -90_111);
    await file(bankRow.id, D.liabilityAccountId);
    const typedD = await pay(D.liabilityAccountId, "2026-02-16", 90_111);
    await finishSync(db);
    const mergedD = await mergeManualIntoFeed(db, typedD);
    await finishSync(db);
    check("merged with a row typed as well, the month's interest is booked once", mergedD.ok && (await partsOf(bankRow.id)) === `${D.liabilityAccount.code}:${90_111 - 5_000} 6140:5000`, `${JSON.stringify(mergedD)} ${await partsOf(bankRow.id)}`);

    const realty = await createWorkspace({ slug: `${SLUG}-realty`, name: "Verify Loans Realty", ownerEmail: OWNER, profile: { entityType: "LLC_SINGLE", industry: "REAL_ESTATE" } });
    const rdb = workspaceDb(realty.id);
    const mortgageInterest = await rdb.account.findFirstOrThrow({ where: { name: "Mortgage Interest" } });
    await saveLoan(rdb, { ...input, name: "Mortgage", interestAccountId: mortgageInterest.id });
    await setCompanyProfile(rdb, { entityType: "LLC_SINGLE", industry: "CLINIC" });
    check("another industry's chart doesn't rename the account its interest goes to", (await rdb.account.findUniqueOrThrow({ where: { id: mortgageInterest.id } })).name === "Mortgage Interest");

    const startup = await createWorkspace({ slug: `${SLUG}-old`, name: "Verify Loans Old", ownerEmail: OWNER });
    const old = workspaceDb(startup.id);
    const oldLoan = await saveLoan(old, input);
    const made = await old.account.findMany({ where: { code: { in: ["2501", "6140"] } }, select: { code: true, name: true, taxLine: true }, orderBy: { code: "asc" } });
    check("a company from before business types gets the accounts a loan needs", oldLoan.ok && made.map((a) => `${a.code} ${a.name} ${a.taxLine}`).join() === "2501 Van loan null,6140 Interest Expense interest_other", JSON.stringify(made));
    check("another company sees none of it", (await old.loan.count()) === 1 && (await loanStandings(old, on("2026-12-31"), loan.id)).length === 0 && !(await setPaymentInterest(old, loan.id, march.id, 0)).ok);
  } finally {
    await cleanup();
  }
}

Promise.resolve()
  .then(pure)
  .then(withDatabase)
  .catch((e) => {
    console.error(e);
    fail++;
  })
  .finally(async () => {
    console.log(`\n${pass} passed, ${fail} failed`);
    if (local()) await (await import("@/lib/db")).systemDb.$disconnect().catch(() => {});
    process.exit(fail ? 1 : 0);
  });
