import type { WorkspaceDb } from "@/lib/db";
import {
  mintToken,
  ramp,
  type RampBankAccount,
  type RampCashback,
  type RampTransfer,
  type RampTxn,
} from "@/lib/ramp";
import type { JournalLineInput } from "@/lib/journal";
import type { Categorizer } from "@/lib/categorize";
import { bookFeedTransactions, type FeedBooking } from "@/lib/feedBooking";
import { RAMP_SOURCES } from "@/lib/feedSigns";
import { bankDay } from "@/lib/period";
import { companyTimeZone, updateWorkspaceSettings } from "@/lib/settings";
import { credentialChanged, existingExternalIds, loadAccountsAndCategorizer, type AccountRow, type SyncOptions } from "@/lib/sync";
import { PAST_PULL_CAP } from "@/lib/http";
import { RAMP_CARD_CODE, RAMP_CLEARING_CODE } from "@/lib/accounts";
import { deleteEntry } from "@/lib/journalEdits";
import { ensureDefaultAccountCodes } from "@/lib/workspaces";
import { RAMP_CATEGORY_CODE } from "@/lib/categorize/rampCategories";
import { mercuryReturnBooked } from "@/lib/syncMercury";
import { BRAND } from "@/lib/brand";

// Ramp is a card, and three of its feeds make up the card's balance — checked
// against the sandbox on 2026-10-14, where settled charges less every payment
// less cashback came to Ramp's own reported balance to the cent:
//   charges   CLEARED transactions. Ramp signs a purchase positive and a refund
//             negative; we store the opposite, like a bank (lib/feedBooking.ts).
//             Purchase: DR category / CR 2010 Ramp Card. Refund: the reverse,
//             back to the purchase's category.
//   payments  /transfers — the company's bank paying the card. Ramp knows
//             which bank, but that bank (Mercury, usually) is seldom one Frac
//             sees, so each books DR 2010 / CR 1095 Ramp Payments Clearing and
//             is a transfer half: when the paying bank is connected (or its
//             statement imported), its outflow — one that names Ramp — pairs
//             with it after the sync (lib/transfers.ts) and the clearing line
//             goes. Source RAMP_PAYMENT.
//   cashback  statement credits: DR 2010 / CR 4100.
// Declines are left out (state=CLEARED) and pending charges aren't synced yet:
// the sandbox has none to check their shape against. Ramp's ledger accounts
// aren't reserved codes; rampAccountsProblem below is why that's safe.

export type RampSyncResult = {
  /** Rows booked: charges, refunds, payments and cashback. */
  created: number;
  /** Of those, payments onto the card. */
  payments: number;
  /** Payments booked earlier that Ramp now says failed or came back, taken out again. */
  paymentsRemoved: number;
  skipped: number;
  errors: string[];
  /** See SyncResult.fetchedThrough in lib/sync.ts. */
  fetchedThrough: Date | null;
};

type RampCredentials = { clientId: string; clientSecret: string; entityId?: string | null };

/** What is stored as a Ramp row's rawPayload: which feed it came from, so a rebuild can replay it. */
export type RampPayload =
  | { kind: "charge"; txn: RampTxn }
  | { kind: "payment"; transfer: RampTransfer; bank: string | null }
  | { kind: "cashback"; cashback: RampCashback };

export type RampCtx = {
  /** Undefined only in a workspace the seed hasn't topped up yet; syncRamp makes sure of both. */
  card: string | undefined;
  clearing: string | undefined;
  categorizer: Categorizer;
};

// Lenient, unlike the other banks' contexts: loadFeedContext builds every
// provider's, and a workspace that has never synced Ramp must still be able
// to unpair a Brex transfer. The lines below throw when they need a missing one.
export function rampCtxFrom(accounts: AccountRow[], categorizer: Categorizer): RampCtx {
  const byCode = new Map(accounts.map((a) => [a.code, a.id]));
  return { card: byCode.get(RAMP_CARD_CODE), clearing: byCode.get(RAMP_CLEARING_CODE), categorizer };
}

function need(id: string | undefined, code: string): string {
  if (!id) throw new Error(`Missing required account code: ${code}`);
  return id;
}

// Where a payment stands. MOVING ones count against the card balance (the
// sandbox's balance includes an ACH_CONFIRMED one); FAILED ones never moved
// money, and one booked while it was moving comes back out. NOT_ACKED is left
// as it is until it settles one way or the other; a status Ramp adds later is
// left too, and said in the sync result.
const MOVING = new Set([
  "INITIATED",
  "UPLOADED",
  "PROCESSING_BY_ODFI",
  "SUBMITTED_TO_FED",
  "SUBMITTED_TO_RDFI",
  "ACH_CONFIRMED",
  "COMPLETED",
]);
const FAILED = new Set(["CANCELED", "ERROR", "NOT_ENOUGH_FUNDS", "REJECTED_BY_ODFI", "RETURNED_BY_RDFI", "UNNECESSARY"]);
const WAITING = new Set(["NOT_ACKED"]);

function chargeDescription(t: RampTxn): string {
  return t.merchant_name || t.merchant_descriptor || t.memo || "Ramp card charge";
}

/**
 * What the ledger dates a charge by: Ramp's accounting date — what it hands
 * an ERP for the GL period — then the settlement, then the swipe, each an
 * instant taken as the company's calendar day (S36), like every feed's. A row
 * with none is refused rather than stamped with the import time (L16).
 */
function chargeDate(t: RampTxn, timeZone: string): Date {
  return dayOf(t.id, t.accounting_date || t.settlement_date || t.user_transaction_time, timeZone);
}

function dayOf(id: string, s: string | null | undefined, timeZone: string): Date {
  if (!s) throw new Error(`${id}: no date`);
  try {
    return bankDay(s, timeZone);
  } catch {
    throw new Error(`${id}: unreadable date ${s}`);
  }
}

/** Ramp's signed minor units for a charge (purchase positive), refusing anything not in USD cents. */
function chargeCents(t: RampTxn): number {
  const a = t.entity_amount;
  if (!a) throw new Error(`${t.id}: no amount`);
  if (a.currency !== "USD") throw new Error(`${t.id}: booked in ${a.currency}; ${BRAND.name} books Ramp in USD only`);
  return a.value;
}

/** A transfer's or cashback's amount in USD cents. */
function usdCents(id: string, a: RampTransfer["amount"]): number {
  if (a.currency_code !== "USD" || (a.minor_unit_conversion_rate ?? 100) !== 100) {
    throw new Error(`${id}: ${a.currency_code} amount; ${BRAND.name} books Ramp in USD only`);
  }
  return a.amount;
}

export function bankLabel(b: RampBankAccount | undefined): string | null {
  if (!b) return null;
  const name = b.financial_institution_name || b.account_name;
  const last4 = b.account_number_last_four ? `••${b.account_number_last_four}` : null;
  return [name, last4].filter(Boolean).join(" ") || null;
}

export function paymentDescription(bank: string | null): string {
  return `Ramp card payment from ${bank ?? "your bank"}`;
}

/** The idempotency key each kind of Ramp row is stored under — the one place it is spelled. */
function rampExternalId(p: RampPayload): string {
  return p.kind === "charge"
    ? `ramp_txn_${p.txn.id}`
    : p.kind === "payment"
      ? rampPaymentExternalId(p.transfer.id)
      : `ramp_cashback_${p.cashback.id}`;
}

function rampPaymentExternalId(transferId: string): string {
  return `ramp_payment_${transferId}`;
}

/** The journal lines for one stored or freshly fetched Ramp row; null when there is nothing to book. */
export function rampLinesFor(p: RampPayload, ctx: RampCtx): JournalLineInput[] | null {
  const card = need(ctx.card, RAMP_CARD_CODE);
  if (p.kind === "charge") {
    const cents = chargeCents(p.txn);
    if (cents === 0) return null;
    const hint = p.txn.sk_category_id != null ? RAMP_CATEGORY_CODE[p.txn.sk_category_id] : undefined;
    const abs = Math.abs(cents);
    // No amount, as for the Brex card: a merchant that shares a founder's name
    // is not the company repaying that founder (makeCategorizer → owed).
    const category = ctx.categorizer.outflow(chargeDescription(p.txn), undefined, undefined, hint);
    return cents > 0
      ? [
          { accountId: category, debitCents: abs },
          { accountId: card, creditCents: abs },
        ]
      : [
          { accountId: card, debitCents: abs },
          { accountId: category, creditCents: abs },
        ];
  }
  if (p.kind === "payment") {
    const cents = usdCents(p.transfer.id, p.transfer.amount);
    if (cents <= 0) return null;
    return [
      { accountId: card, debitCents: cents },
      { accountId: need(ctx.clearing, RAMP_CLEARING_CODE), creditCents: cents },
    ];
  }
  const cents = usdCents(p.cashback.id, p.cashback.amount);
  if (cents <= 0) return null;
  // Through `outflow`, because directionOf calls every card row OUT: a rule a
  // person teaches on a cashback row then applies to the next one too.
  return [
    { accountId: card, debitCents: cents },
    { accountId: ctx.categorizer.outflow("Ramp cashback", "4100"), creditCents: cents },
  ];
}

/** The booking for one Ramp row, or null when it books nothing. Throws on a row it can't read. */
export function rampBookingFor(p: RampPayload, ctx: RampCtx, timeZone: string): FeedBooking | null {
  const lines = rampLinesFor(p, ctx);
  if (!lines) return null;
  if (p.kind === "charge") {
    return {
      externalId: rampExternalId(p),
      source: "RAMP_CARD",
      date: chargeDate(p.txn, timeZone),
      description: chargeDescription(p.txn),
      amountCents: -chargeCents(p.txn),
      rawPayload: p,
      lines,
    };
  }
  if (p.kind === "payment") {
    return {
      externalId: rampExternalId(p),
      source: "RAMP_PAYMENT",
      date: dayOf(p.transfer.id, p.transfer.created_at, timeZone),
      description: paymentDescription(p.bank),
      amountCents: usdCents(p.transfer.id, p.transfer.amount),
      rawPayload: p,
      lines,
    };
  }
  return {
    externalId: rampExternalId(p),
    source: "RAMP_CARD",
    date: dayOf(p.cashback.id, p.cashback.created_at, timeZone),
    description: "Ramp cashback",
    amountCents: usdCents(p.cashback.id, p.cashback.amount),
    rawPayload: p,
    lines,
  };
}

/**
 * Checks a Ramp app's credentials and saves them — the rules for connecting,
 * here rather than in the server action so the verify scripts meet them too
 * (R-M34): the entity these books are for, USD only, the accounts free, and
 * the cursor reset for another app or entity. The caller starts the import.
 */
export async function connectRamp(
  db: WorkspaceDb,
  creds: { clientId: string; clientSecret: string; entityId?: string | null }
): Promise<{ ok: true } | { ok: false; error: string }> {
  // The check mints a token and reads every endpoint the sync will, so a
  // missing scope is reported here rather than by the first sync.
  const { clientId, clientSecret } = creds;
  const check = await ramp.check(clientId, clientSecret);
  if (!check.ok) return check;

  // One Frac company is one Ramp entity. A business with several must say
  // which; with one, that one is stored all the same, so an entity Ramp adds
  // later (a subsidiary) isn't swept into these books.
  const { entities } = check;
  const listed = entities.map((e) => `${e.entity_name || "Unnamed"} (${e.id})`).join(", ");
  let entityId = creds.entityId || null;
  if (entityId && !entities.some((e) => e.id === entityId)) {
    return { ok: false, error: `This Ramp account has no entity ${entityId}. Its entities: ${listed || "none"}.` };
  }
  if (!entityId && entities.length > 1) {
    return {
      ok: false,
      error: `This Ramp account holds ${entities.length} entities: ${listed}. Paste the ID of the one these books are for.`,
    };
  }
  const entity = entityId ? entities.find((e) => e.id === entityId) : entities[0];
  if (entity?.currency && entity.currency !== "USD") {
    return { ok: false, error: `${entity.entity_name || "That entity"} keeps its books in ${entity.currency}; ${BRAND.name} books Ramp in USD only.` };
  }
  entityId = entity?.id ?? null;

  const clash = await rampAccountsProblem(db);
  if (clash) return { ok: false, error: clash };

  // Another app or another entity is another history: the cursor goes, so
  // the next sync pulls all of it rather than the last few weeks.
  // The plaintext columns only: a saved secret this key can't open (S59) is
  // exactly when an owner comes here to paste a fresh one.
  const saved = await db.workspaceSettings.findFirst({ select: { rampClientId: true, rampEntityId: true } });
  const sameSource = saved?.rampClientId === clientId && saved?.rampEntityId === entityId;
  await updateWorkspaceSettings(db, {
    rampClientId: clientId,
    rampClientSecret: clientSecret,
    rampEntityId: entityId,
    ...(sameSource ? {} : { rampLastSyncAt: null }),
  });
  return { ok: true };
}

/**
 * Whether 2010 and 1095 are free for Ramp. They aren't reserved codes — a
 * company not on Ramp may delete them — so before Ramp has booked anything, a
 * company may already hold an account of its own at either (a "2010 Amex
 * Card" from the runway page's "any 2000s-range card"). Booking Ramp into it
 * would quietly merge two cards; this says so instead. The seeded accounts
 * are named for Ramp, so the name is the test — not the account's entries: a
 * company that filed its Ramp payments to the seeded Ramp Card by hand before
 * connecting is right, and those rows pair with Ramp's own payments after the
 * first sync. Once Ramp rows exist the accounts are Ramp's, and
 * lib/accountEdits.ts keeps them where they are.
 */
export async function rampAccountsProblem(db: WorkspaceDb): Promise<string | null> {
  if ((await db.transaction.count({ where: { source: { in: RAMP_SOURCES } }, take: 1 })) > 0) return null;
  const held = await db.account.findMany({
    where: { code: { in: [RAMP_CARD_CODE, RAMP_CLEARING_CODE] } },
    select: { code: true, name: true, type: true, isCash: true, isArchived: true },
  });
  for (const a of held) {
    const what = a.code === RAMP_CARD_CODE ? "its card" : "its card payments";
    const wanted = a.code === RAMP_CARD_CODE ? "LIABILITY" : "ASSET";
    if (a.type !== wanted || a.isCash) {
      return `Ramp books ${what} to ${a.code}, but ${a.code} is “${a.name}”, an account of your own. Give it another code on the Chart of accounts, then connect Ramp.`;
    }
    if (!/\bramp\b/i.test(a.name)) {
      return (
        `Ramp books ${what} to ${a.code}, but ${a.code} is “${a.name}”. If that is your Ramp ` +
        `${a.code === RAMP_CARD_CODE ? "card" : "clearing account"}, put “Ramp” in its name; if it's another, give it another code on the Chart of accounts. Then connect Ramp.`
      );
    }
    // The feed would book into an account the pages hide.
    if (a.isArchived) {
      return `${a.code} ${a.name} is archived. Restore it on the Chart of accounts (Archived), then connect Ramp.`;
    }
  }
  return null;
}

export async function syncRamp(db: WorkspaceDb, creds: RampCredentials, opts: SyncOptions = {}): Promise<RampSyncResult> {
  const startedAt = new Date();
  const res: RampSyncResult = { created: 0, payments: 0, paymentsRemoved: 0, skipped: 0, errors: [], fetchedThrough: startedAt };
  const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

  let token: string;
  try {
    token = await mintToken(creds.clientId, creds.clientSecret);
  } catch (e) {
    res.errors.push(msg(e));
    res.fetchedThrough = null;
    return res;
  }

  const clash = await rampAccountsProblem(db);
  if (clash) {
    res.errors.push(clash);
    res.fetchedThrough = null;
    return res;
  }
  await ensureDefaultAccountCodes(db, [RAMP_CARD_CODE, RAMP_CLEARING_CODE]);
  const [{ accounts, categorizer }, timeZone] = await Promise.all([loadAccountsAndCategorizer(db), companyTimeZone(db)]);
  const ctx = rampCtxFrom(accounts, categorizer);
  const entityId = creds.entityId || null;
  // lib/syncWorkspace.ts → RAMP_OVERLAP_DAYS sets how far back `since` reaches.
  const from = opts.since;

  const [txns, transfers, cashbacks, banks] = await Promise.allSettled([
    ramp.listTransactions(token, { entityId, from }),
    ramp.listTransfers(token, { entityId, from }),
    ramp.listCashbacks(token, { entityId, from }),
    ramp.listBankAccounts(token),
  ]);
  function rows<T>(label: string, r: PromiseSettledResult<{ items: T[]; rejected: string[]; truncated: boolean }>): T[] {
    if (r.status === "rejected") {
      res.fetchedThrough = null;
      res.errors.push(`${label}: ${msg(r.reason)}`);
      return [];
    }
    res.errors.push(...r.value.rejected.map((x) => `${label} ${x}`));
    if (r.value.truncated) {
      res.fetchedThrough = null;
      res.errors.push(`${label}: ${PAST_PULL_CAP}`);
    }
    return r.value.items;
  }
  // Ramp ignores a query parameter it doesn't recognise rather than refusing
  // it, so the entity and state filters are checked again here, on the rows.
  // A row with no entity_id at all is left to the server's filter.
  const ours = (r: { entity_id?: string | null }) => !entityId || !r.entity_id || r.entity_id === entityId;
  const charges = rows("charges", txns).filter((t) => ours(t) && t.state === "CLEARED");
  const payments = rows("payments", transfers).filter(ours);
  const credits = rows("cashback", cashbacks).filter(ours);
  for (const t of payments) {
    if (!MOVING.has(t.status) && !FAILED.has(t.status) && !WAITING.has(t.status)) {
      res.errors.push(`payment ${t.id}: Ramp says ${t.status}, which ${BRAND.name} doesn't know — not booked.`);
    }
  }
  // The bank names only label the payments, so a failure here is reported but
  // doesn't hold the cursor back.
  const bankById = new Map<string, RampBankAccount>();
  if (banks.status === "fulfilled") for (const b of banks.value.items) bankById.set(b.id, b);
  else res.errors.push(`bank accounts: ${msg(banks.reason)}`);

  const payloads: Array<{ id: string; p: RampPayload }> = [
    ...charges.map((txn) => ({ id: txn.id, p: { kind: "charge", txn } as RampPayload })),
    ...payments
      .filter((t) => MOVING.has(t.status))
      .map((transfer) => ({
        id: transfer.id,
        p: {
          kind: "payment",
          transfer,
          bank: bankLabel(transfer.bank_account_id ? bankById.get(transfer.bank_account_id) : undefined),
        } as RampPayload,
      })),
    ...credits.map((cashback) => ({ id: cashback.id, p: { kind: "cashback", cashback } as RampPayload })),
  ];

  const existing = await existingExternalIds(db, payloads.map(({ p }) => rampExternalId(p)));

  const bookings: FeedBooking[] = [];
  for (const { id, p } of payloads) {
    if (existing.has(rampExternalId(p))) {
      res.skipped++;
      continue;
    }
    // The same id twice in one pull (a page shifting under a long cursor
    // walk) is one row, not a duplicate-key error (A3-25).
    existing.add(rampExternalId(p));
    try {
      const b = rampBookingFor(p, ctx, timeZone);
      if (!b) {
        res.skipped++;
        continue;
      }
      bookings.push(b);
    } catch (e) {
      res.errors.push(`${p.kind} ${id}: ${msg(e)}`);
    }
  }
  // Before anything of this pull changes the books: the rows, and the failed
  // payments taken out below.
  if (await credentialChanged(opts, res, "Ramp credentials")) return res;
  const wrote = await bookFeedTransactions(db, bookings);
  res.created += wrote.created;
  // A row that may book next time (a busy database) holds the cursor (S11).
  if (wrote.retry) res.fetchedThrough = null;
  const failedIds = new Set(wrote.errors.map((e) => e.externalId));
  res.payments += bookings.filter((b) => b.source === "RAMP_PAYMENT" && !failedIds.has(b.externalId)).length;
  res.errors.push(...wrote.errors.map((e) => `${e.externalId}: ${e.error}`));

  await removeFailedPayments(db, payments, res);
  return res;
}

/**
 * A payment booked while it was moving that Ramp now reports as failed or
 * returned: the card was never paid, so its entry comes out the way a person
 * deletes one (lib/journalEdits.ts → deleteEntry) — tombstoned, so the dedupe
 * keeps it out. One a person has already reversed — its own entry, or the
 * transfer it is matched into — is settled and left alone. A matched or
 * closed-period one is said in the sync result until a person reverses it (a
 * reversal is dated in the open period).
 */
export async function removeFailedPayments(db: WorkspaceDb, payments: RampTransfer[], res: RampSyncResult): Promise<void> {
  const failed = payments.filter((t) => FAILED.has(t.status));
  if (failed.length === 0) return;
  const booked = await db.transaction.findMany({
    where: { externalId: { in: failed.map((t) => rampPaymentExternalId(t.id)) }, isIgnored: false },
    select: {
      externalId: true,
      journalEntryId: true,
      transferPairId: true,
      journalEntry: { select: { reversedBy: { select: { id: true } } } },
    },
  });
  const statusOf = new Map(failed.map((t) => [rampPaymentExternalId(t.id), t.status]));
  for (const b of booked) {
    if (b.journalEntry?.reversedBy) continue;
    const said = `${b.externalId}: Ramp says ${statusOf.get(b.externalId!)}`;
    // Matched to the bank's side, this row is usually the half without an
    // entry, which deleteEntry can't reach — and the bank's half is real
    // either way. The transfer's entry (on whichever half kept it) reversed
    // settles it, as for an unmatched one.
    if (b.transferPairId) {
      const transfer = await db.journalEntry.findFirst({
        where: { transaction: { transferPairId: b.transferPairId } },
        select: { reversedBy: { select: { id: true } } },
      });
      if (transfer?.reversedBy) continue;
      // Mercury, the bank that paid, booked the money coming back in a row
      // of its own, against the card: settled there.
      if (await mercuryReturnBooked(db, b.transferPairId)) continue;
      res.errors.push(`${said}, but it is matched to a bank transaction. Reverse the transfer, or unmatch it and delete the Ramp side.`);
      continue;
    }
    if (!b.journalEntryId) continue;
    const r = await deleteEntry(db, b.journalEntryId);
    if (r.ok) res.paymentsRemoved++;
    else res.errors.push(`${said}, but it couldn't be taken out — ${r.error} Reversing it settles this.`);
  }
}
