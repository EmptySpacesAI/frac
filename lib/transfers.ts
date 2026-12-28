import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { systemDb } from "@/lib/db";
import { formatUSD } from "@/lib/money";
import { normalizeText } from "@/lib/categorize/normalize";
import { lockError } from "@/lib/lock";
import { isCashAccount, pickBankLine, RAMP_CLEARING_CODE, UNCATEGORIZED_CODES } from "@/lib/accounts";
import { createJournalEntry, lockForEdit, validateJournalLines, type JournalLineInput } from "@/lib/journal";
import { feedLinesFor, loadFeedContext } from "@/lib/rebuild";
import { CARD_CHARGE_SOURCES } from "@/lib/feedSigns";
import { Refused, fail, type Result } from "@/lib/result";
import { moveAttached } from "@/lib/documents";
import { statementLines } from "@/lib/statementLines";
import { moveTick, transactionItem } from "@/lib/statements";
import { DAY_MS } from "@/lib/period";

// A transfer between two of the company's own accounts arrives as two
// transactions: an outflow in one feed, an inflow in another. Unpaired, the
// books show both an expense and a deposit that never happened. Pairing
// rewrites the outflow's entry as DR inflow bank / CR outflow bank and retires
// the inflow's entry; unpairing puts both back. lib/rebuild.ts clears
// feed↔feed pairings and re-books both halves the same way.
//
// A pair a person unmatched is kept (TransferRejection): the two matchers
// that run after every sync would otherwise find the same two rows under the
// same conditions and pair them again within hours. Matching the two by hand
// is still allowed, and takes the rejection back.

/** A pair's key, the same whichever half comes first. */
export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

const ordered = (a: string, b: string) => (a < b ? { lowId: a, highId: b } : { lowId: b, highId: a });

/** The pairs among these transactions that a person unmatched, as pairKeys: not for a matcher to pair again. */
async function rejectedPairs(db: TenantDb, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  // Both halves must be among the candidates for the pair to come up at all,
  // so the lower id alone finds every row that matters.
  const out = new Set<string>();
  const CHUNK = 5000;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const rows = await db.transferRejection.findMany({
      where: { lowId: { in: ids.slice(i, i + CHUNK) } },
      select: { lowId: true, highId: true },
    });
    for (const r of rows) out.add(pairKey(r.lowId, r.highId));
  }
  return out;
}

// Ramp dates a card payment when it starts the ACH pull; the paying bank posts
// it up to three business days later, a weekend or a holiday between. A move
// between two Mercury accounts at different partner banks takes as long.
const RAMP_PAYMENT_DAYS = 7;

// How far apart the two halves may be, as a fraction of the larger. A sanity
// check, not a matching tolerance: no FX spread plus wire fee comes near a
// quarter of the amount, so anything past it is a mis-pick.
const TRANSFER_TOLERANCE = 0.25;

const HALF_SELECT = {
  id: true,
  source: true,
  providerAccountId: true,
  date: true,
  amountCents: true,
  currency: true,
  description: true,
  isIgnored: true,
  isPending: true,
  transferPairId: true,
  journalEntryId: true,
  journalEntry: {
    select: {
      id: true,
      reversesId: true,
      reversedBy: { select: { id: true } },
      lines: {
        select: {
          id: true,
          accountId: true,
          debitCents: true,
          creditCents: true,
          nativeCurrency: true,
          nativeDebitCents: true,
          nativeCreditCents: true,
          fxRateToUsd: true,
          account: { select: { id: true, code: true, name: true, type: true, isCash: true } },
        },
      },
    },
  },
} as const;

type Half = NonNullable<Awaited<ReturnType<typeof loadHalf>>>;

/**
 * Two rows from different accounts at the same bank — two Brex cash accounts,
 * a Meow checking and a Meow savings — which book to one ledger account. A
 * move between them is a transfer too, though both halves sit on 1010 (S12):
 * before, it could only be expense plus income.
 */
export function differentBankAccounts(
  a: { source: string; providerAccountId: string | null },
  b: { source: string; providerAccountId: string | null }
): boolean {
  return a.source === b.source && !!a.providerAccountId && !!b.providerAccountId && a.providerAccountId !== b.providerAccountId;
}

function loadHalf(db: TenantDb, id: string) {
  return db.transaction.findUnique({ where: { id }, select: HALF_SELECT });
}

/** The transaction's own bank line, by its source — never "the first asset line". */
function bankLineOf(t: Pick<Half, "source" | "journalEntry" | "amountCents">) {
  return t.journalEntry ? pickBankLine(t.source, t.journalEntry.lines, t.amountCents) : undefined;
}

/**
 * Why `t` cannot be one half of a transfer, or null. Shared by the candidate
 * list, the auto-matcher and pairTransfer so they never disagree.
 */
function halfProblem(t: Half): string | null {
  if (t.isIgnored) return "That transaction was deleted.";
  if (t.isPending) return "A pending card charge can't be matched until it settles.";
  if (t.source === "RAMP_CARD") {
    return "A card charge isn't a transfer — Ramp's card payments are their own rows; match one of those.";
  }
  if (CARD_CHARGE_SOURCES.includes(t.source)) {
    return "A card charge isn't a transfer — a card paydown is booked from the bank that paid it.";
  }
  if (!t.journalEntry) return "Both transactions must still have a journal entry.";
  if (t.transferPairId) return "One or both transactions are already matched.";
  if (t.journalEntry.reversedBy) return "That entry has been reversed; delete the reversal first.";
  if (t.journalEntry.reversesId) return "A reversal can't be matched as a transfer.";
  return null;
}

type Lined = {
  source: string;
  amountCents: number;
  journalEntry: { lines: Array<{ accountId: string; account: { code: string; type: string; isCash: boolean } }> } | null;
};

/**
 * The other bank an entry already moves money to or from — a sweep to
 * Treasury (1200, a cash equivalent), a row filed onto a bank before that
 * bank's own rows arrived — or undefined.
 */
function otherBankOf(t: Lined): string | undefined {
  if (!t.journalEntry) return undefined;
  const bank = pickBankLine(t.source, t.journalEntry.lines, t.amountCents);
  return t.journalEntry.lines.find((l) => l !== bank && l.account.type === "ASSET" && l.account.isCash)?.accountId;
}

/**
 * An entry already bank-to-bank pairs only with that other bank's own row:
 * the same money twice, which pairing collapses into one. With any other
 * bank's row it would be rewritten away — a $50k sweep to Treasury taken for
 * the other half of a $50k deposit elsewhere — so it isn't a partner there,
 * nor a rival standing in a real pair's way.
 */
function bankToBankFits(a: Lined, b: Lined): boolean {
  const oa = otherBankOf(a);
  const ob = otherBankOf(b);
  if (oa && oa !== (b.journalEntry ? pickBankLine(b.source, b.journalEntry.lines, b.amountCents)?.accountId : undefined)) return false;
  if (ob && ob !== (a.journalEntry ? pickBankLine(a.source, a.journalEntry.lines, a.amountCents)?.accountId : undefined)) return false;
  return true;
}

/** [lo, hi] of the opposite-sign amounts that could be `amountCents`'s other half. */
export function counterpartRange(amountCents: number): { gte: number; lte: number } {
  const abs = Math.abs(amountCents);
  const lo = Math.ceil(abs * (1 - TRANSFER_TOLERANCE));
  const hi = Math.floor(abs * (1 + TRANSFER_TOLERANCE));
  return amountCents < 0 ? { gte: lo, lte: hi } : { gte: -hi, lte: -lo };
}

export type TransferCandidate = {
  id: string;
  date: Date;
  description: string;
  amountCents: number;
  /** The feed, for reading amountCents's sign: a Ramp payment out is stored positive. */
  source: string;
  bankAccountName: string;
  /** Absolute difference between the two halves; 0 when they agree to the cent. */
  differenceCents: number;
  /** Where a non-zero difference is booked: "4950" across currencies, "5900" within one. */
  differenceCode: "4950" | "5900" | null;
};

/**
 * Mirrors a person could pick for `primaryTxnId`: opposite direction, within
 * TRANSFER_TOLERANCE of the amount, within ±5 days — a week when either side
 * is a Ramp card payment, as for the auto-matcher, or both are Mercury — on a different bank, and
 * eligible by halfProblem. Sorted closest amount first.
 */
export async function transferCandidatesFor(
  db: WorkspaceDb,
  primaryTxnId: string
): Promise<TransferCandidate[]> {
  const primary = await loadHalf(db, primaryTxnId);
  if (!primary || halfProblem(primary)) return [];
  const primaryBank = bankLineOf(primary);
  if (!primaryBank) return [];

  const from = new Date(primary.date.getTime() - RAMP_PAYMENT_DAYS * DAY_MS);
  const to = new Date(primary.date.getTime() + RAMP_PAYMENT_DAYS * DAY_MS);
  const candidates = await db.transaction.findMany({
    where: {
      id: { not: primary.id },
      amountCents: counterpartRange(primary.amountCents),
      date: { gte: from, lte: to },
      isIgnored: false,
      isPending: false,
      source: { notIn: CARD_CHARGE_SOURCES },
      transferPairId: null,
      journalEntryId: { not: null },
    },
    select: HALF_SELECT,
    // The window (±5 days, ±25 %, the other direction) is already narrow; a
    // cap of 50 *before* the same-bank filter below could drop the real other
    // half behind a run of similar payouts into one bank (S92). This is only
    // a backstop.
    orderBy: { date: "asc" },
    take: 500,
  });

  const out: TransferCandidate[] = [];
  for (const c of candidates) {
    if (halfProblem(c) || !bankToBankFits(primary, c)) continue;
    const ramp = c.source === "RAMP_PAYMENT" || primary.source === "RAMP_PAYMENT";
    const mercury = c.source === "MERCURY_CHECKING" && primary.source === "MERCURY_CHECKING";
    if (!ramp && !mercury && Math.abs(c.date.getTime() - primary.date.getTime()) > 5 * DAY_MS) continue;
    const bank = bankLineOf(c);
    if (!bank || (bank.accountId === primaryBank.accountId && !differentBankAccounts(c, primary))) continue;
    const differenceCents = Math.abs(Math.abs(c.amountCents) - Math.abs(primary.amountCents));
    out.push({
      id: c.id,
      date: c.date,
      description: c.description,
      amountCents: c.amountCents,
      source: c.source,
      bankAccountName: bank.account.name,
      differenceCents,
      differenceCode:
        differenceCents === 0 ? null : c.currency !== primary.currency ? "4950" : "5900",
    });
  }
  out.sort((a, b) => a.differenceCents - b.differenceCents || a.date.getTime() - b.date.getTime());
  return out.slice(0, 25);
}

type PairResult = Result;

/**
 * Books `primary` and `mirror` as the two halves of one transfer. Either may
 * be the inflow. Validates inside the same transaction that writes: both
 * still booked, neither paired, deleted, pending, reversed or a card charge,
 * opposite signs, different banks, and amounts within TRANSFER_TOLERANCE —
 * the two halves rarely agree to the cent once a conversion or wire fee is
 * involved, and the difference is real money, booked to 4950 (across
 * currencies) or 5900 (a fee within one). The writes are conditional on the
 * rows being exactly as read, so two overlapping pairings cannot both land.
 */
export async function pairTransfer(
  db: WorkspaceDb,
  primaryTxnId: string,
  mirrorTxnId: string,
  // "matcher": one of the passes after a sync, which leaves alone a pair a
  // person unmatched. A person's own match takes that rejection back.
  by: "person" | "matcher" = "person"
): Promise<PairResult> {
  if (primaryTxnId === mirrorTxnId) {
    return { ok: false, error: "Can't match a transaction to itself." };
  }
  try {
    await db.$tx(async (tx) => {
      await lockForEdit(tx, { transactionIds: [primaryTxnId, mirrorTxnId] });
      // Read under the lock: an unmatch committing just before this is seen.
      const rejection = ordered(primaryTxnId, mirrorTxnId);
      if (by === "matcher") {
        if ((await tx.transferRejection.count({ where: rejection })) > 0) throw new Refused("These two were unmatched by hand.");
      }
      const [primary, mirror] = await Promise.all([
        loadHalf(tx, primaryTxnId),
        loadHalf(tx, mirrorTxnId),
      ]);
      if (!primary || !mirror) throw new Refused("Transaction(s) not found.");
      for (const t of [primary, mirror]) {
        const problem = halfProblem(t);
        if (problem) throw new Refused(problem);
      }
      if (Math.sign(primary.amountCents) === Math.sign(mirror.amountCents)) {
        throw new Refused("Transfer halves must have opposite signs (one in, one out).");
      }
      const locked = await lockError(tx, primary.date, mirror.date);
      if (locked) throw new Refused(locked);

      const inflow = primary.amountCents > 0 ? primary : mirror;
      const outflow = primary.amountCents > 0 ? mirror : primary;
      const inflowCents = Math.abs(inflow.amountCents);
      const outflowCents = Math.abs(outflow.amountCents);
      const difference = outflowCents - inflowCents;
      const larger = Math.max(inflowCents, outflowCents);
      if (larger > 0 && Math.abs(difference) > larger * TRANSFER_TOLERANCE) {
        throw new Refused(
          `Amounts differ by ${formatUSD(Math.abs(difference))} on ${formatUSD(larger)} ` +
            `— too far apart to be the same transfer.`
        );
      }

      const inflowBank = bankLineOf(inflow);
      const outflowBank = bankLineOf(outflow);
      if (!inflowBank || !outflowBank) {
        throw new Refused("Couldn't identify a bank account on each side.");
      }
      if (inflowBank.accountId === outflowBank.accountId && !differentBankAccounts(inflow, outflow)) {
        throw new Refused("Both halves point at the same account.");
      }
      if (!bankToBankFits(inflow, outflow)) {
        throw new Refused("One of these already moves money to another of your accounts (a sweep to Treasury, say), so it isn't this transfer's other half.");
      }

      const crossCurrency = inflow.currency !== outflow.currency;
      if (!crossCurrency && difference < 0) {
        // Within one currency money cannot arrive larger than it left; the
        // only way that happens is a mis-pick.
        throw new Refused(
          `${formatUSD(inflowCents)} arrived but only ${formatUSD(outflowCents)} left — ` +
            `a transfer within one currency can't gain value, so these aren't the same transfer.`
        );
      }
      const differenceCode = crossCurrency ? "4950" : "5900";
      let differenceAccountId: string | null = null;
      if (difference !== 0) {
        const account = await tx.account.findFirst({ where: { code: differenceCode } });
        if (!account) {
          throw new Refused(
            `The two halves differ by ${formatUSD(Math.abs(difference))}, which needs ` +
              `account ${differenceCode} to book against, and it doesn't exist. Run the seed.`
          );
        }
        differenceAccountId = account.id;
      }

      // DR inflow bank / CR outflow bank, each keeping its own native-currency
      // metadata, with the difference squaring the entry: outflow > inflow
      // means value was lost in transit (debit the difference account);
      // inflow > outflow means it was gained (credit it).
      const lines: JournalLineInput[] = [
        {
          accountId: inflowBank.accountId,
          debitCents: inflowCents,
          creditCents: 0,
          nativeCurrency: inflowBank.nativeCurrency,
          nativeDebitCents: inflowBank.nativeDebitCents,
          nativeCreditCents: inflowBank.nativeCreditCents,
          fxRateToUsd: inflowBank.fxRateToUsd,
        },
        {
          accountId: outflowBank.accountId,
          debitCents: 0,
          creditCents: outflowCents,
          nativeCurrency: outflowBank.nativeCurrency,
          nativeDebitCents: outflowBank.nativeDebitCents,
          nativeCreditCents: outflowBank.nativeCreditCents,
          fxRateToUsd: outflowBank.fxRateToUsd,
        },
        ...(differenceAccountId
          ? [
              {
                accountId: differenceAccountId,
                debitCents: difference > 0 ? difference : 0,
                creditCents: difference < 0 ? -difference : 0,
              },
            ]
          : []),
      ];
      validateJournalLines(lines);

      const transferPairId = `tp_${primary.id}_${mirror.id}`;
      const primaryEntryId = primary.journalEntry!.id;
      const mirrorEntryId = mirror.journalEntry!.id;

      // Conditional on nothing having moved since the reads above (M9).
      const claimed = await tx.transaction.updateMany({
        where: {
          id: { in: [primary.id, mirror.id] },
          transferPairId: null,
          journalEntryId: { in: [primaryEntryId, mirrorEntryId] },
        },
        data: { transferPairId },
      });
      if (claimed.count !== 2) throw new Refused("One of the two was changed just now — reload and try again.");

      await tx.journalLine.deleteMany({ where: { journalEntryId: primaryEntryId } });
      await tx.journalLine.createMany({
        data: lines.map((l) => ({
          journalEntryId: primaryEntryId,
          accountId: l.accountId,
          debitCents: l.debitCents ?? 0,
          creditCents: l.creditCents ?? 0,
          nativeCurrency: l.nativeCurrency ?? null,
          nativeDebitCents: l.nativeDebitCents ?? null,
          nativeCreditCents: l.nativeCreditCents ?? null,
          fxRateToUsd: l.fxRateToUsd ?? null,
        })),
      });
      await tx.journalEntry.update({
        where: { id: primaryEntryId },
        data: {
          memo: `Transfer · ${outflow.description.slice(0, 60)} → ${inflow.description.slice(0, 60)}`,
        },
      });
      // The mirror keeps its Transaction row (so the sync's dedupe still sees
      // it) but loses its entry; the list hides transferPairId-without-entry.
      // Its paperwork moves to the row that stays on screen; unpairing leaves
      // it there. Its class, location and tags stay on it, hidden with it: a
      // transfer is on no P&L, and unmatching must give each half back its own.
      await tx.transaction.update({ where: { id: mirror.id }, data: { journalEntryId: null } });
      await moveAttached(tx, mirror.id, primary.id);
      // A half that was filed onto the other bank was that bank's item on its
      // statement; the bank's own row is now.
      if (inflowBank.accountId !== outflowBank.accountId) {
        await moveTick(tx, transactionItem(outflow.id), transactionItem(inflow.id), inflowBank.accountId);
        await moveTick(tx, transactionItem(inflow.id), transactionItem(outflow.id), outflowBank.accountId);
      }
      await tx.journalEntry.delete({ where: { id: mirrorEntryId } });
      if (by === "person") await tx.transferRejection.deleteMany({ where: rejection });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Undoes a pairing: both halves come back as ordinary transactions. A feed
 * half is re-booked from its stored payload through the current rules; a
 * hand-added half is booked against its bank and whatever its description
 * categorises to, since the category it was typed with went when it was
 * paired. Refused inside the closed period, and while the transfer entry has
 * a reversal standing against it. The pair is remembered as rejected, so the
 * matchers that run after the next sync don't put it back.
 */
export async function unpairTransfer(db: WorkspaceDb, txnId: string): Promise<PairResult> {
  try {
    // Read before the $tx: it only needs the chart and the rules, and a read
    // through the outer client inside the transaction would take a second
    // pooled connection.
    const ctx = await loadFeedContext(db);
    await db.$tx(async (tx) => {
      // Both halves locked before they're read, the pair found first.
      const pairOf = () => tx.transaction.findUnique({ where: { id: txnId }, select: { transferPairId: true } });
      const first = await pairOf();
      if (first?.transferPairId) {
        const ids = await tx.transaction.findMany({ where: { transferPairId: first.transferPairId }, select: { id: true } });
        await lockForEdit(tx, { transactionIds: ids.map((h) => h.id) });
      }
      const one = await pairOf();
      if (!one) throw new Refused("Transaction not found.");
      if (!one.transferPairId) throw new Refused("That transaction isn't part of a matched transfer.");
      if (one.transferPairId !== first?.transferPairId) throw new Refused("It was changed just now — reload and try again.");
      const pairId = one.transferPairId;
      const halves = await tx.transaction.findMany({
        where: { transferPairId: pairId },
        select: { ...HALF_SELECT, rawPayload: true, fxRateToUsd: true },
      });
      if (halves.length !== 2) throw new Refused("The other half of this transfer is missing.");
      const primary = halves.find((h) => h.journalEntry);
      if (!primary?.journalEntry) throw new Refused("The transfer's entry is missing.");
      if (primary.journalEntry.reversedBy) {
        throw new Refused("The transfer entry has been reversed; delete the reversal first.");
      }
      const locked = await lockError(tx, halves[0].date, halves[1].date);
      if (locked) throw new Refused(locked);

      const bankLines = primary.journalEntry.lines.filter(
        (l) => l.account.type === "ASSET" || l.account.type === "LIABILITY"
      );
      const debitBank = bankLines.find((l) => l.debitCents > 0);
      const creditBank = bankLines.find((l) => l.creditCents > 0);
      if (!debitBank || !creditBank) throw new Refused("Couldn't read the transfer entry's two banks.");

      for (const h of halves) {
        // A hand-added half books as a statement row on its bank would: the
        // categoriser's pick, never the bank itself.
        const lines: JournalLineInput[] =
          h.source === "MANUAL"
            ? statementLines(h, (h.amountCents > 0 ? debitBank : creditBank).accountId, ctx.categorizer)
            : feedLinesFor(h, ctx);
        const je = await createJournalEntry({ date: h.date, memo: h.description, lines }, tx);
        const r = await tx.transaction.updateMany({
          where: { id: h.id, transferPairId: pairId },
          data: { journalEntryId: je.id, transferPairId: null },
        });
        if (r.count !== 1) throw new Refused("The transfer was changed just now — reload and try again.");
      }
      await tx.journalEntry.delete({ where: { id: primary.journalEntry.id } });
      // A person said these two are not one transfer: the matchers after a
      // sync must not say otherwise again.
      await tx.transferRejection.createMany({ data: [ordered(halves[0].id, halves[1].id)], skipDuplicates: true });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

const TRANSFER_WORDS = new Set(["transfer", "transfers", "topup", "funding", "fund"]);
// The company's own name minus the words every company has.
const NAME_NOISE = new Set(["inc", "llc", "ltd", "co", "corp", "corporation", "company", "the", "ai"]);

/**
 * Pairs the transfers the feeds make obvious, so nobody has to press "Match
 * transfer" for money moving between their own banks. Two unpaired
 * transactions are a pair when they are the same amount in the same currency
 * with opposite signs, in different banks, within three days, *and* at least
 * one of them says so — "transfer" (or "top up") in the description, or the
 * company's own name, which is how a bank labels money arriving from the
 * company itself. A candidate with more than one possible partner is left
 * alone: an ambiguous pair is for a person to pick, not a heuristic. Card
 * charges are never candidates (lib/feedBooking.ts, sign convention).
 *
 * A Ramp card payment (lib/syncRamp.ts) pairs only with an outflow that names
 * Ramp — its own row can't vouch for the other side, and a same-amount wire
 * to anyone else is otherwise a perfect match — and within a week rather
 * than three days: Ramp dates it when it starts the ACH pull, and the bank
 * posts it up to three business days later, a weekend between.
 */
export async function autoMatchTransfers(db: WorkspaceDb): Promise<{ paired: number }> {
  const workspace = await systemDb.workspace.findUnique({
    where: { id: db.workspaceId },
    select: { name: true },
  });
  const nameWords = normalizeText(workspace?.name ?? "")
    .split(" ")
    .filter((w) => w.length > 2 && !NAME_NOISE.has(w));

  const candidates = await db.transaction.findMany({
    where: {
      transferPairId: null,
      isIgnored: false,
      isPending: false,
      source: { notIn: CARD_CHARGE_SOURCES },
      journalEntryId: { not: null },
      // A Mercury internal transfer's other half is another Mercury account,
      // never another bank's row: pairMercuryInternalTransfers has them, and
      // here one would be a rival, or be taken, on words alone. A payment to
      // or from the IO card has the card as its other side already
      // (lib/syncMercury.ts), as a Brex card paydown has 2000.
      NOT: [
        { source: "MERCURY_CHECKING", rawPayload: { contains: '"kind":"internalTransfer"' } },
        { source: "MERCURY_CHECKING", rawPayload: { contains: '"fracIoPayment":true' } },
      ],
      // Only rows `undecided` (below) could keep, narrowed in the query:
      // this runs after every sync and import, and loaded every bank row
      // ever booked, lines and all, to drop nearly all of them here. A row
      // with a line on an income, expense or equity account other than the
      // Uncategorized buckets was decided — its bank line is an asset or a
      // liability, and Ramp's clearing is an asset. Reversed and reversing
      // entries are skipped below too.
      journalEntry: {
        is: {
          reversesId: null,
          reversedBy: { is: null },
          lines: {
            none: {
              account: { type: { in: ["INCOME", "EXPENSE", "EQUITY"] }, code: { notIn: [...UNCATEGORIZED_CODES] }, isCash: false },
            },
          },
        },
      },
    },
    select: {
      id: true,
      source: true,
      providerAccountId: true,
      date: true,
      amountCents: true,
      currency: true,
      description: true,
      journalEntry: {
        select: {
          reversesId: true,
          reversedBy: { select: { id: true } },
          lines: {
            select: {
              accountId: true,
              debitCents: true,
              creditCents: true,
              account: { select: { code: true, type: true, isCash: true } },
            },
          },
        },
      },
    },
    orderBy: { date: "asc" },
  });

  type C = (typeof candidates)[number];
  const rejected = await rejectedPairs(db, candidates.map((c) => c.id));
  const bankById = new Map<string, string | undefined>();
  const byAmount = new Map<string, C[]>();
  // Only a row nobody has decided: its other side still Uncategorized, a
  // Ramp payment's 1095 clearing, or another bank of ours already. One booked
  // to 2600, 2000 or 3200 — a founder repaid, the card paid, a SAFE — is
  // that, though its words say "transfer" or the company's name; pairing it
  // with a same-amount row elsewhere made the repayment vanish (R-M20).
  const undecided = (c: C) => {
    const lines = c.journalEntry?.lines ?? [];
    const bank = pickBankLine(c.source, lines, c.amountCents);
    return lines
      .filter((l) => l !== bank)
      .every((l) => UNCATEGORIZED_CODES.has(l.account.code) || l.account.code === RAMP_CLEARING_CODE || isCashAccount(l.account));
  };
  for (const c of candidates) {
    if (c.journalEntry?.reversesId || c.journalEntry?.reversedBy) continue;
    if (!undecided(c)) continue;
    bankById.set(c.id, c.journalEntry ? pickBankLine(c.source, c.journalEntry.lines, c.amountCents)?.accountId : undefined);
    const key = `${c.currency}:${Math.abs(c.amountCents)}`;
    const list = byAmount.get(key) ?? [];
    list.push(c);
    byAmount.set(key, list);
  }
  const saysTransfer = (t: C) => {
    const words = normalizeText(t.description).split(" ");
    return words.some((w) => TRANSFER_WORDS.has(w)) || nameWords.some((w) => words.includes(w));
  };
  const isRampPayment = (t: C) => t.source === "RAMP_PAYMENT";
  const namesRamp = (t: C) => normalizeText(t.description).split(" ").includes("ramp");
  // A Ramp payment's only partners are outflows that name Ramp — decided here,
  // so an unrelated same-amount outflow isn't a rival that leaves it unpaired.
  const rampPair = (a: C, b: C) => (isRampPayment(a) ? namesRamp(b) : isRampPayment(b) ? namesRamp(a) : null);
  const partnersOf = (t: C) =>
    (byAmount.get(`${t.currency}:${Math.abs(t.amountCents)}`) ?? []).filter(
      (o) =>
        o.id !== t.id &&
        o.amountCents === -t.amountCents &&
        // Two a person unmatched are not each other's partner, nor a rival
        // standing in the way of either's real one.
        !rejected.has(pairKey(o.id, t.id)) &&
        rampPair(o, t) !== false &&
        Math.abs(o.date.getTime() - t.date.getTime()) <= (rampPair(o, t) ? RAMP_PAYMENT_DAYS : 3) * DAY_MS &&
        bankById.get(o.id) !== undefined &&
        (bankById.get(o.id) !== bankById.get(t.id) || differentBankAccounts(o, t)) &&
        bankToBankFits(o, t)
    );

  let paired = 0;
  const taken = new Set<string>();
  for (const outflow of candidates) {
    if (outflow.amountCents >= 0 || taken.has(outflow.id) || !bankById.get(outflow.id)) continue;
    const partners = partnersOf(outflow).filter((p) => !taken.has(p.id));
    if (partners.length !== 1) continue;
    const inflow = partners[0];
    if (partnersOf(inflow).filter((p) => !taken.has(p.id)).length !== 1) continue;
    if (!rampPair(outflow, inflow) && !saysTransfer(outflow) && !saysTransfer(inflow)) continue;

    const r = await pairTransfer(db, outflow.id, inflow.id, "matcher");
    if (r.ok) {
      paired++;
      taken.add(outflow.id).add(inflow.id);
    }
  }
  return { paired };
}

/**
 * Moves between two of the company's own Mercury accounts — checking to
 * savings — paired by Mercury's own word rather than by the description:
 * both halves are kind internalTransfer (Mercury's API makes one on each
 * account), the same amount the other way, on two Mercury accounts, within a
 * week (two partner banks take up to three business days). When each names
 * the other's account as its counterparty that settles a tie; otherwise the
 * pair must be the only one. Runs before autoMatchTransfers, which pairs on
 * words within three days and would leave these as expense plus income.
 * Every unpaired Mercury internal transfer is looked at, not only this pull's,
 * so a rebuild's reset pairings come back too. A pair a person unmatched is
 * not a pair here either (rejectedPairs).
 */
export async function pairMercuryInternalTransfers(db: WorkspaceDb): Promise<{ paired: number }> {
  const rows = await db.transaction.findMany({
    where: {
      source: "MERCURY_CHECKING",
      transferPairId: null,
      isIgnored: false,
      isPending: false,
      journalEntryId: { not: null },
      // The stored payload is JSON.stringify'd: a cheap narrowing before parsing.
      rawPayload: { contains: '"kind":"internalTransfer"' },
      // A reversed half can't pair (halfProblem) and mustn't stand as a rival to its retry.
      journalEntry: { is: { reversedBy: { is: null }, reversesId: null } },
    },
    select: { id: true, providerAccountId: true, amountCents: true, date: true, rawPayload: true },
    orderBy: { date: "asc" },
  });
  type Row = { id: string; account: string; amountCents: number; date: Date; counterparty: string | null };
  const halves: Row[] = [];
  for (const r of rows) {
    try {
      const p = JSON.parse(r.rawPayload ?? "{}") as { kind?: string; counterpartyId?: string | null };
      if (p.kind !== "internalTransfer" || !r.providerAccountId || r.amountCents === 0) continue;
      halves.push({ id: r.id, account: r.providerAccountId, amountCents: r.amountCents, date: r.date, counterparty: p.counterpartyId ?? null });
    } catch {
      continue;
    }
  }
  const rejected = await rejectedPairs(db, halves.map((h) => h.id));
  const taken = new Set<string>();
  const partnersOf = (t: Row) => {
    const all = halves.filter(
      (o) =>
        o.id !== t.id &&
        !taken.has(o.id) &&
        !rejected.has(pairKey(o.id, t.id)) &&
        o.account !== t.account &&
        o.amountCents === -t.amountCents &&
        Math.abs(o.date.getTime() - t.date.getTime()) <= RAMP_PAYMENT_DAYS * DAY_MS
    );
    const named = all.filter((o) => o.counterparty === t.account && t.counterparty === o.account);
    const pool = named.length > 0 ? named : all;
    // A weekly move of the same amount has last week's and next week's
    // halves in range too: the nearest wins when it is strictly the nearest.
    const gap = (o: Row) => Math.abs(o.date.getTime() - t.date.getTime());
    const sorted = [...pool].sort((x, y) => gap(x) - gap(y));
    return sorted.length > 1 && gap(sorted[0]) < gap(sorted[1]) ? [sorted[0]] : sorted;
  };
  let paired = 0;
  for (const out of halves) {
    if (out.amountCents >= 0 || taken.has(out.id)) continue;
    const partners = partnersOf(out);
    if (partners.length !== 1) continue;
    const back = partnersOf(partners[0]);
    if (back.length !== 1 || back[0].id !== out.id) continue;
    const r = await pairTransfer(db, out.id, partners[0].id, "matcher");
    if (r.ok) {
      paired++;
      taken.add(out.id).add(partners[0].id);
    }
  }
  return { paired };
}
