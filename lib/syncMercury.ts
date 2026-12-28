import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { mercury, normalizeMercuryToken, type MercuryAccount, type MercuryTxn } from "@/lib/mercury";
import type { Pulled } from "@/lib/http";
import type { JournalLineInput } from "@/lib/journal";
import type { Categorizer } from "@/lib/categorize";
import { bookFeedTransactions, type FeedBooking } from "@/lib/feedBooking";
import { credentialChanged, loadAccountsAndCategorizer, type AccountRow, type ReportedBalance, type SyncOptions } from "@/lib/sync";
import { QBO_REFERENCE_PREFIX, MERCURY_CARD_CODE, MERCURY_CHECKING_CODE, TREASURY_CODE } from "@/lib/accounts";
import { OPENING_BALANCE_CODE } from "@/lib/reconcile";
import { paysBrexCard } from "@/lib/feedSigns";
import { bankDay, DAY_MS, formatDate, toInputDate } from "@/lib/period";
import { companyTimeZone, updateWorkspaceSettings, workspaceSettings } from "@/lib/settings";
import { booksLockedThrough } from "@/lib/lock";
import { ensureDefaultAccountCodes } from "@/lib/workspaces";
import { MERCURY_CATEGORY_CODE } from "@/lib/categorize/mercuryCategories";
import { formatUSD, toCents } from "@/lib/money";
import { BRAND } from "@/lib/brand";

// Mercury's checking and savings accounts book to one ledger account, 1070
// Mercury Checking, as Meow's and Brex's several cash accounts do; a move
// between two of them pairs as a transfer by the Mercury account id
// (Transaction.providerAccountId, S12; lib/transfers.ts →
// pairMercuryInternalTransfers). Grounded in Mercury's docs —
// docs/mercury/spec.yaml is the contract, DECISIONS.md the why:
//   - `amount` is signed dollars: positive in, negative out, like the ledger.
//   - Only `sent` rows are booked. A pending row keeps its id when it posts,
//     so it books then; cancelled, failed, reversed and blocked never moved
//     money as far as a fresh pull can tell.
//   - A return, a failed payment's refund or a merchant refund arrives as its
//     own row, linked to the original (relatedTransactions): it books as the
//     original undone — never as income, or a founder's loan.
//   - A row booked earlier that now reads otherwise (reversed, a new amount)
//     with no linked return is said in the sync result, not rewritten.
//   - The IO card's own account books onto 2020 Mercury IO Card: its
//     charges, refunds and fees, as a card (MERCURY_CARD). Its autopay books
//     once, from checking (DR 2020 / CR 1070); the card's mirror of it is
//     skipped. An IO charge on a deposit account would count beside that
//     autopay, so it never books there. Rows of accounts Frac doesn't book
//     (Treasury, an unknown kind) are dropped, even if the API returned them.
//   - The kind says what the bank knows for certain: fees → 5900, interest →
//     4900, a Treasury sweep → 1200 (a cash equivalent, so neither burn nor
//     income), card rows through the purchase side whatever their sign.
//     Everything else goes through the categoriser by its sign, with
//     Mercury's merchant category as a hint below the vendor table.

export type MercurySyncResult = {
  /** Rows booked, checking and IO card. */
  created: number;
  /** Of those, the IO card's own (charges, refunds, fees). */
  card: number;
  /**
   * The IO card's whole history was pulled and booked for the first time:
   * lib/syncWorkspace.ts stamps mercuryCardSince and moves the payments
   * booked as spend before onto the card.
   */
  cardTurnedOn?: boolean;
  skipped: number;
  errors: string[];
  /** See SyncResult.fetchedThrough in lib/sync.ts. */
  fetchedThrough: Date | null;
  /** What Mercury says 1070 holds now (lib/reconcile.ts). */
  reported?: ReportedBalance[];
};

export type MercuryCtx = {
  /** Undefined only in a workspace the seed hasn't topped up yet; syncMercury makes sure of it. */
  checking: string | undefined;
  brexCard: string | undefined;
  /** 1200, where a Treasury sweep books — when it is still a bank account; a company may have deleted or re-used it. */
  treasury: string | undefined;
  /**
   * 2020 Mercury IO Card, while the card's own rows book there: then a
   * payment to it from checking books onto it too (DR 2020 / CR 1070), and
   * the card's own mirror of that payment is skipped. Undefined otherwise —
   * the payment is then the spend, on the purchase side.
   */
  ioCard: string | undefined;
  /** Every account by code: where an undoing's original went (MercuryPayload.fracUndoneCode). */
  byCode: Map<string, string>;
  categorizer: Categorizer;
};

/**
 * A Mercury row as stored: the API's, plus — on a row that undoes another —
 * the code of the account its original was booked against, found when it was
 * booked, so a rebuild or an unmatch books it there again.
 */
type MercuryPayload = MercuryTxn & {
  fracUndoneCode?: string;
  /** Paid to or from the IO card's own account (its autopay, a refund of it): a card payment, not income. */
  fracIoPayment?: boolean;
};

// Lenient, like Ramp's: loadFeedContext builds every provider's, and a
// workspace that has never synced Mercury must still be able to unpair a
// Brex transfer. The lines below throw when they need a missing one.
export function mercuryCtxFrom(
  accounts: AccountRow[],
  categorizer: Categorizer,
  opts: { cardBooked?: boolean } = {}
): MercuryCtx {
  const byCode = new Map(accounts.map((a) => [a.code, a.id]));
  const treasury = accounts.find((a) => a.code === TREASURY_CODE);
  // Only as the seeded chart has them: a 1200 someone made an expense isn't
  // Treasury, nor a 2020 that isn't a liability the card.
  const isBank = treasury && treasury.type === "ASSET" && treasury.isCash !== false;
  const card = accounts.find((a) => a.code === MERCURY_CARD_CODE);
  const isCard = card && card.type === "LIABILITY";
  return {
    checking: byCode.get(MERCURY_CHECKING_CODE),
    brexCard: byCode.get("2000"),
    treasury: isBank ? treasury.id : undefined,
    ioCard: opts.cardBooked && isCard ? card.id : undefined,
    byCode,
    categorizer,
  };
}

function need(id: string | undefined, code: string): string {
  if (!id) throw new Error(`Missing required account code: ${code}`);
  return id;
}

/** The deposit accounts Frac books. Anything else /accounts lists (a credit or treasury account) is not. */
const BOOKED_KINDS = new Set(["checking", "savings"]);

export function isBookedAccount(a: Pick<MercuryAccount, "kind" | "type">): boolean {
  return a.type === "mercury" && BOOKED_KINDS.has(a.kind.toLowerCase());
}

const KNOWN_STATUSES = new Set(["pending", "sent", "cancelled", "failed", "reversed", "blocked"]);

// The IO card: its autopay from checking is what books (see above).
const IO_KINDS = new Set(["creditCardTransaction", "creditCardCredit"]);
const CARD_KINDS = new Set(["debitCardTransaction", "debitCardCredit"]);

// The bank's own word on what a row is, where the kind leaves no doubt.
const FEE_KINDS = new Set([
  "wireFee",
  "cardInternationalTransactionFee",
  "cardInternationalTransactionFeeRebate",
  "cardInternationalTransactionFeeReversal",
  "cardInternationalTransactionFeeRebateReversal",
  "billingEngineSubscriptionFee",
  "personalBankingSubscriptionFee",
]);

// A row that undoes another, by its own side of the link: the money coming
// back from a return, a failed payment's refund, a merchant's refund or a
// dispute's provisional credit. Named from this row's end (TransactionRelationKind).
const UNDOES_ANOTHER = new Set([
  "ReturnToOriginalTransaction",
  "PaymentRefundToFailedPayment",
  "MerchantRefundToOriginalCharge",
  "MerchantRefundToFraudulentCharge",
  "ProvisionalCreditToOriginalCharge",
  // …and the reversal of a fee, of a fee rebate or of a provisional credit:
  // each puts back what the row it reverses booked.
  "FeeReversalToFeePayment",
  "FeeRebateReversalToFeeRebate",
  "ReversalToProvisionalCredit",
]);
// The other end: a row whose undoing arrives as a row of its own — each of
// the above from the original's side, and a provisional credit, a fee or a
// fee rebate that Mercury reverses in a row of its own. Such a row moved
// money even when it reads failed or reversed (an ACH return shows on the
// payment as failed): it books, and its undoing row books against it.
const UNDONE_ELSEWHERE = new Set([
  "OriginalTransactionToReturn",
  "FailedPaymentToPaymentRefund",
  "OriginalChargeToMerchantRefund",
  "FraudulentChargeToMerchantRefund",
  "OriginalChargeToProvisionalCredit",
  "ProvisionalCreditToReversal",
  "FeePaymentToFeeReversal",
  "FeeRebateToFeeRebateReversal",
]);

function relationKinds(t: MercuryTxn): string[] {
  return (t.relatedTransactions ?? []).map((r) => r.relationKind);
}

function undoesAnother(t: MercuryTxn): boolean {
  return t.kind === "currencyCloudReturn" || relationKinds(t).some((k) => UNDOES_ANOTHER.has(k));
}

/** The rows this one undoes, by Mercury id. */
function undoneIds(t: MercuryTxn): string[] {
  return (t.relatedTransactions ?? []).filter((r) => UNDOES_ANOTHER.has(r.relationKind)).map((r) => r.id);
}

function undoneElsewhere(t: MercuryTxn): boolean {
  return relationKinds(t).some((k) => UNDONE_ELSEWHERE.has(k));
}

/**
 * Whether the row moved money: sent — or failed or reversed with its undoing
 * in a row of its own, so the two book and net, whichever state the first
 * pull finds the original in.
 */
function movedMoney(t: MercuryTxn): boolean {
  return t.status === "sent" || ((t.status === "failed" || t.status === "reversed") && undoneElsewhere(t));
}

/** The day the row posted (when the balance moved), in the company's zone (S36). Exported for verify:mercury. */
export function mercuryDateOf(t: MercuryTxn, timeZone: string): Date {
  return bankDay(t.postedAt || t.createdAt, timeZone);
}

/**
 * An IO card row's day: when the charge was made, as a Brex card charge is
 * dated (S29) — the deduction date on a cash basis, so a charge made on Dec 30
 * that settles on Jan 2 stays in December.
 */
export function mercuryCardDateOf(t: MercuryTxn, timeZone: string): Date {
  return bankDay(t.createdAt, timeZone);
}

/**
 * The counterparty first, so a learned rule keys on it rather than on bank
 * boilerplate; the bank's description after it when it says something else.
 */
export function descriptionOf(t: MercuryTxn): string {
  const name = (t.counterpartyName ?? "").trim();
  const bank = (t.bankDescription ?? "").trim();
  return [name, bank.toLowerCase() === name.toLowerCase() ? "" : bank].filter(Boolean).join(" — ") || "Mercury";
}

/** Signed USD cents for the Transaction row: Mercury's own sign, money out negative. */
export function mercuryAmountCents(t: MercuryTxn): number {
  return toCents(t.amount);
}

function categoryHint(t: MercuryTxn): string | undefined {
  const c = t.mercuryCategory || t.merchant?.category;
  return c ? MERCURY_CATEGORY_CODE[c] : undefined;
}

/**
 * The account Mercury's own category files each of these rows to, by id —
 * Mercury's rows only — so `why` can say "Mercury's category" rather than
 * take it for a person's pick (R-L47). Reads the stored payloads of those
 * rows alone.
 */
export async function mercuryCategoryCodes(db: TenantDb, rows: Array<{ id: string; source: string }>): Promise<Map<string, string>> {
  const ids = rows.filter((r) => r.source === "MERCURY_CHECKING" || r.source === "MERCURY_CARD").map((r) => r.id);
  if (ids.length === 0) return new Map();
  const stored = await db.transaction.findMany({ where: { id: { in: ids } }, select: { id: true, rawPayload: true } });
  const out = new Map<string, string>();
  for (const s of stored) {
    try {
      const code = categoryHint(JSON.parse(s.rawPayload ?? "{}") as MercuryTxn);
      if (code) out.set(s.id, code);
    } catch {
      // A payload that doesn't parse explains nothing.
    }
  }
  return out;
}

/** 1070 on the side the money moved, `other` opposite it. */
function bySign(checking: string, other: string, cents: number): JournalLineInput[] {
  const abs = Math.abs(cents);
  return cents > 0
    ? [
        { accountId: checking, debitCents: abs },
        { accountId: other, creditCents: abs },
      ]
    : [
        { accountId: other, debitCents: abs },
        { accountId: checking, creditCents: abs },
      ];
}

/**
 * The lines for one stored or freshly fetched row; null when it books
 * nothing. An undoing row goes back where its original went
 * (`fracUndoneCode`, set by syncMercury when it found the original booked) —
 * a returned Brex card paydown back onto the card — rather than wherever the
 * return's own words would file it.
 */
export function mercuryLinesFor(t: MercuryPayload, ctx: MercuryCtx, on: "checking" | "card" = "checking"): JournalLineInput[] | null {
  // IO card rows on a deposit account would count beside the autopay that pays them.
  if (!movedMoney(t) || (on === "checking" && IO_KINDS.has(t.kind))) return null;
  const cents = mercuryAmountCents(t);
  if (cents === 0) return null;
  // The account the money moved on: 1070, or the IO card's 2020 for its own
  // rows — signed alike, a charge negative, so the same lines serve both.
  const checking = on === "card" ? need(ctx.ioCard, MERCURY_CARD_CODE) : need(ctx.checking, MERCURY_CHECKING_CODE);
  const desc = descriptionOf(t);

  // A sweep to or from Treasury is the company's own money changing account:
  // straight to 1200, not through the categoriser (whose map holds only
  // categories and the reserved codes).
  if (on === "checking" && t.kind === "treasuryTransfer" && ctx.treasury) return bySign(checking, ctx.treasury, cents);

  // A payment to the IO card from checking, or money back from it, once the
  // card's own rows book onto 2020: the card is paid down (or up).
  if (on === "checking" && t.fracIoPayment && ctx.ioCard) return bySign(checking, ctx.ioCard, cents);

  const original = undoesAnother(t) && t.fracUndoneCode ? ctx.byCode.get(t.fracUndoneCode) : undefined;
  if (original) return bySign(checking, original, cents);

  // Card rows are the purchase side whatever their sign — a refund or a
  // merchant's credit puts the purchase's category back — as for the cards.
  // A card row is one with a card behind it: the sandbox's card refunds come
  // as kind "other" with a cardId. So is a payment to the IO card, or one
  // back from it: until the card's own charges are booked, its autopay is the
  // spend, and money back from it undoes some. No amount: a merchant that
  // shares a founder's name is not the company repaying them.
  if (!FEE_KINDS.has(t.kind) && (on === "card" || CARD_KINDS.has(t.kind) || t.cardId || t.fracIoPayment)) {
    return bySign(checking, ctx.categorizer.outflow(desc, undefined, undefined, categoryHint(t)), cents);
  }

  // Money back that undoes an earlier payment is that payment undone; money
  // out that undoes an earlier receipt is that receipt undone.
  if (undoesAnother(t)) {
    const fee = FEE_KINDS.has(t.kind) ? "5900" : undefined;
    const guess = cents > 0 ? ctx.categorizer.outflow(desc, fee, undefined, categoryHint(t)) : ctx.categorizer.inflow(desc, fee);
    return bySign(checking, guess, cents);
  }

  const abs = Math.abs(cents);
  const fallback = FEE_KINDS.has(t.kind) ? "5900" : t.kind === "interestPayment" && cents > 0 ? "4900" : undefined;
  if (cents > 0) return bySign(checking, ctx.categorizer.inflow(desc, fallback, abs), cents);

  // An outflow that names the Brex card is its paydown, as from Meow
  // (lib/feedSigns.ts → paysBrexCard); "Brex" alone is a top-up of Brex
  // Checking, left for the transfer matcher.
  if (!fallback && paysBrexCard(desc)) return bySign(checking, need(ctx.brexCard, "2000"), cents);
  return bySign(checking, ctx.categorizer.outflow(desc, fallback, abs, categoryHint(t)), cents);
}

export function mercuryExternalId(t: Pick<MercuryTxn, "id">): string {
  return `mercury_${t.id}`;
}

/** Mercury's own id back from a stored externalId; undefined for another feed's. */
function mercuryIdOf(externalId: string | null | undefined): string | undefined {
  return externalId?.startsWith("mercury_") ? externalId.slice("mercury_".length) : undefined;
}

/**
 * Whether Mercury can book into 1070 — and only before it has, since once
 * Mercury rows exist the account is Mercury's and lib/accountEdits.ts keeps
 * it in place. 1070 isn't a reserved code: a company may hold its own
 * account there, and one not on Mercury may delete the seeded one. Money
 * already in the books for Mercury would be booked again by the first sync,
 * which pulls the whole history: an opening balance or a journal entry on
 * 1070, or statements imported onto a bank account of the company's own.
 * There is no undoing an import, so this says so (docs/mercury/DECISIONS.md).
 * Statements imported onto 1070 itself are not refused: the feed takes over
 * from the day after the last one (statementsThrough). Transactions added by
 * hand on 1070 are fine too: lib/duplicates.ts offers to merge each with its
 * feed twin.
 */
export async function mercuryAccountsProblem(db: WorkspaceDb): Promise<string | null> {
  if ((await db.transaction.count({ where: { source: "MERCURY_CHECKING" }, take: 1 })) > 0) return null;
  const own = await db.account.findFirst({
    where: { code: MERCURY_CHECKING_CODE },
    select: { id: true, name: true, type: true, isCash: true, isArchived: true },
  });
  if (own && (own.type !== "ASSET" || !/\bmercury\b/i.test(own.name))) {
    return `Mercury books to ${MERCURY_CHECKING_CODE}, but ${MERCURY_CHECKING_CODE} is “${own.name}”, an account of your own. Give it another code on the Chart of accounts, then connect Mercury.`;
  }
  if (own?.isArchived) {
    return `${MERCURY_CHECKING_CODE} ${own.name} is archived. Restore it on the Chart of accounts (Archived), then connect Mercury.`;
  }
  if (own && !own.isCash) {
    return `${MERCURY_CHECKING_CODE} ${own.name} isn't marked as a bank account. Mark it on the Chart of accounts (its balance is cash), then connect Mercury.`;
  }
  if (own) {
    const before = await db.journalLine.count({
      where: {
        accountId: own.id,
        // An entry with no transaction behind it: not another feed's transfer
        // categorised onto it, one added by hand (lib/duplicates.ts merges
        // those), or a statement (the feed starts after it). Nor a reversal,
        // or what one undid: together they are nothing (R-L35).
        // Nor history moved in from QuickBooks: the feed starts after it, as after a statement.
        journalEntry: {
          transaction: { is: null },
          reversesId: null,
          reversedBy: { is: null },
          OR: [{ clientReference: null }, { NOT: { clientReference: { startsWith: QBO_REFERENCE_PREFIX } } }],
        },
      },
    });
    if (before > 0) {
      return (
        `${MERCURY_CHECKING_CODE} ${own.name} already has Mercury history — an opening balance or a journal entry. ` +
        `Connecting Mercury would book it again from the first transaction. Remove those entries (an opening balance goes against ${OPENING_BALANCE_CODE}), then connect.`
      );
    }
  }
  const imported = await db.account.findMany({
    where: { code: { not: MERCURY_CHECKING_CODE }, type: "ASSET", isCash: true, name: { contains: "mercury", mode: "insensitive" } },
    select: { code: true, name: true, _count: { select: { lines: true } } },
  });
  const held = imported.find((a) => a._count.lines > 0);
  if (held) {
    return (
      `Your books already have Mercury transactions on ${held.code} ${held.name}, from statements or added by hand. ` +
      `Connecting Mercury would book that history a second time, on ${MERCURY_CHECKING_CODE}. ` +
      `If ${held.code} isn't your Mercury account, take “Mercury” out of its name and connect again.`
    );
  }
  return null;
}

/**
 * Whether `accountIds` (what a token sees) is the organization these books
 * were synced from. Each token belongs to one organization; another company's
 * would book its money into these books.
 */
export async function sameMercuryOrganization(db: WorkspaceDb, accountIds: string[]): Promise<boolean> {
  // Two one-row reads: Prisma's `distinct` reads every booked row and
  // de-duplicates in memory (L110).
  const where = { source: { in: ["MERCURY_CHECKING", "MERCURY_CARD"] }, isIgnored: false, providerAccountId: { not: null } };
  const [any, ours] = await Promise.all([
    db.transaction.findFirst({ where, select: { id: true } }),
    db.transaction.findFirst({ where: { ...where, providerAccountId: { in: accountIds } }, select: { id: true } }),
  ]);
  return !any || ours !== null;
}

const OTHER_ORGANIZATION =
  "This Mercury token is for another organization than the one these books were synced from. Use a token from that organization.";

// Older than any Mercury account: a full pull asks from here, so nothing
// rests on the time zone of a date-only `start` or on an account's opening
// day (the docs' default is the first transaction, so earlier is harmless).
const MERCURY_HISTORY_FROM = 2017;
const utcDay = toInputDate;

type Walk = { label: string; start: string; end?: string; postedStart?: string };

/**
 * Checks a Mercury token and saves it — the rules for connecting, here rather
 * than in the server action so the verify scripts meet them too (R-M34): a
 * checking or savings account to book, the organization already booked, the
 * accounts free, the IO card readable once it books, and the cursor reset for
 * a first history. The caller starts the import.
 */
export async function connectMercury(
  db: WorkspaceDb,
  raw: string
): Promise<{ ok: true; org: string } | { ok: false; error: string }> {
  const token = normalizeMercuryToken(raw);

  // The check reads every endpoint the sync will, so a token that can't is
  // found here, with the form open.
  const check = await mercury.check(token);
  if (!check.ok) return check;
  const booked = check.accounts.filter(isBookedAccount);
  if (booked.length === 0) {
    return { ok: false, error: "This Mercury token sees no checking or savings account." };
  }
  const org = booked.find((a) => a.legalBusinessName)?.legalBusinessName || "another company";
  // A token belongs to one Mercury organization; another company's, pasted
  // here, would book its money into these books.
  if (!(await sameMercuryOrganization(db, check.accounts.map((a) => a.id)))) {
    return {
      ok: false,
      error: `This token is for ${org}'s Mercury, not the one these books were synced from. Use a token from that organization.`,
    };
  }
  const clash = await mercuryAccountsProblem(db);
  if (clash) return { ok: false, error: clash };
  // Once the IO card books, a token that may not read it would hold its
  // payments back on every sync (R-H4): found here, with the form open.
  const cardLive =
    !!(await db.workspaceSettings.findFirst({ select: { mercuryCardSince: true } }))?.mercuryCardSince ||
    (await db.transaction.count({ where: { source: "MERCURY_CARD" }, take: 1 })) > 0;
  if (cardLive) {
    const credit = await mercury.listCreditAccountIds(token).then(
      (r) => (r.refused ? "refused" : "ok"),
      (e: unknown) => (e instanceof Error ? e.message : String(e))
    );
    if (credit === "refused") {
      return { ok: false, error: "This token can't read the IO card's account (GET /credit), which these books already sync. Use a token that can." };
    }
    if (credit !== "ok") return { ok: false, error: `Mercury's IO card account: ${credit}` };
  }

  // Before Mercury has booked anything, a new token may be another
  // organization's history: the cursor goes, so its first sync pulls all of
  // it. After, it is the same organization (checked above) and carries on.
  // Live rows only, as sameMercuryOrganization counts them: once every earlier
  // one was deleted, another organization's token starts from scratch.
  const rows = await db.transaction.count({ where: { source: "MERCURY_CHECKING", isIgnored: false } });
  await updateWorkspaceSettings(db, {
    mercuryApiToken: token,
    ...(rows === 0 ? { mercuryLastSyncAt: null, mercuryCardSince: null } : {}),
  });
  return { ok: true, org };
}

/**
 * What one sync asks for. A full pull goes a year at a time (createdAt), so
 * the row cap bounds a year rather than the whole history: an ascending walk
 * capped once would otherwise re-read the same oldest rows forever. An
 * incremental pull asks for what was created since `since`, and — a second
 * walk — what posted since then, for a check cashed months after it was
 * written; bounded by a year back in case Mercury ignores postedStart.
 */
export function mercuryWalks(since: Date | undefined, now: Date): Walk[] {
  if (since) {
    return [
      { label: "transactions", start: utcDay(since) },
      { label: "posted transactions", start: utcDay(new Date(since.getTime() - 365 * DAY_MS)), postedStart: utcDay(since) },
    ];
  }
  const walks: Walk[] = [];
  for (let y = MERCURY_HISTORY_FROM; y <= now.getUTCFullYear(); y++) {
    const last = y === now.getUTCFullYear();
    walks.push({ label: `transactions ${y}`, start: `${y}-01-01`, ...(last ? {} : { end: `${y + 1}-01-01` }) });
  }
  return walks;
}

export async function syncMercury(db: WorkspaceDb, token: string, opts: SyncOptions = {}): Promise<MercurySyncResult> {
  const notes: string[] = [];
  // Asked of the saved token itself when the caller has no check of its own,
  // as this sync always has.
  const current = opts.current ?? (async () => (await workspaceSettings(db)).mercuryApiToken === token);
  const res = await syncMercuryNoting(db, token, { ...opts, current }, notes);
  // Notes after the errors: a sync's problem line shows the first, and one
  // said on every sync (a Treasury account Frac doesn't book) put a real
  // failure behind "(and 1 more)" (R-L37).
  res.errors.push(...notes);
  return res;
}

async function syncMercuryNoting(db: WorkspaceDb, token: string, opts: SyncOptions, notes: string[]): Promise<MercurySyncResult> {
  const startedAt = new Date();
  const res: MercurySyncResult = { created: 0, card: 0, skipped: 0, errors: [], fetchedThrough: startedAt };
  const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const clash = await mercuryAccountsProblem(db);
  if (clash) {
    res.errors.push(clash);
    res.fetchedThrough = null;
    return res;
  }

  // The IO card's account, alongside: a payment to it is a card payment, not income.
  const credit = mercury.listCreditAccountIds(token).then(
    (r) => ({ ok: true as const, ids: new Set(r.ids), refused: r.refused }),
    (e: unknown) => ({ ok: false as const, error: msg(e) })
  );
  let listed: MercuryAccount[];
  try {
    const pulled = await mercury.listAccounts(token);
    res.errors.push(...pulled.rejected.map((r) => `accounts ${r}`));
    if (pulled.truncated) throw new Error("Mercury kept returning more account pages; stopped.");
    listed = pulled.items;
  } catch (e) {
    res.errors.push(`accounts: ${msg(e)}`);
    res.fetchedThrough = null;
    return res;
  }
  // Checked on every sync, not only when a token is pasted: one pasted while
  // another's first import ran would otherwise book a second company here.
  if (!(await sameMercuryOrganization(db, listed.map((a) => a.id)))) {
    res.errors.push(OTHER_ORGANIZATION);
    res.fetchedThrough = null;
    return res;
  }
  const accounts = listed.filter(isBookedAccount);
  for (const a of listed.filter((a) => !isBookedAccount(a))) {
    // Said, not dropped: money Frac isn't seeing.
    if (a.type === "mercury") notes.push(`${a.name || a.id} is a Mercury ${a.kind || "unknown"} account, which ${BRAND.name} doesn't book yet.`);
  }
  if (accounts.length === 0) {
    res.errors.push("This Mercury token sees no checking or savings account.");
    res.fetchedThrough = null;
    return res;
  }

  // The IO card: its own account's rows book onto 2020 — unless 2020 is a
  // company's own account, which stops only the card.
  const [answered, settings, cardRows, lockedThrough] = await Promise.all([
    credit,
    db.workspaceSettings.findFirst({ select: { mercuryCardSince: true } }),
    db.transaction.count({ where: { source: "MERCURY_CARD" }, take: 1 }),
    booksLockedThrough(db),
  ]);
  const cardSince = settings?.mercuryCardSince ?? null;
  // A 403/404 from /credit is no card only for a company whose card never
  // booked. Once it has, it is a token that can't see the card — swapped for
  // one without the scope — and taking it for "no card" would book every
  // autopay from here on as spend, for good, beside the card's own charges on
  // 2020 (R-H4). Those rows wait instead, as for any other failure.
  const io =
    answered.ok && answered.refused && (cardSince !== null || cardRows > 0)
      ? { ok: false as const, error: "Mercury refused this token the IO card's account (GET /credit); use a token that can read it" }
      : answered;
  if (!io.ok) {
    // Without the IO card's id, a refund of its autopay would book as income
    // for good (the stored row is what a rebuild replays): such rows wait.
    res.errors.push(`IO card account: ${io.error} — rows that may be its payments wait for the next sync.`);
    res.fetchedThrough = null;
  }
  const creditIds = io.ok ? io.ids : new Set<string>();
  const cardClash = creditIds.size > 0 ? await mercuryCardProblem(db) : null;
  if (cardClash) res.errors.push(cardClash);
  const cardIds = cardClash ? new Set<string>() : creditIds;
  // The card is live once its whole history has been booked (mercuryCardSince).
  // Until then this sync pulls everything — a card added to a company already
  // syncing would otherwise get only the last weeks — and books the card only
  // if that pull was complete: payments to it move onto 2020 at that moment
  // (lib/rebuild.ts → rebookMercuryIoPayments), and must not take spend the
  // card's own rows don't show.
  const cardFirst = cardIds.size > 0 && !cardSince;
  const since = cardFirst ? undefined : opts.since;

  await ensureDefaultAccountCodes(db, [MERCURY_CHECKING_CODE, ...(cardIds.size > 0 ? [MERCURY_CARD_CODE] : [])]);
  const [{ accounts: chart, categorizer }, timeZone] = await Promise.all([loadAccountsAndCategorizer(db), companyTimeZone(db)]);
  let ctx = mercuryCtxFrom(chart, categorizer, { cardBooked: !!cardSince && cardIds.size > 0 });

  // Every booked account books to 1070, so Mercury's figure for 1070 is their
  // sum — when every one of them reported a balance (as Brex's, S9).
  if (ctx.checking && accounts.every((a) => typeof a.currentBalance === "number")) {
    res.reported = [
      {
        accountId: ctx.checking,
        cents: accounts.reduce((sum, a) => sum + toCents(a.currentBalance!), 0),
        currency: "USD",
        asOf: startedAt.toISOString(),
      },
    ];
  }

  // Statements imported onto 1070 before Mercury was connected: the feed takes
  // over from the day after the last one, rather than booking those days twice.
  const through = await statementsThrough(db, ctx.checking);
  if (through && (await db.transaction.count({ where: { source: "MERCURY_CHECKING" }, take: 1 })) === 0) {
    notes.push(
      `Statements on ${MERCURY_CHECKING_CODE} run through ${formatDate(through)}, so Mercury's feed books from the day after. Books against the bank shows any gap on that day.`
    );
  }

  // lib/syncWorkspace.ts → MERCURY_OVERLAP_DAYS sets how far back `since` reaches.
  const depositIds = new Set(accounts.map((a) => a.id));
  const ids = new Set([...depositIds, ...cardIds]);
  const byId = new Map<string, MercuryTxn>();
  let complete = true;
  // Every page came back: what the card waits for. Unlike `complete`, a row
  // that didn't parse doesn't count — one Mercury always sends the same way
  // would keep the card off for good, every sync a pull from 2017 (R-L33).
  // A card row of those is said below instead.
  let fetchedAll = true;
  // By its words: the same row from two walks is one.
  const unreadOnCard = new Set<string>();
  for (const w of mercuryWalks(since, startedAt)) {
    let pulled: Pulled<MercuryTxn>;
    try {
      pulled = await mercury.listTransactions(token, { accountIds: [...ids], start: w.start, end: w.end, postedStart: w.postedStart });
    } catch (e) {
      res.errors.push(`${w.label}: ${msg(e)}`);
      res.fetchedThrough = null;
      complete = false;
      fetchedAll = false;
      continue;
    }
    res.errors.push(...pulled.rejected.map((r) => `${w.label} ${r}`));
    // A row that didn't parse was listed all the same: not "gone" (vanished).
    if (pulled.rejected.length > 0) complete = false;
    for (const r of pulled.rejected) {
      // On no account named, it may be the card's.
      if (![...depositIds].some((d) => r.includes(` on account ${d}: `))) unreadOnCard.add(r);
    }
    if (pulled.truncated) {
      res.fetchedThrough = null;
      complete = false;
      fetchedAll = false;
      res.errors.push(`${w.label}: more than the pull cap; the later rows of it were not fetched.`);
    }
    // The accountId filter again, on the rows: one the API ignored must not
    // book an IO or Treasury row into checking. The same id from two walks
    // (or a page shifting under one, A3-25) is one row.
    for (const t of pulled.items) if (ids.has(t.accountId)) byId.set(t.id, t);
  }
  // Oldest first, whichever walk found a row, and an undoing after the rows
  // made the same instant (a fee and its reversal share one in the sandbox):
  // an original books before the row that undoes it.
  const rows = [...byId.values()].sort(
    (a, b) => (createdMs(a) ?? 0) - (createdMs(b) ?? 0) || Number(undoesAnother(a)) - Number(undoesAnother(b))
  );
  const maybeIo = (t: MercuryTxn) => !io.ok && t.kind === "other" && !!t.counterpartyId && !depositIds.has(t.counterpartyId);
  // The card books this sync if it's live, or its whole history just came in.
  const cardReady = cardIds.size > 0 && (!!cardSince || fetchedAll);
  if (cardFirst && cardReady) res.cardTurnedOn = true;
  if (cardIds.size > 0 && cardReady && unreadOnCard.size > 0) {
    const one = unreadOnCard.size === 1;
    res.errors.push(
      `The IO card's ${one ? "row above" : `${unreadOnCard.size} rows above`} couldn't be read, so ` +
        `${one ? "isn't" : "aren't"} booked: until a person books ${one ? "it" : "them"} by hand on ${MERCURY_CARD_CODE}, the card's balance is off by ${one ? "it" : "them"}.`
    );
  }
  ctx = mercuryCtxFrom(chart, categorizer, { cardBooked: cardReady });

  const stored = await db.transaction.findMany({
    where: { externalId: { in: rows.map(mercuryExternalId) } },
    select: STORED,
  });
  const byExternalId = new Map(stored.map((s) => [s.externalId!, s]));

  const originals = await originalsOf(db, rows, ctx);
  // Which end of a link names which row is read from the relation's name, and
  // the docs don't say. An undoing can't be older than what it undoes: a pair
  // that says otherwise means the reading is wrong, and neither books.
  // Said on every sync that sees them; the cursor isn't held — the reading is
  // wrong for good, and holding it would re-pull the whole history each time.
  const misread = misreadLinks(rows, byId, originals.createdAtOf);
  for (const [, said] of misread) res.errors.push(said);

  const bookings: FeedBooking[] = [];
  const closedCharges = { count: 0, cents: 0 };
  for (const t of rows) {
    const externalId = mercuryExternalId(t);
    const before = byExternalId.get(externalId);
    if (before) {
      res.skipped++;
      const changed = await changedSinceBooked(db, t, before);
      if (changed) res.errors.push(changed);
      continue;
    }
    if (misread.has(t.id) || maybeIo(t)) continue;
    const on = cardIds.has(t.accountId) ? "card" : "checking";
    // The card's own record of a payment from (or back to) checking: checking
    // books it, onto 2020, as Brex's card feed leaves its paydowns to the bank.
    if (on === "card" && t.counterpartyId && depositIds.has(t.counterpartyId)) {
      res.skipped++;
      continue;
    }
    // The card waits for its whole history (above).
    if (on === "card" && !cardReady) continue;
    // Its history doesn't book into the closed period: the payments to the
    // card there are the spend already and can't move onto it, so a filed
    // year would count its charges twice (R-M30). A row from before the card
    // went live is one of these, skipped when it turned on.
    if (
      on === "card" &&
      lockedThrough &&
      mercuryCardDateOf(t, timeZone).getTime() <= lockedThrough.getTime() &&
      (cardFirst || (cardSince && mercuryCardDateOf(t, timeZone).getTime() < cardSince.getTime()))
    ) {
      closedCharges.count++;
      closedCharges.cents += mercuryAmountCents(t);
      continue;
    }
    // Money onto the card from a bank Frac doesn't book — no card behind it,
    // so not a refund — would read as a refund of spend. Said and held; the
    // card's balance shows the gap until a person books it.
    if (on === "card" && t.kind === "other" && !t.cardId && mercuryAmountCents(t) > 0 && movedMoney(t)) {
      res.errors.push(
        `${descriptionOf(t)} (${formatUSD(mercuryAmountCents(t))}): a payment onto the IO card from an account ${BRAND.name} doesn't book — not booked. Record it by hand if the money came from another bank.`
      );
      continue;
    }
    if (!KNOWN_STATUSES.has(t.status)) {
      res.errors.push(`${descriptionOf(t)} (${t.id}): Mercury says ${t.status}, which ${BRAND.name} doesn't know — not booked.`);
      continue;
    }
    const found = originals.of(t, bookings);
    if (found === SETTLED) {
      res.errors.push(
        `${descriptionOf(t)} (${formatUSD(mercuryAmountCents(t))}): Mercury undid a payment that was deleted or reversed in ${BRAND.name}, so this isn't booked — it would count the correction twice.`
      );
      continue;
    }
    if (on === "checking" && through && mercuryDateOf(t, timeZone) <= through) {
      res.skipped++;
      continue;
    }
    const payload: MercuryPayload = {
      ...t,
      // Check images and receipts come as signed S3 links with temporary AWS
      // credentials, dead in 12 hours: their names are kept, not the links.
      attachments: Array.isArray(t.attachments)
        ? (t.attachments as unknown[]).map((a) => {
            if (!a || typeof a !== "object") return a;
            const { url: _url, ...rest } = a as Record<string, unknown>;
            return rest;
          })
        : t.attachments,
      ...(found ? { fracUndoneCode: found } : {}),
      ...(on === "checking" && t.counterpartyId && creditIds.has(t.counterpartyId) ? { fracIoPayment: true } : {}),
    };
    try {
      const lines = mercuryLinesFor(payload, ctx, on);
      if (!lines) {
        res.skipped++;
        continue;
      }
      bookings.push({
        externalId,
        source: on === "card" ? "MERCURY_CARD" : "MERCURY_CHECKING",
        providerAccountId: t.accountId,
        date: on === "card" ? mercuryCardDateOf(t, timeZone) : mercuryDateOf(t, timeZone),
        description: descriptionOf(t),
        amountCents: mercuryAmountCents(t),
        // Mercury's deposit accounts are USD; a foreign card purchase's
        // original currency stays in rawPayload (merchant, currencyExchangeInfo)
        // rather than on the row, where it would stop the transfer matcher
        // pairing it (deep review M21).
        currency: "USD",
        rawPayload: payload,
        lines,
      });
    } catch (e) {
      res.errors.push(`${t.id}: ${msg(e)}`);
    }
  }

  // A token replaced while this ran (another organization's, perhaps) gets
  // nothing booked from the old one's pull.
  if (await credentialChanged(opts, res, "Mercury token")) return res;
  if (cardFirst && cardReady && closedCharges.count > 0 && lockedThrough) {
    res.errors.push(
      `${closedCharges.count} IO card ${closedCharges.count === 1 ? "row" : "rows"} (${formatUSD(-closedCharges.cents)}) dated in the closed period, through ${formatDate(lockedThrough)}, ${closedCharges.count === 1 ? "isn't" : "aren't"} booked: the payments to the card there stay as the spend. What the card owed at the close is paid after it, so 2020 shows that much less owed than Mercury does — book it by hand.`
    );
  }
  const wrote = await bookFeedTransactions(db, bookings);
  // A row that failed for a reason that may pass holds the cursor, so the
  // next sync pulls it again (sweep S11).
  if (wrote.retry) res.fetchedThrough = null;
  res.created += wrote.created;
  const failed = new Set(wrote.errors.map((e) => e.externalId));
  res.card += bookings.filter((b) => b.source === "MERCURY_CARD" && !failed.has(b.externalId)).length;
  res.errors.push(...wrote.errors.map((e) => `${e.externalId}: ${e.error}`));

  if (complete) res.errors.push(...(await vanished(db, ids, byId, since)));
  return res;
}

const STORED = {
  externalId: true,
  amountCents: true,
  date: true,
  description: true,
  isIgnored: true,
  transferPairId: true,
  journalEntry: { select: { reversedBy: { select: { id: true } } } },
} as const;

type Stored = {
  amountCents: number;
  date: Date;
  description: string;
  isIgnored: boolean;
  transferPairId: string | null;
  journalEntry: { reversedBy: { id: string } | null } | null;
};

/**
 * Settled: deleted, its entry reversed, or — the half of a matched transfer
 * that carries no entry — the transfer's entry reversed (as
 * removeFailedPayments in lib/syncRamp.ts reads it).
 */
async function settled(db: WorkspaceDb, before: Stored): Promise<boolean> {
  if (before.isIgnored || before.journalEntry?.reversedBy) return true;
  if (!before.transferPairId) return false;
  const transfer = await db.journalEntry.findFirst({
    where: { transaction: { transferPairId: before.transferPairId } },
    select: { reversedBy: { select: { id: true } } },
  });
  return !!transfer?.reversedBy;
}

/**
 * A row booked as it was that Mercury now tells differently: no longer sent,
 * or another amount. Not rewritten — said, until a person deletes or
 * reverses the entry, or the row leaves the pull's window. Nothing is said
 * when Mercury links a row of its own that returns the money: that row books
 * the undoing.
 */
export async function changedSinceBooked(db: WorkspaceDb, t: MercuryTxn, before: Stored): Promise<string | null> {
  const now = mercuryAmountCents(t);
  const changed = t.status !== "sent" || now !== before.amountCents;
  if (!changed) return null;
  if (t.status !== "sent" && undoneElsewhere(t)) return null;
  if (await settled(db, before)) return null;
  const what = `${before.description} on ${formatDate(before.date)} (${formatUSD(before.amountCents)})`;
  if (t.status !== "sent") {
    return `${what}: Mercury now says it was ${t.status}. ${BRAND.name} booked it when it went through — if the money came back, delete or reverse it.`;
  }
  return `${what}: Mercury now says ${formatUSD(now)}. ${BRAND.name} booked it as it was — correct it by hand if Mercury's figure is right.`;
}

/**
 * Booked rows the pull should have returned and didn't: in a booked account,
 * created inside the window this sync covered, and not deleted by a person.
 * Mercury's change log documents deletes; a row gone from the bank is said
 * rather than left standing quietly.
 */
async function vanished(db: WorkspaceDb, ids: Set<string>, pulled: Map<string, MercuryTxn>, since: Date | undefined): Promise<string[]> {
  const rows = await db.transaction.findMany({
    where: {
      source: { in: ["MERCURY_CHECKING", "MERCURY_CARD"] },
      isIgnored: false,
      providerAccountId: { in: [...ids] },
      // The walk asked from `since`'s UTC day, in a zone Mercury doesn't
      // document; a row created from the next day on was surely asked for,
      // and it is dated on or after the day it was created.
      ...(since ? { date: { gte: new Date(Date.parse(utcDay(since))) } } : {}),
    },
    select: { ...STORED, id: true },
  });
  // The payloads of the rows the pull didn't return only — a handful — not
  // of every row in the window (L110).
  const missing = rows.filter((r) => {
    const id = mercuryIdOf(r.externalId);
    return id && !pulled.has(id);
  });
  if (missing.length === 0) return [];
  const payloads = new Map(
    (await db.transaction.findMany({ where: { id: { in: missing.map((r) => r.id) } }, select: { id: true, rawPayload: true } })).map((p) => [p.id, p.rawPayload])
  );
  const out: string[] = [];
  for (const r of missing) {
    let createdAt: Date | null = null;
    try {
      createdAt = new Date((JSON.parse(payloads.get(r.id) ?? "{}") as { createdAt?: string }).createdAt ?? "");
    } catch {
      createdAt = null;
    }
    if (since && (!createdAt || Number.isNaN(createdAt.getTime()) || createdAt.getTime() < Date.parse(utcDay(since)) + DAY_MS)) continue;
    // Last, and only for the few rows the pull didn't return: a query for a matched half.
    if (await settled(db, r)) continue;
    out.push(`${r.description} on ${formatDate(r.date)} (${formatUSD(r.amountCents)}): Mercury no longer lists it. ${BRAND.name} booked it — check it in Mercury, and delete it here if it never happened.`);
  }
  return out;
}

export const SETTLED = Symbol("settled");

const createdMs = (t: { createdAt?: string | null }) => {
  const ms = Date.parse(t.createdAt ?? "");
  return Number.isNaN(ms) ? undefined : ms;
};

/**
 * For each row that undoes another: the code of the account its original was
 * booked against, opposite 1070 — from this pull's own bookings (oldest
 * first, so an original comes before its undoing) or from the books, through
 * the transfer entry when the original is the entry-less half of a match.
 * SETTLED when a person deleted or reversed the original: the undoing would
 * count the correction twice. Undefined — the categoriser decides — when the
 * original isn't in the books, or its other side is a bank (that bank's own
 * feed books its side of a return). Also each linked original's createdAt,
 * for misreadLinks.
 */
export async function originalsOf(db: WorkspaceDb, rows: MercuryTxn[], ctx: Pick<MercuryCtx, "checking" | "ioCard" | "byCode">) {
  const banks = new Set([ctx.checking, ctx.ioCard].filter(Boolean));
  const codeOf = new Map([...ctx.byCode].map(([code, id]) => [id, code]));
  const wanted = [...new Set(rows.filter(undoesAnother).flatMap(undoneIds))].map((id) => mercuryExternalId({ id }));
  const LINES = { select: { accountId: true, account: { select: { code: true, type: true, isCash: true } } } } as const;
  const stored = wanted.length
    ? await db.transaction.findMany({
        where: { externalId: { in: wanted } },
        select: {
          externalId: true,
          isIgnored: true,
          transferPairId: true,
          rawPayload: true,
          journalEntry: { select: { reversedBy: { select: { id: true } }, lines: LINES } },
        },
      })
    : [];
  const byExternalId = new Map(stored.map((s) => [s.externalId!, s]));
  const otherSide = (lines: Array<{ accountId: string; account: { code: string; type: string; isCash: boolean } }>) => {
    const others = lines.filter((l) => !banks.has(l.accountId));
    if (others.length !== 1) return undefined;
    const [o] = others;
    return o.account.type === "ASSET" && o.account.isCash ? undefined : o.account.code;
  };
  const transferEntryOf = async (transferPairId: string) =>
    db.journalEntry.findFirst({
      where: { transaction: { transferPairId } },
      select: { reversedBy: { select: { id: true } }, lines: LINES },
    });
  const pairEntries = new Map<string, Awaited<ReturnType<typeof transferEntryOf>>>();
  for (const s of stored) {
    if (!s.journalEntry && s.transferPairId) pairEntries.set(s.externalId!, await transferEntryOf(s.transferPairId));
  }
  return {
    of(t: MercuryTxn, booked: FeedBooking[]): string | typeof SETTLED | undefined {
      if (!undoesAnother(t)) return undefined;
      for (const id of undoneIds(t)) {
        const externalId = mercuryExternalId({ id });
        const earlier = booked.find((b) => b.externalId === externalId);
        if (earlier) {
          const others = earlier.lines.filter((l) => !banks.has(l.accountId));
          const code = others.length === 1 ? codeOf.get(others[0].accountId) : undefined;
          // A bank on the other side is left to its own feed, as below.
          return code && code !== TREASURY_CODE ? code : undefined;
        }
        const s = byExternalId.get(externalId);
        if (!s) continue;
        if (s.isIgnored || s.journalEntry?.reversedBy) return SETTLED;
        const entry = s.journalEntry ?? pairEntries.get(externalId) ?? null;
        if (!entry) return undefined;
        if (entry.reversedBy) return SETTLED;
        return otherSide(entry.lines);
      }
      return undefined;
    },
    createdAtOf(id: string): number | undefined {
      const s = byExternalId.get(mercuryExternalId({ id }));
      if (!s?.rawPayload) return undefined;
      try {
        return createdMs(JSON.parse(s.rawPayload) as { createdAt?: string });
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Links whose two rows are in the wrong order for how Frac reads them: an
 * undoing created before what it undoes, or an original created after its
 * own undoing. Both rows of such a pair are held back, with a sentence each.
 */
export function misreadLinks(
  rows: MercuryTxn[],
  byId: Map<string, MercuryTxn>,
  storedCreatedAt: (id: string) => number | undefined
): Map<string, string> {
  const out = new Map<string, string>();
  const say = (t: MercuryTxn, other: string) =>
    `${descriptionOf(t)} (${t.id}): Mercury links it to ${other} the other way round from how ${BRAND.name} reads the link; not booked.`;
  for (const t of rows) {
    const at = createdMs(t);
    if (at === undefined) continue;
    for (const r of t.relatedTransactions ?? []) {
      const undoes = UNDOES_ANOTHER.has(r.relationKind);
      if (!undoes && !UNDONE_ELSEWHERE.has(r.relationKind)) continue;
      const other = byId.get(r.id);
      const otherAt = other ? createdMs(other) : storedCreatedAt(r.id);
      if (otherAt === undefined) continue;
      if (undoes ? otherAt > at : otherAt < at) {
        out.set(t.id, say(t, r.id));
        if (other) out.set(other.id, say(other, t.id));
      }
    }
  }
  return out;
}

/**
 * Whether Mercury has sent back, in a booked row of its own, the money of the
 * transfer half `transferPairId` holds on Mercury's side — a returned Ramp
 * card payment, say. That row books the payment undone (onto the card), so
 * the matched transfer is settled: reversing it as well would undo it twice.
 */
export async function mercuryReturnBooked(db: WorkspaceDb, transferPairId: string): Promise<boolean> {
  const half = await db.transaction.findFirst({
    where: { transferPairId, source: "MERCURY_CHECKING" },
    select: { externalId: true },
  });
  const id = mercuryIdOf(half?.externalId);
  if (!id) return false;
  const undoings = await db.transaction.findMany({
    where: { source: "MERCURY_CHECKING", isIgnored: false, journalEntryId: { not: null }, rawPayload: { contains: `"id":"${id}"` } },
    select: { rawPayload: true },
  });
  return undoings.some((u) => {
    try {
      return undoneIds(JSON.parse(u.rawPayload ?? "{}") as MercuryTxn).includes(id);
    } catch {
      return false;
    }
  });
}

/**
 * The last day a statement imported onto 1070 covers — or history moved in
 * from QuickBooks — or null when there is neither.
 * Imported onto 1070 itself — its rows' ids name the account (statementIds) —
 * not any statement row with a line there: another bank's "wire to Mercury"
 * filed to 1070 isn't Mercury's history, and taking its date skipped every
 * Mercury row before it on every sync (R-H3).
 */
export async function statementsThrough(db: WorkspaceDb, checking: string | undefined): Promise<Date | null> {
  if (!checking) return null;
  const [last, moved] = await Promise.all([
    db.transaction.findFirst({
      where: { source: "CSV", isIgnored: false, externalId: { startsWith: `csv_${checking}_` } },
      orderBy: { date: "desc" },
      select: { date: true },
    }),
    // History moved in from QuickBooks is the bank's too (lib/quickbooksImport.ts):
    // its entries have no bank row, so the feed carries on after the last of them.
    db.journalEntry.findFirst({
      where: { clientReference: { startsWith: QBO_REFERENCE_PREFIX }, reversesId: null, reversedBy: { is: null }, lines: { some: { accountId: checking } } },
      orderBy: { date: "desc" },
      select: { date: true },
    }),
  ]);
  const a = last?.date ?? null;
  const b = moved?.date ?? null;
  return a && b ? (a > b ? a : b) : (a ?? b);
}

/**
 * Whether the IO card can book into 2020 — before it has; once MERCURY_CARD
 * rows exist the account is the card's and lib/accountEdits.ts keeps it in
 * place. 2020 isn't reserved: a company's own card may sit there (a "2020
 * Amex Card", as Ramp's 2010 may be). Booking the IO card into it would
 * merge two cards, so this says so instead — and only the card waits:
 * checking syncs on, its payments to the card booked as the spend meanwhile.
 */
export async function mercuryCardProblem(db: WorkspaceDb): Promise<string | null> {
  if ((await db.transaction.count({ where: { source: "MERCURY_CARD" }, take: 1 })) > 0) return null;
  const own = await db.account.findFirst({
    where: { code: MERCURY_CARD_CODE },
    select: { name: true, type: true, isCash: true, isArchived: true },
  });
  if (!own) return null;
  if (own.isArchived) {
    return `Mercury's IO card books to ${MERCURY_CARD_CODE}, which is archived. Restore it on the Chart of accounts; until then its charges aren't booked, and its payments from checking book as spend.`;
  }
  if (own.type !== "LIABILITY" || own.isCash || !/\bmercury\b/i.test(own.name)) {
    return (
      `Mercury's IO card books to ${MERCURY_CARD_CODE}, but ${MERCURY_CARD_CODE} is “${own.name}”, an account of your own. ` +
      `Give it another code on the Chart of accounts (or put “Mercury” in its name if it is the IO card); until then the card's charges aren't booked, and its payments from checking book as spend.`
    );
  }
  return null;
}
