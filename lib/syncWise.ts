import { isTransientError } from "@/lib/errors";
import type { WorkspaceDb } from "@/lib/db";
import {
  wise,
  statementWindows,
  type WiseBalance,
  type WiseStatement,
  type WiseStatementTxn,
} from "@/lib/wise";
import type { JournalLineInput } from "@/lib/journal";
import type { Categorizer } from "@/lib/categorize";
import {
  WISE_CLEARING_CODE,
  WISE_CODE_MAX,
  WISE_CODE_MIN,
  NORMAL_BALANCE,
  isWiseAccountCode,
} from "@/lib/accounts";
import { formatMoney, plainMoney, toMinorUnits, toUsdCents } from "@/lib/currency";
import { stripFeeSuffix } from "@/lib/categorize/normalize";
import { bookFeedTransactions, type FeedBooking } from "@/lib/feedBooking";
import { credentialChanged, loadAccountsAndCategorizer, type AccountRow, type ReportedBalance, type SyncOptions } from "@/lib/sync";
import { publicMessage, Refused } from "@/lib/result";
import { paysBrexCard } from "@/lib/feedSigns";
import { bankDay, DAY_MS, toInputDate } from "@/lib/period";
import { companyTimeZone } from "@/lib/settings";

// Wise Business sync. Read the decisions and traps in docs/wise.md before
// changing the booking rules — several of them exist to convert a silent
// mis-booking into a loud error, and look like over-caution without that context.
//
// Sign convention, from the Wise reference: statement `amount.value` is SIGNED
// (negative for debits) and `type` is DEBIT | CREDIT. This is the opposite of
// Meow, which reports always-positive amounts plus a direction field. Do not
// copy the Meow handling.

// How far back a first sync reaches: ten years, which Wise accepted live
// (docs/wise.md — intervals up to 3,650 days), so a company's whole history
// arrives, not its last year with no opening balance (sweep S8). Split into
// windows under the documented 469-day limit (lib/wise.ts) — belt-and-braces.
const HISTORY_DAYS = 3650;

export type WiseSyncResult = {
  created: number;
  skipped: number;
  accountsCreated: string[];
  errors: string[];
  /** See SyncResult.fetchedThrough in lib/sync.ts. */
  fetchedThrough: Date | null;
  /** What Wise says each currency's account holds now (lib/reconcile.ts). */
  reported?: ReportedBalance[];
  /**
   * Ledger accounts whose balance Wise no longer shows while the books still
   * hold money there (closedBalances): the figure reported for them earlier
   * is no longer the bank's, and the caller takes it out.
   */
  unreported?: string[];
};

export type WiseCtx = {
  // Wise per-currency asset accounts, keyed by uppercase ISO 4217 code.
  byCurrency: Map<string, string>;
  clearing: string;
  categorizer: Categorizer;
  // Feed-declared categories: Wise says it's cashback or a fee, so it is.
  cashback: string;
  bankFees: string;
  /** 2000 Brex Card: a Wise payment onto it pays it down (S35). */
  brexCard?: string;
};

/**
 * The Wise booking context from an already-loaded chart. `accounts` must be
 * in code order: the currency mapping is first-wins, so without that two band
 * accounts sharing a currency could resolve differently here than in a rebuild
 * and silently split a ledger in two. loadAccountsAndCategorizer sorts.
 */
export function wiseCtxFrom(accounts: AccountRow[], categorizer: Categorizer): WiseCtx {
  const byCode = new Map(accounts.map((a) => [a.code, a.id]));
  for (const code of ["1030", WISE_CLEARING_CODE, "4100", "5900"]) {
    if (!byCode.get(code)) throw new Error(`Missing required account code: ${code}`);
  }
  const byCurrency = new Map<string, string>();
  for (const a of accounts) {
    const cur = (a.currency || "USD").toUpperCase();
    if (isWiseAccountCode(a.code) && !byCurrency.has(cur)) byCurrency.set(cur, a.id);
  }
  return {
    byCurrency,
    clearing: byCode.get(WISE_CLEARING_CODE)!,
    categorizer,
    cashback: byCode.get("4100")!,
    bankFees: byCode.get("5900")!,
    brexCard: byCode.get("2000"),
  };
}

async function loadContext(db: WorkspaceDb): Promise<WiseCtx> {
  const { accounts, categorizer } = await loadAccountsAndCategorizer(db);
  return wiseCtxFrom(accounts, categorizer);
}

// Finds (or allocates) the asset account for a Wise balance currency. Codes are
// taken from the lowest free slot in the 1030-1069 band. Runs inside a
// transaction and retries once on a unique-code collision so two concurrent
// syncs cannot both claim the same code.
async function accountForCurrency(
  db: WorkspaceDb,
  currency: string,
  ctx: WiseCtx
): Promise<{ id: string; created: string | null }> {
  const cur = currency.toUpperCase();
  const existing = ctx.byCurrency.get(cur);
  if (existing) return { id: existing, created: null };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const account = await db.$tx(async (tx) => {
        const all = await tx.account.findMany({
          select: { id: true, code: true, name: true, currency: true },
          orderBy: { code: "asc" },
        });
        // Re-check inside the transaction — another sync may have created it.
        // Matched strictly within the Wise band: an unrelated account that
        // happens to carry the same currency must not be adopted as the Wise
        // ledger for it.
        const already = all.find(
          (a) => isWiseAccountCode(a.code) && (a.currency || "USD").toUpperCase() === cur
        );
        // `isNew` distinguishes "another sync just created this" from "we
        // created it", so the sync summary doesn't announce an account that
        // was already there.
        if (already) return { ...already, isNew: false };

        const taken = new Set(all.map((a) => a.code));
        let code: string | null = null;
        for (let n = WISE_CODE_MIN; n <= WISE_CODE_MAX; n++) {
          if (!taken.has(String(n))) {
            code = String(n);
            break;
          }
        }
        if (!code) {
          throw new Refused(
            `No free account code in the Wise band ${WISE_CODE_MIN}-${WISE_CODE_MAX} for ${cur}.`
          );
        }
        const fresh = await tx.account.create({
          data: {
            code,
            name: `Wise ${cur}`,
            type: "ASSET",
            normalBalance: NORMAL_BALANCE.ASSET,
            currency: cur,
            isCash: true,
            description: `Wise Business ${cur} balance. Auto-created on first sync.`,
          },
        });
        return { ...fresh, isNew: true };
      });
      ctx.byCurrency.set(cur, account.id);
      return {
        id: account.id,
        created: account.isNew ? `${account.code} ${account.name}` : null,
      };
    } catch (e) {
      const isCollision =
        e instanceof Error && /Unique constraint|P2002/i.test(e.message);
      if (!isCollision || attempt === 1) throw e;
    }
  }
  throw new Refused(`Could not allocate an account for ${cur}.`);
}

/**
 * The currencies the books keep a Wise account for that no balance answered
 * for. Wise answers the same for a currency never opened and, as far as is
 * known, for a balance closed since the last sync (docs/wise.md), so this
 * alone proves nothing: the sync says so only where the books still hold money.
 */
export function closedBalances(held: string[], found: string[]): string[] {
  const open = new Set(found.map((c) => c.toUpperCase()));
  return [...new Set(held.map((c) => c.toUpperCase()))].filter((c) => !open.has(c));
}

/** What an account holds in the books, in its own currency's minor units (as lib/reconcile.ts reads it). */
async function booksHold(db: WorkspaceDb, accountId: string, currency: string): Promise<number> {
  const cur = currency.toUpperCase();
  if (cur === "USD") {
    const sum = await db.journalLine.aggregate({ where: { accountId }, _sum: { debitCents: true, creditCents: true } });
    return Number(sum._sum.debitCents ?? 0) - Number(sum._sum.creditCents ?? 0);
  }
  const sum = await db.journalLine.aggregate({
    where: { accountId, nativeCurrency: { equals: cur, mode: "insensitive" } },
    _sum: { nativeDebitCents: true, nativeCreditCents: true },
  });
  return Number(sum._sum.nativeDebitCents ?? 0) - Number(sum._sum.nativeCreditCents ?? 0);
}

// Numeric coercion at the boundary. The live probe (2026-09-03) saw JSON
// numbers throughout, so this is belt-and-braces — kept because if a monetary
// value ever did arrive as the string "0.00", a strict `!== 0` comparison
// would silently misfire on every transaction. docs/wise.md.
function num(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

// Direction of a statement line. `type` is authoritative when present; the
// signed amount is only a fallback.
//
// This deliberately does NOT OR the two together. Wise documents `amount.value`
// as signed (negative for debits), and the 2026-09-03 probe confirmed it on
// every line — but if the API ever reported absolute values the way Meow does,
// `type === "CREDIT" || value > 0` would evaluate true for every outflow and
// book the entire statement as income. Trusting `type` alone cannot fail that
// way, and `directionConflict` below turns the disagreement into a visible
// error rather than a wrong number.
export function isInflow(t: WiseStatementTxn): boolean {
  if (t.type === "CREDIT") return true;
  if (t.type === "DEBIT") return false;
  return num(t.amount?.value) > 0;
}

// True when `type` and the amount's sign disagree — which means one of our two
// assumptions about Wise's sign convention is wrong, and we should stop rather
// than pick one. Zero amounts carry no sign and never conflict.
export function directionConflict(t: WiseStatementTxn): boolean {
  const value = num(t.amount?.value);
  if (value === 0 || (t.type !== "CREDIT" && t.type !== "DEBIT")) return false;
  return t.type === "CREDIT" ? value < 0 : value > 0;
}

export function descriptionOf(t: WiseStatementTxn): string {
  const d = t.details;
  return (
    d?.description ||
    d?.merchant?.name ||
    d?.senderName ||
    d?.paymentReference ||
    d?.type ||
    "Wise transaction"
  );
}

// Movements between two of our own Wise balances. Each leg arrives in a
// different statement and neither names the other side, so both book against
// the clearing account and net to zero once both have synced. On a
// cross-currency conversion the residual left in clearing IS the realized FX
// gain/loss, because the two legs convert to USD at different rates.
const CROSS_BALANCE_TYPES = new Set([
  "CONVERSION",
  "INCOMING_CROSS_BALANCE",
  "OUTGOING_CROSS_BALANCE",
]);

const FEE_TYPES = new Set(["ACCRUAL_CHARGE", "CARD_ORDER_CHECKOUT"]);

// Wise books a transfer's fee as its own statement line, keyed
// `FEE-<parent reference>` with the description "Wise Charges for: <parent>".
// Verified live 2026-09-03.
//
// That line carries the PARENT's details.type (a fee on a TRANSFER is itself
// typed TRANSFER), so FEE_TYPES above — which tests details.type — cannot see
// it, and the fee would land in whatever category its description happened to
// match. The reference prefix is the only reliable signal.
export function isFeeLine(t: WiseStatementTxn): boolean {
  return /^FEE-/i.test(t.referenceNumber || "");
}

// Strips Wise's "(fee: 6.10 USD)" suffix before the description reaches the
// keyword categorizer.
//
// Verified live 2026-09-03: Wise appends that parenthetical to the PARENT
// transfer's description, and the vendor table matches a bare "fee" to 5900
// Bank & Card Fees — so a $1,200 payment to a vendor was booking as a bank
// fee purely because the word appeared in its memo. The fee itself is a
// separate line handled by isFeeLine. The full description is still kept as
// the entry memo; only the categorizer's view of it is trimmed.
export function categorizableDescription(desc: string): string {
  return stripFeeSuffix(desc);
}

// The full documented `details.type` enum. Anything outside it is either new or
// something we misread, and is worth surfacing — a SAVINGS-jar move in
// particular would need to join CROSS_BALANCE_TYPES above, or its two legs
// would book as phantom expense and phantom income against the same account.
const KNOWN_DETAIL_TYPES = new Set([
  "CARD", "CONVERSION", "DEPOSIT", "TRANSFER", "MONEY_ADDED",
  "INCOMING_CROSS_BALANCE", "OUTGOING_CROSS_BALANCE", "DIRECT_DEBIT",
  "BALANCE_INTEREST", "BALANCE_ADJUSTMENT", "UNKNOWN", "ACCRUAL_CHARGE",
  "INVESTMENT_TRADE_ORDER", "ACQUIRING_PAYMENT", "CARD_CASHBACK",
  "CARD_ORDER_CHECKOUT",
]);

type WiseLineResult =
  | { ok: true; lines: JournalLineInput[] }
  | { ok: false; skip: true }
  | { ok: false; error: string };

// Builds the journal lines for one statement transaction.
//
// `usdCents` is the absolute USD reporting amount; `nativeUnits` the absolute
// amount in the balance's own currency. Both are supplied by the caller because
// resolving the FX rate needs a network call we deliberately keep out of here
// (so a rebuild can replay from a stored rate).
export function wiseLinesFor(
  t: WiseStatementTxn,
  ctx: WiseCtx,
  opts: { wiseAccountId: string; currency: string; usdCents: number; nativeUnits: number; rate: number }
): WiseLineResult {
  const { wiseAccountId, currency, usdCents, nativeUnits, rate } = opts;
  if (usdCents === 0) {
    if (nativeUnits === 0) return { ok: false, skip: true };
    // Money that moved, worth less than half a US cent at the rate: nothing
    // to book in USD, but the currency's account now differs from Wise's by
    // it, so it is said rather than dropped.
    return {
      ok: false,
      error:
        `${t.referenceNumber}: ${plainMoney(nativeUnits, currency)} ${currency.toUpperCase()} is less than a cent in US dollars, so it wasn't booked; ` +
        `the ${currency.toUpperCase()} account differs from Wise's balance by that much.`,
    };
  }

  if (directionConflict(t)) {
    // The operator's detail goes to the log; the founder reads what happened
    // and what to do (A3-27).
    console.warn(`[wise] ${t.referenceNumber}: type=${t.type} but amount.value=${t.amount?.value} — sign convention (docs/wise.md)`);
    return {
      ok: false,
      error: `${t.referenceNumber}: Wise's amount and direction disagree, so it wasn't booked rather than risk the wrong side. Add it by hand if it's real.`,
    };
  }

  // `totalFees` is deliberately NOT read. Verified live 2026-09-03: on a
  // type=FLAT statement the fee also arrives as its own transaction, keyed
  // `FEE-<parent reference>`, and summing `amount.value` over every line
  // reproduces endOfStatementBalance to the cent. So totalFees on the parent
  // is a duplicate of that separate line — booking it too would double-count
  // every fee. Book `amount.value` only. See docs/wise.md.

  const nativeCurrency = currency.toUpperCase();
  const isForeign = nativeCurrency !== "USD";
  // Only attach native/FX metadata to the line that is actually denominated in
  // the foreign currency — the contra side is a USD-denominated P&L account.
  const native = (units: number, side: "debit" | "credit"): Partial<JournalLineInput> =>
    isForeign
      ? {
          nativeCurrency,
          nativeDebitCents: side === "debit" ? units : 0,
          nativeCreditCents: side === "credit" ? units : 0,
          fxRateToUsd: rate,
        }
      : {};

  const isCredit = isInflow(t);
  const detailType = (t.details?.type || "").toUpperCase();
  const desc = descriptionOf(t);

  // A `FEE-` line is Wise's charge for its parent, and carries the parent's
  // details.type — so the fee on a CONVERSION is typed CONVERSION. Checked
  // before the cross-balance branch, or every conversion fee would land in
  // 1090 clearing, which counts as cash (sweep S10). A credited fee line is
  // that charge refunded.
  if (isFeeLine(t)) {
    return {
      ok: true,
      lines: isCredit
        ? [
            { accountId: wiseAccountId, debitCents: usdCents, ...native(nativeUnits, "debit") },
            { accountId: ctx.bankFees, creditCents: usdCents },
          ]
        : [
            { accountId: ctx.bankFees, debitCents: usdCents },
            { accountId: wiseAccountId, creditCents: usdCents, ...native(nativeUnits, "credit") },
          ],
    };
  }

  if (CROSS_BALANCE_TYPES.has(detailType)) {
    return {
      ok: true,
      lines: isCredit
        ? [
            { accountId: wiseAccountId, debitCents: usdCents, ...native(nativeUnits, "debit") },
            { accountId: ctx.clearing, creditCents: usdCents },
          ]
        : [
            { accountId: ctx.clearing, debitCents: usdCents },
            { accountId: wiseAccountId, creditCents: usdCents, ...native(nativeUnits, "credit") },
          ],
    };
  }

  // A card row passes the categoriser no amount, as the Brex, Ramp and
  // Mercury cards don't: a merchant that shares a founder's name is not the
  // company repaying that founder (makeCategorizer → owed). A transfer to
  // one can be, so the other rows keep theirs.
  const card = detailType === "CARD";

  if (isCredit && card) {
    // Money back onto the Wise card is a refund: it reverses the purchase's
    // category, as a Brex card refund does — not income (S40).
    return {
      ok: true,
      lines: [
        { accountId: wiseAccountId, debitCents: usdCents, ...native(nativeUnits, "debit") },
        { accountId: ctx.categorizer.outflow(categorizableDescription(desc)), creditCents: usdCents },
      ],
    };
  }

  if (isCredit) {
    // Inflow. Cashback and interest are declared by the feed; the rest is
    // categorised, and an unknown deposit is 4990 Uncategorized Income — never
    // revenue, and not 4900 Other Income either.
    const incomeId =
      detailType === "CARD_CASHBACK"
        ? ctx.cashback
        : ctx.categorizer.inflow(
            categorizableDescription(desc),
            detailType === "BALANCE_INTEREST" ? "4900" : undefined,
            usdCents
          );
    return {
      ok: true,
      lines: [
        { accountId: wiseAccountId, debitCents: usdCents, ...native(nativeUnits, "debit") },
        { accountId: incomeId, creditCents: usdCents },
      ],
    };
  }

  // Outflow. A payment that names the Brex card pays it down (S35).
  const expenseId =
    FEE_TYPES.has(detailType)
      ? ctx.bankFees
      : ctx.brexCard && paysBrexCard(desc)
        ? ctx.brexCard
        : ctx.categorizer.outflow(categorizableDescription(desc), undefined, card ? undefined : usdCents);
  return {
    ok: true,
    lines: [
      { accountId: expenseId, debitCents: usdCents },
      { accountId: wiseAccountId, creditCents: usdCents, ...native(nativeUnits, "credit") },
    ],
  };
}

/**
 * Whether a statement's rows account for its balance's move over the window:
 * the opening balance plus every row is the closing one, in minor units. The
 * live probe saw it hold to the cent (docs/wise.md); a row Wise left out, or
 * one read wrong, breaks it. Null when it holds — or can't be checked: Wise
 * gave no opening or closing figure, or a row didn't parse or isn't in the
 * balance's currency (each said already).
 */
export function statementGap(statement: Pick<WiseStatement, "transactions" | "rejected" | "startOfStatementBalance" | "endOfStatementBalance">, currency: string): string | null {
  const { startOfStatementBalance: start, endOfStatementBalance: end, transactions, rejected } = statement;
  const cur = currency.toUpperCase();
  const inCurrency = (a: { currency: string } | undefined) => (a?.currency ?? cur).toUpperCase() === cur;
  if (!start || !end || rejected.length > 0 || !inCurrency(start) || !inCurrency(end) || !transactions.every((t) => inCurrency(t.amount))) {
    return null;
  }
  const moved = toMinorUnits(num(end.value), cur) - toMinorUnits(num(start.value), cur);
  const rows = transactions.reduce((sum, t) => sum + toMinorUnits(num(t.amount?.value), cur), 0);
  if (moved === rows) return null;
  return (
    `Wise's ${cur} balance moved by ${plainMoney(moved, cur)} over these days, but the rows it listed add up to ${plainMoney(rows, cur)}, ` +
    `so one may be missing. Compare the ${cur} account with Wise's statement.`
  );
}

function externalIdFor(balanceId: number | string, t: WiseStatementTxn): string {
  return `wise_${balanceId}_${t.referenceNumber}`;
}


/**
 * Which externalId a statement row books under, given what is already
 * stored (`known`: externalId → the stored row's date). The plain id when
 * nothing has it; nothing (`null`) when the same row is already there; the
 * date-suffixed id when a *different* movement holds the reference — Wise
 * reuses a transfer's reference on its refund — unless that one is stored
 * too. Pure, so verify:wise can pin it; `known` gains the chosen id so a
 * second row in the same batch is judged against it.
 */
export function resolveWiseExternalId(
  plainId: string,
  rowDate: number,
  known: Map<string, number>
): { externalId: string; repeat: boolean } | null {
  const altId = `${plainId}#${new Date(rowDate).toISOString()}`;
  const stored = known.get(plainId);
  let chosen: { externalId: string; repeat: boolean };
  if (stored === undefined) chosen = { externalId: plainId, repeat: false };
  else if (stored === rowDate || known.has(altId)) return null;
  else chosen = { externalId: altId, repeat: true };
  known.set(chosen.externalId, rowDate);
  return chosen;
}

// The rows already stored for these externalIds, with their dates, so a
// repeated Wise reference can be told from a re-pull of the same row.
/**
 * A stored Wise row's identity instant: Wise's own timestamp, from the
 * rawPayload JSON (a string column — lib/feedBooking.ts stringifies it).
 * Since S36 the stored `date` is the company's calendar day, which two
 * movements on one day share; rows booked before that stored the timestamp
 * itself as `date`, which is the fallback. Exported for verify:wise.
 */
export function storedWiseInstant(row: { date: Date; rawPayload: string | null }): number {
  let raw: unknown;
  try {
    raw = row.rawPayload ? (JSON.parse(row.rawPayload) as { date?: unknown } | null)?.date : undefined;
  } catch {
    raw = undefined;
  }
  const instant = typeof raw === "string" ? Date.parse(raw) : NaN;
  return Number.isNaN(instant) ? row.date.getTime() : instant;
}

/** The rows already stored under these externalIds, with their identity instants. Exported for verify:ledger. */
export async function existingDates(db: WorkspaceDb, externalIds: string[]): Promise<Map<string, number>> {
  if (externalIds.length === 0) return new Map();
  const rows = await db.transaction.findMany({
    where: { externalId: { in: externalIds } },
    select: { externalId: true, date: true, rawPayload: true },
  });
  return new Map(rows.map((r) => [r.externalId!, storedWiseInstant(r)]));
}

export async function syncWise(
  db: WorkspaceDb,
  token: string,
  profileIdSetting?: string | null,
  opts: SyncOptions = {}
): Promise<WiseSyncResult> {
  const now = new Date();
  const res: WiseSyncResult = { created: 0, skipped: 0, accountsCreated: [], errors: [], fetchedThrough: now };

  let profileId: number | string;
  try {
    profileId = profileIdSetting || (await wise.resolveProfileId(token));
  } catch (e) {
    res.errors.push(`profile: ${e instanceof Error ? e.message : String(e)}`);
    res.fetchedThrough = null;
    return res;
  }

  // The currencies these books already keep a Wise account for are looked for
  // too, whether or not Wise still offers them (lib/wise.ts → findBalances).
  const ledgers = await db.account.findMany({ select: { code: true, currency: true } });
  const held = ledgers.filter((a) => isWiseAccountCode(a.code)).map((a) => a.currency || "USD");
  let balances: WiseBalance[] | null;
  try {
    balances = await wise.findBalances(token, profileId, now, held);
  } catch (e) {
    res.errors.push(`balances: ${e instanceof Error ? e.message : String(e)}`);
    res.fetchedThrough = null;
    return res;
  }
  // Nothing to sync would read "0 new" forever: say so on the connection's
  // row, and keep the cursor where it was (A3-34).
  if (!balances?.length) {
    res.errors.push(
      balances
        ? `Wise profile ${profileId} has no open currency balance. Open one in Wise, then sync again.`
        : `Wise profile ${profileId} has no account yet. Open a currency balance in Wise, then sync again.`
    );
    res.fetchedThrough = null;
    return res;
  }

  const [ctx, timeZone] = await Promise.all([loadContext(db), companyTimeZone(db)]);
  // A currency the books hold money in that Wise shows no balance for: most
  // likely the balance was emptied and closed since the last sync, and the
  // rows that emptied it can't be pulled any more. Said every sync until the
  // account is squared by hand; the cursor isn't held for it, since no later
  // pull would read differently.
  for (const cur of closedBalances(held, balances.map((b) => b.currency))) {
    const accountId = ctx.byCurrency.get(cur);
    if (!accountId) continue;
    const units = await booksHold(db, accountId, cur);
    if (units === 0) continue;
    res.errors.push(
      `Wise shows no ${cur} balance any more, but the ${cur} account here still holds ${formatMoney(units, cur)}. ` +
        `If the balance was closed, its last transactions weren't synced: add them by hand from Wise's ${cur} statement.`
    );
    (res.unreported ??= []).push(accountId);
  }
  const start = opts.since ?? new Date(now.getTime() - HISTORY_DAYS * DAY_MS);
  const windows = statementWindows(start, now);

  // One historical rate lookup per (currency, day), reused across every
  // transaction that lands on that day.
  const rateCache = new Map<string, number>();
  async function rateFor(currency: string, at: Date): Promise<number> {
    const cur = currency.toUpperCase();
    if (cur === "USD") return 1;
    const key = `${cur}_${at.toISOString().slice(0, 10)}`;
    const hit = rateCache.get(key);
    if (hit !== undefined) return hit;
    const rate = await wise.rateToUsd(token, cur, at);
    rateCache.set(key, rate);
    return rate;
  }

  // Statements are fetched for every balance concurrently — a Wise account with
  // several currencies is otherwise a long serial chain of round-trips inside
  // one server action or cron request. Booking stays sequential below: it
  // writes to the DB and allocates account codes, and neither wants
  // concurrency. Mirrors the Promise.all in syncMeow.
  const fetched = await Promise.all(
    balances.map(async (balance) => {
      const currency = balance.currency;
      const txns: WiseStatementTxn[] = [];
      const errors: string[] = [];
      let fetchFailed = false;
      for (const w of windows) {
        try {
          const statement = await wise.statement(
            token,
            profileId,
            balance.id,
            currency,
            w.from,
            w.to
          );
          txns.push(...(statement.transactions ?? []));
          errors.push(...statement.rejected.map((r) => `statement ${currency} ${r}`));
          // Said, not held for: the same window would read the same way again.
          const gap = statementGap(statement, currency);
          if (gap) errors.push(`statement ${currency} ${toInputDate(w.from)}: ${gap}`);
        } catch (e) {
          fetchFailed = true;
          errors.push(
            `statement ${currency} ${toInputDate(w.from)}: ` +
              `${e instanceof Error ? e.message : String(e)}`
          );
        }
      }
      return { balance, currency, txns, errors, failed: fetchFailed };
    })
  );
  if (fetched.some((f) => f.failed)) res.fetchedThrough = null;
  // Before the first account is made or row booked.
  if (await credentialChanged(opts, res, "Wise token or profile")) return res;

  // Report unrecognized detail types once per sync rather than per transaction.
  // The booking rules map the documented enum; anything outside it falls into a
  // review bucket (Uncategorized / Other Income) rather than being guessed at,
  // and this makes that visible instead of leaving it to be noticed later.
  const unknownDetailTypes = new Set<string>();

  for (const { balance, currency, txns, errors, failed } of fetched) {
    res.errors.push(...errors);
    if (failed && txns.length === 0) continue;

    let wiseAccountId: string;
    try {
      const account = await accountForCurrency(db, currency, ctx);
      wiseAccountId = account.id;
      if (account.created) res.accountsCreated.push(account.created);
      // The balance Wise reports, in the currency's minor units: one balance
      // per currency since jars can't be found (lib/wise.ts → findBalances).
      // Its asOf is also how far the next pull may trust the cursor
      // (lib/syncWorkspace.ts → wiseCursor).
      (res.reported ??= []).push({
        accountId: wiseAccountId,
        cents: toMinorUnits(balance.amount.value, currency),
        currency,
        asOf: now.toISOString(),
      });
    } catch (e) {
      // None of this balance's rows can book without its account: pull the
      // window again next time rather than move the cursor past them (S11).
      // A full band in its own words; a database error is logged and said
      // plainly, since this is saved as the connection's last error.
      res.errors.push(`account ${currency}: ${publicMessage(e, `[sync] wise account ${currency}`)}`);
      res.fetchedThrough = null;
      continue;
    }

    // A repeated referenceNumber — Wise says a refund "can be used to map" to
    // its original — must not be dropped by the externalId dedupe, and pulls
    // are incremental, so "the second one in this statement" is not a stable
    // identity. Identity is the reference plus the row's own timestamp: the
    // first movement with a reference keeps the plain id; a later movement
    // with the same reference but a different `date` gets `#<date>` appended,
    // whichever pull it arrives in. A re-pull of the same row (same date)
    // is a skip. A repeat is reported once, when it is booked — Wise calls
    // referenceNumber unique but reuses a transfer's on its refund — not on
    // every sync that re-reads the window (docs/wise.md, L16, S44).
    const plainIds = txns.map((t) => externalIdFor(balance.id, t));
    const altIds = txns.map((t, i) => `${plainIds[i]}#${new Date(t.date).toISOString()}`);
    const known = await existingDates(db, [...plainIds, ...altIds]);

    // The rates a foreign balance's new rows need, four at a time, before the
    // booking loop asks for them one by one: a first sync of a year of EUR
    // was hundreds of serial calls (S45). A failure here is left for the loop,
    // which handles it per row as before.
    if (currency !== "USD") {
      const byDay = new Map<string, Date>();
      txns.forEach((t, i) => {
        if (known.get(plainIds[i]) === Date.parse(t.date)) return; // already booked
        const at = new Date(t.date);
        if (!Number.isNaN(at.getTime())) byDay.set(at.toISOString().slice(0, 10), at);
      });
      const days = [...byDay.values()];
      await Promise.all(
        Array.from({ length: Math.min(4, days.length) }, async () => {
          for (let at = days.shift(); at; at = days.shift()) await rateFor(currency, at).catch(() => undefined);
        })
      );
    }

    const bookings: FeedBooking[] = [];
    for (const [i, t] of txns.entries()) {
      const chosen = resolveWiseExternalId(plainIds[i], new Date(t.date).getTime(), known);
      if (!chosen) {
        res.skipped++;
        continue;
      }
      const { externalId } = chosen;
      if (chosen.repeat) {
        res.errors.push(
          `${t.referenceNumber}: a second movement with this reference (dated ${t.date}) was booked ` +
            `alongside the earlier one. Check it is a distinct transaction, not a re-sent row.`
        );
      }

      try {
        const detailType = (t.details?.type || "").toUpperCase();
        if (detailType && !KNOWN_DETAIL_TYPES.has(detailType)) {
          unknownDetailTypes.add(detailType);
        }
        // The rate is for the moment it happened; the books get the day it
        // happened on in the company's zone (S36).
        const instant = new Date(t.date);
        const date = bankDay(instant, timeZone);
        // The row's own currency, should a statement ever carry a line in
        // another than the balance's; today they agree (L16).
        const rowCurrency = (t.amount?.currency || currency).toUpperCase();
        if (rowCurrency !== currency) {
          console.warn(`[wise] ${t.referenceNumber}: row currency ${rowCurrency} on a ${currency} balance (docs/wise.md, L16)`);
          res.errors.push(`${t.referenceNumber}: the amount is in ${rowCurrency} on your ${currency} balance, so it wasn't booked. Add it by hand if it's real.`);
          res.skipped++;
          continue;
        }
        const signedNative = toMinorUnits(num(t.amount?.value), currency);
        const nativeUnits = Math.abs(signedNative);
        if (nativeUnits === 0) {
          res.skipped++;
          continue;
        }
        const rate = await rateFor(currency, instant);
        const usdCents = Math.abs(toUsdCents(nativeUnits, currency, rate));

        const built = wiseLinesFor(t, ctx, {
          wiseAccountId,
          currency,
          usdCents,
          nativeUnits,
          rate,
        });
        if (!built.ok) {
          if ("error" in built) res.errors.push(built.error);
          res.skipped++;
          continue;
        }

        // Same helper the journal lines were built from, so a Transaction row's
        // sign can never disagree with its own entry's direction.
        const isCredit = isInflow(t);
        bookings.push({
          externalId,
          source: "WISE_BALANCE",
          date,
          description: descriptionOf(t),
          // Signed USD reporting amount, matching how Brex cash / Meow store it;
          // `currency` is the balance's own, which is what the native columns
          // and the FX rate refer to.
          amountCents: (isCredit ? 1 : -1) * usdCents,
          currency,
          fxRateToUsd: currency === "USD" ? null : rate,
          rawPayload: t,
          lines: built.lines,
        });
      } catch (e) {
        // A rate Wise wouldn't give just now (429, 5xx, a timeout) holds the
        // cursor so the row is tried again (S11).
        if (isTransientError(e)) res.fetchedThrough = null;
        res.errors.push(`${t.referenceNumber}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const wrote = await bookFeedTransactions(db, bookings);
    res.created += wrote.created;
    res.errors.push(...wrote.errors.map((e) => `${e.externalId}: ${e.error}`));
    if (wrote.retry) res.fetchedThrough = null;
  }

  for (const type of unknownDetailTypes) {
    console.warn(`[wise] unrecognised details.type "${type}" — if it moves money between two own balances, add it to CROSS_BALANCE_TYPES (docs/wise.md)`);
    res.errors.push(
      `Wise sent a kind of transaction we don't recognise yet ("${type}"). It's in To review rather than guessed at — ` +
        `if it's money between two of your Wise balances, match it as a transfer.`
    );
  }

  return res;
}
