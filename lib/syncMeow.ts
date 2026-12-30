import type { WorkspaceDb } from "@/lib/db";
import { meow, type MeowDepositTxn } from "@/lib/meow";
import type { JournalLineInput } from "@/lib/journal";
import type { Categorizer } from "@/lib/categorize";
import { bookFeedTransactions, type FeedBooking } from "@/lib/feedBooking";
import { credentialChanged, existingExternalIds, loadAccountsAndCategorizer, type AccountRow, type ReportedBalance, type SyncOptions } from "@/lib/sync";
import { PAST_PULL_CAP } from "@/lib/http";
import { paysBrexCard } from "@/lib/feedSigns";
import { bankDay, DAY_MS } from "@/lib/period";
import { companyTimeZone } from "@/lib/settings";
// Half away from zero, like every other dollars-to-cents in the app (D5-11).
import { toCents } from "@/lib/money";

// Meow returns amount as always-positive decimal dollars; `debitCreditMemo` tells direction:
//   CREDIT = money INTO the Meow account (inflow)
//   DEBIT  = money OUT of the Meow account (outflow)
// `transactionType` (DEPOSIT, FEE, TRANSFER, WITHDRAWAL, INTEREST, ...) is informational.
//
// Reconciliation hook: an outflow whose payee/description names the Brex CARD
// is booked as a card paydown (DR Brex Card / CR Meow Checking). Anything else
// that merely says "Brex" — a top-up of Brex Checking, above all — is booked
// as an ordinary outflow and left for the transfer matcher to pair with the
// Brex-side inflow (deep review C2: the old /\bbrex\b/ test booked a Meow →
// Brex Checking transfer as a card paydown, and the matcher then erased the
// Meow credit).

export type MeowSyncResult = {
  created: number;
  skipped: number;
  errors: string[];
  /** See SyncResult.fetchedThrough in lib/sync.ts. */
  fetchedThrough: Date | null;
  /** What Meow says 1020 holds now (lib/reconcile.ts). */
  reported?: ReportedBalance[];
  /**
   * 1020, when Meow gave no figure for it this time, or some of its rows are
   * left for the next sync: the caller takes the earlier one out, or the books would be
   * compared with an old balance.
   */
  unreported?: string[];
};

export type MeowCtx = {
  meowChecking: string;
  brexCard: string;
  categorizer: Categorizer;
};

export function meowCtxFrom(accounts: AccountRow[], categorizer: Categorizer): MeowCtx {
  const byCode = new Map(accounts.map((a) => [a.code, a.id]));
  for (const code of ["1020", "2000"]) {
    if (!byCode.get(code)) throw new Error(`Missing required account code: ${code}`);
  }
  return { meowChecking: byCode.get("1020")!, brexCard: byCode.get("2000")!, categorizer };
}

async function loadContext(db: WorkspaceDb): Promise<MeowCtx> {
  const { accounts, categorizer } = await loadAccountsAndCategorizer(db);
  return meowCtxFrom(accounts, categorizer);
}


/** The day the row posted, in the company's zone (S36). Exported for verify:sync. */
export function meowDateOf(t: MeowDepositTxn, timeZone: string): Date {
  return bankDay(t.postedTimestamp || t.transactionTimestamp, timeZone);
}

function descriptionOf(t: MeowDepositTxn): string {
  return [t.payee, t.description].filter(Boolean).join(" — ") || "Meow Checking";
}

export function isBrexPaydown(t: MeowDepositTxn): boolean {
  return paysBrexCard(`${t.payee ?? ""} ${t.description ?? ""}`);
}

export function meowLinesFor(t: MeowDepositTxn, ctx: MeowCtx): JournalLineInput[] | null {
  const cents = toCents(t.amount);
  if (cents === 0) return null;

  // Skip non-posted by default to avoid double-booking on later posting.
  if (t.status && t.status !== "POSTED") return null;

  const direction = t.debitCreditMemo;
  if (direction === "MEMO" || direction === "NONE") return null;

  const desc = descriptionOf(t);
  const txnType = (t.transactionType || "").toUpperCase();

  if (direction === "CREDIT") {
    return [
      { accountId: ctx.meowChecking, debitCents: cents },
      { accountId: ctx.categorizer.inflow(desc, undefined, cents), creditCents: cents },
    ];
  }

  // DEBIT — outflow
  if (isBrexPaydown(t)) {
    return [
      { accountId: ctx.brexCard, debitCents: cents },
      { accountId: ctx.meowChecking, creditCents: cents },
    ];
  }

  const exp = ctx.categorizer.outflow(desc, txnType === "FEE" ? "5900" : undefined, cents);
  return [
    { accountId: exp, debitCents: cents },
    { accountId: ctx.meowChecking, creditCents: cents },
  ];
}

/** Signed USD cents for the Transaction row: Meow's amount is unsigned, the memo says which way. */
export function meowAmountCents(t: MeowDepositTxn): number {
  return (t.debitCreditMemo === "DEBIT" ? -1 : 1) * toCents(t.amount);
}

// How far back a first sync reaches. Meow defaults to a narrow window without
// the hint; later syncs pass lastSyncAt less an overlap instead
// (lib/syncWorkspace.ts → meowSince, which reads this).
export const MEOW_HISTORY_DAYS = 365;

/**
 * How long the balances may take once the rows are in. A stalled one runs to
 * three 30-second timeouts (lib/http.ts), and nothing books until it's done:
 * most of the two minutes Amplify gives a whole sync (docs/amplify.md). An
 * object, so verify:ledger can shorten it.
 */
export const meowBalanceWait = { ms: 10_000 };

/**
 * The accounts whose rows book. Every Meow row books to 1020 as US dollars,
 * which is all Meow says it holds; an account that says otherwise is left out
 * and said, each sync, rather than booked at one for one. The cursor isn't
 * held for it: no later pull would read differently.
 */
export function meowDollarAccounts<A extends { accountId: string; nickname?: string | null; accountNumberDisplay?: string | null; currency?: { currencyCode?: string | null } | null }>(
  accounts: A[]
): { dollars: A[]; notes: string[] } {
  const notes: string[] = [];
  const dollars = accounts.filter((a) => {
    const currency = (a.currency?.currencyCode || "USD").trim().toUpperCase();
    // Only a three-letter code other than USD is another currency: a value in
    // some form nobody has seen from Meow books as it always has.
    if (currency === "USD" || !/^[A-Z]{3}$/.test(currency)) return true;
    notes.push(`Meow account ${a.nickname || a.accountNumberDisplay || a.accountId} is in ${currency}, not US dollars, so its transactions aren't booked. Record them by hand.`);
    return false;
  });
  return { dollars, notes };
}

export async function syncMeow(
  db: WorkspaceDb,
  apiKey: string,
  entityId?: string | null,
  opts: SyncOptions = {}
): Promise<MeowSyncResult> {
  const startedAt = new Date();
  const res: MeowSyncResult = { created: 0, skipped: 0, errors: [], fetchedThrough: startedAt };

  // The accounts first: with none to read, nothing below is needed.
  let accounts;
  try {
    accounts = await meow.listDepositAccounts(apiKey, entityId);
  } catch (e) {
    res.errors.push(`accounts: ${e instanceof Error ? e.message : String(e)}`);
    res.fetchedThrough = null;
    return res;
  }
  // A key for the wrong entity sees nothing and would read "0 new" forever:
  // say so on the connection's row (A3-34). Nothing was fetched, so the
  // cursor stays: moved on, it would skip the rows of an account that shows
  // up later (the entity corrected, a permission granted).
  if (accounts.length === 0) {
    res.errors.push("Meow shows no deposit accounts for this key — check it's for the right business (the entity ID, if you have several).");
    res.fetchedThrough = null;
    return res;
  }

  const [ctx, timeZone] = await Promise.all([loadContext(db), companyTimeZone(db)]);
  const startTime = (opts.since ?? new Date(startedAt.getTime() - MEOW_HISTORY_DAYS * DAY_MS)).toISOString();

  const { dollars, notes } = meowDollarAccounts(accounts);
  res.errors.push(...notes);

  // Every booked account books to 1020, so Meow's figure for 1020 is their
  // sum — when every one of them gave a balance (as Brex's, S9). A balance
  // that couldn't be read is logged, not a sync error: the rows still book,
  // and an account that never gives one (closed, say) would be an error on
  // every sync.
  const readBalances = Promise.all(
    dollars.map((a) =>
      meow.currentBalance(apiKey, a.accountId, entityId).catch((e) => {
        console.warn("[sync] meow balance:", e instanceof Error ? e.message : String(e));
        return null;
      })
    )
  );

  let listingFailed = false;
  const txnsByAccount = await Promise.all(
    dollars.map(async (a) => {
      try {
        const pulled = await meow.listTransactions(apiKey, a.accountId, { entityId, startTime });
        res.errors.push(...pulled.rejected.map((r) => `${a.accountId} ${r}`));
        if (pulled.truncated) {
          res.fetchedThrough = null;
          res.errors.push(`txns ${a.accountId}: ${PAST_PULL_CAP}`);
        }
        return { id: a.accountId, items: pulled.items };
      } catch (e) {
        listingFailed = true;
        res.fetchedThrough = null;
        res.errors.push(`txns ${a.accountId}: ${e instanceof Error ? e.message : String(e)}`);
        return { id: a.accountId, items: [] as MeowDepositTxn[] };
      }
    })
  );

  // Nor with an account's rows still to come: the balance beside books without
  // them offers the gap as an opening balance (lib/reconcile.ts), and the next
  // sync books those rows on top of it.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Array<number | null>>((resolve) => {
    timer = setTimeout(() => {
      console.warn("[sync] meow balance: too slow, left for the next sync");
      resolve(dollars.map(() => null));
    }, meowBalanceWait.ms);
  });
  const balances = await Promise.race([readBalances, late]);
  clearTimeout(timer);
  if (!listingFailed && balances.length > 0 && balances.every((b) => b !== null)) {
    res.reported = [
      {
        accountId: ctx.meowChecking,
        cents: balances.reduce((sum, b) => sum + toCents(b), 0),
        currency: "USD",
        asOf: startedAt.toISOString(),
      },
    ];
  } else {
    res.unreported = [ctx.meowChecking];
  }

  // Each row with the deposit account it came from: several of them book to
  // 1020, and a move between two pairs as a transfer by this (S12).
  const all = txnsByAccount.flatMap((x) => x.items.map((t) => ({ t, accountId: x.id })));
  const existing = await existingExternalIds(db, all.map(({ t }) => `meow_${t.transactionId}`));

  const bookings: FeedBooking[] = [];
  for (const { t, accountId } of all) {
    const externalId = `meow_${t.transactionId}`;
    if (existing.has(externalId)) {
      res.skipped++;
      continue;
    }
    // Once per pull, even when two account lists both carry it (A3-25).
    existing.add(externalId);
    try {
      const lines = meowLinesFor(t, ctx);
      if (!lines) {
        res.skipped++;
        continue;
      }
      bookings.push({
        externalId,
        source: "MEOW_CHECKING",
        providerAccountId: accountId,
        date: meowDateOf(t, timeZone),
        description: descriptionOf(t),
        amountCents: meowAmountCents(t),
        // The Meow account is USD and `amount` is already the USD figure; a
        // foreign card purchase's original currency stays in rawPayload
        // (foreignCurrency / foreignAmount) rather than on the row, where it
        // would stop the transfer matcher pairing it (deep review M21).
        currency: "USD",
        rawPayload: t,
        lines,
      });
    } catch (e) {
      res.errors.push(`${t.transactionId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (await credentialChanged(opts, res, "Meow key")) return res;
  const wrote = await bookFeedTransactions(db, bookings);
  // A row that failed for a reason that may pass holds the cursor, so the
  // next sync pulls it again (sweep S11).
  // And so has no figure to compare with until then, as above.
  if (wrote.retry) {
    res.fetchedThrough = null;
    delete res.reported;
    res.unreported = [ctx.meowChecking];
  }
  res.created += wrote.created;
  res.errors.push(...wrote.errors.map((e) => `${e.externalId}: ${e.error}`));
  return res;
}
