import { z } from "zod";
import { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { categorySide, isCardCode, isReservedCode, LOANS_PAYABLE_CODE, pickBankLine } from "@/lib/accounts";
import { atOnce } from "@/lib/atOnce";
import { accountBalances } from "@/lib/balances";
import { splitTransactionIn } from "@/lib/journalEdits";
import { lockForEdit } from "@/lib/journal";
import { booksLockedThrough, isLocked, oneAtATime } from "@/lib/lock";
import { addOwnAccount, ownAccount, type Wanted } from "@/lib/ownAccount";
import { formatUSD } from "@/lib/money";
import { endOfDay, startOfDay } from "@/lib/period";
import { reclassifiedLineId, reclassifiedTo } from "@/lib/reclassify";
import { fail, Refused, type Result } from "@/lib/result";
import {
  formatRate,
  monthlyPaymentCents,
  payDown,
  remainingSchedule,
  termsProblem,
  type InterestMethod,
  type LoanState,
  type LoanTerms,
  type PaidRow,
  type PaymentFact,
  type ScheduleRow,
} from "@/lib/loanMath";

// Loans: the register, and splitting the payments the bank reports into
// principal and interest. docs/loans-and-deductions.md → "Loans".
//
// The bank says "payment, $500" and the categoriser files all of it to the
// loan's liability account, which is half right: the interest is an expense.
// What was paid is read from the ledger every time, never kept here, so a
// split a person rewrote on Transactions is simply how it is. A payment is
// left alone once it is split, or once somebody decided it (LoanPayment).

const LOANS_PAYABLE: Wanted = {
  code: LOANS_PAYABLE_CODE,
  last: "2599",
  name: "Loans Payable",
  type: "LIABILITY",
  like: /loan|mortgage|note/i,
};
const INTEREST_EXPENSE: Wanted = {
  code: "6140",
  last: "6149",
  name: "Interest Expense",
  type: "EXPENSE",
  taxLine: "interest_other",
  description: "Interest on loans and cards.",
  like: /interest/i,
};

const Cents = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const LoanInput = z.object({
  name: z.string().trim().min(1, "Give the loan a name.").max(80),
  amountCents: Cents,
  rateMilli: z.number().int().min(0).max(100_000),
  termMonths: z.number().int().min(1).max(600),
  startedOn: z.date(),
  firstPaymentOn: z.date(),
  paymentCents: Cents.nullable(),
  interestMethod: z.enum(["MONTHLY", "DAILY"]),
  openingBalanceCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  openingOn: z.date().nullable(),
  autoSplit: z.boolean(),
  /** Null adds an account for this loan. */
  liabilityAccountId: z.string().min(1).nullable(),
  /** Null is the company's interest account, added if it has none. */
  interestAccountId: z.string().min(1).nullable(),
});
export type LoanInput = z.infer<typeof LoanInput>;

const LOAN_SELECT = {
  id: true,
  name: true,
  amountCents: true,
  rateMilli: true,
  termMonths: true,
  startedOn: true,
  firstPaymentOn: true,
  paymentCents: true,
  interestMethod: true,
  openingBalanceCents: true,
  openingOn: true,
  autoSplit: true,
  liabilityAccountId: true,
  interestAccountId: true,
  pastInterestAccountIds: true,
  liabilityAccount: { select: { id: true, code: true, name: true, type: true } },
  interestAccount: { select: { id: true, code: true, name: true, type: true } },
} satisfies Prisma.LoanSelect;

type AccountRef = { id: string; code: string; name: string; type: string };
type LoanRow = LoanTerms & {
  id: string;
  name: string;
  autoSplit: boolean;
  liabilityAccountId: string;
  interestAccountId: string;
  /** Where its interest was booked before the account was changed: those payments' interest is still interest. */
  pastInterestAccountIds: string[];
  liabilityAccount: AccountRef;
  interestAccount: AccountRef;
};

const asLoan = <T extends { interestMethod: string }>(l: T) => ({ ...l, interestMethod: l.interestMethod as InterestMethod });

/**
 * Adds a loan to the register, or rewrites its terms. The next pass works the
 * open payments the terms split out again; a person's splits stay.
 */
export async function saveLoan(
  db: WorkspaceDb,
  input: LoanInput,
  id?: string
): Promise<{ ok: true; id: string; liabilityAccount: string } | { ok: false; error: string }> {
  const { liabilityAccountId, interestAccountId, ...rest } = input;
  if ((rest.openingOn === null) !== (rest.openingBalanceCents === null)) {
    return { ok: false, error: "Give both what was owed and the day the lender's statement says so, or neither." };
  }
  const terms = { ...rest, startedOn: startOfDay(rest.startedOn), firstPaymentOn: startOfDay(rest.firstPaymentOn), openingOn: rest.openingOn && startOfDay(rest.openingOn) };
  const problem = termsProblem(terms);
  if (problem) return { ok: false, error: problem };
  try {
    return await db.$tx(async (tx) => {
      if (!id) {
        // Not twice from a call sent again, or a form submitted from two tabs.
        await oneAtATime(tx);
        const same = await tx.loan.findFirst({ where: { name: terms.name, amountCents: terms.amountCents, firstPaymentOn: terms.firstPaymentOn }, select: { id: true } });
        if (same) throw new Refused(`${terms.name} is here already, with that amount and first payment. If this is another one, give it its own name.`);
      }
      const liability = liabilityAccountId
        ? await pickedAccount(tx, liabilityAccountId, "LIABILITY")
        : await addOwnAccount(tx, {
            ...LOANS_PAYABLE,
            // A new account of its own: 2500 is whatever was already filed there.
            code: "2501",
            name: rest.name,
            description: "What is still owed on this loan. A payment's principal comes off here; its interest is an expense.",
          });
      const holder = await tx.loan.findFirst({ where: { liabilityAccountId: liability.id, ...(id ? { id: { not: id } } : {}) }, select: { name: true } });
      if (holder) throw new Refused(`${liability.code} ${liability.name} already carries “${holder.name}”. Each loan needs an account of its own, so its payments can be told apart.`);
      const interest = interestAccountId ? await pickedAccount(tx, interestAccountId, "EXPENSE") : await ownAccount(tx, INTEREST_EXPENSE);
      const before = id
        ? await tx.loan.findUnique({ where: { id }, select: { liabilityAccountId: true, interestAccountId: true, pastInterestAccountIds: true, _count: { select: { payments: true } } } })
        : null;
      if (id && !before) throw new Refused("That loan is no longer here.");
      if (before && before.liabilityAccountId !== liability.id && before._count.payments > 0) {
        throw new Refused("Payments are already split on the account it has. To move it, remove the loan and add it again on the other one.");
      }
      const past = new Set(before ? [...before.pastInterestAccountIds, before.interestAccountId] : []);
      past.delete(interest.id);
      const data = { ...terms, liabilityAccountId: liability.id, interestAccountId: interest.id, pastInterestAccountIds: [...past] };
      const saved = id
        ? await tx.loan.update({ where: { id }, data, select: { id: true } })
        : await tx.loan.create({ data, select: { id: true } });
      return { ok: true as const, id: saved.id, liabilityAccount: `${liability.code} ${liability.name}` };
    });
  } catch (e) {
    // Two loans saved at once onto one account: the index said no to the second.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return { ok: false, error: "That account was just taken by another loan or account. Try again." };
    }
    return fail(e);
  }
}

async function pickedAccount(tx: TenantDb, id: string, type: "LIABILITY" | "EXPENSE") {
  const a = await tx.account.findUnique({ where: { id }, select: { id: true, code: true, name: true, type: true, isArchived: true, currency: true } });
  if (!a) throw new Refused("Account not found.");
  if (a.isArchived) throw new Refused(`${a.code} ${a.name} is archived.`);
  if (a.type !== type) throw new Refused(type === "LIABILITY" ? "A loan is owed on a liability account." : "Interest is an expense: pick an expense account.");
  if (a.currency.toUpperCase() !== "USD") throw new Refused(`${a.code} ${a.name} holds ${a.currency}, and a loan here is in US dollars.`);
  if (isReservedCode(a.code) || (type === "LIABILITY" && isCardCode(a.code))) {
    throw new Refused(`${a.code} ${a.name} is used for something else. Pick the loan's own account.`);
  }
  return a;
}

/** Takes a loan off the register. Nothing in the books changes: its payments keep the split they have. */
export async function removeLoan(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    const r = await db.loan.deleteMany({ where: { id } });
    return r.count === 1 ? { ok: true } : { ok: false, error: "That loan is no longer here." };
  } catch (e) {
    return fail(e);
  }
}

export type LoanPaymentRow = Omit<PaidRow, "problem"> & {
  /** Null for a journal entry by hand. */
  transactionId: string | null;
  entryId: string;
  description: string;
  /**
   * OPEN: nobody has split it, and the figures here are what a split would
   * book. LOCKED: the same, inside the closed period. SPLIT: as the books have
   * it. RETURNED: the bank sent the money back, and the books don't undo the
   * payment's split. OVERPAID: more than was owed.
   */
  status: "OPEN" | "LOCKED" | "SPLIT" | "RETURNED" | "OVERPAID";
  /** Lines besides the principal and the interest (escrow, a fee): split it on Transactions. */
  hasOtherParts: boolean;
  /** Whole on the loan, and left so: a journal entry after it booked its interest. */
  interestByHand: boolean;
};

type LoanStanding = {
  loan: LoanRow;
  paymentCents: number;
  payments: LoanPaymentRow[];
  state: LoanState;
  /** What is still to come, from the last payment made. A row due before today hasn't been paid. */
  remaining: ScheduleRow[];
  interestPaidCents: number;
  /** What the ledger says is owed today, on the loan's account. */
  ledgerCents: number;
};

async function listLoans(db: TenantDb): Promise<LoanRow[]> {
  return (await db.loan.findMany({ select: LOAN_SELECT, orderBy: [{ startedOn: "asc" }, { name: "asc" }] })).map(asLoan);
}

/** Every loan with where it stands, or the one asked for. */
export async function loanStandings(db: TenantDb, today: Date, id?: string): Promise<LoanStanding[]> {
  const loans = id
    ? (await db.loan.findMany({ where: { id }, select: LOAN_SELECT })).map(asLoan)
    : await listLoans(db);
  if (loans.length === 0) return [];
  const [sums, lockedThrough] = await Promise.all([accountBalances(db, { to: endOfDay(today) }), booksLockedThrough(db, { view: true })]);
  const balances = new Map(sums.map((b) => [b.id, b.signedCents]));
  // A few loans at a time: each walk is a query or two of its own, and a
  // register read all at once would take every connection there is.
  const turn = atOnce(3);
  return Promise.all(
    loans.map((loan) =>
      turn(async () => {
        const { rows, state } = await walk(db, loan, lockedThrough);
        return {
          loan,
          paymentCents: monthlyPaymentCents(loan),
          payments: rows,
          state,
          remaining: remainingSchedule(loan, state),
          interestPaidCents: rows.reduce((s, r) => s + r.interestCents, 0),
          ledgerCents: balances.get(loan.liabilityAccountId) ?? 0,
        };
      })
    )
  );
}

const PAYMENT_LINES = { select: { id: true, accountId: true, debitCents: true, creditCents: true, account: { select: { code: true, type: true, isCash: true } } } };
const DECISION = { select: { loanId: true, entryId: true, interestCents: true, decidedBy: true } };

type Entry = Awaited<ReturnType<typeof loanEntries>>[number];
type Part = Entry["lines"][number];

// Every entry that moved this loan: a line on its account, or a payment that
// was decided to be all interest, which leaves none there. Not a reversed one
// or its reversal, which cancel; not a pending charge or a transfer's entry.
function loanEntries(db: TenantDb, loan: Pick<LoanRow, "id" | "liabilityAccountId" | "openingOn">) {
  return db.journalEntry.findMany({
    where: {
      ...(loan.openingOn ? { date: { gt: endOfDay(loan.openingOn) } } : {}),
      reversesId: null,
      reversedBy: { is: null },
      AND: [
        { OR: [{ lines: { some: { accountId: loan.liabilityAccountId } } }, { transaction: { is: { loanPayment: { is: { loanId: loan.id } } } } }] },
        { OR: [{ transaction: { is: null } }, { transaction: { is: { isPending: false, transferPairId: null } } }] },
      ],
    },
    orderBy: [{ date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      date: true,
      memo: true,
      clientReference: true,
      transaction: { select: { id: true, source: true, description: true, amountCents: true, loanPayment: DECISION } },
      lines: PAYMENT_LINES,
    },
  });
}

/** The accounts this loan's interest is, or used to be, booked to. */
const isInterest = (loan: LoanRow, l: Pick<Part, "accountId">) => l.accountId === loan.interestAccountId || loan.pastInterestAccountIds.includes(l.accountId);

/** The payment in a category side that is whole on the loan, not split: its amount, or null. */
function wholeOn(loan: LoanRow, parts: Part[]): number | null {
  return parts.length === 1 && parts[0].accountId === loan.liabilityAccountId && parts[0].debitCents > 0 ? parts[0].debitCents : null;
}

/** Whether a category side is still just what a split into this much interest wrote. */
function asWritten(loan: LoanRow, parts: Part[], interestCents: number): boolean {
  return (
    parts.length > 0 &&
    parts.every((l) => l.debitCents > 0 && (l.accountId === loan.liabilityAccountId || isInterest(loan, l))) &&
    parts.reduce((s, l) => s + (isInterest(loan, l) ? l.debitCents : 0), 0) === interestCents
  );
}

type DecidedBy = "TERMS" | "PERSON";
/** A payment's row, and what the books should be made to say: nothing when they already do. */
type Walked = LoanPaymentRow & { write: { interestCents: number; by: DecidedBy } | null };

/**
 * Every payment on the loan, in order, with its interest and what was owed
 * after it. `rework` names the split payments to work out afresh: the ones
 * the terms decided, when an older payment has been filed since and took
 * some of their interest.
 */
async function walk(
  db: TenantDb,
  loan: LoanRow,
  lockedThrough: Date | null,
  rework: (transactionId: string, by: DecidedBy | null) => boolean = () => false
): Promise<{ rows: Walked[]; state: LoanState }> {
  const entries = await loanEntries(db, loan);
  // A closed-period payment since reclassified isn't on this loan any more
  // (lib/reclassify.ts); there are none while nothing is closed.
  const moved = lockedThrough
    ? await reclassifiedTo(db, entries.flatMap((e) => e.lines.filter((l) => l.accountId === loan.liabilityAccountId).map((l) => l.id)))
    : new Map<string, AccountRef>();

  type Split = { principalCents: number; interestCents: number };
  type Fact = PaymentFact & {
    entry: Entry;
    /** Whole on the loan: nobody has split it. */
    whole: boolean;
    /** What the books have for it now, when it is split. */
    has: Split | null;
    /** The figure to write for one whose decision is remembered from before a rebuild, or that is being worked out again. */
    by: DecidedBy | null;
    returned: boolean;
    hasOtherParts: boolean;
    byHand?: boolean;
  };
  const facts: Fact[] = [];
  // The last day whose interest somebody booked by a journal entry of their own.
  let byHandTo: Date | null = null;
  for (const e of entries) {
    const t = e.transaction;
    const onLoan = e.lines.filter((l) => l.accountId === loan.liabilityAccountId && !moved.has(l.id));
    const net = (ls: Part[]) => ls.reduce((s, l) => s + l.debitCents - l.creditCents, 0);
    const principal = net(onLoan);
    const interest = net(e.lines.filter((l) => isInterest(loan, l)));
    const parts = t ? categorySide(e.lines, pickBankLine(t.source, e.lines, t.amountCents)) : [];
    const decision = t?.loanPayment?.loanId === loan.id ? t.loanPayment : null;
    const decided = decision?.entryId === e.id ? decision : null;
    const base = { id: e.id, date: startOfDay(e.date), entry: e, by: null, returned: false };
    // Moved to another loan or category since: its interest went with it.
    if (onLoan.length === 0 && !(decided && asWritten(loan, parts, decided.interestCents))) continue;
    if (principal < 0) {
      // Money in on the loan's account: what was borrowed, unless it is a
      // payment the bank sent back, which undoes the last one of that size.
      // The correcting entry that takes a misfiled payment off it is neither.
      if (reclassifiedLineId(e.clientReference)) continue;
      // Interest moved off the payments, or added to what is owed, by a journal
      // entry: every debit in it is this loan's interest.
      if (!t && e.lines.every((l) => l.debitCents === 0 || isInterest(loan, l))) {
        const has = { principalCents: principal, interestCents: -principal };
        facts.push({ ...base, amountCents: 0, booked: has, has, whole: false, hasOtherParts: false });
        byHandTo = base.date;
        continue;
      }
      const back = -principal - interest;
      const i = facts.findLastIndex((f) => !f.returned && f.amountCents === back && f.amountCents > 0);
      if (i < 0) continue;
      const f = facts[i];
      if (f.whole) {
        // Whole on the loan both ways: the books already cancel out.
        facts.splice(i, 1);
        continue;
      }
      f.returned = true;
      f.booked = f.has;
      const undone = { principalCents: -f.has!.principalCents, interestCents: -f.has!.interestCents };
      facts.push({ ...base, amountCents: -back, booked: undone, has: undone, whole: false, returned: interest !== undone.interestCents, hasOtherParts: false });
      continue;
    }
    const whole = decided ? null : wholeOn(loan, parts);
    if (whole !== null) {
      // Split before, and booked whole again since by a rebuild. A person's
      // figure is put back as it was; the terms' own is worked out again,
      // unless this loan only splits when asked.
      const figure = decision && (decision.decidedBy === "PERSON" || !loan.autoSplit) ? Math.min(decision.interestCents, whole) : null;
      const booked = figure === null ? null : { principalCents: whole - figure, interestCents: figure };
      facts.push({ ...base, amountCents: whole, booked, has: null, whole: true, by: booked ? (decision!.decidedBy as DecidedBy) : null, hasOtherParts: false });
    } else if (principal > 0 || interest > 0) {
      const has = { principalCents: principal, interestCents: interest };
      const hasOtherParts = parts.some((l) => l.accountId !== loan.liabilityAccountId && !isInterest(loan, l));
      // Only a decision the books still show as it was written is the terms'
      // own: anything else is how somebody wants it.
      const terms = decided?.decidedBy === "TERMS" && asWritten(loan, parts, decided.interestCents);
      const again = !!t && !hasOtherParts && !isLocked(e.date, lockedThrough) && rework(t.id, terms ? "TERMS" : null);
      facts.push({ ...base, amountCents: principal + interest, booked: again ? null : has, has, whole: false, hasOtherParts });
    }
  }

  // That entry is the interest of the payments before it, which stay whole:
  // split as well, they would book it a second time.
  for (const f of facts) {
    if (!byHandTo || !f.whole || f.by || f.date > byHandTo) continue;
    f.booked = f.has = { principalCents: f.amountCents, interestCents: 0 };
    f.whole = false;
    f.byHand = true;
  }

  const byId = new Map(facts.map((f) => [f.id, f]));
  const { rows, state } = payDown(loan, facts);
  return {
    state,
    rows: rows.map(({ problem, ...r }) => {
      const f = byId.get(r.id)!;
      const locked = isLocked(f.entry.date, lockedThrough);
      const status: LoanPaymentRow["status"] = f.whole
        ? problem ?? (locked ? "LOCKED" : "OPEN")
        : f.returned && f.amountCents < 0
          ? "RETURNED"
          : "SPLIT";
      const changed = f.whole || (f.booked === null && r.interestCents !== f.has!.interestCents);
      return {
        id: r.id,
        date: r.date,
        amountCents: r.amountCents,
        booked: r.booked,
        interestCents: r.interestCents,
        principalCents: r.principalCents,
        balanceCents: r.balanceCents,
        transactionId: f.entry.transaction?.id ?? null,
        entryId: f.entry.id,
        description: f.entry.transaction?.description ?? f.entry.memo ?? "Journal entry",
        status,
        hasOtherParts: f.hasOtherParts,
        interestByHand: f.byHand === true,
        write: changed && !problem && !locked && f.entry.transaction ? { interestCents: r.interestCents, by: f.by ?? "TERMS" } : null,
      };
    }),
  };
}

/**
 * Writes one payment's split, in its own transaction, if the payment is still
 * as it was read: whole on the loan, or split by the terms and not touched
 * since. Somebody splitting it, moving it or closing its period meanwhile
 * wins, and this does nothing.
 */
async function writeRow(db: WorkspaceDb, loan: LoanRow, row: Walked): Promise<boolean> {
  return db.$tx(async (tx) => {
    const t = await paymentNow(tx, row.transactionId!);
    if (!t || t.journalEntryId !== row.entryId) return false;
    const decided = t.loanPayment?.loanId === loan.id && t.loanPayment.entryId === row.entryId ? t.loanPayment : null;
    const untouched = decided
      ? decided.decidedBy === "TERMS" && asWritten(loan, t.parts, decided.interestCents)
      : wholeOn(loan, t.parts) !== null;
    if (!untouched || t.parts.reduce((s, l) => s + l.debitCents, 0) !== row.amountCents) return false;
    await writeSplit(tx, loan, row.transactionId!, row.amountCents, row.write!.interestCents);
    await decide(tx, loan.id, row.transactionId!, row.entryId, row.write!.interestCents, row.write!.by);
    return true;
  });
}

/** A payment as it is now, locked for this transaction: its decision, and the lines that say what it was for. */
async function paymentNow(tx: TenantDb, transactionId: string) {
  await lockForEdit(tx, { transactionIds: [transactionId] });
  const t = await tx.transaction.findUnique({
    where: { id: transactionId },
    select: { source: true, amountCents: true, journalEntryId: true, loanPayment: DECISION, journalEntry: { select: { lines: PAYMENT_LINES } } },
  });
  if (!t?.journalEntry) return null;
  return { ...t, parts: categorySide(t.journalEntry.lines, pickBankLine(t.source, t.journalEntry.lines, t.amountCents)) };
}

async function writeSplit(tx: TenantDb, loan: LoanRow, transactionId: string, amountCents: number, interestCents: number) {
  await splitTransactionIn(
    tx,
    transactionId,
    [
      { accountId: loan.liabilityAccountId, amountCents: amountCents - interestCents },
      { accountId: loan.interestAccountId, amountCents: interestCents },
    ].filter((p) => p.amountCents > 0)
  );
}

async function decide(tx: TenantDb, loanId: string, transactionId: string, entryId: string, interestCents: number, decidedBy: DecidedBy) {
  const data = { loanId, entryId, interestCents, decidedBy };
  const r = await tx.loanPayment.updateMany({ where: { transactionId }, data });
  if (r.count === 0) await tx.loanPayment.create({ data: { transactionId, ...data } });
}

/**
 * Splits every payment nobody has split yet, oldest first: after each sync
 * for the loans that ask for it, or one loan's when a person says so. A split
 * the terms made earlier is worked out again, so filing an older payment
 * late puts the ones after it right. Leaves the closed period, a payment of
 * more than was owed, and one that somebody has split or decided.
 */
export async function splitLoanPayments(
  db: WorkspaceDb,
  opts: { loanId?: string } = {}
): Promise<{ split: number; left: number }> {
  const loans = (await db.loan.findMany({ where: opts.loanId ? { id: opts.loanId } : {}, select: LOAN_SELECT })).map(asLoan);
  let split = 0;
  let left = 0;
  if (loans.length === 0) return { split, left };
  const lockedThrough = await booksLockedThrough(db, { view: true });
  for (const loan of loans) {
    const asked = !!opts.loanId || loan.autoSplit;
    const { rows } = await walk(db, loan, lockedThrough, (_, by) => asked && by === "TERMS");
    for (const row of rows) {
      if (row.status === "OVERPAID") left++;
      // A loan that isn't split by itself still gets back, after a rebuild,
      // what was decided for its payments: those come with their figure.
      if (!row.write || !(asked || row.booked)) continue;
      try {
        if (await writeRow(db, loan, row)) split++;
      } catch (e) {
        // One that can't be (its interest account archived since) doesn't stop
        // the rest, or the sync; the loan's page still shows it as not split.
        if (!(e instanceof Refused)) throw e;
        left++;
      }
    }
  }
  return { split, left };
}

/**
 * A person's word on one payment: how much of it was interest, from the
 * lender's statement, or null for what the terms say. 0 is "all principal",
 * and stays so. A payment with other parts (escrow, a fee) is split on
 * Transactions instead.
 */
export async function setPaymentInterest(
  db: WorkspaceDb,
  loanId: string,
  transactionId: string,
  interestCents: number | null
): Promise<{ ok: true; interestCents: number; principalCents: number } | { ok: false; error: string }> {
  try {
    const loan = (await db.loan.findMany({ where: { id: loanId }, select: LOAN_SELECT })).map(asLoan)[0];
    if (!loan) throw new Refused("That loan is no longer here.");
    // By the terms, it is worked out again whoever split it before.
    const { rows } = await walk(db, loan, await booksLockedThrough(db, { view: true }), (id) => interestCents === null && id === transactionId);
    const row = rows.find((r) => r.transactionId === transactionId && r.amountCents > 0);
    if (!row) throw new Refused("That isn't a payment on this loan. File it to the loan's account first.");
    if (row.hasOtherParts) throw new Refused("That payment has other parts besides principal and interest. Change its split on Transactions.");
    if (row.interestByHand) {
      throw new Refused("A journal entry after this payment already books the loan's interest, so splitting it would count that twice. Reverse that entry first.");
    }
    const interest = interestCents ?? row.interestCents;
    if (!Number.isInteger(interest) || interest < 0 || interest > row.amountCents) {
      throw new Refused(`The interest can be anything from nothing to the whole ${formatUSD(row.amountCents)}.`);
    }
    if (interestCents === null && row.principalCents + row.interestCents !== row.amountCents) {
      throw new Refused("That payment is more than the loan was owed, so its terms don't say what the rest was. Type the interest, or split it on Transactions.");
    }
    await db.$tx(async (tx) => {
      const now = await paymentNow(tx, transactionId);
      // Only the parts this rewrites: one moved to another category, or a fee
      // added, since it was read is somebody's decision.
      if (now?.journalEntryId !== row.entryId || now.parts.some((l) => l.accountId !== loan.liabilityAccountId && !isInterest(loan, l))) {
        throw new Refused("That payment has changed. Reload and try again.");
      }
      // splitTransactionIn refuses a total that no longer matches, and the closed period.
      await writeSplit(tx, loan, transactionId, row.amountCents, interest);
      await decide(tx, loan.id, transactionId, row.entryId, interest, interestCents === null ? "TERMS" : "PERSON");
    });
    return { ok: true, interestCents: interest, principalCents: row.amountCents - interest };
  } catch (e) {
    return fail(e);
  }
}

/** "Van loan, $25,000.00 at 6.875% over 60 months", for the activity log and an assistant. */
export function loanLabel(l: Pick<LoanRow, "name" | "amountCents" | "rateMilli" | "termMonths">): string {
  return `${l.name}, ${formatUSD(l.amountCents)} at ${formatRate(l.rateMilli)} over ${l.termMonths} months`;
}
