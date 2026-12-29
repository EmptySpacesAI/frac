import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { isWiseAccountCode, RAMP_CLEARING_CODE, WISE_CLEARING_CODE } from "@/lib/accounts";
import { assetStandings } from "@/lib/assets";
import { createJournalEntry } from "@/lib/journal";
import { loanStandings } from "@/lib/loans";
import { lockError } from "@/lib/lock";
import { formatMoney } from "@/lib/currency";
import { formatUSD } from "@/lib/money";
import { endOfDay, formatDate, startOfDay, toInputDate } from "@/lib/period";
import { companyToday } from "@/lib/companyClock";
import { recurringStandings } from "@/lib/recurring";
import { reconciliation, OPENING_BALANCE_CODE } from "@/lib/reconcile";
import { statementDue, statementStandings } from "@/lib/statements";
import { needsReview } from "@/lib/transactions";
import { manualTwins } from "@/lib/duplicates";
import { DUE_TO_FOUNDERS_CODE } from "@/lib/categorize/decide";
import { Refused, fail } from "@/lib/result";
import { BRAND } from "@/lib/brand";

// Before a month or a year is closed, what a bookkeeper would look at (sweep
// S86): anything still waiting for a category, charges that haven't settled,
// books that disagree with a bank, and the two residuals Wise leaves behind —
// 1090 Wise Transfers Clearing, which should sit at zero, and a foreign balance
// spent to nothing that still carries USD from the rates it moved at (S30,
// S31), and Ramp payments no bank in the books matches (R-M27). Each check
// says what it found and where to fix it; the two Wise residuals fix in one
// click, booked to 4950 Realized FX Gain / (Loss).

const FX_CODE = "4950";

type CloseCheck = {
  id: string;
  /** What is checked, as a heading. */
  label: string;
  /** "ok": nothing to do. "todo": do something before closing. "note": something to tell the CPA. */
  status: "ok" | "todo" | "note";
  detail: string;
  /** Where to fix it. */
  href?: string;
  /** A residual one click books away: the account, and its USD balance at the close date. */
  residual?: { accountId: string; cents: number };
};

/** USD balance per account as of `through`, plus each account's native balance. */
async function balancesAt(db: TenantDb, through: Date) {
  const [accounts, usd, native] = await Promise.all([
    db.account.findMany({ select: { id: true, code: true, name: true, currency: true, type: true } }),
    db.journalLine.groupBy({
      by: ["accountId"],
      where: { journalEntry: { date: { lte: through } } },
      _sum: { debitCents: true, creditCents: true },
    }),
    db.journalLine.groupBy({
      by: ["accountId", "nativeCurrency"],
      where: { nativeCurrency: { not: null }, journalEntry: { date: { lte: through } } },
      _sum: { nativeDebitCents: true, nativeCreditCents: true },
    }),
  ]);
  const usdOf = new Map(usd.map((u) => [u.accountId, Number(u._sum.debitCents ?? 0) - Number(u._sum.creditCents ?? 0)]));
  const nativeOf = (id: string, currency: string) =>
    native
      .filter((n) => n.accountId === id && n.nativeCurrency?.toUpperCase() === currency)
      .reduce((s, n) => s + Number(n._sum.nativeDebitCents ?? 0) - Number(n._sum.nativeCreditCents ?? 0), 0);
  return { accounts, usdOf, nativeOf };
}

/** The checklist for closing through `through`, over the period `from`…`through`. */
export async function closeChecks(db: TenantDb, from: Date, through: Date): Promise<CloseCheck[]> {
  const to = endOfDay(through);
  const range = `from=${toInputDate(from)}&to=${toInputDate(to)}`;
  const [review, pending, recon, { accounts, usdOf, nativeOf }, twins, statements] = await Promise.all([
    db.transaction.count({ where: { AND: [needsReview(null), { date: { gte: from, lte: to } }] } }),
    db.transaction.count({ where: { isPending: true, isIgnored: false, date: { gte: from, lte: to } } }),
    reconciliation(db),
    balancesAt(db, to),
    // The period's own, as the link below shows them: without it, every
    // hand-added row the company ever typed was read on each checklist.
    manualTwins(db, { from, to }),
    statementStandings(db),
  ]);
  const checks: CloseCheck[] = [];

  checks.push(
    review === 0
      ? { id: "review", label: "Everything categorised", status: "ok", detail: "Nothing is waiting for a category." }
      : {
          id: "review",
          label: "Everything categorised",
          status: "todo",
          detail: `${review} ${review === 1 ? "transaction is" : "transactions are"} still waiting for a category.`,
          href: `/transactions?status=review&${range}`,
        }
  );

  checks.push(
    pending === 0
      ? { id: "pending", label: "Card charges settled", status: "ok", detail: "No pending card charges in the period." }
      : {
          id: "pending",
          label: "Card charges settled",
          status: "todo",
          detail: `${pending} card ${pending === 1 ? "charge hasn't" : "charges haven't"} settled yet — they will on their own; close after they do.`,
          href: `/transactions?status=pending&${range}`,
        }
  );

  // Hand-added payments a bank feed has since imported: counted twice (S95).
  if (twins.size > 0) {
    checks.push({
      id: "twins",
      label: "Nothing counted twice",
      status: "todo",
      detail: `${twins.size} hand-added ${twins.size === 1 ? "payment is" : "payments are"} also in a bank feed now — look for "The bank has this too" and merge.`,
      href: `/transactions?${range}`,
    });
  }

  const off = recon.filter((r) => r.differenceCents !== null && r.differenceCents !== 0);
  checks.push(
    off.length === 0
      ? {
          id: "bank",
          label: "Books agree with the banks",
          status: "ok",
          detail: recon.some((r) => r.bankCents !== null)
            ? "Every bank that reports a balance agrees with the books today."
            : "No bank reports a balance to check against — match each to a statement on Integrations.",
        }
      : {
          id: "bank",
          label: "Books agree with the banks",
          status: "todo",
          detail: `Today the books and ${off.map((r) => `${r.name} (${formatMoney(r.differenceCents ?? 0, r.currency)})`).join(", ")} disagree.`,
          href: "/integrations",
        }
  );

  // Only for a company that reconciles statements: the others are told by the
  // check above, and nobody is sent to do paperwork they never started.
  const reconciled = statements.filter((s) => s.finished.length > 0 && !s.account.isArchived);
  const changed = reconciled.filter((s) => s.changed.length > 0);
  const behind = reconciled.filter((s) => statementDue(s.finished[0].endDate, through));
  if (reconciled.length > 0) {
    checks.push({
      id: "statements",
      label: "Statements reconciled",
      status: changed.length + behind.length === 0 ? "ok" : "todo",
      detail:
        changed.length + behind.length === 0
          ? `Nothing changed since: ${reconciled.map((s) => `${s.account.name} through ${formatDate(s.finished[0].endDate)}`).join(", ")}.`
          : [
              ...changed.map((s) => `${s.account.name} has ${s.changed.length} ${s.changed.length === 1 ? "item" : "items"} changed after being reconciled.`),
              ...behind.map((s) => `${s.account.name} is reconciled through ${formatDate(s.finished[0].endDate)} only.`),
            ].join(" "),
      href: "/reconcile",
    });
  }

  // Booked once a month is over, by a sync or an import; with neither since,
  // the period would close without it and the next one take it twice.
  const today = await companyToday(db);
  const due = (await assetStandings(db, today < through ? today : startOfDay(through))).reduce((s, a) => s + a.notBooked, 0);
  if (due > 0) {
    checks.push({
      id: "depreciation",
      label: "Depreciation booked",
      status: "todo",
      detail: `${due} ${due === 1 ? "month of depreciation isn't" : "months of depreciation aren't"} booked yet. Book ${due === 1 ? "it" : "them"} on Assets before closing.`,
      href: "/assets",
    });
  }

  // Closed over, one that is due waits for the books to be reopened.
  const waiting = (await recurringStandings(db, today)).reduce((s, r) => s + r.due.filter((d) => !d.closed && d.date <= to).length, 0);
  if (waiting > 0) {
    checks.push({
      id: "recurring",
      label: "Recurring entries booked",
      status: "todo",
      detail: `${waiting} recurring ${waiting === 1 ? "entry is" : "entries are"} due and not booked. Book or skip ${waiting === 1 ? "it" : "them"} on Recurring before closing.`,
      href: "/recurring",
    });
  }

  // Closed while whole on the loan, a payment's interest never gets to the
  // profit and loss: a closed one can't be split.
  const unsplit = (await loanStandings(db, today)).reduce((s, l) => s + l.payments.filter((p) => p.status === "OPEN" && p.interestCents > 0 && p.date <= to).length, 0);
  if (unsplit > 0) {
    checks.push({
      id: "loans",
      label: "Loan payments split",
      status: "todo",
      detail: `${unsplit} loan ${unsplit === 1 ? "payment isn't" : "payments aren't"} split into principal and interest yet. Split ${unsplit === 1 ? "it" : "them"} on Loans before closing.`,
      href: "/loans",
    });
  }

  // 1090: both legs of a Wise move net here; what's left is a conversion's
  // spread, or a leg that never synced (S31).
  const clearing = accounts.find((a) => a.code === WISE_CLEARING_CODE);
  const clearingCents = clearing ? usdOf.get(clearing.id) ?? 0 : 0;
  if (clearing && clearingCents !== 0) {
    checks.push({
      id: "clearing",
      label: "Wise transfers cleared",
      status: "todo",
      detail: `${clearing.code} ${clearing.name} holds ${formatUSD(clearingCents)} on ${formatDate(to)} — money in no bank. Usually the spread on a conversion: book it to ${FX_CODE}. If a leg hasn't synced yet, sync first.`,
      residual: { accountId: clearing.id, cents: clearingCents },
    });
  }

  // 1095: Ramp's record of each card payment, matched against the paying
  // bank's outflow. Negative is payments from a bank Frac doesn't see: a
  // negative asset on the balance sheet, which understates total assets —
  // the figure Delaware's franchise tax is worked from (R-M27). Not a residual
  // to book away: the bank, or its statement, is what's missing.
  const ramp = accounts.find((a) => a.code === RAMP_CLEARING_CODE);
  const rampCents = ramp ? usdOf.get(ramp.id) ?? 0 : 0;
  if (ramp && rampCents !== 0) {
    checks.push({
      id: "ramp-clearing",
      label: "Ramp payments matched",
      status: "todo",
      detail:
        rampCents < 0
          ? `${ramp.code} ${ramp.name} is ${formatUSD(rampCents)} on ${formatDate(to)}: Ramp was paid from a bank ${BRAND.name} doesn't see. Connect that bank, or import its statement, so each payment matches.`
          : `${ramp.code} ${ramp.name} holds ${formatUSD(rampCents)} on ${formatDate(to)}: a bank paid Ramp and Ramp hasn't reported the payment. Sync Ramp, then look again.`,
      href: "/integrations",
    });
  }

  // A foreign balance spent to nothing that still carries USD: the realised
  // gain or loss of the rates it moved at (S30).
  for (const a of accounts) {
    const currency = (a.currency || "USD").toUpperCase();
    if (!isWiseAccountCode(a.code) || currency === "USD") continue;
    const cents = usdOf.get(a.id) ?? 0;
    if (cents === 0 || nativeOf(a.id, currency) !== 0) continue;
    checks.push({
      id: `fx-${a.code}`,
      label: `${a.name}: no ${currency}, but USD left`,
      status: "todo",
      detail: `It holds no ${currency} on ${formatDate(to)} yet carries ${formatUSD(cents)} — the gain or loss of the rates it moved at. Book it to ${FX_CODE}.`,
      residual: { accountId: a.id, cents },
    });
  }

  const owed = accounts.find((a) => a.code === DUE_TO_FOUNDERS_CODE);
  const owedCents = owed ? -(usdOf.get(owed.id) ?? 0) : 0;
  // Paid back more than was owed: a loan to the founder, which the books
  // shouldn't hold by accident — usually a payment that was part repayment,
  // part pay, booked whole to 2600 (R-H7).
  if (owedCents < 0) {
    checks.push({
      id: "founders",
      label: "Owed to owners",
      status: "todo",
      detail: `${DUE_TO_FOUNDERS_CODE} ${owed?.name ?? "Due to owners"} is ${formatUSD(-owedCents)} the other way on ${formatDate(to)}: the owners were paid back more than they were owed. Split the payment that went past zero between ${DUE_TO_FOUNDERS_CODE} and the account for their pay or draws — or, if the company did lend it, tell your CPA.`,
      href: owed ? `/accounts/${owed.id}?${range}` : undefined,
    });
  }
  if (owedCents > 0) {
    checks.push({
      id: "founders",
      label: "Owed to owners",
      status: "note",
      detail: `${formatUSD(owedCents)} on ${formatDate(to)} — what the company owes its owners back; your CPA will ask about it.`,
      href: owed ? `/accounts/${owed.id}` : undefined,
    });
  }
  const obe = accounts.find((a) => a.code === OPENING_BALANCE_CODE);
  const obeCents = obe ? -(usdOf.get(obe.id) ?? 0) : 0;
  if (obeCents !== 0) {
    checks.push({
      id: "opening",
      label: "Opening balances",
      status: "note",
      detail: `${formatUSD(obeCents)} in ${OPENING_BALANCE_CODE} Opening Balance Equity — your CPA moves it to where it belongs.`,
      href: obe ? `/accounts/${obe.id}` : undefined,
    });
  }
  return checks;
}

/**
 * Books a residual the checklist found to 4950, dated the close date: the
 * whole USD balance of 1090 Wise Transfers Clearing, or of a foreign Wise
 * balance that holds none of its currency. Refused for anything else, in the
 * closed period, when there is nothing left, and on a day still to come — this
 * year's Dec 31 would take the cash now and show nowhere until then (R-H9).
 */
export async function bookResidual(
  db: WorkspaceDb,
  accountId: string,
  through: Date,
  now = new Date()
): Promise<{ ok: true; entryId: string; cents: number } | { ok: false; error: string }> {
  if (!Number.isFinite(through.getTime())) return { ok: false, error: "That isn't a date." };
  // A ledger day, at midnight like every other entry's (lib/period.ts → bankDay).
  const day = startOfDay(through);
  const today = await companyToday(db, now);
  if (day > today) {
    return { ok: false, error: `${formatDate(day)} hasn't come yet — book it through today, ${formatDate(today)}, or an earlier close date.` };
  }
  const to = endOfDay(day);
  try {
    return await db.$tx(async (tx) => {
      // The account's row locked before its balance is read: a second click
      // waits for the first to commit, then finds nothing left to book, where
      // both used to read the same residual and book it twice.
      await tx.$queryRaw`SELECT 1 FROM "Account" WHERE "Account"."workspaceId" = current_workspace_id() AND "id" = ${accountId} FOR UPDATE`;
      const locked = await lockError(tx, day);
      if (locked) throw new Refused(locked);
      const [{ accounts, usdOf, nativeOf }, fx] = await Promise.all([
        balancesAt(tx, to),
        tx.account.findFirst({ where: { code: FX_CODE }, select: { id: true } }),
      ]);
      const account = accounts.find((a) => a.id === accountId);
      if (!account || !fx) throw new Refused("Account not found.");
      const currency = (account.currency || "USD").toUpperCase();
      const isClearing = account.code === WISE_CLEARING_CODE;
      const isSpentForeign = isWiseAccountCode(account.code) && currency !== "USD" && nativeOf(account.id, currency) === 0;
      if (!isClearing && !isSpentForeign) {
        throw new Refused("Only Wise Transfers Clearing, or a foreign Wise balance that holds none of its currency, is booked off this way.");
      }
      const cents = usdOf.get(account.id) ?? 0;
      if (cents === 0) throw new Refused("There's nothing left to book.");
      const abs = Math.abs(cents);
      // A debit balance left over is a loss (DR 4950); a credit one a gain.
      const je = await createJournalEntry(
        {
          date: day,
          memo: `FX residual on ${account.code} ${account.name} at ${formatDate(day)}`,
          lines:
            cents > 0
              ? [
                  { accountId: fx.id, debitCents: abs },
                  { accountId: account.id, creditCents: abs },
                ]
              : [
                  { accountId: account.id, debitCents: abs },
                  { accountId: fx.id, creditCents: abs },
                ],
        },
        tx
      );
      return { ok: true as const, entryId: je.id, cents };
    });
  } catch (e) {
    return fail(e);
  }
}
