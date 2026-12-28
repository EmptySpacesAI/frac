// Minimal Brex API client. Bearer auth via a user token from the Brex dashboard.
// Docs: https://developer.brex.com/
//
// Responses are checked at this boundary with zod (M25): a row whose amount
// arrives as a string, or without an id, is reported by the sync rather than
// stored with `amountCents: "12.00"`. Unknown extra fields pass through. The
// fields a booking can do without may come as null as well as be left out: a
// rejected row doesn't hold the sync's cursor, so one turned away over a null
// description of a merchant would never be pulled again. A few are declared
// though nothing reads them (card_id, payment_status, available_balance):
// they say what the API sends, and are kept in the stored payload.

import { z } from "zod";
import { describeRow, fetchJson, HttpError, walkPages, type Pulled } from "@/lib/http";

const BASE = "https://platform.brexapis.com";

const Amount = z.object({ amount: z.number().int(), currency: z.string().min(1) });
const CardTxn = z
  .object({
    id: z.string().min(1),
    description: z.string().catch(""),
    amount: Amount,
    initiated_at_date: z.string().nullish(),
    posted_at_date: z.string().nullish(),
    type: z.string().nullish(),
    card_id: z.string().nullish(),
    merchant: z.object({ raw_descriptor: z.string().nullish() }).nullish(),
  })
  .passthrough();
const CashTxn = z
  .object({
    id: z.string().min(1),
    description: z.string().catch(""),
    amount: Amount,
    initiated_at_date: z.string().nullish(),
    posted_at_date: z.string().nullish(),
    type: z.string().nullish(),
    cash_account_id: z.string().nullish(),
  })
  .passthrough();
const Expense = z
  .object({
    id: z.string().min(1),
    memo: z.string().nullish(),
    merchant: z.object({ raw_descriptor: z.string().nullish() }).nullish(),
    payment_status: z.string().nullish(),
    expense_type: z.string().nullish(),
    purchased_at: z.string().nullish(),
    updated_at: z.string().nullish(),
    billing_amount: Amount.nullable().optional(),
    purchased_amount: Amount.nullable().optional(),
    original_amount: Amount.nullable().optional(),
  })
  .passthrough();
// The id goes into a URL and the balance into a sum: a string there would
// make the reported figure "12" + "34". A balance that doesn't read is left
// out (the account still syncs; Books against the bank shows no figure for it).
const CashAccount = z
  .object({
    id: z.string().min(1),
    name: z.string().optional().catch(undefined),
    status: z.string().optional().catch(undefined),
    current_balance: Amount.optional().catch(undefined),
    available_balance: Amount.optional().catch(undefined),
  })
  .passthrough();

export type BrexAmount = { amount: number; currency: string };

export type BrexCardTxn = {
  id: string;
  description: string;
  amount: BrexAmount;
  initiated_at_date?: string | null;
  posted_at_date?: string | null;
  type?: string | null; // PURCHASE | REFUND | PAYMENT | FEE | ...
  card_id?: string | null;
  merchant?: { raw_descriptor?: string | null } | null;
};

export type BrexCashTxn = {
  id: string;
  description: string;
  amount: BrexAmount;
  initiated_at_date?: string | null;
  posted_at_date?: string | null;
  type?: string | null; // BREX_CARD_PAYMENT | INTEREST | TRANSFER | DEPOSIT | WITHDRAWAL | ...
  cash_account_id?: string | null;
};

// A row from the Expenses API (GET /v1/expenses). We use it only to surface
// card charges that are still pending: the /v2/transactions feeds return
// settled transactions exclusively, so a pending charge is invisible there
// until it posts.
export type BrexExpense = {
  id: string;
  memo?: string | null;
  merchant?: { raw_descriptor?: string | null } | null;
  // Money status: NOT_STARTED | PROCESSING | CLEARED | DECLINED | CANCELED |
  // REFUNDING | REFUNDED | ... — PROCESSING is the pending (authorized) state.
  payment_status?: string | null;
  expense_type?: string | null; // CARD | BILLPAY | REIMBURSEMENT | CLAWBACK | UNSET
  purchased_at?: string | null;
  updated_at?: string | null;
  // billing_amount is the amount charged to the card in its billing currency —
  // the figure that belongs on the Brex Card liability.
  billing_amount?: BrexAmount | null;
  purchased_amount?: BrexAmount | null;
  original_amount?: BrexAmount | null;
};

type BrexCashAccount = {
  id: string;
  name?: string;
  status?: string;
  current_balance?: BrexAmount;
  available_balance?: BrexAmount;
};

type BrexPage<T> = { items: T[]; next_cursor?: string | null };


async function get<T>(token: string, path: string): Promise<T> {
  try {
    return await fetchJson<T>(`${BASE}${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      label: path,
    });
  } catch (e) {
    if (e instanceof HttpError) throw new Error(`Brex ${e.message}`, { cause: e });
    throw e;
  }
}

const ACCOUNT_PAGES = 20;

// Brex pages by cursor; the caps and the repeated-cursor guard are the shared
// walk's (lib/http.ts → walkPages, PULL_CAP).
function paged<T>(token: string, base: string, row: z.ZodTypeAny): Promise<Pulled<T>> {
  const sep = base.includes("?") ? "&" : "?";
  return walkPages<T>(async (cursor) => {
    const page = await get<BrexPage<unknown>>(token, `${base}${cursor ? `${sep}cursor=${encodeURIComponent(cursor)}` : ""}`);
    return { rows: page.items ?? [], next: page.next_cursor || null };
  }, row);
}

/**
 * The value Brex takes for `posted_at_start`: a date-time with NO zone, from
 * the start of `d`'s UTC day. Probed live on 2026-09-30 against
 * /v2/transactions/card/primary — `2026-09-16T00:00:00` and
 * `2026-09-16T00:00:00.000` answer 200; a bare date (`2026-09-16`) and
 * anything with a `Z` answer 400 "Bad request". The first incremental pull
 * after the deep review sent a bare date and every Brex feed 400'd (safely:
 * nothing booked, lastSyncAt not advanced).
 */
export function brexPostedAtStart(d: Date): string {
  return `${d.toISOString().slice(0, 10)}T00:00:00`;
}

/** `&posted_at_start=…` for an incremental pull, or nothing for a full one. */
function since(d?: Date): string {
  return d ? `&posted_at_start=${encodeURIComponent(brexPostedAtStart(d))}` : "";
}

export const brex = {
  async ping(token: string): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await get<unknown>(token, "/v2/accounts/cash");
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    // The card feed is what most of a sync reads: a token that can see the
    // cash accounts but not card transactions connects, then fails every sync
    // (S42). Only a refusal stops the connect — a company without a card
    // program may get something else here, and its cash still syncs.
    try {
      await get<unknown>(token, "/v2/transactions/card/primary?limit=1");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/\b(401|403)\b/.test(msg)) {
        return {
          ok: false,
          error: "This token can read the accounts but not card transactions. Create one with the card transactions (read) scope as well.",
        };
      }
    }
    return { ok: true };
  },

  // Every page: only the first was read, so a cash account past it was never
  // synced. Twenty pages is a guard against a cursor that never ends (A3-24).
  async listCashAccounts(token: string): Promise<BrexCashAccount[]> {
    const out: BrexCashAccount[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < ACCOUNT_PAGES; page++) {
      const r = await get<BrexPage<unknown>>(token, `/v2/accounts/cash${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      for (const raw of r.items ?? []) {
        // Without its id the account's rows can't be asked for: the cash
        // feed fails, said, and the cursor stays where it was.
        const parsed = CashAccount.safeParse(raw);
        if (!parsed.success) throw new Error(`Brex listed a cash account it didn't describe properly (${describeRow(raw)}: ${parsed.error.issues[0]?.message ?? "invalid"}).`);
        out.push(parsed.data as BrexCashAccount);
      }
      cursor = r.next_cursor;
      if (!cursor) return out;
    }
    throw new Error(`Brex kept returning more cash-account pages; stopped after ${ACCOUNT_PAGES}.`);
  },

  // `from`: only rows posted on or after this day — the incremental pull
  // (lib/syncWorkspace.ts passes lastSyncAt less an overlap). Without it, the
  // whole history, which is how a first sync goes.
  listCardTransactions(token: string, from?: Date) {
    return paged<BrexCardTxn>(token, `/v2/transactions/card/primary?limit=100${since(from)}`, CardTxn);
  },

  // Card charges still pending (authorized but not yet settled). The card
  // transactions feed only returns settled charges, so the Expenses API is the
  // only way to see a charge the moment the card is hit. Filtered to PROCESSING.
  listPendingCardExpenses(token: string) {
    return paged<BrexExpense>(
      token,
      "/v1/expenses?expense_type[]=CARD&payment_status[]=PROCESSING&expand[]=merchant&limit=100",
      Expense
    );
  },

  listCashTransactions(token: string, cashAccountId: string, from?: Date) {
    return paged<BrexCashTxn>(token, `/v2/transactions/cash/${encodeURIComponent(cashAccountId)}?limit=100${since(from)}`, CashTxn);
  },
};
