// Verifies the bookkeeping rules a person relies on without seeing them.
//
//   pnpm run verify:ledger
//
// Needs a local Postgres with migrations applied, reached through
// APP_DATABASE_URL (docs/development.md → "Local dev"). Creates one throwaway workspace,
// exercises the rules below against it, and deletes it.
//
//   - a rebuild replays the bank feeds and leaves hand-typed work alone —
//     including a deleted feed entry, which stays deleted (C1)
//   - closed books refuse every edit dated inside the closed period, and a
//     rebuild leaves the closed period as it is (M19)
//   - the edits a person makes refuse the states that would corrupt the
//     ledger: pending charges (H5), reversed entries (H6), matched transfers
//     (H7), the entry's own bank line
//   - a rule is never learned onto a bank account (H4) or from a generic
//     description (M22); a card refund teaches the OUT rule (M20)
//   - transfers pair on near-miss amounts, booking the difference (H10), and
//     can be unmatched again
//   - a transaction added by hand books the way the dialog promises
//   - the CSV exports say what the pages say
//   - paperwork survives a pending charge settling, a transfer pairing and
//     a delete (S1)
//
// Run it after touching lib/rebuild.ts, lib/journalEdits.ts, lib/lock.ts,
// lib/exports.ts, lib/reports.ts or lib/transfers.ts.
import { systemDb, workspaceDb } from "@/lib/db";
import { createWorkspace } from "@/lib/workspaces";
import { createJournalEntry, lockForEdit, validateJournalLines } from "@/lib/journal";
import { rebuildJournalEntries } from "@/lib/rebuild";
import { pairTransfer, transferCandidatesFor, unpairTransfer, autoMatchTransfers } from "@/lib/transfers";
import { booksLock, booksLockedThrough, closeBooks, isLocked, lockError, setBooksLock } from "@/lib/lock";
import { listWhere, viewCounts, VIEWS, type ListFilter } from "@/lib/transactionViews";
import { NO_LABEL } from "@/lib/labelKinds";
import { companyNow, companyToday } from "@/lib/companyClock";
import { learnFromRecategorization, teachRule } from "@/lib/categorize/rules";
import { CASH_ON_HAND_CODE, categorySide, isCashAccount, pickBankLine, signedBalanceCents } from "@/lib/accounts";
import { asAccountType } from "@/lib/types";
import { recategorizeUncategorized } from "@/lib/categorize/recategorize";
import { bookReversal, deleteEntry, reclassifyLine, recategorizeLine, reverseEntry, splitTransaction, undoRecategorization } from "@/lib/journalEdits";
import { reclassifiedTo } from "@/lib/reclassify";
import { addTransaction, createManualEntry } from "@/lib/manual";
import { createAccount, removeAccount, updateAccount } from "@/lib/accountEdits";
import { loadKnowledge } from "@/lib/categorize";
import { overviewFigures } from "@/lib/overview";
import { overviewSetup, unfinishedSetup } from "@/lib/setup";
import { attachDocument } from "@/lib/documents";
import { pruneStalePendingCardRows, settlePendingCardRows } from "@/lib/sync";
import { meowBalanceWait } from "@/lib/syncMeow";
import { syncProvider, withSyncLock } from "@/lib/syncWorkspace";
import { bookOpeningBalance, bookOpeningFromReported, reconciliation } from "@/lib/reconcile";
import { parseMoneyInput } from "@/lib/money";
import { claimExport, ExportRefused, exportReport, generalLedgerCsv, journalCsv, snapshotParts, toCsv } from "@/lib/exports";
import { closingEntryIds } from "@/lib/balances";
import { accountLedger, balanceSheet, cashFlow, generalLedger, openingBalance, paymentsByPayee, profitAndLoss, profitAndLossByMonth, sectionFor, trialBalance, yearEnd } from "@/lib/reports";
import { baselineWindow, cardOwedCents, coveredMonths, formatRunway, perMonth, runwayFor, runwayScenarios } from "@/lib/runway";
import { endOfDay, FAR_PAST, resolveAsOf, resolvePeriod } from "@/lib/period";
import { updateWorkspaceSettings, workspaceSettings, workspaceSettingsForDisplay } from "@/lib/settings";
import { CHART_VERSION, ensureDefaultAccounts } from "@/lib/workspaces";
import { decryptSecret, encryptSecret, isEncrypted, resetDataKeyCache } from "@/lib/crypto";
import { assertLocalDatabase } from "./localOnly";
import { ledgerBalances as balanced } from "./kit";
import { needsReview } from "@/lib/transactions";
import { idleFeedAccountIds } from "@/lib/setup";
import { bookResidual, closeChecks } from "@/lib/close";
import { existingDates, resolveWiseExternalId } from "@/lib/syncWise";
import { manualTwins, mergeManualIntoFeed } from "@/lib/duplicates";
import { importStatement } from "@/lib/csvImport";

let pass = 0, fail = 0;
function check(name: string, cond: boolean, detail?: string) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
const err = (r: { ok: boolean; error?: string }) => (r.ok ? "ok" : r.error ?? "?");

const SLUG = "ledger-test";
const OWNER = "ledger-test@example.invalid";

async function cleanup() {
  const w = await systemDb.workspace.findUnique({ where: { slug: SLUG } });
  if (w) {
    await workspaceDb(w.id).journalLine.deleteMany({});
    await systemDb.workspace.delete({ where: { id: w.id } });
  }
  await systemDb.user.deleteMany({ where: { email: OWNER } });
}

async function main() {
  await assertLocalDatabase("verify:ledger");
  await cleanup();
  const ws = await createWorkspace({ slug: SLUG, name: "Ledger Test Inc", ownerEmail: OWNER });
  const db = workspaceDb(ws.id);
  const acct = async (code: string) =>
    db.account.findUniqueOrThrow({ where: { workspaceId_code: { workspaceId: ws.id, code } } });
  const [brexCash, meow, card, founders, safe, taxes, software, uncat, uncatIn, fees, fx] = await Promise.all(
    ["1010", "1020", "2000", "2600", "3200", "5850", "5000", "6900", "4990", "5900", "4950"].map(acct)
  );
  const linesOf = (entryId: string) => db.journalLine.findMany({ where: { journalEntryId: entryId } });
  const txnById = (id: string) => db.transaction.findUniqueOrThrow({ where: { id } });
  // Runs `run` while another transaction holds `rows` the way an edit does,
  // then lets that one finish with `then`: whether `run` waited for it, and
  // what it returned.
  async function whileHeld<T>(
    rows: Parameters<typeof lockForEdit>[1],
    run: () => Promise<T>,
    then: (tx: Parameters<Parameters<typeof db.$tx>[0]>[0]) => Promise<unknown> = async () => {}
  ): Promise<{ waited: boolean; result: T }> {
    let done = false;
    let waited = false;
    let pending: Promise<T> | null = null;
    await db.$tx(async (tx) => {
      await lockForEdit(tx, rows);
      pending = run().then((r) => {
        done = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 400));
      waited = !done;
      await then(tx);
    });
    return { waited, result: await pending! };
  }

  console.log("\n— the Overview's setup: checklist, then what's left (L63) —");
  {
    const empty = await overviewSetup(db);
    check(
      "nothing booked: the checklist, with its counts",
      !empty.booked && empty.status.accounts > 0 && empty.status.transactions === 0 && empty.status.teammates === 0,
      JSON.stringify(empty)
    );
    const first = await createJournalEntry({ date: new Date(2026, 0, 2), memo: "First", lines: [{ accountId: software.id, debitCents: 100 }, { accountId: founders.id, creditCents: 100 }] }, db);
    const booked = await overviewSetup(db);
    const left = booked.booked ? unfinishedSetup(booked, { cashBanks: 0, recon: [], isOwner: true }).map((i) => i.id) : [];
    check("one entry: the dashboard, with the steps still open", booked.booked && left.join() === "ai,team", left.join());
    await db.journalLine.deleteMany({ where: { journalEntryId: first.id } });
    await db.journalEntry.delete({ where: { id: first.id } });
  }

  console.log("\n— no bank in the books: runway can't say (R-M26) —");
  // A company on a card feed alone: spending on the card, no bank. The card
  // owed made runway read "Out of cash".
  const twoMonthsAgo = new Date(new Date().getFullYear(), new Date().getMonth() - 2, 1);
  const cardOnly = await createJournalEntry({ date: twoMonthsAgo, memo: "Card only", lines: [{ accountId: software.id, debitCents: 50_000 }, { accountId: card.id, creditCents: 50_000 }] }, db);
  const noBank = await overviewFigures(db, new Date());
  check("a company with no bank has no runway figure, not 'out of cash'", noBank.runway.kind === "unknown" && noBank.runway.noBank === true && noBank.netRunway.kind === "unknown" && noBank.runwayAverage === null, noBank.runway.kind);
  const noBankScenarios = await runwayScenarios(db, new Date());
  check("…nor on the runway page", !noBankScenarios.hasBank && noBankScenarios.scenarios.every((s) => s.runway.kind === "unknown" && s.netRunway.kind === "unknown"));
  await db.journalLine.deleteMany({ where: { journalEntryId: cardOnly.id } });
  await db.journalEntry.delete({ where: { id: cardOnly.id } });

  console.log("\n— the default chart —");
  check("SAFE Notes is equity", safe.type === "EQUITY");
  check("Due to Founders is a liability", founders.type === "LIABILITY");

  console.log("\n— journal lines are checked before they land —");
  const bad = (lines: Parameters<typeof validateJournalLines>[0]) => {
    try { validateJournalLines(lines); return false; } catch { return true; }
  };
  check("negative cents are refused", bad([{ accountId: "a", debitCents: -100 }, { accountId: "b", creditCents: -100 }]));
  check("both sides on one line are refused", bad([{ accountId: "a", debitCents: 5, creditCents: 5 }, { accountId: "b", debitCents: 0 }]));
  check("a single line is refused", bad([{ accountId: "a", debitCents: 5 }]));
  check("fractional cents are refused", bad([{ accountId: "a", debitCents: 1.5 }, { accountId: "b", creditCents: 1.5 }]));
  check("a native amount without its currency is refused", bad([{ accountId: "a", debitCents: 5, nativeDebitCents: 5 }, { accountId: "b", creditCents: 5 }]));
  check("an ordinary pair passes", !bad([{ accountId: "a", debitCents: 5 }, { accountId: "b", creditCents: 5 }]));

  // Feed transactions, booked the way a sync would.
  type Src = "BREX_CASH" | "MEOW_CHECKING" | "BREX_CARD";
  async function feedTxn(
    id: string, description: string, cents: number, date: string,
    opts: { bank?: typeof brexCash; source?: Src; isPending?: boolean; category?: typeof uncat } = {}
  ) {
    const bank = opts.bank ?? brexCash;
    const source = opts.source ?? "BREX_CASH";
    const catOut = opts.category ?? uncat;
    const catIn = opts.category ?? uncatIn;
    const abs = Math.abs(cents);
    // Card rows are positive for a purchase (lib/feedBooking.ts sign convention).
    const moneyOut = source === "BREX_CARD" ? cents > 0 : cents < 0;
    const lines = moneyOut
      ? [{ accountId: catOut.id, debitCents: abs }, { accountId: bank.id, creditCents: abs }]
      : source === "BREX_CARD"
        ? [{ accountId: bank.id, debitCents: abs }, { accountId: catOut.id, creditCents: abs }]
        : [{ accountId: bank.id, debitCents: abs }, { accountId: catIn.id, creditCents: abs }];
    const je = await createJournalEntry({ date: new Date(date), memo: description, lines }, db);
    const payload =
      source === "BREX_CARD"
        ? opts.isPending
          ? { id, merchant: { raw_descriptor: description }, billing_amount: { amount: abs, currency: "USD" }, purchased_at: date }
          : { id, description, amount: { amount: cents, currency: "USD" }, type: cents < 0 ? "REFUND" : "PURCHASE", posted_at_date: date }
        : source === "MEOW_CHECKING"
          ? { transactionId: id, description, payee: null, amount: abs / 100, debitCreditMemo: cents < 0 ? "DEBIT" : "CREDIT", status: "POSTED", transactionTimestamp: date }
          : { id, description, amount: { amount: cents, currency: "USD" }, type: cents < 0 ? "WITHDRAWAL" : "DEPOSIT", posted_at_date: date };
    return db.transaction.create({
      data: {
        externalId: id, source, date: new Date(date), description, amountCents: cents,
        rawPayload: JSON.stringify(payload), journalEntryId: je.id, isPending: opts.isPending ?? false,
      },
    });
  }
  const acme = await feedTxn("t1", "ACME HOSTING", -12000, "2025-03-10");
  const deposit = await feedTxn("t2", "WIRE IN", 500000, "2025-06-01");
  // The same wire's other half, as Meow would show it, for a manual↔feed pair.
  const meowOut = await createJournalEntry(
    {
      date: new Date("2025-06-01"),
      memo: "To Brex",
      lines: [{ accountId: uncat.id, debitCents: 500000 }, { accountId: meow.id, creditCents: 500000 }],
    },
    db
  );
  const manualOut = await db.transaction.create({
    data: { source: "MANUAL", date: new Date("2025-06-01"), description: "To Brex", amountCents: -500000, journalEntryId: meowOut.id },
  });

  console.log("\n— what a person types survives a rebuild —");
  const manualJe = await createJournalEntry(
    {
      date: new Date("2025-01-02"),
      memo: "Opening cash",
      lines: [{ accountId: brexCash.id, debitCents: 100000 }, { accountId: safe.id, creditCents: 100000 }],
    },
    db
  );
  const founderPaid = await createJournalEntry(
    {
      date: new Date("2025-01-15"),
      memo: "Registered agent, paid personally",
      lines: [{ accountId: taxes.id, debitCents: 30000 }, { accountId: founders.id, creditCents: 30000 }],
    },
    db
  );
  const founderTxn = await db.transaction.create({
    data: { source: "MANUAL", date: new Date("2025-01-15"), description: "Registered agent", amountCents: -30000, journalEntryId: founderPaid.id },
  });
  // A rule for the feed vendor, so the rebuild has something to re-decide.
  const acmeLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: acme.journalEntryId!, accountId: uncat.id } });
  const learnedAcme = await recategorizeLine(db, acmeLine.id, software.id);
  check("re-categorising a vendor learns a rule", learnedAcme.ok && learnedAcme.learned, JSON.stringify(learnedAcme));
  const paired = await pairTransfer(db, manualOut.id, deposit.id);
  check("a hand-added outflow pairs with its feed inflow", paired.ok, err(paired));
  // A deleted feed entry must stay deleted through a rebuild (C1).
  const dup = await feedTxn("t-dup", "DUPLICATE CHARGE", -999, "2025-04-04");
  const del = await deleteEntry(db, dup.journalEntryId!);
  check("deleting a feed entry tombstones it", del.ok && (await txnById(dup.id)).isIgnored && (await txnById(dup.id)).journalEntryId === null, err(del));

  const before = await db.journalEntry.count();
  const acmeCreatedAt = (await db.journalEntry.findUniqueOrThrow({ where: { id: acme.journalEntryId! } })).createdAt;
  const r = await rebuildJournalEntries(db);
  check("rebuild reports no errors", r.errors.length === 0, r.errors.join("; "));
  check("rebuild replayed only the unpaired feed transaction", r.rebuilt === 1, String(r.rebuilt));
  check("the manual journal entry is still there", (await db.journalEntry.findUnique({ where: { id: manualJe.id } })) !== null);
  check("the founder-paid entry is still there", (await db.journalEntry.findUnique({ where: { id: founderPaid.id } })) !== null);
  check("the hand-added transaction still points at its entry", (await txnById(founderTxn.id)).journalEntryId === founderPaid.id);
  const acmeAfter = await db.transaction.findUniqueOrThrow({ where: { id: acme.id }, include: { journalEntry: { include: { lines: true } } } });
  check("the feed entry was rebuilt with a new id", acmeAfter.journalEntryId !== null && acmeAfter.journalEntryId !== acme.journalEntryId);
  check("…and the learned rule decided it", acmeAfter.journalEntry?.lines.some((l) => l.accountId === software.id) === true);
  check("…and it kept its original createdAt", acmeAfter.journalEntry?.createdAt.getTime() === acmeCreatedAt.getTime());
  check("the deleted feed entry is still gone after the rebuild (C1)", (await txnById(dup.id)).journalEntryId === null && (await txnById(dup.id)).isIgnored);
  const pairAfter = await db.transaction.findMany({ where: { id: { in: [manualOut.id, deposit.id] } } });
  check("the manual↔feed pair is kept whole", pairAfter.every((t) => t.transferPairId !== null));
  check("the paired feed half kept its no-entry state", pairAfter.find((t) => t.id === deposit.id)?.journalEntryId === null);
  check("entry count is unchanged", (await db.journalEntry.count()) === before, `${before} → ${await db.journalEntry.count()}`);
  check("the trial balance still proves out", await balanced(db));

  console.log("\n— rules never point at a bank; generic descriptions teach nothing —");
  const toMeow = await feedTxn("t-meow", "MEOW TECHNOLOGIES INC", -25000, "2025-07-01");
  const toMeowLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: toMeow.journalEntryId!, accountId: uncat.id } });
  const toBank = await recategorizeLine(db, toMeowLine.id, meow.id);
  check("moving a line onto a bank account is allowed", toBank.ok, err(toBank));
  check("…but no rule is learned from it (H4)", toBank.ok && !toBank.learned && /Match transfer/.test(toBank.reason ?? ""), JSON.stringify(toBank));
  check("…and the line did move", (await linesOf(toMeow.journalEntryId!)).some((l) => l.accountId === meow.id));
  check("…and it can be moved back from the same line (H8)", (await recategorizeLine(db, toMeowLine.id, uncat.id)).ok);
  const wireOut = await feedTxn("t-wire", "Wire out", -25000, "2025-07-01");
  const wireLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: wireOut.journalEntryId!, accountId: uncat.id } });
  const generic = await recategorizeLine(db, wireLine.id, software.id);
  check("a generic description ('Wire out') is moved but not learned (M22)", generic.ok && !generic.learned && /generic/.test(generic.reason ?? ""), JSON.stringify(generic));
  check("no rule exists for either", (await db.categoryRule.count({ where: { matchKey: { in: ["wire out", "meow technologies inc", "technologies inc"] } } })) === 0);
  const wireBankLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: wireOut.journalEntryId!, accountId: brexCash.id } });
  const bankMove = await recategorizeLine(db, wireBankLine.id, software.id);
  check("the entry's own bank line cannot be re-categorised", !bankMove.ok && /bank side/.test(err(bankMove)), err(bankMove));
  const directLearn = await db.$tx((tx) =>
    learnFromRecategorization(tx, { id: wireLine.id, accountId: card.id }, { source: "BREX_CASH", description: "Some Vendor Ltd", amountCents: -100 }, null, { people: [] })
  );
  // A card paid from Wise teaches a rule onto the card (S6); only a bank is refused.
  check("learnFromRecategorization learns onto a liability (a card paid from another bank)", directLearn.learned);
  await db.categoryRule.deleteMany({ where: { matchKey: "some vendor ltd" } });
  const bankLearn = await db.$tx((tx) =>
    learnFromRecategorization(tx, { id: wireLine.id, accountId: meow.id }, { source: "BREX_CASH", description: "Some Vendor Ltd", amountCents: -100 }, null, { people: [] })
  );
  check("…but never onto a bank (H4)", !bankLearn.learned);

  console.log("\n— a card refund teaches the purchases' rule (M20) —");
  await feedTxn("c1", "FIGMA INC", 1500, "2025-08-01", { bank: card, source: "BREX_CARD" });
  const refund = await feedTxn("c2", "FIGMA INC", -1500, "2025-08-05", { bank: card, source: "BREX_CARD" });
  const refundLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: refund.journalEntryId!, accountId: uncat.id } });
  const learnedRefund = await recategorizeLine(db, refundLine.id, software.id);
  check("re-categorising the refund learns OUT:figma inc", learnedRefund.ok && learnedRefund.learned && (await db.categoryRule.findFirst({ where: { matchKey: "figma inc" } }))?.direction === "OUT", JSON.stringify(learnedRefund));
  check("…and the purchase was swept along with it", learnedRefund.ok && learnedRefund.siblingsFixed === 1, JSON.stringify(learnedRefund));
  // A bank's refund (Wise's, Mercury's) is money in, booked as the purchase
  // undone: on the expense side, so it teaches the OUT rule too (R-L42).
  const bankRefund = await feedTxn("l42", "LINEAR APP REFUND", 2000, "2025-08-06", { category: uncat });
  const bankRefundLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: bankRefund.journalEntryId!, accountId: uncat.id } });
  const learnedBankRefund = await recategorizeLine(db, bankRefundLine.id, software.id);
  check(
    "re-categorising a bank's refund off the expense side learns OUT, not IN (R-L42)",
    learnedBankRefund.ok && learnedBankRefund.learned && (await db.categoryRule.findFirst({ where: { matchKey: { startsWith: "linear app" } } }))?.direction === "OUT",
    JSON.stringify(learnedBankRefund)
  );

  // A rule onto a bank with no feed never files a row of that same bank onto
  // it: DR bank / CR bank would erase the row (S3, R-L44).
  {
    const sweepBank = await db.account.create({ data: { code: "1150", name: "ZZ Sweep Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const ownRow = await feedTxn("l44a", "ZZSWEEP CO", -3000, "2025-08-07", { bank: sweepBank });
    const otherRow = await feedTxn("l44b", "ZZSWEEP CO", -3000, "2025-08-08");
    const taught = await db.$tx((tx) => teachRule(tx, { counterparty: "ZZSWEEP CO", direction: "OUT", accountId: sweepBank.id }, null));
    const ownAfterRule = await db.journalLine.count({ where: { journalEntryId: ownRow.journalEntryId!, accountId: uncat.id } });
    const otherAfterRule = await db.journalLine.count({ where: { journalEntryId: otherRow.journalEntryId!, accountId: sweepBank.id } });
    const ownRow2 = await feedTxn("l44c", "ZZSWEEP CO", -4000, "2025-08-09", { bank: sweepBank });
    await recategorizeUncategorized(db);
    const ownAfterPass = await db.journalLine.count({ where: { journalEntryId: ownRow2.journalEntryId!, accountId: uncat.id } });
    check(
      "a rule onto a bank with no feed moves another bank's row, not one of its own — neither in its sweep nor in the post-sync pass (R-L44)",
      taught.ok && ownAfterRule === 1 && otherAfterRule === 1 && ownAfterPass === 1,
      JSON.stringify({ taught, ownAfterRule, otherAfterRule, ownAfterPass })
    );
    for (const t of [ownRow, otherRow, ownRow2]) {
      await db.transaction.delete({ where: { id: t.id } });
      await db.journalEntry.delete({ where: { id: t.journalEntryId! } });
    }
    await db.categoryRule.deleteMany({ where: { accountId: sweepBank.id } });
    await db.account.delete({ where: { id: sweepBank.id } });
  }

  console.log("\n— pending card charges are read-only apart from their category (H5) —");
  const pend = await feedTxn("p1", "PENDING COFFEE", 800, "2025-08-10", { bank: card, source: "BREX_CARD", isPending: true });
  check("splitting a pending charge is refused", !(await splitTransaction(db, pend.id, [{ accountId: software.id, amountCents: 400 }, { accountId: taxes.id, amountCents: 400 }])).ok);
  check("reversing a pending charge is refused", !(await reverseEntry(db, pend.journalEntryId!)).ok);
  check("deleting a pending charge is refused", !(await deleteEntry(db, pend.journalEntryId!)).ok);
  check("pairing a pending charge is refused", !(await pairTransfer(db, pend.id, wireOut.id)).ok);
  check("a pending charge is not a transfer candidate", (await transferCandidatesFor(db, pend.id)).length === 0);
  const pendLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: pend.journalEntryId!, accountId: uncat.id } });
  check("re-categorising a pending charge is allowed", (await recategorizeLine(db, pendLine.id, software.id)).ok);

  console.log("\n— reversals and deletes (H6) —");
  const rev = await reverseEntry(db, manualJe.id);
  check("a manual entry can be reversed", rev.ok, err(rev));
  const revLines = rev.ok ? await linesOf(rev.reversedId) : [];
  check("the reversal mirrors the sides", revLines.some((l) => l.accountId === safe.id && l.debitCents === 100000) && revLines.some((l) => l.accountId === brexCash.id && l.creditCents === 100000));
  const delReversed = await deleteEntry(db, manualJe.id);
  check("deleting an entry with a reversal standing is refused", !delReversed.ok && /reversal/.test(err(delReversed)), err(delReversed));
  // A feed entry that has been reversed: its category can't be moved either.
  const revFeed = await feedTxn("rv1", "REVERSED VENDOR", -4000, "2025-08-20");
  const revFeedR = await reverseEntry(db, revFeed.journalEntryId!);
  check("a feed entry can be reversed", revFeedR.ok, err(revFeedR));
  const revFeedLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: revFeed.journalEntryId!, accountId: uncat.id } });
  const recatReversed = await recategorizeLine(db, revFeedLine.id, software.id);
  check("re-categorising a reversed entry's line is refused", !recatReversed.ok && /reversal/.test(err(recatReversed)), err(recatReversed));
  check("reversing it again is refused", !(await reverseEntry(db, manualJe.id)).ok);
  if (rev.ok) {
    check("deleting the reversal first is allowed", (await deleteEntry(db, rev.reversedId)).ok);
    check("…after which the original can be deleted", (await deleteEntry(db, manualJe.id)).ok);
  }

  console.log("\n— transfers: near misses, banks by source, unmatching (H10, C2, H7) —");
  // A Meow → Brex Checking top-up, as the two feeds show it, $12 short.
  const meowTop = await feedTxn("m1", "Brex Inc - Transfer", -100000, "2025-09-01", { bank: meow, source: "MEOW_CHECKING" });
  const brexTop = await feedTxn("b1", "LEDGER TEST INC", 98800, "2025-09-02");
  const cands = await transferCandidatesFor(db, meowTop.id);
  check("a 1.2% short inflow is offered as a candidate", cands.some((c) => c.id === brexTop.id), JSON.stringify(cands.map((c) => c.description)));
  check("…with the difference and where it books", cands.find((c) => c.id === brexTop.id)?.differenceCents === 1200 && cands.find((c) => c.id === brexTop.id)?.differenceCode === "5900");
  const farOff = await feedTxn("b2", "LEDGER TEST INC", 60000, "2025-09-02");
  check("a 40% short inflow is not", !cands.some((c) => c.id === farOff.id));
  const badGain = await pairTransfer(db, meowTop.id, (await feedTxn("b3", "LEDGER TEST INC", 101000, "2025-09-02")).id);
  check("a same-currency 'gain' is refused as a mis-pick", !badGain.ok && /gain/.test(err(badGain)), err(badGain));
  const pairedTop = await pairTransfer(db, meowTop.id, brexTop.id);
  check("the short transfer pairs", pairedTop.ok, err(pairedTop));
  const topLines = await linesOf((await txnById(meowTop.id)).journalEntryId!);
  check("DR 1010 98,800 / CR 1020 100,000 / DR 5900 12", topLines.some((l) => l.accountId === brexCash.id && l.debitCents === 98800) && topLines.some((l) => l.accountId === meow.id && l.creditCents === 100000) && topLines.some((l) => l.accountId === fees.id && l.debitCents === 1200), JSON.stringify(topLines.map((l) => [l.accountId === brexCash.id ? "1010" : l.accountId === meow.id ? "1020" : l.accountId === fees.id ? "5900" : "?", l.debitCents, l.creditCents])));
  check("the trial balance proves out after the pair", await balanced(db));
  const delPrimary = await deleteEntry(db, (await txnById(meowTop.id)).journalEntryId!);
  check("deleting a matched transfer's entry is refused (H7)", !delPrimary.ok && /Unmatch/.test(err(delPrimary)), err(delPrimary));
  const transferBankLine = topLines.find((l) => l.accountId === brexCash.id)!;
  const recatTransfer = await recategorizeLine(db, transferBankLine.id, software.id);
  check("re-categorising a matched transfer's line is refused", !recatTransfer.ok && /Unmatch/.test(err(recatTransfer)), err(recatTransfer));
  check("pairing the same half again is refused", !(await pairTransfer(db, meowTop.id, farOff.id)).ok);
  const unpaired = await unpairTransfer(db, brexTop.id);
  check("unmatching works from either half", unpaired.ok, err(unpaired));
  const halvesBack = await db.transaction.findMany({ where: { id: { in: [meowTop.id, brexTop.id] } } });
  check("both halves are ordinary transactions again", halvesBack.every((t) => t.transferPairId === null && t.journalEntryId !== null));
  const meowBack = await linesOf(halvesBack.find((t) => t.id === meowTop.id)!.journalEntryId!);
  check("the Meow half is booked against 1020, not the card (C2)", meowBack.some((l) => l.accountId === meow.id && l.creditCents === 100000) && !meowBack.some((l) => l.accountId === card.id), JSON.stringify(meowBack));
  check("the trial balance proves out after unmatching", await balanced(db));
  const auto = await autoMatchTransfers(db);
  check("the auto-matcher leaves the near-miss alone (exact amounts only)", auto.paired === 0, String(auto.paired));
  const cardBuy = await feedTxn("c3", "TRANSFER TO SOMEWHERE", 55000, "2025-09-10", { bank: card, source: "BREX_CARD" });
  await feedTxn("b4", "TRANSFER FROM CARD?", -55000, "2025-09-10");
  check("a card purchase is never a transfer candidate (M15)", (await transferCandidatesFor(db, cardBuy.id)).length === 0);
  check("…nor can it be paired by hand", !(await pairTransfer(db, cardBuy.id, farOff.id)).ok);
  check("…nor by the auto-matcher", (await autoMatchTransfers(db)).paired === 0);
  // A founder repaid, booked to 2600, whose words say "transfer"; a same-amount
  // deposit on Meow the next day that does too (R-M20).
  const repaid = await feedTxn("r-2600", "TRANSFER TO J FOUNDER", -42_000, "2025-09-12", { category: founders });
  const lookalike = await feedTxn("r-in", "TRANSFER IN", 42_000, "2025-09-13", { bank: meow, source: "MEOW_CHECKING" });
  check(
    "the auto-matcher leaves a row already booked (2600, a card, a SAFE) alone, whatever its words (R-M20)",
    (await autoMatchTransfers(db)).paired === 0 && (await txnById(repaid.id)).transferPairId === null,
    JSON.stringify(await txnById(lookalike.id))
  );

  console.log("\n— a split can be edited and refuses to unbalance —");
  const lunch = await feedTxn("l1", "TEAM LUNCH AND TAXI", -9000, "2025-09-15");
  const splitOk = await splitTransaction(db, lunch.id, [{ accountId: software.id, amountCents: 6000 }, { accountId: taxes.id, amountCents: 3000 }]);
  check("a split books two category lines", splitOk.ok && (await linesOf(lunch.journalEntryId!)).length === 3, err(splitOk));
  check("a split that doesn't total is refused", !(await splitTransaction(db, lunch.id, [{ accountId: software.id, amountCents: 100 }, { accountId: taxes.id, amountCents: 100 }])).ok);
  check("a split onto the row's own bank is refused", !(await splitTransaction(db, lunch.id, [{ accountId: brexCash.id, amountCents: 6000 }, { accountId: taxes.id, amountCents: 3000 }])).ok);
  await db.workspaceSettings.updateMany({ data: { meowApiKey: "connected-for-test" } });
  check("…and onto a connected bank, whose feed books its own side", !(await splitTransaction(db, lunch.id, [{ accountId: meow.id, amountCents: 6000 }, { accountId: taxes.id, amountCents: 3000 }])).ok);
  await db.workspaceSettings.updateMany({ data: { meowApiKey: null } });
  const founderPay = await feedTxn("l-founder", "JANE FOUNDER", -900_000, "2025-09-16");
  const founderComp = await acct("5210");
  const founderSplit = await splitTransaction(db, founderPay.id, [{ accountId: founders.id, amountCents: 500_000 }, { accountId: founderComp.id, amountCents: 400_000 }]);
  const founderLines = await linesOf(founderPay.journalEntryId!);
  check(
    "a founder's overpayment splits into what repays 2600 and what is 5210, as docs/bookkeeping.md says it's left to (R-H6)",
    founderSplit.ok && founderLines.some((l) => l.accountId === founders.id && l.debitCents === 500_000) && founderLines.some((l) => l.accountId === founderComp.id && l.debitCents === 400_000),
    err(founderSplit)
  );
  // The Transactions row reads its category side with the server's own
  // function: both parts of a 2600 + 5210 split, or 5210's part shows as the
  // whole and can't be re-saved.
  const sideOf = async (txnId: string) => {
    const t = await db.transaction.findUniqueOrThrow({
      where: { id: txnId },
      select: { source: true, amountCents: true, journalEntry: { select: { lines: { select: { id: true, debitCents: true, creditCents: true, account: { select: { code: true, type: true, isCash: true } } } } } } },
    });
    const lines = t.journalEntry!.lines;
    const bank = pickBankLine(t.source, lines, t.amountCents);
    const ids = (ls: Array<{ id: string }>) => ls.map((l) => l.id).sort().join(",");
    return { side: ids(categorySide(lines, bank)), n: categorySide(lines, bank).length };
  };
  const founderSide = await sideOf(founderPay.id);
  check(
    "a transaction's category side is both parts of a 2600 + 5210 split",
    founderSide.n === 2,
    JSON.stringify(founderSide)
  );
  const overpaid = (await closeChecks(db, new Date("2025-09-01"), new Date("2025-09-30"))).find((c) => c.id === "founders");
  check(
    "2600 paid past zero is a to-do on the close checklist, not a note (R-H7)",
    overpaid?.status === "todo" && /more than they were owed/.test(overpaid.detail),
    JSON.stringify(overpaid)
  );
  const janeUser = await systemDb.user.create({ data: { email: OWNER, name: "Jane Founder", emailVerified: true } });
  await systemDb.membership.create({ data: { userId: janeUser.id, workspaceId: ws.id, role: "OWNER" } });
  const founderAgain = await feedTxn("l-founder-2", "JANE FOUNDER", -100_000, "2025-09-17");
  const founderAgainLine = (await linesOf(founderAgain.journalEntryId!)).find((l) => l.accountId !== brexCash.id)!;
  const founderPick = await recategorizeLine(db, founderAgainLine.id, founders.id);
  // Owed again — a cost Jane paid herself — then an old payment to her that
  // was left in Uncategorized: the post-sync pass leaves it for a person.
  const janeOwed = await createJournalEntry(
    { date: new Date("2025-09-18"), memo: "Jane paid the lawyer", lines: [{ accountId: taxes.id, debitCents: 600_000 }, { accountId: founders.id, creditCents: 600_000 }] },
    db
  );
  const oldPayout = await feedTxn("l-founder-old", "JANE FOUNDER", -20_000, "2025-08-01");
  await recategorizeUncategorized(db);
  check(
    "the post-sync pass doesn't file an old payment to a founder against today's 2600 (R-M19)",
    (await linesOf(oldPayout.journalEntryId!)).some((l) => l.accountId === uncat.id)
  );
  await db.journalEntry.delete({ where: { id: janeOwed.id } });
  check(
    "a founder's payment picked onto 2600 isn't learned: the next one is decided by what's owed then (R-H7)",
    founderPick.ok && !founderPick.learned && (await db.categoryRule.count({ where: { account: { code: { in: ["2600", "5210"] } } } })) === 0,
    JSON.stringify(founderPick)
  );
  check("a negative or zero part is refused in lib, whatever the caller checked", !(await splitTransaction(db, lunch.id, [{ accountId: software.id, amountCents: 10000 }, { accountId: taxes.id, amountCents: -1000 }])).ok && !(await splitTransaction(db, lunch.id, [{ accountId: software.id, amountCents: 9000 }, { accountId: taxes.id, amountCents: 0 }])).ok);
  check(
    "the database refuses an account type nobody spelled right (A1-18)",
    await db.account
      .create({ data: { code: "5997", name: "Typo", type: "EXPENSES", normalBalance: "DEBIT" } })
      .then(() => false, () => true)
  );
  check("a line with neither a debit nor a credit is refused (A4-18)", bad([{ accountId: "a", debitCents: 100 }, { accountId: "b", creditCents: 100 }, { accountId: "c" }]));
  const resplit = await splitTransaction(db, lunch.id, [{ accountId: software.id, amountCents: 4500 }, { accountId: taxes.id, amountCents: 4500 }]);
  check("an existing split can be re-split", resplit.ok && (await linesOf(lunch.journalEntryId!)).filter((l) => l.debitCents === 4500).length === 2, err(resplit));
  const twice = await splitTransaction(db, lunch.id, [{ accountId: software.id, amountCents: 4000 }, { accountId: software.id, amountCents: 5000 }]);
  check("two parts on one account are one line", twice.ok && (await linesOf(lunch.journalEntryId!)).filter((l) => l.accountId === software.id).length === 1, err(twice));
  const resplit2 = await splitTransaction(db, lunch.id, [{ accountId: software.id, amountCents: 4500 }, { accountId: taxes.id, amountCents: 4500 }]);
  const unsplit = await splitTransaction(db, lunch.id, [{ accountId: taxes.id, amountCents: 9000 }]);
  check("one part puts a split back to a single category (S53)", resplit2.ok && unsplit.ok && (await linesOf(lunch.journalEntryId!)).length === 2, err(unsplit));
  check("the trial balance proves out", await balanced(db));

  console.log("\n— closing the books —");
  check("open books lock nothing", (await lockError(db, new Date("2020-01-01"))) === null);
  await setBooksLock(db, new Date("2025-03-31"));
  const through = await booksLockedThrough(db);
  check("locked through the end of the day", through !== null && through.getTime() === endOfDay(new Date("2025-03-31")).getTime());
  check("a date inside is locked", isLocked(new Date("2025-03-31T12:00:00"), through));
  check("the next day is not", !isLocked(new Date("2025-04-01T00:00:00"), through));
  const refused = await lockError(db, new Date("2025-06-01"), new Date("2025-02-01"));
  check("any locked date among several refuses", /closed through Mar 31, 2025/.test(refused ?? ""), refused ?? "null");
  // A bank posting late: three feed transactions dated inside the closed
  // period arrive after it was closed — a transfer's two halves and a vendor
  // the books have a rule for.
  const lateOut = await feedTxn("t3", "TRANSFER TO MEOW", -70000, "2025-02-10");
  const lateIn = await feedTxn("t4", "FROM BREX", 70000, "2025-02-10", { bank: meow, source: "MEOW_CHECKING" });
  const lateAcme = await feedTxn("t5", "ACME HOSTING", -1, "2025-02-01");
  const pairLocked = await pairTransfer(db, lateOut.id, lateIn.id);
  check("pairing inside the closed period is refused", !pairLocked.ok && /closed/.test(pairLocked.error), pairLocked.ok ? "paired" : pairLocked.error);
  const lateLine = await db.journalLine.findFirstOrThrow({ where: { journalEntryId: lateAcme.journalEntryId!, accountId: uncat.id } });
  // Each for being closed, in those words: refused for another reason, the
  // check would go on passing with the closed-period rule gone.
  const closedFor = (r: { ok: boolean; error?: string }) => !r.ok && /closed through Mar 31, 2025/.test(r.error ?? "");
  const recatLocked = await recategorizeLine(db, lateLine.id, software.id);
  check("re-categorising inside the closed period is refused", closedFor(recatLocked), err(recatLocked));
  // Two parts that total the row and would be a fine split in open books.
  const splitLocked = await splitTransaction(db, lateOut.id, [{ accountId: software.id, amountCents: 30000 }, { accountId: taxes.id, amountCents: 40000 }]);
  check("splitting inside the closed period is refused", closedFor(splitLocked) && (await linesOf(lateOut.journalEntryId!)).length === 2, err(splitLocked));
  const deleteLocked = await deleteEntry(db, lateAcme.journalEntryId!);
  check("deleting inside the closed period is refused", closedFor(deleteLocked), err(deleteLocked));
  const addLocked = await addTransaction(db, { direction: "OUT", date: new Date("2025-03-01"), description: "Late", amountCents: 100, fundsAccountId: brexCash.id, categoryAccountId: software.id });
  check("adding inside the closed period is refused", closedFor(addLocked), err(addLocked));
  check("reversing an entry inside the closed period is allowed (dated today)", (await reverseEntry(db, lateAcme.journalEntryId!)).ok);
  const pass1 = await recategorizeUncategorized(db);
  check("the post-sync pass leaves the closed period alone", pass1.recategorized === 0, String(pass1.recategorized));
  const lock = await booksLock(db);
  check("entries that landed in the closed period since are counted", lock?.landedSince === 3, String(lock?.landedSince));
  // A rebuild leaves the closed period exactly as it is (M19).
  const lockedEntryIds = (await db.transaction.findMany({ where: { id: { in: [lateOut.id, lateIn.id, lateAcme.id] } } })).map((t) => t.journalEntryId);
  const reversalId = revFeedR.ok ? revFeedR.reversedId : "";
  const r2 = await rebuildJournalEntries(db);
  check("a rebuild with the books closed reports what it left alone", r2.errors.length === 0 && r2.skippedLocked === 4, `${r2.skippedLocked} skipped, ${r2.errors.join("; ")}`);
  const revFeedAfter = await txnById(revFeed.id);
  const reversalAfter = await db.journalEntry.findUniqueOrThrow({ where: { id: reversalId } });
  check(
    "a reversed feed entry is left as it is, its reversal still against it (S38)",
    revFeedAfter.journalEntryId === revFeed.journalEntryId && reversalAfter.reversesId === revFeed.journalEntryId && r2.skippedReversed >= 1,
    `skippedReversed ${r2.skippedReversed}`
  );
  check("…so it can't be reversed a second time", !(await reverseEntry(db, revFeedAfter.journalEntryId!)).ok);
  check("…and the closed-period entries kept their ids", (await db.transaction.findMany({ where: { id: { in: [lateOut.id, lateIn.id, lateAcme.id] } } })).every((t) => lockedEntryIds.includes(t.journalEntryId)));
  check("…so nothing new 'landed since'", (await booksLock(db))?.landedSince === 3, String((await booksLock(db))?.landedSince));
  check("closing doesn't move the close back — that's a reopen (S48)", !(await closeBooks(db, new Date("2025-01-31"))).ok);
  check("…but next year's close extends it without reopening", (await closeBooks(db, new Date("2025-06-30"))).ok && (await booksLockedThrough(db))!.getTime() === endOfDay(new Date("2025-06-30")).getTime());
  const racing = await Promise.all([closeBooks(db, new Date("2025-09-30")), closeBooks(db, new Date("2025-07-31"))]);
  check(
    "two closes at once end on the later day, whichever writes last (R-L45)",
    racing[0].ok && (await booksLockedThrough(db))!.getTime() === endOfDay(new Date("2025-09-30")).getTime(),
    JSON.stringify(racing)
  );
  const extended = await booksLock(db);
  check("extending the close keeps what had landed before it (R-L45)", extended?.landedSince === 3, String(extended?.landedSince));
  await setBooksLock(db, new Date("2025-06-30"));
  check("…and a lock set afresh counts from zero", (await booksLock(db))?.landedSince === 0, String((await booksLock(db))?.landedSince));
  // A closed-period transaction filed wrong: reclassified by an entry dated
  // today, the bank untouched (S34).
  const lateVendor = await feedTxn("t6", "OLD VENDOR LLC", -2500, "2025-02-15");
  const reclassLine = (await linesOf(lateVendor.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  const bankBefore = await db.journalLine.aggregate({ where: { accountId: brexCash.id }, _sum: { debitCents: true, creditCents: true } });
  const reclassified = await reclassifyLine(db, reclassLine.id, software.id);
  const correcting = reclassified.ok && reclassified.entryId ? await linesOf(reclassified.entryId) : [];
  const bankAfter = await db.journalLine.aggregate({ where: { accountId: brexCash.id }, _sum: { debitCents: true, creditCents: true } });
  check(
    "a closed-period line is reclassified by an entry dated today, the bank untouched (S34)",
    reclassified.ok &&
      correcting.some((l) => l.accountId === software.id && l.debitCents === 2500) &&
      correcting.some((l) => l.accountId === uncat.id && l.creditCents === 2500) &&
      (await db.journalLine.findUniqueOrThrow({ where: { id: reclassLine.id } })).accountId === uncat.id &&
      Number(bankAfter._sum.creditCents) === Number(bankBefore._sum.creditCents),
    err(reclassified)
  );
  check("…and not onto a bank", !(await reclassifyLine(db, reclassLine.id, meow.id)).ok);
  // A second pick moves it from where it sits now, not from the original
  // again: the open correction is rewritten rather than stacked (re-sweep #2).
  const chainLines = () =>
    db.journalLine.findMany({
      where: { journalEntry: { clientReference: { startsWith: `reclass:${reclassLine.id}:` } } },
      select: { accountId: true, debitCents: true, creditCents: true },
    });
  const firstId = reclassified.ok ? reclassified.entryId : "";
  const reclassAgain = await reclassifyLine(db, reclassLine.id, fees.id);
  const afterAgain = await chainLines();
  check(
    "a second reclassify rewrites the open correction instead of stacking another",
    reclassAgain.ok && reclassAgain.entryId === firstId && afterAgain.length === 2 &&
      afterAgain.some((l) => l.accountId === fees.id && l.debitCents === 2500) &&
      afterAgain.some((l) => l.accountId === uncat.id && l.creditCents === 2500),
    JSON.stringify(afterAgain)
  );
  const retried = await reclassifyLine(db, reclassLine.id, fees.id);
  check("…a retry of the same pick books nothing", retried.ok && retried.entryId === firstId && (await chainLines()).length === 2);
  check("…the page reads where it sits now", (await reclassifiedTo(db, [reclassLine.id])).get(reclassLine.id)?.id === fees.id);
  const putBack = await reclassifyLine(db, reclassLine.id, uncat.id);
  check("…and putting it back drops the correction", putBack.ok && putBack.entryId === null && (await chainLines()).length === 0);
  const openVendor = await feedTxn("t7", "OPEN VENDOR LLC", -100, "2025-09-20");
  const openLine = (await linesOf(openVendor.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  check("an open-period line is recategorised, not reclassified", !(await reclassifyLine(db, openLine.id, fees.id)).ok);
  // Once a correction is itself closed, the next pick stacks a new one from
  // where the amount sits.
  const c1 = await reclassifyLine(db, reclassLine.id, software.id);
  await setBooksLock(db, new Date());
  // Two days on: a day past the lock wherever the company is (R-M16).
  const c2 = await reclassifyLine(db, reclassLine.id, fees.id, new Date(Date.now() + 2 * 86_400_000));
  const stacked = await chainLines();
  check(
    "a closed correction is followed by another from where it sits",
    c1.ok && c2.ok && c2.entryId !== (c1.ok ? c1.entryId : "") && stacked.length === 4 &&
      stacked.some((l) => l.accountId === software.id && l.creditCents === 2500) &&
      stacked.some((l) => l.accountId === fees.id && l.debitCents === 2500),
    JSON.stringify(stacked)
  );
  check("…and the original can't be reversed out from under it", !(await reverseEntry(db, lateVendor.journalEntryId!)).ok);
  check(
    "\"today\" is the company's day: 8 pm on Dec 31 in New York is Dec 31, not next year (R-M16)",
    (await companyToday(db, new Date("2027-01-01T01:00:00Z"))).getTime() === new Date("2026-12-31T00:00:00Z").getTime()
  );
  const octNight = await companyNow(db, new Date("2026-11-01T01:00:00Z"));
  check(
    "…and so is \"this month\" on a report: 9 pm in New York on Oct 31 is October (R-M17)",
    resolvePeriod(undefined, undefined, "month", "ytd", octNight).from.getTime() === new Date("2026-10-01T00:00:00Z").getTime() &&
      resolveAsOf(undefined, octNight).date.getUTCDate() === 31
  );
  const c2Entry = c2.ok && c2.entryId ? await db.journalEntry.findUniqueOrThrow({ where: { id: c2.entryId } }) : null;
  check("…and a correction is dated that day, at midnight", !!c2Entry && c2Entry.date.getUTCHours() === 0 && c2Entry.date.getUTCMinutes() === 0, String(c2Entry?.date.toISOString()));
  await setBooksLock(db, null);
  check("reopened", (await booksLockedThrough(db)) === null);
  check(
    "reopening folds the corrections into the line itself",
    (await db.journalLine.findUniqueOrThrow({ where: { id: reclassLine.id } })).accountId === fees.id && (await chainLines()).length === 0 && (await balanced(db))
  );
  // A correction reversed, the line reclassified again: deleting the first
  // one's reversal would stand both up (R-M13).
  await setBooksLock(db, new Date("2025-06-30"));
  const m13 = await feedTxn("t-m13", "M13 SUPPLIES CO", -4200, "2025-03-01");
  const m13Line = (await linesOf(m13.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  const m13First = await reclassifyLine(db, m13Line.id, fees.id);
  const m13Reversal = m13First.ok && m13First.entryId ? await reverseEntry(db, m13First.entryId) : null;
  const m13Second = await reclassifyLine(db, m13Line.id, software.id);
  const m13Delete = m13Reversal?.ok ? await deleteEntry(db, m13Reversal.reversedId) : null;
  check(
    "the reversal of a correction can't be deleted once a newer correction of the line stands (R-M13)",
    m13Second.ok && !!m13Delete && !m13Delete.ok && /twice/.test(err(m13Delete)),
    JSON.stringify({ m13First, m13Reversal, m13Second, m13Delete })
  );
  // Reversing or deleting a correction holds the line it corrects, as a
  // reclassify of that line does, so the two can't interleave.
  const m13SecondId = m13Second.ok ? m13Second.entryId! : "";
  const reverseHeld = await whileHeld({ lineIds: [m13Line.id] }, () => reverseEntry(db, m13SecondId));
  check("reversing a correction waits for an edit holding the line it corrects", reverseHeld.waited && reverseHeld.result.ok, JSON.stringify(reverseHeld));
  const deleteHeld = reverseHeld.result.ok
    ? await whileHeld({ lineIds: [m13Line.id] }, () => deleteEntry(db, (reverseHeld.result as { reversedId: string }).reversedId))
    : null;
  check("…and so does deleting its reversal", !!deleteHeld?.waited && deleteHeld.result.ok, JSON.stringify(deleteHeld));
  const lockedPending = await feedTxn("t-m18", "PENDING TAXI", 1900, "2025-03-05", { bank: card, source: "BREX_CARD", isPending: true });
  const lockedPendingLine = (await linesOf(lockedPending.journalEntryId!)).find((l) => l.accountId !== card.id)!;
  const pendingReclass = await reclassifyLine(db, lockedPendingLine.id, fees.id);
  check("a pending charge isn't reclassified: settling replaces its lines (R-M18)", !pendingReclass.ok && /pending/.test(err(pendingReclass)), err(pendingReclass));
  await setBooksLock(db, null);
  check("…and reopening still folds it whole", (await db.journalLine.findUniqueOrThrow({ where: { id: m13Line.id } })).accountId === software.id && (await balanced(db)));
  // The correction reversed before that nets to zero with its reversal; left
  // standing, deleting the reversal now would stand it up against an open line.
  const m13Leftovers = await db.journalEntry.count({
    where: { id: { in: [m13First.ok ? m13First.entryId ?? "" : "", m13Reversal?.ok ? m13Reversal.reversedId : ""] } },
  });
  check("…and takes a reversed correction with its reversal", m13Leftovers === 0, String(m13Leftovers));
  // Another late ACME line, not reversed: open books, so the pass applies the
  // rule to it — and still not to the reversed one above (S2).
  const lateAcme2 = await feedTxn("t5b", "ACME HOSTING", -2, "2025-02-02");
  const pass2 = await recategorizeUncategorized(db);
  check("…and the same pass now applies the rule", pass2.recategorized === 1 && (await linesOf(lateAcme2.journalEntryId!)).some((l) => l.accountId === software.id), String(pass2.recategorized));
  check("…but never to the reversed entry", (await linesOf((await txnById(lateAcme.id)).journalEntryId!)).some((l) => l.accountId === uncat.id));
  const pairOpen = await pairTransfer(db, lateOut.id, lateIn.id);
  check("…and the pair can be made", pairOpen.ok, err(pairOpen));
  const r3 = await rebuildJournalEntries(db);
  const pairRows = await db.transaction.findMany({ where: { id: { in: [lateOut.id, lateIn.id] } } });
  check("a rebuild unmatches a feed↔feed pair as one unit — both halves visible with entries", r3.errors.length === 0 && pairRows.every((t) => t.transferPairId === null && t.journalEntryId !== null), r3.errors.join("; "));
  check("the trial balance proves out after that rebuild", await balanced(db));

  console.log("\n— reports: archived accounts, a second fiscal year, the cash-flow sections (H1, H2, M1, M2) —");
  // A second fiscal year, so year-end and retained earnings have something to separate.
  await feedTxn("y2-1", "ACME HOSTING", -20000, "2026-02-10");
  await feedTxn("y2-2", "WIRE IN", 150000, "2026-02-12");
  const ye2025 = await yearEnd(db, 2025);
  const ye2026 = await yearEnd(db, 2026);
  const pnl2025 = await profitAndLoss(db, new Date(2025, 0, 1), endOfDay(new Date(2025, 11, 31)));
  const pnl2026 = await profitAndLoss(db, new Date(2026, 0, 1), endOfDay(new Date(2026, 11, 31)));
  // By month, clipped to the period at both ends, adds up to the P&L (S84).
  const mFrom = new Date(2026, 0, 15);
  const mTo = endOfDay(new Date(2026, 8, 10));
  const [monthly, flat] = await Promise.all([profitAndLossByMonth(db, mFrom, mTo), profitAndLoss(db, mFrom, mTo)]);
  check(
    "the P&L by month has a column per month and adds up to the period's P&L (S84)",
    monthly.months.length === 9 &&
      monthly.totals.net.reduce((s, x) => s + x, 0) === flat.netIncome &&
      monthly.expense.every((r) => r.total === (flat.expense.find((e) => e.id === r.id)?.amountCents ?? 0)),
    `${monthly.months.length} months, ${monthly.totals.net.reduce((s, x) => s + x, 0)} vs ${flat.netIncome}`
  );
  const byMonthCsv = await exportReport(db, SLUG, "pnl-by-month", { from: mFrom, to: mTo });
  check("…and exports with a column per month", /^Section,Code,Account,2026-01,.*,2026-09,Total\r\n/.test(byMonthCsv.csv), byMonthCsv.csv.slice(0, 120));
  check("year-end 2025 net income is the year's, not since inception (H2)", ye2025.pnl.netIncome === pnl2025.netIncome && ye2026.pnl.netIncome === pnl2026.netIncome && ye2026.pnl.netIncome !== pnl2025.netIncome + pnl2026.netIncome, `${ye2025.pnl.netIncome} / ${ye2026.pnl.netIncome}`);
  // Counted as "To review" counts: reversed entries and their reversals are
  // not waiting for anything (S47).
  const y2 = { gte: new Date(2026, 0, 1), lte: endOfDay(new Date(2026, 11, 31)) };
  const review2026 = (code: string) =>
    db.transaction.count({ where: { AND: [needsReview(null), { date: y2 }, { journalEntry: { lines: { some: { account: { code } } } } }] } });
  const [uncatOut2026, uncatIn2026] = await Promise.all([review2026("6900"), review2026("4990")]);
  check("year-end counts what's waiting for review, out and in separately (S47)", ye2026.uncategorized.out === uncatOut2026 && ye2026.uncategorized.in === uncatIn2026 && uncatIn2026 === 1, JSON.stringify(ye2026.uncategorized));
  const linesOn6900 = await db.journalLine.count({ where: { account: { code: "6900" }, journalEntry: { date: y2 } } });
  check("…which a reversed line no longer inflates", ye2026.uncategorized.out < linesOn6900, `${ye2026.uncategorized.out} vs ${linesOn6900} lines`);
  const jul30 = endOfDay(new Date(2026, 6, 30));
  const bs2026 = await balanceSheet(db, jul30);
  const pnlToJul = await profitAndLoss(db, new Date(2026, 0, 1), jul30);
  check("retained earnings = prior years' net income (M1)", bs2026.retainedEarningsCents === pnl2025.netIncome, `${bs2026.retainedEarningsCents} vs ${pnl2025.netIncome}`);
  check("current-year earnings = this year's net income to the as-of date", bs2026.currentYearEarningsCents === pnlToJul.netIncome, `${bs2026.currentYearEarningsCents} vs ${pnlToJul.netIncome}`);
  check("the balance sheet balances with the split", bs2026.balanced, String(bs2026.drift));
  // The books close at each year end (S4): the trial balance, the general
  // ledger and the account ledger agree with the P&L and the balance sheet.
  const tb2026 = await trialBalance(db, jul30);
  const tbRows = tb2026.sections.flatMap((sec) => sec.rows);
  const tbNet = tbRows.filter((r) => r.type === "INCOME" || r.type === "EXPENSE").reduce((sum, r) => sum + r.creditBal - r.debitBal, 0);
  check("the trial balance's income and expense are this year's, not since inception (S4)", tbNet === pnlToJul.netIncome, `${tbNet} vs ${pnlToJul.netIncome}`);
  const tbRetained = tbRows.find((r) => r.code === "3900");
  check("…and earlier years sit in retained earnings, as on the balance sheet", !!tbRetained && tbRetained.creditBal - tbRetained.debitBal === bs2026.retainedEarningsCents, JSON.stringify(tbRetained));
  check("…and it still ties", tb2026.balanced, `${tb2026.totalDebit} vs ${tb2026.totalCredit}`);
  // A closing entry someone books by hand — last year's profit moved onto
  // 3900 — would close the year a second time: every statement leaves it out
  // and stays as it was, on Jan 1 or on Dec 31 (A6-22, re-sweep #3).
  const [income4000, retained3900] = await Promise.all([acct("4000"), acct("3900")]);
  const pnl2025Before = pnl2025.netIncome;
  const glBefore = await generalLedger(db, new Date(2026, 0, 1), jul30);
  const closingOn = (date: Date) =>
    createJournalEntry(
      {
        date,
        memo: "Close 2025",
        lines:
          pnl2025.netIncome >= 0
            ? [{ accountId: income4000.id, debitCents: pnl2025.netIncome || 1 }, { accountId: retained3900.id, creditCents: pnl2025.netIncome || 1 }]
            : [{ accountId: retained3900.id, debitCents: -pnl2025.netIncome }, { accountId: income4000.id, creditCents: -pnl2025.netIncome }],
      },
      db
    );
  for (const [when, date] of [["Jan 1", new Date(2026, 0, 1)], ["Dec 31", new Date(2025, 11, 31, 12)]] as const) {
    const closingEntry = await closingOn(date);
    const [bsClosed, tbClosed, pnlClosed, pnl25Closed, glClosed, ledger3900] = await Promise.all([
      balanceSheet(db, jul30),
      trialBalance(db, jul30),
      profitAndLoss(db, new Date(2026, 0, 1), jul30),
      profitAndLoss(db, new Date(2025, 0, 1), endOfDay(new Date(2025, 11, 31))),
      generalLedger(db, new Date(2026, 0, 1), jul30),
      accountLedger(db, retained3900, new Date(2026, 0, 1), jul30, { take: 50 }),
    ]);
    const tbClosedRetained = tbClosed.sections.flatMap((sec) => sec.rows).find((r) => r.code === "3900");
    const closingsOf = (g: typeof glClosed) => g.sections.flatMap((sec) => sec.accounts).map((a) => `${a.account.code}:${a.closingCents}`).join(",");
    check(
      `a closing entry dated ${when} doesn't close the year twice — balance sheet, trial balance, P&L, ledgers`,
      pnl2025.netIncome !== 0 &&
        bsClosed.retainedEarningsCents === bs2026.retainedEarningsCents &&
        bsClosed.currentYearEarningsCents === bs2026.currentYearEarningsCents &&
        !!tbClosedRetained && tbClosedRetained.creditBal - tbClosedRetained.debitBal === bs2026.retainedEarningsCents &&
        pnlClosed.netIncome === pnlToJul.netIncome &&
        pnl25Closed.netIncome === pnl2025Before &&
        closingsOf(glClosed) === closingsOf(glBefore) &&
        ledger3900.closingCents === bs2026.retainedEarningsCents &&
        tbClosed.balanced && bsClosed.balanced,
      `${bsClosed.retainedEarningsCents}/${bs2026.retainedEarningsCents} ${pnlClosed.netIncome}/${pnlToJul.netIncome} ${pnl25Closed.netIncome}/${pnl2025Before} 3900 ${ledger3900.closingCents}`
    );
    // L65: the journal CSV keeps it, marked as the Journal page marks it.
    const journalClosed = await exportReport(db, SLUG, "journal", { from: new Date(2025, 11, 1), to: jul30 });
    const closingRows = journalClosed.csv.split("\r\n").filter((r) => r.includes(closingEntry.id));
    check(
      `…and the journal CSV marks the one dated ${when} as a closing entry`,
      closingRows.length === 2 && closingRows.every((r) => r.includes("Closing entry · not in the statements")),
      closingRows.join(" | ")
    );
    await db.journalEntry.delete({ where: { id: closingEntry.id } });
  }
  // What only looks like one stays in the statements (re-sweep #4): a CPA's
  // prior-period adjustment booked mid-year moves this year's P&L.
  const legal6200 = await acct("5850");
  const adjustment = await createJournalEntry(
    { date: new Date(2026, 5, 15), memo: "2025 legal fee posted in 2026", lines: [{ accountId: retained3900.id, debitCents: 50_000 }, { accountId: legal6200.id, creditCents: 50_000 }] },
    db
  );
  const pnlAdjusted = await profitAndLoss(db, new Date(2026, 0, 1), jul30);
  check(
    "a mid-year adjustment against 3900 is not a closing entry: this year's P&L moves by it",
    pnlAdjusted.netIncome === pnlToJul.netIncome + 50_000,
    `${pnlAdjusted.netIncome} vs ${pnlToJul.netIncome}`
  );
  await db.journalEntry.delete({ where: { id: adjustment.id } });
  // A reversal is judged by what it reverses (re-sweep #5): reversing a closing
  // entry — dated today — changes no statement, and the Jan-1 reversal of an
  // ordinary adjustment still counts.
  const throughToday = endOfDay(new Date());
  const ytdBefore = await profitAndLoss(db, new Date(2026, 0, 1), throughToday);
  const bsTodayBefore = await balanceSheet(db, throughToday);
  const closingAgain = await closingOn(new Date(2026, 0, 1));
  const reversedClosing = await reverseEntry(db, closingAgain.id);
  const [ytdAfter, bsTodayAfter] = await Promise.all([profitAndLoss(db, new Date(2026, 0, 1), throughToday), balanceSheet(db, throughToday)]);
  check(
    "reversing a closing entry changes no statement either",
    reversedClosing.ok && ytdAfter.netIncome === ytdBefore.netIncome &&
      bsTodayAfter.retainedEarningsCents === bsTodayBefore.retainedEarningsCents &&
      bsTodayAfter.currentYearEarningsCents === bsTodayBefore.currentYearEarningsCents,
    `${ytdAfter.netIncome}/${ytdBefore.netIncome} ${err(reversedClosing)}`
  );
  if (reversedClosing.ok) await db.journalEntry.delete({ where: { id: reversedClosing.reversedId } });
  await db.journalEntry.delete({ where: { id: closingAgain.id } });
  const midYear = await createJournalEntry(
    { date: new Date(2025, 5, 15), memo: "adjustment", lines: [{ accountId: retained3900.id, debitCents: 30_000 }, { accountId: legal6200.id, creditCents: 30_000 }] },
    db
  );
  const jan1Reversal = await db.journalEntry.create({
    data: {
      date: new Date(2026, 0, 1),
      memo: "Reversal of: adjustment",
      reversesId: midYear.id,
      lines: { create: [{ accountId: legal6200.id, debitCents: 30_000, creditCents: 0 }, { accountId: retained3900.id, debitCents: 0, creditCents: 30_000 }] },
    },
  });
  const pnlWithReversal = await profitAndLoss(db, new Date(2026, 0, 1), jul30);
  check(
    "…and a Jan-1 reversal of an ordinary adjustment still counts",
    pnlWithReversal.netIncome === pnlToJul.netIncome - 30_000,
    `${pnlWithReversal.netIncome} vs ${pnlToJul.netIncome}`
  );
  await db.journalEntry.deleteMany({ where: { id: { in: [jan1Reversal.id, midYear.id] } } });
  // A CPA's closing entry with the 3950 clean-up folded in can't be left out
  // whole without dropping the clean-up: it counts, and the Journal warns
  // (re-sweep #6).
  const obe3950 = await acct("3950");
  const withObe = await createJournalEntry(
    {
      date: new Date(2025, 11, 31),
      memo: "Close 2025, clear OBE",
      lines: [
        { accountId: income4000.id, debitCents: 10_000 },
        { accountId: retained3900.id, creditCents: 10_000 },
        { accountId: obe3950.id, debitCents: 5_000 },
        { accountId: retained3900.id, creditCents: 5_000 },
      ],
    },
    db
  );
  const obeMoved = (await balanceSheet(db, endOfDay(new Date(2025, 11, 31)))).equity.find((r) => r.code === "3950");
  check(
    "…but one that also clears 3950 counts whole, so the clean-up isn't lost",
    (await profitAndLoss(db, new Date(2025, 0, 1), endOfDay(new Date(2025, 11, 31)))).netIncome === pnl2025Before - 10_000 &&
      !(await closingEntryIds(db)).has(withObe.id),
    JSON.stringify(obeMoved)
  );
  await db.journalEntry.delete({ where: { id: withObe.id } });
  const gl2026 = await generalLedger(db, new Date(2026, 0, 1), jul30);
  const glSoftware = gl2026.sections.flatMap((sec) => sec.accounts).find((a) => a.account.code === "5000");
  check("the general ledger opens an expense account at zero on Jan 1 (absent when nothing moved since)", (glSoftware?.openingCents ?? 0) === 0, String(glSoftware?.openingCents));
  const glRetained = gl2026.sections.flatMap((sec) => sec.accounts).find((a) => a.account.code === "3900");
  check("…and opens 3900 with the earlier years' net income", !!glRetained && glRetained.openingCents === bs2026.retainedEarningsCents, String(glRetained?.openingCents));
  const glFull = await generalLedger(db, new Date(2025, 0, 1), jul30);
  const glCapped = await generalLedger(db, new Date(2025, 0, 1), jul30, { cap: 3 });
  const closings = (g: typeof glFull) => g.sections.flatMap((sec) => sec.accounts).map((a) => `${a.account.code}:${a.closingCents}`).join(",");
  check("a capped general ledger still closes every account on the period's balance (S20)", glCapped.truncated && closings(glCapped) === closings(glFull) && glCapped.lineTotal === glFull.lineTotal);
  check("…and names each line's other side", glFull.sections.flatMap((sec) => sec.accounts).flatMap((a) => a.lines).every((l) => l.contra.length > 0));
  // A period over a year end closes it, as the statements do (R-H8).
  const byCode = (g: typeof glFull) => new Map(g.sections.flatMap((sec) => sec.accounts).map((a) => [a.account.code, a]));
  const full = byCode(glFull);
  const ytd = byCode(gl2026);
  const pnlCodes = [...full.values()].filter((a) => a.account.type === "INCOME" || a.account.type === "EXPENSE").map((a) => a.account.code);
  check(
    "a general ledger from 2025 into 2026 closes each income and expense account on this year's balance, as the trial balance does (R-H8)",
    pnlCodes.length > 0 && pnlCodes.every((c) => full.get(c)!.closingCents === (ytd.get(c)?.closingCents ?? 0)),
    pnlCodes.map((c) => `${c}:${full.get(c)!.closingCents}/${ytd.get(c)?.closingCents ?? 0}`).join(",")
  );
  check(
    "…and 3900 on every earlier year's net income",
    full.get("3900")?.closingCents === ytd.get("3900")?.closingCents,
    `${full.get("3900")?.closingCents} vs ${ytd.get("3900")?.closingCents}`
  );
  const softwareClose = full.get("5000")?.lines.find((l) => l.yearEnd);
  check(
    "…the year end a line of its own, Dec 31, leaving the account at zero",
    !!softwareClose && softwareClose.date.getTime() === new Date(2025, 11, 31).getTime() && softwareClose.running === 0,
    JSON.stringify(softwareClose)
  );
  check(
    "…and every row of the trial balance agrees with the ledger through the same day",
    (await trialBalance(db, jul30)).sections
      .flatMap((sec) => sec.rows)
      .every((r) => {
        const a = full.get(r.code);
        return (a?.closingCents ?? 0) === signedBalanceCents(asAccountType(a?.account.type ?? "ASSET"), r.debitBal, r.creditBal);
      })
  );
  const swLedger = await accountLedger(db, software, new Date(2025, 0, 1), jul30, { take: 500 });
  check(
    "one account's ledger over the year end closes the same way, and says which year it closed",
    swLedger.closingCents === (ytd.get("5000")?.closingCents ?? 0) && swLedger.yearCloses.some((c) => c.year === 2025),
    JSON.stringify({ closing: swLedger.closingCents, closes: swLedger.yearCloses })
  );
  const last2025 = swLedger.lines.find((l) => l.date < new Date(2026, 0, 1));
  check(
    "…its last 2025 line's balance is 2025's, before the close",
    !!last2025 && last2025.balanceAfter === -(swLedger.yearCloses.find((c) => c.year === 2025)?.cents ?? NaN),
    JSON.stringify({ last2025: last2025?.balanceAfter, closes: swLedger.yearCloses })
  );
  const paged = await Promise.all(
    swLedger.lines.map((_, i) => accountLedger(db, software, new Date(2025, 0, 1), jul30, { take: 1, skip: i }))
  );
  check(
    "…and a page further in walks back over the year end to the same balances",
    paged.every((p, i) => p.lines[0]?.balanceAfter === swLedger.lines[i].balanceAfter)
  );
  const reLedger = await accountLedger(db, retained3900, new Date(2025, 0, 1), jul30, { take: 50 });
  check("…and 3900's takes 2025's net income in", reLedger.closingCents === ytd.get("3900")?.closingCents, String(reLedger.closingCents));
  // "All time" starts at FAR_PAST; the year ends before the books' first
  // entry are skipped, not each read, and the ledgers come out the same.
  const firstDay = (await db.journalEntry.findFirst({ orderBy: { date: "asc" }, select: { date: true } }))!.date;
  const booksBegin = new Date(firstDay.getFullYear(), 0, 1);
  const [glAll, glBooks] = await Promise.all([generalLedger(db, FAR_PAST, jul30), generalLedger(db, booksBegin, jul30)]);
  check(
    "an all-time general ledger is the one from the books' first January, year ends and all",
    glAll.sections.some((sec) => sec.accounts.some((a) => a.lines.some((l) => l.yearEnd))) && JSON.stringify(glAll.sections) === JSON.stringify(glBooks.sections),
    `${firstDay.toISOString()} · ${closings(glAll)} vs ${closings(glBooks)}`
  );
  const [swAll, swBooks, reAll, reBooks] = await Promise.all([
    accountLedger(db, software, FAR_PAST, jul30, { take: 500 }),
    accountLedger(db, software, booksBegin, jul30, { take: 500 }),
    accountLedger(db, retained3900, FAR_PAST, jul30, { take: 50 }),
    accountLedger(db, retained3900, booksBegin, jul30, { take: 50 }),
  ]);
  check(
    "…and so is one account's, an expense account's and 3900's",
    swAll.yearCloses.length > 0 && JSON.stringify(swAll) === JSON.stringify(swBooks) && JSON.stringify(reAll) === JSON.stringify(reBooks),
    JSON.stringify({ sw: [swAll.closingCents, swBooks.closingCents], re: [reAll.closingCents, reBooks.closingCents] })
  );
  check("an expense account's ledger opens the year at zero", (await openingBalance(db, software, new Date(2026, 0, 1))) === 0);
  check("…and carries this year's activity into a later date", (await openingBalance(db, software, new Date(2026, 2, 1))) === (await profitAndLoss(db, new Date(2026, 0, 1), new Date(2026, 2, 1, 0, 0, 0, -1))).expense.filter((r) => r.code === "5000").reduce((t, r) => t + r.amountCents, 0));
  // From Jan 1 the two sums an opening is made of are one; from any other day, two.
  const midJune = new Date(2026, 5, 15);
  const glMid = (await generalLedger(db, midJune, jul30)).sections.flatMap((sec) => sec.accounts);
  const ownOpenings = await Promise.all(glMid.map((a) => openingBalance(db, a.account, midJune)));
  check(
    "a general ledger from mid-June opens each account as its own ledger does, income and expense too",
    glMid.some((a) => (a.account.type === "INCOME" || a.account.type === "EXPENSE") && a.openingCents !== 0) &&
      glMid.every((a, i) => a.openingCents === ownOpenings[i]),
    glMid.map((a, i) => `${a.account.code}:${a.openingCents}/${ownOpenings[i]}`).join(",")
  );
  // Archive an account with lines: it must stay in every report (H1).
  const archived = await db.account.create({ data: { code: "5999", name: "Old Tools", type: "EXPENSE", normalBalance: "DEBIT" } });
  await feedTxn("arch-1", "OLD TOOL CO", -7700, "2026-03-03", { category: archived });
  await db.account.update({ where: { id: archived.id }, data: { isArchived: true } });
  const tbArch = await trialBalance(db, endOfDay(new Date(2026, 11, 31)));
  check("an archived account with a balance is still on the trial balance", tbArch.sections.some((sec) => sec.rows.some((r) => r.id === archived.id)) && tbArch.balanced);
  const bsArch = await balanceSheet(db, endOfDay(new Date(2026, 11, 31)));
  check("…and the balance sheet still balances", bsArch.balanced, String(bsArch.drift));
  const pnlArch = await profitAndLoss(db, new Date(2026, 0, 1), endOfDay(new Date(2026, 11, 31)));
  check("…and the P&L shows its expense", pnlArch.expense.some((r) => r.id === archived.id && r.amountCents === 7700));
  const glArch = await exportReport(db, SLUG, "general-ledger", { from: new Date(2026, 0, 1), to: endOfDay(new Date(2026, 11, 31)) });
  check("…and the GL export lists it", /5999,Old Tools,/.test(glArch.csv));
  // Cash flow: the card and Due to Founders are operating (M2).
  check("card paydowns file under operating", sectionFor({ type: "LIABILITY", code: "2000" }) === "operating" && sectionFor({ type: "LIABILITY", code: "2100" }) === "operating");
  check("a founder lending or being repaid is financing (S32)", sectionFor({ type: "LIABILITY", code: "2600" }) === "financing" && sectionFor({ type: "LIABILITY", code: "2700" }) === "financing");
  check("a SAFE files under financing, equipment under investing", sectionFor({ type: "EQUITY", code: "3200" }) === "financing" && sectionFor({ type: "ASSET", code: "1500" }) === "investing");
  check("a deposit or a prepaid is operating, not investing (S32)", sectionFor({ type: "ASSET", code: "1300" }) === "operating" && sectionFor({ type: "ASSET", code: "1400" }) === "operating");
  const cf = await cashFlow(db, new Date(2026, 0, 1), endOfDay(new Date(2026, 11, 31)));
  check("cash flow's opening + net change = closing", cf.openingCash + cf.netChange === cf.closingCash, `${cf.openingCash} + ${cf.netChange} vs ${cf.closingCash}`);
  const cfCsv = await exportReport(db, SLUG, "cash-flow", { from: new Date(2026, 0, 1), to: endOfDay(new Date(2026, 11, 31)) });
  check("the cash-flow CSV closes on the same figure", cfCsv.csv.includes(`Closing cash,${(cf.closingCash / 100).toFixed(2)}`));

  console.log("\n— runway (H3) —");
  check("no burn is infinite", formatRunway(runwayFor(100000, 0)) === "∞");
  check("no cash with burn is 'out of cash', not infinite", formatRunway(runwayFor(0, 5000)) === "Out of cash" && formatRunway(runwayFor(-100, 5000)) === "Out of cash");
  check("otherwise cash ÷ burn", formatRunway(runwayFor(100000, 20000)) === "5.0 mo");
  check("overdrawn is out of cash even when nothing is burning (A6-23)", runwayFor(-500, 0).kind === "out" && runwayFor(0, 0).kind === "infinite");
  // Young books (S5): a window divides by the months the books cover.
  const q3 = baselineWindow("3mo", new Date(2026, 9, 13));
  check("books older than the window cover all of it", coveredMonths(q3, new Date(2025, 0, 1)) === 3);
  const sixWeeks = coveredMonths(q3, new Date(2026, 7, 20));
  check("books six weeks old cover about 1.4 months of a 3-month window", sixWeeks > 1.3 && sixWeeks < 1.5, String(sixWeeks));
  check("…so $56k spent is ~$40k a month, not $19k", Math.abs((perMonth(5_600_000, sixWeeks) ?? 0) - 4_000_000) < 200_000, String(perMonth(5_600_000, sixWeeks)));
  check("under half a month there is no rate, and runway says so", perMonth(1000, 0.3) === null && formatRunway(runwayFor(100000, perMonth(1000, 0.3))) === "—");
  check("books that begin after the window cover none of it", coveredMonths(q3, new Date(2026, 9, 2)) === 0);
  // The card balance is spending burn already counted (S5).
  const owed = cardOwedCents([
    { id: "c", code: "2000", name: "Brex Card", description: null, type: "LIABILITY", currency: "USD", isCash: false, isArchived: false, taxLine: null, debitCents: 0, creditCents: 4_000_000, signedCents: 4_000_000 },
    { id: "d", code: "2600", name: "Due to Founders", description: null, type: "LIABILITY", currency: "USD", isCash: false, isArchived: false, taxLine: null, debitCents: 0, creditCents: 50_000, signedCents: 50_000 },
  ]);
  check("what's owed on the cards counts, a founder loan doesn't", owed === 4_000_000, String(owed));
  check("$100k cash, $40k on the card, $20k/mo burn is 3 months, not 5", formatRunway(runwayFor(10_000_000 - owed, 2_000_000)) === "3.0 mo");
  const jan = baselineWindow("ytd", new Date(2026, 0, 15));
  check("YTD in January falls back to all of last year", jan.from.getFullYear() === 2025 && jan.months === 12, JSON.stringify(jan));
  const jun = baselineWindow("ytd", new Date(2026, 5, 15));
  check("YTD in June is Jan–May", jun.months === 5 && jun.from.getMonth() === 0 && jun.to.getMonth() === 4);

  console.log("\n— secrets at rest (H13) —");
  const savedKey = process.env.BOOKS_DATA_KEY;
  try {
    delete process.env.BOOKS_DATA_KEY;
    resetDataKeyCache();
    await updateWorkspaceSettings(db, { wiseApiToken: "plain-token" });
    const rawPlain = (await db.workspaceSettings.findFirstOrThrow()).wiseApiToken;
    check("without a key, a token is stored as typed", rawPlain === "plain-token");
    check("…and read back as typed", (await workspaceSettings(db)).wiseApiToken === "plain-token");
    process.env.BOOKS_DATA_KEY = Buffer.alloc(32, 7).toString("base64");
    resetDataKeyCache();
    check("with a key, a plaintext row is still readable", (await workspaceSettings(db)).wiseApiToken === "plain-token");
    await updateWorkspaceSettings(db, { wiseApiToken: "secret-token", brexUserToken: "brex-token" });
    const rawEnc = await db.workspaceSettings.findFirstOrThrow();
    check("with a key, a token is stored encrypted", !!rawEnc.wiseApiToken && isEncrypted(rawEnc.wiseApiToken) && !rawEnc.wiseApiToken.includes("secret-token"));
    check("…and every token in the same write", !!rawEnc.brexUserToken && isEncrypted(rawEnc.brexUserToken));
    check("…and read back decrypted", (await workspaceSettings(db)).wiseApiToken === "secret-token");
    check("two encryptions of one value differ (fresh IV)", encryptSecret("x") !== encryptSecret("x") && decryptSecret(encryptSecret("x")) === "x");
    const tampered = rawEnc.wiseApiToken!.slice(0, -2) + (rawEnc.wiseApiToken!.endsWith("A") ? "BB" : "AA");
    let threw = false;
    try { decryptSecret(tampered, `${db.workspaceId}:wiseApiToken`); } catch { threw = true; }
    check("a tampered ciphertext is refused", threw);
    // Bound to its row and field (A1-20): copied anywhere else, it won't open.
    check("a token is written bound to its company and field", rawEnc.wiseApiToken!.startsWith("enc:v2:"));
    check("…and opens there", decryptSecret(rawEnc.wiseApiToken!, `${db.workspaceId}:wiseApiToken`) === "secret-token");
    const opensElsewhere = (context: string) => { try { decryptSecret(rawEnc.wiseApiToken!, context); return true; } catch { return false; } };
    check("…but not in another company's row, nor another field", !opensElsewhere(`other-company:wiseApiToken`) && !opensElsewhere(`${db.workspaceId}:brexUserToken`));
    check("an older unbound (v1) value still reads", decryptSecret(encryptSecret("legacy")) === "legacy");
    process.env.BOOKS_DATA_KEY = Buffer.alloc(32, 9).toString("base64");
    resetDataKeyCache();
    threw = false;
    try { await workspaceSettings(db); } catch { threw = true; }
    check("the wrong key fails loudly rather than returning garbage", threw);
    let lockRead = true;
    try { await booksLockedThrough(db); } catch { lockRead = false; }
    check("…but the books lock still reads — it never decrypts a token (S59)", lockRead);
    const shown = await workspaceSettingsForDisplay(db);
    check("…and Integrations is told which token can't be read, rather than throwing", shown.unreadable.includes("wiseApiToken"));
    delete process.env.BOOKS_DATA_KEY;
    resetDataKeyCache();
    threw = false;
    try { await workspaceSettings(db); } catch { threw = true; }
    check("an encrypted row with no key fails loudly", threw);
    // The seed runs in the migrate container, which has no key by design.
    threw = false;
    try { await ensureDefaultAccounts(db); } catch { threw = true; }
    check("…but the seed (ensureDefaultAccounts) needs no key and never reads the tokens", !threw);
  } finally {
    if (savedKey) process.env.BOOKS_DATA_KEY = savedKey; else delete process.env.BOOKS_DATA_KEY;
    resetDataKeyCache();
    await db.workspaceSettings.updateMany({ data: { wiseApiToken: null, brexUserToken: null } });
  }

  console.log("\n— the CSV exports —");
  const from = new Date(2025, 0, 1);
  const to = endOfDay(new Date(2025, 11, 31));
  const pnl = await exportReport(db, SLUG, "pnl", { from, to });
  check("P&L names the workspace and period", pnl.filename === "ledger-test-profit-and-loss-2025-01-01-to-2025-12-31.csv", pnl.filename);
  check("P&L lists the software line", /Expense,5000,Software & SaaS,/.test(pnl.csv));
  check("the P&L CSV and the P&L page agree on net income (M7)", pnl.csv.includes(`Net income,${(pnl2025.netIncome / 100).toFixed(2)}`), pnl.csv.split("\r\n").slice(-3).join(" | "));
  const bs = await exportReport(db, SLUG, "balance-sheet", { from, to });
  check("balance sheet balances", (() => {
    const total = bs.csv.match(/Total liabilities and equity,(-?[\d.]+)/)?.[1];
    const assets = bs.csv.match(/Total assets,(-?[\d.]+)/)?.[1];
    return !!total && total === assets;
  })(), bs.csv);
  const tb = await exportReport(db, SLUG, "trial-balance", { from, to });
  const totals = tb.csv.trim().split("\r\n").pop()!.split(",");
  check("trial balance totals agree", totals[3] === totals[4], totals.join(","));
  const gl = await exportReport(db, SLUG, "general-ledger", { from, to });
  const glOpens = gl.csv.match(/Opening balance/g)?.length ?? 0;
  check("general ledger opens and closes every account", glOpens > 0 && glOpens === (gl.csv.match(/Closing balance/g)?.length ?? 0), String(glOpens));
  // Walking the ledger a few accounts at a time changes nothing in the file (S91).
  const glChunks: string[] = [];
  const glWhole: string[] = [];
  for await (const c of generalLedgerCsv(db, from, to, 3)) glChunks.push(c);
  for await (const c of generalLedgerCsv(db, from, to, 1e9)) glWhole.push(c);
  check("the general ledger CSV is the same in small chunks as in one", glChunks.length > 2 && glChunks.join("") === glWhole.join("") && glWhole.join("") === gl.csv, `${glChunks.length} chunks`);
  const journal = await exportReport(db, SLUG, "journal", { from, to });
  const journalPaged: string[] = [];
  for await (const c of journalCsv(db, from, to, 2)) journalPaged.push(c);
  check("…and so is the journal, two entries a page", journalPaged.length > 2 && journalPaged.join("") === journal.csv, `${journalPaged.length} pages`);
  // A page starts after the last entry of the one before (date, created, id):
  // one a page walks every boundary, same-day entries included.
  const journalSingles: string[] = [];
  for await (const c of journalCsv(db, from, to, 1)) journalSingles.push(c);
  check("…and one entry a page", journalSingles.join("") === journal.csv, `${journalSingles.length} pages`);
  // The parts leave as they're made, not once the snapshot has ended: the
  // load balancer drops a download that sends nothing for 60 s.
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => (openGate = resolve));
  const streamed = snapshotParts<string>(db, async (_tx, emit) => {
    emit("first");
    await gate;
    emit("second");
  });
  const firstPart = await Promise.race([streamed.next(), new Promise<"waited">((resolve) => setTimeout(() => resolve("waited"), 5_000))]);
  openGate();
  const restParts: string[] = [];
  for await (const p of streamed) restParts.push(p);
  check("an export's parts leave as they're made, before its snapshot ends", firstPart !== "waited" && firstPart.value === "first" && restParts.join() === "second", JSON.stringify(firstPart));
  let tooLong: unknown = null;
  try {
    await exportReport(db, SLUG, "pnl-by-month", { from: new Date(2000, 1, 1), to: endOfDay(new Date(2099, 11, 31)) });
  } catch (e) {
    tooLong = e;
  }
  check("a P&L by month longer than one query can hold is refused in words, not a 500", tooLong instanceof ExportRefused && /months/.test(tooLong.message), String(tooLong));
  // One export per company at a time, and a few in all (SEC: the pool).
  const slotA = claimExport("verify-a");
  check("an export takes the company's slot: a second at once is refused", slotA.ok && !claimExport("verify-a").ok);
  const slotB = claimExport("verify-b");
  const slotC = claimExport("verify-c");
  const slotD = claimExport("verify-d");
  check("…and past a few in all, another company's is refused too", slotB.ok && slotC.ok && !slotD.ok && /exports/.test(slotD.ok ? "" : slotD.error));
  if (slotA.ok) slotA.release();
  const slotD2 = claimExport("verify-d");
  check("…until one is given back", slotD2.ok);
  const stale = claimExport("verify-a", Date.now() + 16 * 60_000);
  check("…and a slot never given back is let go after a while", stale.ok);
  for (const slot of [slotB, slotC, slotD2, stale]) if (slot.ok) slot.release();
  check(
    "journal labels a hand-added transaction Manual, with the memo someone wrote beside the description (A5-26)",
    /Registered agent,"Registered agent, paid personally",Manual,5850/.test(journal.csv)
  );
  check("a cell that looks like a formula is disarmed, a negative amount is not", toCsv([["=SUM(A1)", "a,b", 'say "hi"', "-12.50", "-refund"]]) === `'=SUM(A1),"a,b","say ""hi""",-12.50,'-refund\r\n`);
  check("4950 exists for cross-currency differences", fx.type === "INCOME");

  console.log("\n— paperwork follows its transaction (S1) —");
  const pdf = new TextEncoder().encode("%PDF-1.4 receipt");
  const docsOn = (transactionId: string) => db.document.count({ where: { transactionId } });
  const res = { pendingRemoved: 0, errors: [] as string[] };
  // A pending card charge with a receipt; it settles for a little more (a tip)
  // under a new id, and the next sync prunes the pending row.
  const pendingLunch = await feedTxn("p-lunch", "SWEETGREEN 123", 4200, "2026-09-02T19:30:00Z", { bank: card, source: "BREX_CARD", isPending: true });
  check("a receipt can be attached to a pending charge", (await attachDocument(db, { transactionId: pendingLunch.id, filename: "lunch.pdf", bytes: pdf, uploadedByUserId: null })).ok);
  const settledLunch = await feedTxn("s-lunch", "SWEETGREEN 123", 5000, "2026-09-04", { bank: card, source: "BREX_CARD" });
  // Settled against a fixed clock: a held row is only reunited with its
  // settled twin for 45 days, and these rows are dated.
  const clock = new Date("2026-09-30T12:00:00Z");
  await settlePendingCardRows(db, new Set(), res, clock);
  check("settling moves the receipt to the settled row", (await docsOn(settledLunch.id)) === 1, String(await docsOn(settledLunch.id)));
  check("…and the pending row and its entry are gone", (await db.transaction.findUnique({ where: { id: pendingLunch.id } })) === null && (await db.journalEntry.findUnique({ where: { id: pendingLunch.journalEntryId! } })) === null);
  // One whose settled row hasn't posted yet: held on a hidden row, then moved.
  const pendingHotel = await feedTxn("p-hotel", "MARRIOTT SFO", 30000, "2026-09-05T02:00:00Z", { bank: card, source: "BREX_CARD", isPending: true });
  await attachDocument(db, { transactionId: pendingHotel.id, filename: "folio.pdf", bytes: pdf, uploadedByUserId: null });
  await settlePendingCardRows(db, new Set(), res, clock);
  const held = await db.transaction.findUnique({ where: { id: pendingHotel.id } });
  check("with nothing settled yet, the receipt is held on a hidden row with no entry", !!held && held.isIgnored && held.journalEntryId === null && (await docsOn(pendingHotel.id)) === 1);
  const settledHotel = await feedTxn("s-hotel", "MARRIOTT SFO", 31200, "2026-09-07", { bank: card, source: "BREX_CARD" });
  await settlePendingCardRows(db, new Set(), res, clock);
  check("…and moves once the settled row arrives", (await docsOn(settledHotel.id)) === 1 && (await db.transaction.findUnique({ where: { id: pendingHotel.id } })) === null);
  check("settling reported no errors", res.errors.length === 0, res.errors.join("; "));
  // The Expenses pull failing for good (a token without its scope): recent
  // pending charges stay, old ones leave rather than double the settled (S39).
  const oldPending = await feedTxn("p-old", "LINEAR APP", 8000, "2026-09-01", { bank: card, source: "BREX_CARD", isPending: true });
  const newPending = await feedTxn("p-new", "NOTION LABS", 1600, "2026-09-25", { bank: card, source: "BREX_CARD", isPending: true });
  await pruneStalePendingCardRows(db, res, 14, clock);
  check(
    "a pending charge past 14 days goes when the pull can't vouch for it; a recent one stays (S39)",
    (await db.transaction.findUnique({ where: { id: oldPending.id } })) === null && (await db.transaction.findUnique({ where: { id: newPending.id } })) !== null
  );
  await pruneStalePendingCardRows(db, res, 0);
  check("…and disconnecting Brex takes every pending charge with it", (await db.transaction.count({ where: { source: "BREX_CARD", isPending: true, isIgnored: false } })) === 0);
  // A pending charge inside the closed period (R-M35, S29).
  await setBooksLock(db, new Date("2026-08-31"));
  const closedDeclined = await feedTxn("p-closed-1", "DECLINED VENDOR", 7000, "2026-08-20", { bank: card, source: "BREX_CARD", isPending: true });
  await settlePendingCardRows(db, new Set(), res, clock);
  const declinedRow = await db.transaction.findUnique({ where: { id: closedDeclined.id } });
  const declinedReversal = await db.journalEntry.findFirst({ where: { reversesId: closedDeclined.journalEntryId! } });
  check(
    "a pending charge in the closed period that never settled stays there, reversed by an entry dated today",
    !!declinedRow?.isIgnored &&
      (await db.journalEntry.findUnique({ where: { id: closedDeclined.journalEntryId! } })) !== null &&
      !!declinedReversal && declinedReversal.date.getTime() > new Date("2026-08-31T23:59:59Z").getTime(),
    JSON.stringify({ declinedRow, declinedReversal })
  );
  const closedSettling = await feedTxn("p-closed-2", "FIGMA", 4500, "2026-08-22", { bank: card, source: "BREX_CARD", isPending: true });
  await feedTxn("s-closed-2", "FIGMA", 4500, "2026-08-22", { bank: card, source: "BREX_CARD" });
  await settlePendingCardRows(db, new Set(), res, clock);
  check("…one whose settled row took its place goes, as before", (await db.transaction.findUnique({ where: { id: closedSettling.id } })) === null);
  check("…without an error", res.errors.length === 0, res.errors.join("; "));
  await setBooksLock(db, null);
  // Deleting a hand-added transaction would cascade its files away.
  const handAdded = await addTransaction(db, { direction: "OUT", date: new Date("2026-09-10"), description: "Notary", amountCents: 2500, fundsAccountId: brexCash.id, categoryAccountId: taxes.id });
  const handTxn = handAdded.ok ? await db.transaction.findFirstOrThrow({ where: { description: "Notary" } }) : null;
  if (handTxn) await attachDocument(db, { transactionId: handTxn.id, filename: "notary.pdf", bytes: pdf, uploadedByUserId: null });
  const delWithFile = handTxn ? await deleteEntry(db, handTxn.journalEntryId!) : { ok: true as const };
  check("a hand-added transaction with a file attached can't be deleted", !delWithFile.ok && /attached/.test(delWithFile.ok ? "" : delWithFile.error), err(delWithFile));
  // Nor a feed row's: its tombstone would hide the file without a word.
  const feedDelWithFile = await deleteEntry(db, (await txnById(settledLunch.id)).journalEntryId!);
  check("…nor a feed row with one", !feedDelWithFile.ok && /attached/.test(err(feedDelWithFile)) && !(await txnById(settledLunch.id)).isIgnored, err(feedDelWithFile));
  // A transfer's hidden half hands its paperwork to the half on screen.
  const docWireOut = await feedTxn("w-out", "Transfer to Meow", -90000, "2026-09-12");
  const docWireIn = await feedTxn("w-in", "Transfer from Brex", 90000, "2026-09-12", { bank: meow, source: "MEOW_CHECKING" });
  await attachDocument(db, { transactionId: docWireIn.id, filename: "wire.pdf", bytes: pdf, uploadedByUserId: null });
  const docPaired = await pairTransfer(db, docWireOut.id, docWireIn.id);
  check("pairing moves the hidden half's paperwork to the visible one", docPaired.ok && (await docsOn(docWireOut.id)) === 1 && (await docsOn(docWireIn.id)) === 0, err(docPaired));
  check("the trial balance proves out", await balanced(db));

  console.log("\n— a bank without a feed is cash (S7) —");
  check("an asset can be created as a bank account", (await createAccount(db, { code: "1100", name: "Mercury Checking", type: "ASSET", bank_account: true })).ok);
  check("a liability can't be one", !(await createAccount(db, { code: "2100", name: "Ramp", type: "LIABILITY", bank_account: true })).ok);
  check("a code outside its type's range is refused", !(await createAccount(db, { code: "1200", name: "Rent", type: "EXPENSE" })).ok);
  const mercury = await acct("1100");
  const cashBefore = (await overviewFigures(db, new Date())).cashOnHand;
  const mercuryIn = await addTransaction(db, { direction: "IN", date: new Date("2026-09-01"), description: "Opening Mercury deposit", amountCents: 1_000_000, fundsAccountId: mercury.id, categoryAccountId: founders.id });
  check("money can be added through it by hand", mercuryIn.ok, err(mercuryIn));
  check("…and its balance is cash on hand", (await overviewFigures(db, new Date())).cashOnHand === cashBefore + 1_000_000);
  const cfMercury = await cashFlow(db, new Date("2026-09-01"), endOfDay(new Date("2026-09-30")));
  check("…and the cash-flow statement doesn't file it as investing", !cfMercury.rows.investing.some((r) => r.code === "1100"));
  check("a feed's own account stays a bank", !(await updateAccount(db, { id: brexCash.id, code: "1010", name: brexCash.name, bank_account: false })).ok);
  {
    const clearing =
      (await db.account.findFirst({ where: { code: "1095" } })) ??
      (await db.account.create({ data: { code: "1095", name: "Ramp Clearing", type: "ASSET", normalBalance: "DEBIT", isCash: false } }));
    const rampRow = await db.transaction.create({
      data: { externalId: "ramp_payment_l48", source: "RAMP_PAYMENT", date: new Date("2026-09-02"), description: "Ramp payment", amountCents: 1000 },
    });
    const marked = await updateAccount(db, { id: clearing.id, code: "1095", name: clearing.name, bank_account: true });
    check("Ramp's 1095 can't be marked a bank once Ramp books there (R-L48)", !marked.ok && /clear/.test(err(marked)), err(marked));
    const rampCard =
      (await db.account.findFirst({ where: { code: "2010" } })) ??
      (await db.account.create({ data: { code: "2010", name: "Ramp Card", type: "LIABILITY", normalBalance: "CREDIT" } }));
    await db.workspaceSettings.updateMany({ data: { rampClientSecret: "test-not-real" } });
    const paidByHand = await addTransaction(db, { direction: "OUT", date: new Date("2026-09-02"), description: "Ramp payment", amountCents: 1000, fundsAccountId: brexCash.id, categoryAccountId: rampCard.id });
    check("while Ramp is connected, a card payment can't be added by hand: Ramp books it (R-L49)", !paidByHand.ok && /pay the card twice/.test(err(paidByHand)), err(paidByHand));
    await db.workspaceSettings.updateMany({ data: { rampClientSecret: null } });
    await db.transaction.delete({ where: { id: rampRow.id } });
  }

  console.log("\n— a category is never the money's own bank (S3) —");
  const vendorPay = await feedTxn("b-own", "SOME VENDOR LLC", -4000, "2026-09-03");
  const vendorLine = (await linesOf(vendorPay.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  const ontoOwn = await recategorizeLine(db, vendorLine.id, brexCash.id);
  check("categorising a Brex outflow as Brex Checking is refused", !ontoOwn.ok && /moved through/.test(err(ontoOwn)), err(ontoOwn));
  await db.workspaceSettings.updateMany({ data: { meowApiKey: "connected-for-test" } });
  const ontoFed = await recategorizeLine(db, vendorLine.id, meow.id);
  check("…and as a connected bank (its own feed books that side)", !ontoFed.ok && /Match transfer/.test(err(ontoFed)), err(ontoFed));
  await db.workspaceSettings.updateMany({ data: { meowApiKey: null } });
  check("…but a bank with no feed connected is fine", (await recategorizeLine(db, vendorLine.id, meow.id)).ok);
  const manualJournalLine = (await linesOf(meowOut.id))[0];
  check("a hand-typed journal entry's line isn't re-categorised from Transactions", !(await recategorizeLine(db, manualJournalLine.id, software.id)).ok);
  const moved = await addTransaction(db, { direction: "OUT", date: new Date("2026-09-04"), description: "Brex to Meow by hand", amountCents: 7000, fundsAccountId: brexCash.id, categoryAccountId: meow.id });
  const movedTxn = moved.ok ? await db.transaction.findUniqueOrThrow({ where: { id: moved.id }, include: { journalEntry: { include: { lines: { include: { account: true } } } } } }) : null;
  check("a hand-added move between banks reads from the bank it left", !!movedTxn && pickBankLine("MANUAL", movedTxn.journalEntry!.lines, movedTxn.amountCents)?.accountId === brexCash.id);
  await db.workspaceSettings.updateMany({ data: { meowApiKey: "connected-for-test" } });
  const movedToFed = await addTransaction(db, { direction: "OUT", date: new Date("2026-09-04"), description: "Brex to Meow by hand again", amountCents: 7000, fundsAccountId: brexCash.id, categoryAccountId: meow.id });
  await db.workspaceSettings.updateMany({ data: { meowApiKey: null } });
  check("…but not into a bank whose feed is connected: that feed books its side", !movedToFed.ok && /Match transfer/.test(err(movedToFed)), err(movedToFed));

  console.log("\n— founder money can be taught (S6) —");
  const safeWire = await feedTxn("f-safe", "ACME VENTURES SAFE", 2_500_000, "2026-09-08");
  const safeLine = (await linesOf(safeWire.journalEntryId!)).find((l) => l.accountId === uncatIn.id)!;
  const safeTaught = await recategorizeLine(db, safeLine.id, safe.id);
  check("a SAFE wire moved to 3200 teaches a rule for that investor", safeTaught.ok && safeTaught.learned, JSON.stringify(safeTaught));
  const repay = await feedTxn("f-repay", "REIMBURSE JANE ROE", -12_000, "2026-09-09");
  const repayLine = (await linesOf(repay.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  const repayTaught = await recategorizeLine(db, repayLine.id, founders.id);
  check("…and a repayment moved to 2600 teaches one too", repayTaught.ok && repayTaught.learned, JSON.stringify(repayTaught));

  console.log("\n— one sync per company, across processes (S43) —");
  const outer = await withSyncLock(db, async () => (await withSyncLock(db, async () => "inner ran")).busy);
  check("a second sync while one holds the lease is told it's busy", !outer.busy && outer.value === true);
  check("…and the lease is released when it's done", !(await withSyncLock(db, async () => 1)).busy);
  await db.workspaceSettings.updateMany({ data: { syncingSince: new Date(Date.now() - 20 * 60_000) } });
  check("a lease left by a sync that died is taken over after 15 minutes", !(await withSyncLock(db, async () => 1)).busy);
  // A long sync renews its lease (R-M31).
  const lease: { claimed?: Date | null; renewed?: Date | null } = {};
  await withSyncLock(
    db,
    async () => {
      lease.claimed = (await db.workspaceSettings.findFirstOrThrow({ select: { syncingSince: true } })).syncingSince;
      await new Promise((r) => setTimeout(r, 400));
      lease.renewed = (await db.workspaceSettings.findFirstOrThrow({ select: { syncingSince: true } })).syncingSince;
    },
    100
  );
  check("a sync that runs on renews its lease", !!lease.claimed && !!lease.renewed && lease.renewed.getTime() > lease.claimed.getTime(), JSON.stringify(lease));
  check("…and releases it when done", (await db.workspaceSettings.findFirstOrThrow({ select: { syncingSince: true } })).syncingSince === null);
  // A sync whose lease was taken over doesn't clear the new holder's (R-M31).
  const taken = new Date(Date.now() - 60_000);
  await withSyncLock(db, async () => {
    await db.workspaceSettings.updateMany({ data: { syncingSince: taken } });
  });
  const leaseAfter = (await db.workspaceSettings.findFirstOrThrow({ select: { syncingSince: true } })).syncingSince;
  check("a sync that lost its lease leaves the new holder's in place", leaseAfter?.getTime() === taken.getTime(), String(leaseAfter));
  await db.workspaceSettings.updateMany({ data: { syncingSince: null } });

  console.log("\n— the seed's top-up leaves a founder's chart alone (S60) —");
  await db.account.deleteMany({ where: { code: { in: ["5600", "5250"] }, lines: { none: {} } } });
  await ensureDefaultAccounts(db);
  check("a default the founder deleted isn't put back", (await db.account.count({ where: { code: "5600" } })) === 0);
  await db.workspaceSettings.updateMany({ data: { chartVersion: 0 } });
  await ensureDefaultAccounts(db);
  check(
    "a company made before a default existed gets it once",
    (await db.account.count({ where: { code: "5250" } })) === 1 &&
      (await db.account.count({ where: { code: "5600" } })) === 0 &&
      (await db.workspaceSettings.findFirstOrThrow()).chartVersion === CHART_VERSION
  );

  console.log("\n— books against the bank (S8, S9) —");
  await ensureDefaultAccounts(db); // 3950 Opening Balance Equity, for a workspace made before it existed
  const mercuryRow = (await reconciliation(db)).find((r) => r.code === "1100");
  check("a bank with no balance feed is listed with no bank figure", !!mercuryRow && mercuryRow.bankCents === null && mercuryRow.differenceCents === null);
  const opening = await bookOpeningBalance(db, { accountId: mercury.id, date: new Date("2026-08-31"), statementCents: 250_000 });
  check("matching it to a statement books the difference against 3950", opening.ok && opening.differenceCents === 250_000, err(opening));
  check("…and asking again says it already matches", !(await bookOpeningBalance(db, { accountId: mercury.id, date: new Date("2026-08-31"), statementCents: 250_000 })).ok);
  const openingTwice = await Promise.all([1, 2].map(() => bookOpeningBalance(db, { accountId: mercury.id, date: new Date("2026-08-31"), statementCents: 300_000 })));
  check("two clicks at once book the difference once", openingTwice.filter((r) => r.ok).length === 1, JSON.stringify(openingTwice));
  for (const r of openingTwice) {
    if (!r.ok) continue;
    await db.journalLine.deleteMany({ where: { journalEntryId: r.entryId } });
    await db.journalEntry.delete({ where: { id: r.entryId } });
  }
  const cfOpening = await cashFlow(db, new Date("2026-08-01"), endOfDay(new Date("2026-08-31")));
  check(
    "the cash-flow statement takes an opening balance as where cash starts, not money raised (R-M25)",
    !Object.values(cfOpening.rows).flat().some((r) => r.code === "3950") && cfOpening.openingCash + cfOpening.netChange === cfOpening.closingCash,
    JSON.stringify(cfOpening.rows.financing)
  );
  check("an opening balance isn't for a non-bank account", !(await bookOpeningBalance(db, { accountId: software.id, date: new Date("2026-08-31"), statementCents: 1 })).ok);
  // Brex says 1010 holds $10,000 more than the books: history from before the import.
  const brexBooks = (await reconciliation(db)).find((r) => r.code === "1010")?.booksCents ?? 0;
  await db.workspaceSettings.updateMany({
    data: { reportedBalances: { [brexCash.id]: { cents: brexBooks + 1_000_000, currency: "USD", asOf: new Date().toISOString() } } },
  });
  const brexRow = (await reconciliation(db)).find((r) => r.code === "1010");
  check("a bank's reported balance sits beside the books' with the difference", brexRow?.differenceCents === 1_000_000, JSON.stringify(brexRow));
  const fromBank = await bookOpeningFromReported(db, brexCash.id);
  check("one click books it the day before the first imported row", fromBank.ok && fromBank.differenceCents === 1_000_000, err(fromBank));
  check("…after which the books match the bank", (await reconciliation(db)).find((r) => r.code === "1010")?.differenceCents === 0);
  check("the trial balance proves out", await balanced(db));
  check("money typed as text parses strictly", parseMoneyInput("1,234.50") === 123450 && parseMoneyInput("$12") === 1200 && parseMoneyInput("12abc") === null && parseMoneyInput("1.234,50") === null && parseMoneyInput("1e5") === null && parseMoneyInput("10.005") === null && parseMoneyInput("(50.00)") === null && parseMoneyInput("(50.00)", { allowNegative: true }) === -5000);

  console.log("\n— Meow's balance, read on every sync —");
  {
    const before = await db.workspaceSettings.findFirstOrThrow({ select: { reportedBalances: true } });
    const realFetch = globalThis.fetch;
    const deposit = (accountId: string, currencyCode: string) => ({ depositAccount: { accountId, currency: { currencyCode } } });
    const asked: string[] = [];
    let rowsFail = false;
    const answers: Record<string, () => Response | Promise<Response>> = {};
    const balance = (currentBalance: number | null) => () => Response.json({ depositAccount: { currentBalance, availableBalance: 1 } });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname.replace("/v1/accounts", "");
      if (path === "") return Response.json({ accounts: [deposit("chk", "USD"), deposit("sav", "USD"), deposit("eur", "EUR")] });
      if (path.endsWith("/transactions")) return rowsFail ? Response.json({ message: "no" }, { status: 400 }) : Response.json({ transactions: [] });
      asked.push(path);
      return answers[path]();
    }) as typeof fetch;
    const sync = async () => syncProvider(db, "meow", await workspaceSettings(db));
    const meowRow = async () => (await reconciliation(db)).find((r) => r.code === "1020");
    const brexStays = async () => (await reconciliation(db)).find((r) => r.code === "1010")?.bankCents === brexBooks + 1_000_000;
    try {
      await updateWorkspaceSettings(db, { meowApiKey: "fixture-meow-key", meowEntityId: null, meowLastSyncAt: null });
      Object.assign(answers, { "/chk": balance(1234.56), "/sav": balance(0.1) });
      await sync();
      check("1020's bank figure is the sum of the dollar accounts' posted balances", (await meowRow())?.bankCents === 123_466, JSON.stringify(await meowRow()));
      check("…the account in euros isn't asked about, nor counted", asked.sort().join() === "/chk,/sav", asked.join());
      check("…and another bank's figure is kept", await brexStays());

      Object.assign(answers, { "/chk": balance(0), "/sav": balance(0) });
      await sync();
      check("an empty account is a balance of zero, not a missing one", (await meowRow())?.bankCents === 0, JSON.stringify(await meowRow()));

      answers["/sav"] = balance(null);
      const noScope = await sync();
      check("a key without accounts:balances: no figure rather than part of one or an old one", ((await meowRow())?.bankCents ?? null) === null, JSON.stringify(await meowRow()));
      check("…which isn't a sync error, and leaves another bank's figure", !noScope?.meow?.errors.some((e) => /balance/i.test(e)) && (await brexStays()), JSON.stringify(noScope?.meow?.errors));

      answers["/sav"] = balance(5);
      await sync();
      answers["/sav"] = () => Response.json({ message: "account is closed" }, { status: 404 });
      const failed = await sync();
      check("a balance that can't be read takes the old figure out and doesn't hold the sync back", ((await meowRow())?.bankCents ?? null) === null && !!failed?.meow?.fetchedThrough, JSON.stringify(failed?.meow));

      answers["/sav"] = balance(5);
      await sync();
      rowsFail = true;
      const noRows = await sync();
      rowsFail = false;
      check("rows that couldn't be fetched: no figure, so what they'd book isn't offered as an opening balance", ((await meowRow())?.bankCents ?? null) === null && noRows?.meow?.fetchedThrough === null, JSON.stringify(noRows?.meow));

      answers["/sav"] = balance(5);
      await sync();
      answers["/sav"] = () => new Promise<Response>(() => {});
      const wait = meowBalanceWait.ms;
      meowBalanceWait.ms = 50;
      const stalled = await sync().finally(() => (meowBalanceWait.ms = wait));
      check("a balance that never answers doesn't hold the sync up: no figure, and the cursor moves", ((await meowRow())?.bankCents ?? null) === null && !!stalled?.meow?.fetchedThrough, JSON.stringify(stalled?.meow));

      answers["/sav"] = async () => {
        await updateWorkspaceSettings(db, { meowApiKey: "another-key" });
        return balance(5)();
      };
      await sync();
      check("a key replaced while the sync ran writes no balance", ((await meowRow())?.bankCents ?? null) === null, JSON.stringify(await meowRow()));
    } finally {
      globalThis.fetch = realFetch;
      await db.workspaceSettings.updateMany({
        data: { reportedBalances: before.reportedBalances ?? {}, meowApiKey: null, meowLastSyncAt: null, meowLastAttemptAt: null, meowLastError: null },
      });
    }
  }

  console.log("\n— a move between two accounts at one bank is a transfer (S12) —");
  const toVault = await feedTxn("v-out", "TRANSFER TO VAULT", -300_000, "2026-09-16");
  const intoVault = await feedTxn("v-in", "TRANSFER FROM PRIMARY", 300_000, "2026-09-16");
  await db.transaction.update({ where: { id: toVault.id }, data: { providerAccountId: "cash_primary" } });
  await db.transaction.update({ where: { id: intoVault.id }, data: { providerAccountId: "cash_vault" } });
  check("two Brex cash accounts' halves are candidates for each other", (await transferCandidatesFor(db, toVault.id)).some((c) => c.id === intoVault.id));
  const vaultPair = await pairTransfer(db, toVault.id, intoVault.id);
  check("…and pair, though both sit on 1010", vaultPair.ok, err(vaultPair));
  const sameAcctOut = await feedTxn("s-out", "TRANSFER OUT", -1_000, "2026-09-17");
  const sameAcctIn = await feedTxn("s-in", "TRANSFER IN", 1_000, "2026-09-17");
  await db.transaction.updateMany({ where: { id: { in: [sameAcctOut.id, sameAcctIn.id] } }, data: { providerAccountId: "cash_primary" } });
  check("two halves on the very same bank account still can't pair", !(await pairTransfer(db, sameAcctOut.id, sameAcctIn.id)).ok);
  check("the trial balance proves out", await balanced(db));

  console.log("\n— sweeps leave reversed entries alone (S2) —");
  const dupe = await feedTxn("r-dupe", "FIGMA INC", -1500, "2026-09-15");
  const dupeLine = (await linesOf(dupe.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  check("an uncategorised feed entry can be reversed", (await reverseEntry(db, dupe.journalEntryId!)).ok);
  const sibling = await feedTxn("r-sib", "FIGMA INC", -1500, "2026-09-20");
  const sibLine = (await linesOf(sibling.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  const taught = await recategorizeLine(db, sibLine.id, software.id);
  check("teaching a rule from a sibling works", taught.ok, err(taught));
  check("…but the learned rule's sweep leaves the reversed entry in Uncategorized", (await db.journalLine.findUniqueOrThrow({ where: { id: dupeLine.id } })).accountId === uncat.id);
  await recategorizeUncategorized(db);
  check("…and so does the post-sync pass", (await db.journalLine.findUniqueOrThrow({ where: { id: dupeLine.id } })).accountId === uncat.id);

  // Rows made by the sections below are taken out again, so the counts further down see none of them.
  const dropRows = async (rows: Array<{ id: string; journalEntryId: string | null }>) => {
    for (const t of rows) {
      await db.transaction.delete({ where: { id: t.id } });
      if (t.journalEntryId) await db.journalEntry.delete({ where: { id: t.journalEntryId } });
    }
  };

  console.log("\n— a bank account SimpleFIN feeds is a connected bank —");
  {
    const linked = await db.account.create({ data: { code: "1165", name: "ZZ Linked Bank", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
    const link = (on: boolean) =>
      db.workspaceSettings.updateMany({
        data: on
          ? { simplefinAccessUrl: "connected-for-test", simplefinAccounts: { "zz|1": { name: "Checking", bank: "ZZ Bank", currency: "USD", accountId: linked.id, decided: true } } }
          : { simplefinAccessUrl: null, simplefinAccounts: {} },
      });
    const toLinked = await feedTxn("sf-1", "ZZLINK HOLDINGS", -5000, "2026-09-06");
    const toLinkedLine = (await linesOf(toLinked.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
    const before = await db.$tx((tx) => teachRule(tx, { counterparty: "ZZLINK EARLIER", direction: "OUT", accountId: linked.id }, null));
    await link(true);
    const pick = await recategorizeLine(db, toLinkedLine.id, linked.id);
    check("a row isn't filed onto it: its own feed books that side", !pick.ok && /Match transfer/.test(err(pick)), err(pick));
    const taughtLinked = await db.$tx((tx) => teachRule(tx, { counterparty: "ZZLINK HOLDINGS", direction: "OUT", accountId: linked.id }, null));
    check("…nor is a rule taught onto it", !taughtLinked.ok && /connected bank/.test(err(taughtLinked)), err(taughtLinked));
    check("…and one taught before it was linked is ignored", before.ok && !(await loadKnowledge(db, ws.id)).rules.has("OUT:zzlink earlier"));
    const byHand = await addTransaction(db, { direction: "OUT", date: new Date("2026-09-06"), description: "To the linked bank by hand", amountCents: 5000, fundsAccountId: brexCash.id, categoryAccountId: linked.id });
    check("…nor is a move into it typed by hand", !byHand.ok && /Match transfer/.test(err(byHand)), err(byHand));
    const unmark = await updateAccount(db, { id: linked.id, code: "1165", name: linked.name, bank_account: false });
    const archive = await removeAccount(db, linked.id);
    check("it can't be unmarked as a bank or removed while it is linked", !unmark.ok && /SimpleFIN/.test(err(unmark)) && !archive.ok && /SimpleFIN/.test(err(archive)), `${err(unmark)} / ${err(archive)}`);
    await link(false);
    check("unlinked, it is a bank like any other without a feed", (await loadKnowledge(db, ws.id)).rules.has("OUT:zzlink earlier") && (await recategorizeLine(db, toLinkedLine.id, linked.id, { learn: false })).ok);
    await db.categoryRule.deleteMany({ where: { accountId: linked.id } });
    await dropRows([toLinked]);
    await db.account.delete({ where: { id: linked.id } });
  }

  console.log("\n— a rule's sweep reads which way a row was booked, not its sign —");
  {
    // A deposit waiting in 4990, and the same counterparty's card refund: money
    // in, but booked on 6900 as a purchase undone.
    const deposit = await feedTxn("sweep-in", "ZZREFUND SUPPLY", 9000, "2026-09-07");
    const refund = await feedTxn("sweep-refund", "ZZREFUND SUPPLY", 2500, "2026-09-08", { category: uncat });
    const purchase = await feedTxn("sweep-out", "ZZREFUND SUPPLY", -4000, "2026-09-09");
    const refundLine = (await linesOf(refund.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
    const depositLine = (await linesOf(deposit.journalEntryId!)).find((l) => l.accountId === uncatIn.id)!;
    const filedIn = await recategorizeLine(db, depositLine.id, safe.id);
    check(
      "filing the deposit teaches money in, and leaves the refund on the expense side",
      filedIn.ok && filedIn.learned && filedIn.siblingsFixed === 0 && (await db.journalLine.findUniqueOrThrow({ where: { id: refundLine.id } })).accountId === uncat.id,
      JSON.stringify(filedIn)
    );
    const purchaseLine = (await linesOf(purchase.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
    const filedOut = await recategorizeLine(db, purchaseLine.id, software.id);
    check(
      "filing the purchase takes the refund with it",
      filedOut.ok && filedOut.siblingsFixed === 1 && (await db.journalLine.findUniqueOrThrow({ where: { id: refundLine.id } })).accountId === software.id,
      JSON.stringify(filedOut)
    );
    await db.categoryRule.deleteMany({ where: { matchKey: "zzrefund supply" } });
    await dropRows([deposit, refund, purchase]);
  }

  console.log("\n— a line a person put back in Uncategorized waits there —");
  {
    const asked = await feedTxn("kept-1", "GITHUB INC", -1200, "2026-09-10");
    const fresh = await feedTxn("kept-2", "GITHUB INC", -1300, "2026-09-11");
    const askedLine = (await linesOf(asked.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
    const freshLine = (await linesOf(fresh.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
    await recategorizeLine(db, askedLine.id, software.id, { learn: false });
    const putBack = await recategorizeLine(db, askedLine.id, uncat.id, { learn: false });
    await recategorizeUncategorized(db);
    const after = async (id: string) => (await db.journalLine.findUniqueOrThrow({ where: { id } })).accountId;
    check(
      "the post-sync pass files a row nobody has looked at, and leaves the one put back",
      putBack.ok && (await after(freshLine.id)) !== uncat.id && (await after(askedLine.id)) === uncat.id,
      err(putBack)
    );
    await recategorizeLine(db, askedLine.id, software.id, { learn: false });
    check("…until a person files it", (await after(askedLine.id)) === software.id && !(await db.journalLine.findUniqueOrThrow({ where: { id: askedLine.id } })).keptUncategorized);
    await dropRows([asked, fresh]);
  }

  console.log("\n— a reference sent again with something else is refused —");
  {
    const rent = { direction: "OUT" as const, date: new Date("2026-09-12"), description: "ZZ rent", amountCents: 120_000, fundsAccountId: founders.id, categoryAccountId: software.id, clientReference: "zz-rent" };
    const first = await addTransaction(db, rent);
    const again = await addTransaction(db, rent);
    check("the same request again is the one already added", first.ok && again.ok && again.repeated === true && again.id === first.id, `${err(first)} / ${err(again)}`);
    const nextMonth = await addTransaction(db, { ...rent, date: new Date("2026-09-13") });
    const otherAmount = await addTransaction(db, { ...rent, amountCents: 125_000 });
    const otherAccount = await addTransaction(db, { ...rent, categoryAccountId: taxes.id });
    check(
      "another day, amount or account under that reference is refused, and nothing is booked",
      [nextMonth, otherAmount, otherAccount].every((r) => !r.ok && /already used for something else/.test(err(r))) && (await db.transaction.count({ where: { description: "ZZ rent" } })) === 1,
      [nextMonth, otherAmount, otherAccount].map(err).join(" / ")
    );
    const lines = [{ accountId: software.id, debitCents: 700, creditCents: 0 }, { accountId: founders.id, debitCents: 0, creditCents: 700 }];
    const asEntry = await createManualEntry(db, { date: new Date("2026-09-12"), memo: "ZZ accrual", clientReference: "zz-rent", lines });
    check("a transaction's reference isn't answered as a journal entry already added", !asEntry.ok && /used by a transaction/.test(err(asEntry)), err(asEntry));
    const entry = await createManualEntry(db, { date: new Date("2026-09-12"), memo: "ZZ accrual", clientReference: "zz-accrual", lines });
    const entryAgain = await createManualEntry(db, { date: new Date("2026-09-12"), memo: "ZZ accrual", clientReference: "zz-accrual", lines: [...lines].reverse() });
    const entryOther = await createManualEntry(db, { date: new Date("2026-09-12"), memo: "ZZ accrual", clientReference: "zz-accrual", lines: lines.map((l) => ({ ...l, debitCents: l.debitCents && 800, creditCents: l.creditCents && 800 })) });
    check(
      "a journal entry's reference: the same lines again are it, other amounts are refused",
      entry.ok && entryAgain.ok && entryAgain.repeated === true && entryAgain.id === entry.id && !entryOther.ok && /already used for something else/.test(err(entryOther)),
      `${err(entry)} / ${err(entryAgain)} / ${err(entryOther)}`
    );
    const imported = await createManualEntry(db, { date: new Date("2026-09-12"), memo: "ZZ moved over", clientReference: "qbo:1042", lines });
    check("a reference like an imported ledger's is reserved", !imported.ok && /reserved/.test(err(imported)), err(imported));
    if (first.ok) await dropRows([await txnById(first.id)]);
    if (entry.ok) await db.journalEntry.delete({ where: { id: entry.id } });
  }

  console.log("\n— payments by payee, for 1099s (S85) —");
  const contractors = await acct("5300");
  await feedTxn("c-1", "ACH JANE DOE 0412", -40_000, "2024-04-12", { category: contractors });
  await feedTxn("c-2", "ACH JANE DOE 0517", -35_000, "2024-05-17", { category: contractors });
  await feedTxn("c-3", "ACH SAM ROE 0601", -20_000, "2024-06-01", { category: contractors });
  const payees2024 = await paymentsByPayee(db, new Date(2024, 0, 1), endOfDay(new Date(2024, 11, 31)));
  const jane = payees2024.find((p) => p.payee === "jane doe");
  check("one payee across months, totalled, largest first", !!jane && jane.totalCents === 75_000 && jane.payments === 2 && payees2024[0] === jane, JSON.stringify(payees2024));
  check("…and one under $600 is listed too, smaller", payees2024.some((p) => p.payee === "sam roe" && p.totalCents === 20_000));
  // A payment reversed later nets out under its own payee, in its own year;
  // a card payment isn't counted at all (R-M22).
  const roeTwice = await feedTxn("c-3b", "ACH SAM ROE 0602", -20_000, "2024-06-02", { category: contractors });
  const roeTwiceUndone = await reverseEntry(db, roeTwice.journalEntryId!);
  await feedTxn("c-card", "UPWORK JANE DOE", 90_000, "2024-08-01", { bank: card, source: "BREX_CARD", category: contractors });
  const payeesAfter = await paymentsByPayee(db, new Date(2024, 0, 1), endOfDay(new Date(2024, 11, 31)));
  check(
    "a reversed payment nets out under its payee in its year, and a card payment isn't counted toward $600 (R-M22)",
    roeTwiceUndone.ok &&
      payeesAfter.find((p) => p.payee === "sam roe")?.totalCents === 20_000 &&
      !payeesAfter.some((p) => /reversal/.test(p.payee) || /upwork/.test(p.payee)),
    JSON.stringify(payeesAfter)
  );
  const payeeCsv = await exportReport(db, SLUG, "payees", { from: new Date(2024, 0, 1), to: endOfDay(new Date(2024, 11, 31)) });
  check("…and exports, flagging 2024's $600 or more", /jane doe,ACH JANE DOE 0412,5300,2,750\.00,yes/.test(payeeCsv.csv), payeeCsv.csv);
  // Filed wrong in a closed year and reclassified: the correction counts under
  // the payee, not its "Reclassified: …" memo, and in the year of the payment
  // it moves, not the year it was booked — and so does its reversal
  // (re-sweep #2, #3).
  const lockBeforePayees = await booksLockedThrough(db);
  const lateRoe = await feedTxn("c-4", "ACH SAM ROE 0701", -30_000, "2024-07-01");
  await setBooksLock(db, new Date("2024-12-31"));
  const roeFix = await reclassifyLine(db, (await linesOf(lateRoe.journalEntryId!)).find((l) => l.accountId === uncat.id)!.id, contractors.id);
  const thisYear = new Date().getFullYear();
  const roeIn = async (year: number) =>
    (await paymentsByPayee(db, new Date(year, 0, 1), endOfDay(new Date(year, 11, 31)))).find((p) => p.payee === "sam roe")?.totalCents ?? 0;
  const [roe2024, roeNow] = [await roeIn(2024), await roeIn(thisYear)];
  check(
    "a reclassified payment counts under its payee, in the year it was paid",
    roeFix.ok && roe2024 === 50_000 && roeNow === 0,
    `2024 ${roe2024}, ${thisYear} ${roeNow}`
  );
  const roeUndo = roeFix.ok && roeFix.entryId ? await reverseEntry(db, roeFix.entryId) : null;
  check("…and reversing the correction takes it back out of that year", !!roeUndo?.ok && (await roeIn(2024)) === 20_000 && (await roeIn(thisYear)) === 0, err(roeUndo ?? { ok: false, error: "no correction" }));
  // A chain of two: the first correction closed, the second stacked on it.
  // Reversing the first alone would count the amount twice (re-sweep #3).
  const chained = await feedTxn("c-5", "CHAIN VENDOR CO", -4_000, "2024-03-01");
  const chainedLine = (await linesOf(chained.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  const link1 = await reclassifyLine(db, chainedLine.id, software.id, new Date("2025-02-01T12:00:00Z"));
  await setBooksLock(db, new Date("2025-03-31"));
  const link2 = await reclassifyLine(db, chainedLine.id, fees.id);
  check(
    "the first of two corrections can't be reversed while the later one stands; the later one can",
    link1.ok && !!link1.entryId && link2.ok && !!link2.entryId && link2.entryId !== link1.entryId &&
      !(await reverseEntry(db, link1.entryId)).ok && (await reverseEntry(db, link2.entryId)).ok
  );
  await setBooksLock(db, lockBeforePayees);

  console.log("\n— a Wise row pulled again is the same row (S36 identity) —");
  await db.transaction.create({
    data: {
      externalId: "wise_9_REF-ID",
      source: "WISE_BALANCE",
      date: new Date("2026-10-12T00:00:00.000Z"),
      description: "Card transaction",
      amountCents: -1234,
      rawPayload: JSON.stringify({ referenceNumber: "REF-ID", date: "2026-10-12T15:22:11.000Z" }),
    },
  });
  const knownWise = await existingDates(db, ["wise_9_REF-ID"]);
  check(
    "the stored row's identity is Wise's timestamp, so a re-pull skips it",
    resolveWiseExternalId("wise_9_REF-ID", Date.parse("2026-10-12T15:22:11.000Z"), knownWise) === null,
    String(knownWise.get("wise_9_REF-ID"))
  );
  await db.transaction.deleteMany({ where: { externalId: "wise_9_REF-ID" } });

  console.log("\n— the close checklist and Wise's residuals (S86, S30, S31) —");
  const clearing1090 = await acct("1090");
  const bank1010c = await acct("1010");
  await createJournalEntry(
    { date: new Date("2027-06-15"), memo: "Conversion spread", lines: [{ accountId: clearing1090.id, debitCents: 2650 }, { accountId: bank1010c.id, creditCents: 2650 }] },
    db
  );
  const checks1 = await closeChecks(db, new Date("2027-06-01"), new Date("2027-06-30"));
  const clearingCheck = checks1.find((c) => c.id === "clearing");
  check("a non-zero 1090 is on the checklist with a one-click fix", !!clearingCheck?.residual && clearingCheck.status === "todo", JSON.stringify(checks1.map((c) => c.id)));
  // These books run into 2027; the clock is set past them — and, for the day
  // still to come, before it: the real clock passes 2027-06-30 one day.
  const pastThem = new Date("2028-01-15T12:00:00Z");
  const beforeIt = await bookResidual(db, clearing1090.id, new Date("2027-06-30"), new Date("2027-06-15T12:00:00Z"));
  check(
    "a residual isn't booked on a day still to come (R-H9)",
    !beforeIt.ok && /hasn't come yet/.test(beforeIt.error),
    JSON.stringify(beforeIt)
  );
  const booked1090 = await bookResidual(db, clearing1090.id, new Date("2027-06-30"), pastThem);
  check(
    "…and is booked on the day, at midnight like every other entry",
    booked1090.ok && (await db.journalEntry.findUniqueOrThrow({ where: { id: booked1090.entryId } })).date.getTime() === new Date("2027-06-30T00:00:00Z").getTime(),
    JSON.stringify(booked1090)
  );
  check("…which books it to 4950 and leaves 1090 at zero", booked1090.ok && !(await closeChecks(db, new Date("2027-06-01"), new Date("2027-06-30"))).some((c) => c.id === "clearing"), JSON.stringify(booked1090));
  await createJournalEntry(
    { date: new Date("2027-06-20"), memo: "Another spread", lines: [{ accountId: clearing1090.id, debitCents: 700 }, { accountId: bank1010c.id, creditCents: 700 }] },
    db
  );
  const residualTwice = await Promise.all([1, 2].map(() => bookResidual(db, clearing1090.id, new Date("2027-06-30"), pastThem)));
  check(
    "two clicks at once book a residual once",
    residualTwice.filter((r) => r.ok).length === 1 && !(await closeChecks(db, new Date("2027-06-01"), new Date("2027-06-30"))).some((c) => c.id === "clearing"),
    JSON.stringify(residualTwice)
  );
  const eur = await db.account.create({ data: { code: "1035", name: "Wise EUR", type: "ASSET", normalBalance: "DEBIT", currency: "EUR", isCash: true } });
  const eurByHand = await createManualEntry(db, {
    date: new Date("2026-10-20"),
    memo: "EUR by hand",
    lines: [{ accountId: eur.id, debitCents: 500, creditCents: 0 }, { accountId: bank1010c.id, debitCents: 0, creditCents: 500 }],
  });
  check("a journal entry in dollars onto a EUR account is refused: it would carry no euros (R-L54)", !eurByHand.ok && /holds EUR/.test(err(eurByHand)), err(eurByHand));
  await createJournalEntry({ date: new Date("2027-07-01"), memo: "Buy EUR", lines: [{ accountId: eur.id, debitCents: 11000, nativeCurrency: "EUR", nativeDebitCents: 10000 }, { accountId: bank1010c.id, creditCents: 11000 }] }, db);
  await createJournalEntry({ date: new Date("2027-07-20"), memo: "Pay in EUR", lines: [{ accountId: contractors.id, debitCents: 12000 }, { accountId: eur.id, creditCents: 12000, nativeCurrency: "EUR", nativeCreditCents: 10000 }] }, db);
  const fxCheck = (await closeChecks(db, new Date("2027-07-01"), new Date("2027-07-31"))).find((c) => c.id === "fx-1035");
  check("a foreign balance spent to nothing that still carries USD is found (S30)", fxCheck?.residual?.cents === -1000, JSON.stringify(fxCheck));
  const bookedFx = await bookResidual(db, eur.id, new Date("2027-07-31"), pastThem);
  check("…and booked as a $10 gain", bookedFx.ok && bookedFx.cents === -1000 && !(await closeChecks(db, new Date("2027-07-01"), new Date("2027-07-31"))).some((c) => c.id === "fx-1035"), JSON.stringify(bookedFx));
  check("only those two kinds of account are booked off this way", !(await bookResidual(db, bank1010c.id, new Date("2027-07-31"), pastThem)).ok);
  // A Ramp payment from a bank the books don't hold (R-M27).
  const rampPaid = await createJournalEntry(
    { date: new Date("2027-07-10"), memo: "Ramp payment", lines: [{ accountId: (await acct("2010")).id, debitCents: 40000 }, { accountId: (await acct("1095")).id, creditCents: 40000 }] },
    db
  );
  const rampCheck = (await closeChecks(db, new Date("2027-07-01"), new Date("2027-07-31"))).find((c) => c.id === "ramp-clearing");
  check("a Ramp payment no bank matches is on the checklist", rampCheck?.status === "todo" && !rampCheck.residual && /doesn't see/.test(rampCheck.detail), JSON.stringify(rampCheck));
  check("…and isn't one bookResidual takes", !(await bookResidual(db, (await acct("1095")).id, new Date("2027-07-31"), pastThem)).ok);
  await db.journalLine.deleteMany({ where: { journalEntryId: rampPaid.id } });
  await db.journalEntry.delete({ where: { id: rampPaid.id } });
  check("the trial balance proves out", await balanced(db));

  console.log("\n— pickers skip the banks the company doesn't use (S96) —");
  const idle = await idleFeedAccountIds(db);
  const wiseUsd = await acct("1030");
  const wiseUsdLines = await db.journalLine.count({ where: { accountId: wiseUsd.id } });
  check(
    "a feed account with history stays offered; one never connected nor booked to doesn't",
    !idle.has(brexCash.id) && idle.has(wiseUsd.id) === (wiseUsdLines === 0),
    `idle ${idle.size}, 1030 lines ${wiseUsdLines}`
  );
  // The Transactions page hands over the chart it reads anyway.
  const chartRead = db.account.findMany({ where: { isArchived: false } });
  const idleFromChart = await idleFeedAccountIds(db, chartRead);
  check(
    "…and the same with the chart handed in",
    [...idleFromChart].sort().join() === [...idle].sort().join(),
    `${idleFromChart.size} vs ${idle.size}`
  );

  console.log("\n— a CSV statement for a bank without a feed (S28) —");
  const cloud5100 = await acct("5100");
  const svbBank = await db.account.create({ data: { code: "1150", name: "SVB Checking", type: "ASSET", normalBalance: "DEBIT", isCash: true } });
  const csv =
    "Date,Description,Amount,Status\n" +
    "2026-08-03,AMAZON WEB SERVICES,-310.00,Sent\n" +
    "2026-08-04,STRIPE PAYOUT,1200.00,Sent\n" +
    "2026-08-05,Wire to vendor,-99.00,Failed\n";
  const first = await importStatement(db, { accountId: svbBank.id, text: csv });
  check("rows booked onto the bank, failed ones left out", first.ok && first.created === 2 && first.skipped === 1, JSON.stringify(first));
  const svbBalance = await db.journalLine.aggregate({ where: { accountId: svbBank.id }, _sum: { debitCents: true, creditCents: true } });
  check("…its balance is the statement's movement", Number(svbBalance._sum.debitCents) - Number(svbBalance._sum.creditCents) === 89_000);
  const aws = await db.transaction.findFirstOrThrow({ where: { source: "CSV", description: "AMAZON WEB SERVICES" }, select: { journalEntryId: true } });
  check("…categorised by the vendor table like a feed row", (await linesOf(aws.journalEntryId!)).some((l) => l.accountId === (cloud5100.id)));
  const again = await importStatement(db, { accountId: svbBank.id, text: csv });
  check("importing an overlapping statement adds nothing twice", again.ok && again.created === 0 && again.alreadyThere === 2, JSON.stringify(again));
  check("a feed bank is refused", !(await importStatement(db, { accountId: brexCash.id, text: csv })).ok);
  // Not beside a sync or another import (R-M33).
  const besideSync = await withSyncLock(db, () => importStatement(db, { accountId: svbBank.id, text: csv }));
  check("an import while a sync holds the lease is refused, not run beside it", !besideSync.busy && !besideSync.value.ok && /running/.test(besideSync.value.ok ? "" : besideSync.value.error), JSON.stringify(besideSync));

  console.log("\n— the bank's own download: OFX, QFX, QBO —");
  const qboRow = (fitid: string, day: string, amount: string, name: string) => `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>${day}<TRNAMT>${amount}<FITID>${fitid}<NAME>${name}</STMTTRN>`;
  const qboFile = (rows: string) => `OFXHEADER:100\r\nDATA:OFXSGML\r\n\r\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKTRANLIST>${rows}</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  // August again, as the bank's QBO: the two rows the CSV above booked, worded
  // the bank's other way, and one the CSV never had.
  const augustQbo = qboFile(
    qboRow("a1", "20260803", "-310.00", "AWS") + qboRow("a2", "20260804", "1200.00", "STRIPE TRANSFER") + qboRow("a3", "20260806", "-45.00", "GITHUB")
  );
  const crossed = await importStatement(db, { accountId: svbBank.id, text: augustQbo });
  check("a QBO of a month already imported as a CSV adds only what the CSV didn't have", crossed.ok && crossed.created === 1 && crossed.alreadyThere === 2, JSON.stringify(crossed));
  const crossedAgain = await importStatement(db, { accountId: svbBank.id, text: augustQbo });
  check("…and the same QBO again adds nothing", crossedAgain.ok && crossedAgain.created === 0 && crossedAgain.alreadyThere === 3, JSON.stringify(crossedAgain));
  const github = await db.transaction.findFirstOrThrow({ where: { source: "CSV", description: "GITHUB" }, select: { amountCents: true, externalId: true, rawPayload: true } });
  check("…its row is a statement row, money out, carrying the bank's id", Number(github.amountCents) === -4_500 && JSON.parse(github.rawPayload!).fitId === "a3", JSON.stringify(github));
  // The other order: a QBO first, then the CSV of the same days. Two coffees
  // of one amount on one day are two rows in both.
  const coffees = qboFile(qboRow("c1", "20260810", "-4.50", "BLUE BOTTLE") + qboRow("c2", "20260810", "-4.50", "BLUE BOTTLE"));
  const coffeesIn = await importStatement(db, { accountId: svbBank.id, text: coffees });
  check("two rows alike but for the bank's id both book", coffeesIn.ok && coffeesIn.created === 2, JSON.stringify(coffeesIn));
  const coffeesCsv = await importStatement(db, {
    accountId: svbBank.id,
    text: "Date,Description,Amount\n2026-08-10,BLUE BOTTLE COFFEE OAKLAND,-4.50\n2026-08-10,BLUE BOTTLE COFFEE OAKLAND,-4.50\n2026-08-10,BLUE BOTTLE COFFEE OAKLAND,-4.50\n",
  });
  check("…and a CSV of that day with three of them adds the third only", coffeesCsv.ok && coffeesCsv.created === 1 && coffeesCsv.alreadyThere === 2, JSON.stringify(coffeesCsv));
  const svbAfter = await db.journalLine.aggregate({ where: { accountId: svbBank.id }, _sum: { debitCents: true, creditCents: true } });
  check("…the bank's balance is each real row once", Number(svbAfter._sum.debitCents) - Number(svbAfter._sum.creditCents) === 89_000 - 4_500 - 3 * 450);
  // A bank that numbers each file's rows from 1: the overlap has other ids.
  const firstHalf = await importStatement(db, { accountId: svbBank.id, text: qboFile(qboRow("1", "20260820", "-30.00", "LUNCH") + qboRow("2", "20260821", "-12.00", "PARKING")) });
  const secondHalf = await importStatement(db, { accountId: svbBank.id, text: qboFile(qboRow("1", "20260821", "-12.00", "PARKING") + qboRow("2", "20260821", "-12.00", "PARKING") + qboRow("3", "20260822", "-7.00", "TOLL")) });
  check(
    "an overlapping download from a bank that renumbers its rows adds only the new ones",
    firstHalf.ok && firstHalf.created === 2 && secondHalf.ok && secondHalf.created === 2 && secondHalf.alreadyThere === 1,
    JSON.stringify([firstHalf, secondHalf])
  );
  check("a credit card's file is refused onto a bank account", !(await importStatement(db, { accountId: svbBank.id, text: augustQbo.replace(/STMTRS>/g, "CCSTMTRS>") })).ok);

  console.log("\n— cash on hand —");
  const till = await db.account.findFirst({ where: { code: CASH_ON_HAND_CODE } });
  check("a company starts with a cash account, counted as cash", !!till && till.type === "ASSET" && till.isCash && isCashAccount(till), JSON.stringify(till));
  if (till) {
    const sale = await addTransaction(db, { direction: "IN", date: new Date("2026-08-12"), description: "Cash sale, farmers market", amountCents: 18_000, fundsAccountId: till.id, categoryAccountId: (await acct("4900")).id });
    const supplies = await addTransaction(db, { direction: "OUT", date: new Date("2026-08-13"), description: "Stamps from petty cash", amountCents: 1_200, fundsAccountId: till.id, categoryAccountId: (await acct("5400")).id });
    const held = await db.journalLine.aggregate({ where: { accountId: till.id }, _sum: { debitCents: true, creditCents: true } });
    check("a cash sale and a petty cash purchase move it", sale.ok && supplies.ok && Number(held._sum.debitCents) - Number(held._sum.creditCents) === 16_800, JSON.stringify([sale, supplies]));
  }

  const rebuiltCsv = await rebuildJournalEntries(db);
  check("a rebuild replays statement rows too", rebuiltCsv.errors.length === 0, rebuiltCsv.errors.join("; "));
  check("the trial balance proves out", await balanced(db));

  console.log("\n— added by hand, then imported by the feed (S95) —");
  const dupHand = await addTransaction(db, { direction: "OUT", date: new Date("2026-09-10"), description: "Lawyer retainer", amountCents: 70_000, fundsAccountId: brexCash.id, categoryAccountId: taxes.id });
  const dupFounder = await addTransaction(db, { direction: "OUT", date: new Date("2026-09-10"), description: "Domain", amountCents: 70_000, fundsAccountId: founders.id, categoryAccountId: software.id });
  const fromFeed = await feedTxn("dup-1", "WIRE COOLEY LLP", -70_000, "2026-09-11");
  const twins = await manualTwins(db);
  check("the feed's copy of a hand-added payment is found", dupHand.ok && twins.get(dupHand.id) === fromFeed.id, JSON.stringify([...twins]));
  check("…not a founder-paid one, which no feed imports", dupFounder.ok && !twins.has(dupFounder.id));
  const merged = dupHand.ok ? await mergeManualIntoFeed(db, dupHand.id) : null;
  const feedCategory = (await linesOf(fromFeed.journalEntryId!)).find((l) => l.accountId !== brexCash.id);
  check(
    "merging keeps the bank's row with the hand-picked category, and drops the hand-added one",
    !!merged?.ok && feedCategory?.accountId === taxes.id && (await db.transaction.findUnique({ where: { id: dupHand.ok ? dupHand.id : "" } })) === null,
    JSON.stringify(merged)
  );
  const handSafe = await addTransaction(db, { direction: "IN", date: new Date("2026-09-20"), description: "SAFE from Acme Ventures", amountCents: 50_000_000, fundsAccountId: brexCash.id, categoryAccountId: safe.id });
  const feedSafe = await feedTxn("dup-safe", "WIRE IN ACME VENTURES FUND I", 50_000_000, "2026-09-21");
  const safeMerge = handSafe.ok ? await mergeManualIntoFeed(db, handSafe.id) : null;
  const feedSafeLines = await linesOf(feedSafe.journalEntryId!);
  check(
    "a hand pick that isn't income or expense survives the merge: the SAFE stays on 3200, not 4990 income (R-H5)",
    !!safeMerge?.ok && feedSafeLines.some((l) => l.accountId === safe.id && l.creditCents === 50_000_000) && !feedSafeLines.some((l) => l.accountId === uncatIn.id),
    JSON.stringify(safeMerge)
  );
  const handUnc = await addTransaction(db, { direction: "OUT", date: new Date("2026-09-22"), description: "Something", amountCents: 12_300, fundsAccountId: brexCash.id, categoryAccountId: uncat.id });
  const feedTax = await feedTxn("dup-unc", "DELAWARE FRANCHISE TAX", -12_300, "2026-09-22", { category: taxes });
  const uncMerge = handUnc.ok ? await mergeManualIntoFeed(db, handUnc.id) : null;
  check(
    "…while a hand-added row left in Uncategorized keeps the bank row's own category",
    !!uncMerge?.ok && (await linesOf(feedTax.journalEntryId!)).some((l) => l.accountId === taxes.id),
    JSON.stringify(uncMerge)
  );
  check("the trial balance proves out", await balanced(db));
  const eurBalance = await db.account.create({ data: { code: "1045", name: "Wise EUR", type: "ASSET", normalBalance: "DEBIT", isCash: true, currency: "EUR" } });
  check(
    "a hand-added US-dollar amount isn't booked into a foreign-currency account (A5-30)",
    !(await addTransaction(db, { direction: "OUT", date: new Date("2026-09-12"), description: "Paris dinner", amountCents: 9_000, fundsAccountId: eurBalance.id, categoryAccountId: taxes.id })).ok
  );
  const intoEur = await addTransaction(db, { direction: "OUT", date: new Date("2026-09-12"), description: "Top up EUR", amountCents: 9_000, fundsAccountId: brexCash.id, categoryAccountId: eurBalance.id });
  check("…nor onto one as what it was for", !intoEur.ok && /holds EUR/.test(err(intoEur)), err(intoEur));
  // The same on a bank whose statements come in by CSV (re-sweep #2).
  const handSvb = await addTransaction(db, { direction: "OUT", date: new Date("2026-09-12"), description: "Gusto", amountCents: 500_000, fundsAccountId: svbBank.id, categoryAccountId: taxes.id });
  await importStatement(db, { accountId: svbBank.id, text: "Date,Description,Amount\n2026-09-13,GUSTO PAYROLL,-5000.00\n" });
  check("…and a statement's copy of a hand-added payment is found too", handSvb.ok && (await manualTwins(db)).has(handSvb.id));
  // A page asks only for its period's. Hand-added A and B both sit within
  // three days of one bank row, so neither is its twin; B is five days past
  // A's period, where a read of the period ± three days wouldn't see it.
  const handA = await addTransaction(db, { direction: "OUT", date: new Date("2026-10-01"), description: "Pair A", amountCents: 33_300, fundsAccountId: brexCash.id, categoryAccountId: taxes.id });
  const handB = await addTransaction(db, { direction: "OUT", date: new Date("2026-10-06"), description: "Pair B", amountCents: 33_300, fundsAccountId: brexCash.id, categoryAccountId: taxes.id });
  const pairFeed = await feedTxn("dup-pair", "PAIR VENDOR", -33_300, "2026-10-03");
  const october1 = { from: new Date("2026-10-01"), to: endOfDay(new Date("2026-10-01")) };
  const twinsOct1 = await manualTwins(db, october1);
  const twinsAll = await manualTwins(db);
  check(
    "a period's twins are the whole books' for its rows: two hand-added rows claiming one bank row are neither's twin",
    handA.ok && !twinsOct1.has(handA.id) && !twinsAll.has(handA.id),
    JSON.stringify([...twinsOct1])
  );
  check(
    "…and one alone in its period is still found",
    handSvb.ok && (await manualTwins(db, { from: new Date("2026-09-12"), to: endOfDay(new Date("2026-09-12")) })).has(handSvb.id)
  );
  for (const t of [handA, handB]) {
    if (!t.ok) continue;
    const row = await db.transaction.delete({ where: { id: t.id }, select: { journalEntryId: true } });
    if (row.journalEntryId) await db.journalEntry.delete({ where: { id: row.journalEntryId } });
  }
  await db.transaction.delete({ where: { id: pairFeed.id } });
  await db.journalEntry.delete({ where: { id: pairFeed.journalEntryId! } });

  console.log("\n— a wrong pick that swept its siblings can be undone (S57) —");
  const u1 = await feedTxn("u-1", "UNDO VENDOR CO", -1000, "2026-09-03");
  await feedTxn("u-2", "UNDO VENDOR CO", -2000, "2026-09-04");
  await feedTxn("u-3", "UNDO VENDOR CO", -3000, "2026-09-05");
  const u1Line = (await linesOf(u1.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  const wrong = await recategorizeLine(db, u1Line.id, taxes.id);
  check("the wrong pick swept the other two", wrong.ok && wrong.siblingsFixed === 2 && !!wrong.undo, err(wrong));
  if (wrong.ok && wrong.undo) {
    const undone = await undoRecategorization(db, { lineId: u1Line.id, from: wrong.from!, to: taxes.id, swept: wrong.undo.swept, rule: wrong.undo.rule });
    const onTaxes = await db.journalLine.count({ where: { accountId: taxes.id, journalEntry: { transaction: { description: "UNDO VENDOR CO" } } } });
    check("…undo puts all three back in Uncategorized", undone.ok && undone.restored === 3 && onTaxes === 0, `${JSON.stringify(undone)} ${onTaxes}`);
    check("…and forgets the rule it had just learned", (await db.categoryRule.count({ where: { matchKey: "undo vendor co" } })) === 0);
  }
  // The undo comes from the browser: a hand-made one can't move a bank line.
  const u1Bank = (await linesOf(u1.journalEntryId!)).find((l) => l.accountId !== uncat.id)!;
  const crafted = await undoRecategorization(db, { lineId: u1Line.id, from: uncat.id, to: u1Bank.accountId, swept: [{ id: u1Bank.id, from: uncat.id }], rule: null });
  check("a crafted undo can't sweep a bank line", (await db.journalLine.findUniqueOrThrow({ where: { id: u1Bank.id } })).accountId === u1Bank.accountId);
  check("…and says it restored nothing, not one (R-L50)", crafted.ok && crafted.restored === 0, JSON.stringify(crafted));
  // A rule onto the balance sheet — an investor's SAFE wires to 3200 — is
  // undone as fully as one onto an expense (re-sweep #3).
  const s1 = await feedTxn("s-1", "SEED FUND LP WIRE", 500_000, "2026-09-03");
  await feedTxn("s-2", "SEED FUND LP WIRE", 700_000, "2026-09-04");
  const s1Line = (await linesOf(s1.journalEntryId!)).find((l) => l.accountId === uncatIn.id)!;
  const toSafe = await recategorizeLine(db, s1Line.id, safe.id);
  if (toSafe.ok && toSafe.undo) {
    const undoneSafe = await undoRecategorization(db, { lineId: s1Line.id, from: toSafe.from!, to: safe.id, swept: toSafe.undo.swept, rule: toSafe.undo.rule });
    const stillOnSafe = await db.journalLine.count({ where: { accountId: safe.id, journalEntry: { transaction: { description: "SEED FUND LP WIRE" } } } });
    check("undoing a sweep onto 3200 puts every line back", toSafe.siblingsFixed === 1 && undoneSafe.ok && undoneSafe.restored === 2 && stillOnSafe === 0, `${JSON.stringify(undoneSafe)} ${stillOnSafe}`);
  } else {
    check("undoing a sweep onto 3200 puts every line back", false, err(toSafe));
  }

  // The line's own move refused — its entry reversed since — undoes nothing,
  // and says why: not the sweep and the rule undone under "undo failed".
  const a1 = await feedTxn("ua-1", "ATOMIC UNDO CO", -1000, "2026-09-03");
  await feedTxn("ua-2", "ATOMIC UNDO CO", -2000, "2026-09-04");
  const a1Line = (await linesOf(a1.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  const a1Pick = await recategorizeLine(db, a1Line.id, taxes.id);
  await reverseEntry(db, a1.journalEntryId!);
  const a1Undo = a1Pick.ok && a1Pick.undo
    ? await undoRecategorization(db, { lineId: a1Line.id, from: a1Pick.from!, to: taxes.id, swept: a1Pick.undo.swept, rule: a1Pick.undo.rule })
    : null;
  const a1OnTaxes = await db.journalLine.count({ where: { accountId: taxes.id, journalEntry: { transaction: { description: "ATOMIC UNDO CO" } } } });
  check(
    "an undo whose line can't move back undoes nothing, and says why",
    !!a1Undo && !a1Undo.ok && /reversed/.test(err(a1Undo)) && a1OnTaxes === 2 && (await db.categoryRule.count({ where: { matchKey: "atomic undo co" } })) === 1,
    `${JSON.stringify(a1Undo)} ${a1OnTaxes}`
  );

  console.log("\n— a Brex card nobody seems to pay (S35) —");
  const card2000 = await acct("2000");
  const bank1010 = await acct("1010");
  const later = new Date("2027-06-01T12:00:00Z");
  const charge = await createJournalEntry(
    { date: new Date("2027-03-01"), memo: "Big card charge", lines: [{ accountId: software.id, debitCents: 50_000_000 }, { accountId: card2000.id, creditCents: 50_000_000 }] },
    db
  );
  const unpaid = (await overviewFigures(db, later)).unpaidCard;
  check("a card owing money with no payment booked in 45 days is flagged", !!unpaid && unpaid.owedCents > 0, JSON.stringify(unpaid));
  const paid = await createJournalEntry(
    { date: new Date("2027-05-20"), memo: "Card payment", lines: [{ accountId: card2000.id, debitCents: 10_000_000 }, { accountId: bank1010.id, creditCents: 10_000_000 }] },
    db
  );
  check("…and isn't once a payment onto it is booked", (await overviewFigures(db, later)).unpaidCard === null);
  await db.journalEntry.deleteMany({ where: { id: { in: [charge.id, paid.id] } } });

  console.log("\n— two edits of the same rows at once (R-M14) —");
  // An edit holds the row; a delete started meanwhile must wait for it and
  // then read what it wrote — here, a pairing — rather than delete the entry
  // the pairing had just made the transfer's.
  const heldRow = await feedTxn("race-held", "LEDGER TEST INC", 7000, "2027-08-04");
  let deleteDone = false;
  let waited = false;
  let pendingDelete: Promise<Awaited<ReturnType<typeof deleteEntry>>> | null = null;
  await db.$tx(async (tx) => {
    await lockForEdit(tx, { transactionIds: [heldRow.id] });
    pendingDelete = deleteEntry(db, heldRow.journalEntryId!).then((r) => {
      deleteDone = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 400));
    waited = !deleteDone;
    await tx.transaction.update({ where: { id: heldRow.id }, data: { transferPairId: "tp_held_for_test" } });
  });
  const heldDelete = await pendingDelete!;
  check(
    "a delete waits for an edit holding the row, then reads what it wrote",
    waited && !heldDelete.ok && /matched transfer/.test(err(heldDelete)) && (await txnById(heldRow.id)).journalEntryId === heldRow.journalEntryId,
    JSON.stringify({ waited, heldDelete })
  );
  await db.transaction.update({ where: { id: heldRow.id }, data: { transferPairId: null } });
  // The post-sync pass waits for an edit holding a line it would move, then
  // sees what that wrote — here a reversal — instead of moving the line out
  // from under it.
  const sweepRow = await feedTxn("race-sweep", "FIGMA INC", -1500, "2027-08-05");
  const sweepLine = (await linesOf(sweepRow.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  const sweepHeld = await whileHeld({ transactionIds: [sweepRow.id] }, () => recategorizeUncategorized(db), async (tx) => {
    const original = await tx.journalEntry.findUniqueOrThrow({ where: { id: sweepRow.journalEntryId! }, include: { lines: true } });
    await bookReversal(tx, { ...original, lines: original.lines.map((l) => ({ ...l, debitCents: Number(l.debitCents), creditCents: Number(l.creditCents), nativeDebitCents: null, nativeCreditCents: null })) }, new Date("2027-08-06"));
  });
  check(
    "the post-sync pass waits for an edit holding a line, and leaves it once reversed",
    sweepHeld.waited && (await db.journalLine.findUniqueOrThrow({ where: { id: sweepLine.id } })).accountId === uncat.id,
    JSON.stringify(sweepHeld)
  );
  // A rule's sweep inside a pick passes over a line another edit holds:
  // waiting there could deadlock two picks sweeping each other's lines.
  const heldSibling = await feedTxn("race-sib-1", "RACE SIBLING CO", -1100, "2027-08-05");
  const pickedSibling = await feedTxn("race-sib-2", "RACE SIBLING CO", -1200, "2027-08-06");
  const pickedLine = (await linesOf(pickedSibling.journalEntryId!)).find((l) => l.accountId === uncat.id)!;
  const pickHeld = await whileHeld({ transactionIds: [heldSibling.id] }, () => recategorizeLine(db, pickedLine.id, software.id));
  check(
    "a pick's sweep passes over a line another edit holds, without waiting for it",
    !pickHeld.waited && pickHeld.result.ok && pickHeld.result.siblingsFixed === 0 &&
      (await linesOf(heldSibling.journalEntryId!)).some((l) => l.accountId === uncat.id),
    JSON.stringify(pickHeld)
  );
  // ── The Transactions page's counts: one statement, the list's own filter ──
  // Each view's count must be what the list would show: the SQL in
  // lib/transactionViews.ts against Prisma's reading of the same filter, over
  // everything this suite has booked (transfers, reversals, pending charges,
  // rows still in Uncategorized).
  const everything = { from: new Date("2000-01-01"), to: new Date("2100-01-01"), lockedThrough: null };
  const narrowings: Array<[string, ListFilter]> = [
    ["nothing narrowed", everything],
    ["one bank's list", { ...everything, accountId: meow.id, bankView: true }],
    ["another bank's list", { ...everything, accountId: brexCash.id, bankView: true }],
    ["a category's list", { ...everything, accountId: software.id }],
    ["a search for words", { ...everything, q: "figma" }],
    ["a search with a wildcard in it", { ...everything, q: "100%_" }],
    ["a search for an amount", { ...everything, q: "15.00" }],
    ["the books closed part-way", { ...everything, lockedThrough: new Date("2026-06-30") }],
    ["one year", { from: new Date("2025-01-01"), to: new Date("2025-12-31"), lockedThrough: null }],
    ["no class", { ...everything, classId: NO_LABEL }],
    ["a tag nothing has", { ...everything, tagId: "no-such-tag" }],
  ];
  for (const [name, f] of narrowings) {
    const counted = await viewCounts(db, f);
    const listed: Record<string, number> = { all: await db.transaction.count({ where: listWhere(f, null) }) };
    for (const v of VIEWS) listed[v] = await db.transaction.count({ where: listWhere(f, v) });
    check(
      `the views' counts are what each would list: ${name}`,
      (["all", ...VIEWS] as const).every((v) => counted[v] === listed[v]),
      `counted ${JSON.stringify(counted)}, listed ${JSON.stringify(listed)}`
    );
  }
  const wholeBooks = await viewCounts(db, everything);
  check(
    "…and there was something of every kind to count",
    wholeBooks.all > 0 && wholeBooks.review > 0 && wholeBooks.in > 0 && wholeBooks.out > 0,
    JSON.stringify(wholeBooks)
  );

  console.log("\n— a transfer a person unmatched stays unmatched —");
  {
    const sent = await feedTxn("rej-out", "TRANSFER TO SAVINGS", -31_337, "2025-11-20", { bank: meow, source: "MEOW_CHECKING" });
    const got = await feedTxn("rej-in", "TRANSFER FROM CHECKING", 31_337, "2025-11-21");
    await autoMatchTransfers(db);
    const joined = await txnById(sent.id);
    check("the matcher pairs the two", joined.transferPairId !== null && joined.transferPairId === (await txnById(got.id)).transferPairId);
    check("a person unmatches them", (await unpairTransfer(db, got.id)).ok && (await txnById(sent.id)).transferPairId === null);
    await autoMatchTransfers(db);
    check("…and the next sync's matching leaves them apart", (await txnById(got.id)).transferPairId === null && (await txnById(sent.id)).transferPairId === null);
    check("matching them by hand is still allowed", (await pairTransfer(db, sent.id, got.id)).ok);
    check("…and takes the rejection back, until they are unmatched again", (await db.transferRejection.count({ where: { OR: [{ lowId: sent.id }, { highId: sent.id }] } })) === 0 && (await unpairTransfer(db, sent.id)).ok && (await db.transferRejection.count({ where: { OR: [{ lowId: sent.id }, { highId: sent.id }] } })) === 1);
    await autoMatchTransfers(db);
    check("the matcher still leaves them apart, whichever half they were unmatched from", (await txnById(sent.id)).transferPairId === null);
  }

  check("the trial balance proves out", await balanced(db));
}

main()
  .catch((e) => {
    fail++;
    console.error(e);
  })
  .finally(async () => {
    await cleanup().catch((e) => console.error("cleanup failed:", e));
    await systemDb.$disconnect();
    console.log(`\n${pass} passed, ${fail} failed\n`);
    process.exit(fail ? 1 : 0);
  });
