// Minimal Ramp API client. OAuth client credentials: an admin creates a
// developer app (Ramp → Company → Developer), and the client ID and secret
// mint a bearer token per sync — tokens live 10 days and there is no refresh
// token, so nothing but the pair is stored.
// Docs: https://docs.ramp.com/llms.txt — the HTML docs are a JavaScript shell;
// the .txt exports and openapi/developer-api.json are what can be read.
//
// Measured against the Ramp sandbox (2026-10-14, and for an earlier Ramp
// client of ours on 2026-09-10). What shapes this file:
//   - The token endpoint answers 200 for a scope the app doesn't hold, and the
//     token then fails every call with 403 DEVELOPER_7100. So the connect
//     check calls each endpoint the sync uses rather than trusting the mint.
//   - A dead token is HTTP 404 DEVELOPER_7002, not 401 — and 7002 also means
//     "that id does not exist". Only the message separates them.
//   - Amounts are integers in minor units (`entity_amount.value`, signed;
//     transfers and cashbacks carry `minor_unit_conversion_rate`). Amount
//     FILTERS are dollars; we use none.
//   - `page_size` must be 2–100, enforced with a 422. An unknown query
//     parameter is silently ignored, so a misspelt filter returns everything.
//   - The default transaction list leaves out declines; `state=CLEARED` asks
//     for settled charges only, which are what the card balance is made of.
//   - Rate limit is 200 requests per 10 s per source IP, with no Retry-After.
// Rows are checked with zod at this boundary (M25), as for the other banks.

import { z } from "zod";
import { fetchJson, HttpError, type Pulled } from "@/lib/http";
import { BRAND } from "@/lib/brand";

// RAMP_API_BASE points a local run at the sandbox (https://demo-api.ramp.com).
// Production never sets it: sandbox credentials are refused by api.ramp.com
// (401), which is the right answer for a real company's books.
function base(): string {
  return process.env.RAMP_API_BASE || "https://api.ramp.com";
}

/** What the sync reads, and so what the developer app must be granted. */
export const RAMP_SCOPES = [
  "transactions:read",
  "transfers:read",
  "cashbacks:read",
  "bank_accounts:read",
  "entities:read",
] as const;

const SignedAmount = z.object({ currency: z.string().min(1), value: z.number().int() });
const CurrencyAmount = z.object({
  amount: z.number().int(),
  currency_code: z.string().min(1),
  minor_unit_conversion_rate: z.number().int().positive().nullable().optional(),
});

const Txn = z
  .object({
    id: z.string().min(1),
    state: z.string().optional(),
    entity_amount: SignedAmount.nullable(),
    accounting_date: z.string().nullable().optional(),
    settlement_date: z.string().nullable().optional(),
    user_transaction_time: z.string().nullable().optional(),
    merchant_name: z.string().nullable().optional(),
    merchant_descriptor: z.string().nullable().optional(),
    memo: z.string().nullable().optional(),
    sk_category_id: z.number().int().nullable().optional(),
    sk_category_name: z.string().nullable().optional(),
    entity_id: z.string().nullable().optional(),
  })
  .passthrough();
const Transfer = z
  .object({
    id: z.string().min(1),
    amount: CurrencyAmount,
    status: z.string().min(1),
    created_at: z.string().min(1),
    bank_account_id: z.string().nullable().optional(),
    entity_id: z.string().nullable().optional(),
    payment_id: z.string().nullable().optional(),
  })
  .passthrough();
const Cashback = z
  .object({
    id: z.string().min(1),
    amount: CurrencyAmount,
    created_at: z.string().min(1),
    entity_id: z.string().nullable().optional(),
  })
  .passthrough();
const BankAccount = z
  .object({
    id: z.string().min(1),
    account_name: z.string().nullable().optional(),
    financial_institution_name: z.string().nullable().optional(),
    account_number_last_four: z.string().nullable().optional(),
  })
  .passthrough();
const Entity = z
  .object({
    id: z.string().min(1),
    entity_name: z.string().catch(""),
    currency: z.string().nullable().optional(),
    is_primary: z.boolean().nullable().optional(),
  })
  .passthrough();

export type RampTxn = z.infer<typeof Txn>;
export type RampTransfer = z.infer<typeof Transfer>;
export type RampCashback = z.infer<typeof Cashback>;
export type RampBankAccount = z.infer<typeof BankAccount>;
export type RampEntity = z.infer<typeof Entity>;


type Envelope = { error_v2?: { error_code?: string; message?: string } };

function rampMessage(e: HttpError): string | null {
  try {
    const v2 = (JSON.parse(e.body) as Envelope).error_v2;
    return v2?.message ? `${v2.message}${v2.error_code ? ` (${v2.error_code})` : ""}` : null;
  } catch {
    return null;
  }
}

// What a person can do about each failure, in place of an HTTP status. The
// HttpError stays its cause: a 429 or a 5xx is still one to retry.
function explain(e: HttpError): Error {
  const said = rampMessage(e);
  if (e.status === 403 && said?.includes("DEVELOPER_7100")) {
    return new Error(
      `Ramp: the developer app is missing a scope — ${said}. Add it under Ramp → Company → Developer → your app → Scopes, then reconnect.`,
      { cause: e }
    );
  }
  if (e.status === 404 && said?.startsWith("Access token with given access_token not found")) {
    return new Error("Ramp refused the access token it had just issued — the developer app may have been disabled or deleted.", {
      cause: e,
    });
  }
  return new Error(`Ramp ${said ? `${e.status} on ${e.path}: ${said}` : e.message}`, { cause: e });
}

/**
 * A fresh bearer token. Ramp echoes `scope` when it grants anything and
 * leaves it out when it grants nothing (the opposite of what RFC 6749 leads
 * you to expect), so a missing scope list is a missing grant.
 */
export async function mintToken(clientId: string, clientSecret: string): Promise<string> {
  const body = new URLSearchParams({ grant_type: "client_credentials", scope: RAMP_SCOPES.join(" ") });
  let r: { access_token?: string; scope?: string };
  try {
    r = await fetchJson(`${base()}/developer/v1/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      label: "/developer/v1/token",
    });
  } catch (e) {
    if (e instanceof HttpError && (e.status === 400 || e.status === 401)) {
      throw new Error(
        "Ramp didn't accept that client ID and secret. Copy both again from Ramp → Company → Developer → your app (Client Credentials grant)."
      );
    }
    throw e instanceof HttpError ? explain(e) : e;
  }
  if (!r.access_token) throw new Error("Ramp issued no access token.");
  if (!r.scope) {
    throw new Error(`Ramp granted the app none of the scopes ${BRAND.name} reads. Give it: ${RAMP_SCOPES.join(", ")}.`);
  }
  return r.access_token;
}

async function get<T>(token: string, path: string): Promise<T> {
  try {
    return await fetchJson<T>(`${base()}/developer/v1${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      label: path.split("?")[0],
    });
  } catch (e) {
    throw e instanceof HttpError ? explain(e) : e;
  }
}

// The same runaway guard as lib/brex.ts's PULL_CAP; not a page budget. Pages
// are capped too, and a cursor seen twice ends the walk: a server answering
// empty pages with a `next` would otherwise never reach the row cap.
const PULL_CAP = 50_000;
const PAGE_CAP = PULL_CAP / 50;

type Page = { data?: unknown[]; page?: { next?: string | null } | null };

/**
 * Every page of `path`. Ramp's `page.next` is a whole URL — on the sandbox it
 * names the sandbox host, against its own docs — so only its `start` cursor
 * is kept and the request goes to our own base().
 */
async function paged<T>(token: string, path: string, row: z.ZodTypeAny): Promise<Pulled<T>> {
  const items: T[] = [];
  const rejected: string[] = [];
  let start: string | null = null;
  let truncated = false;
  const seen = new Set<string>();
  for (let pages = 1; ; pages++) {
    const sep = path.includes("?") ? "&" : "?";
    const page = await get<Page>(token, `${path}${sep}page_size=100${start ? `&start=${encodeURIComponent(start)}` : ""}`);
    for (const raw of page.data ?? []) {
      const parsed = row.safeParse(raw);
      if (parsed.success) items.push(parsed.data as T);
      else rejected.push(`${describe(raw)}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    start = nextStart(page.page?.next);
    if (!start) break;
    if (items.length >= PULL_CAP || pages >= PAGE_CAP || seen.has(start)) {
      truncated = true;
      break;
    }
    seen.add(start);
  }
  return { items, rejected, truncated };
}

export function nextStart(next: string | null | undefined): string | null {
  if (!next) return null;
  try {
    return new URL(next, base()).searchParams.get("start");
  } catch {
    return null;
  }
}

function describe(raw: unknown): string {
  const id = raw && typeof raw === "object" && "id" in raw ? String((raw as { id: unknown }).id) : "?";
  return `row ${id}`;
}

function query(params: Record<string, string | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  const s = q.toString();
  return s ? `?${s}` : "";
}

export const ramp = {
  /**
   * The connect check: mints, then touches every endpoint the sync reads, so
   * a missing scope is found now — with the form open — rather than by the
   * first sync. Returns the business's entities for the caller to choose from.
   */
  async check(clientId: string, clientSecret: string): Promise<{ ok: true; entities: RampEntity[] } | { ok: false; error: string }> {
    try {
      const token = await mintToken(clientId, clientSecret);
      const [entities] = await Promise.all([
        paged<RampEntity>(token, "/entities", Entity).then((p) => p.items),
        get(token, "/transactions?page_size=2"),
        get(token, "/transfers?page_size=2"),
        get(token, "/cashbacks?page_size=2"),
        get(token, "/bank-accounts?page_size=2"),
      ]);
      return { ok: true, entities };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },

  // Settled charges and refunds. `from` bounds user_transaction_time, the
  // swipe — the only date this endpoint filters on.
  listTransactions(token: string, opts: { entityId?: string | null; from?: Date } = {}) {
    return paged<RampTxn>(
      token,
      `/transactions${query({ state: "CLEARED", entity_id: opts.entityId, from_date: opts.from?.toISOString() })}`,
      Txn
    );
  },

  // Payments onto the card from the company's bank, every status — a recent
  // window of them on an incremental pull, which is also how far back a
  // payment that later fails is noticed.
  listTransfers(token: string, opts: { entityId?: string | null; from?: Date } = {}) {
    return paged<RampTransfer>(
      token,
      `/transfers${query({ entity_id: opts.entityId, from_date: opts.from?.toISOString() })}`,
      Transfer
    );
  },

  listCashbacks(token: string, opts: { entityId?: string | null; from?: Date } = {}) {
    return paged<RampCashback>(
      token,
      `/cashbacks${query({ entity_id: opts.entityId, from_date: opts.from?.toISOString() })}`,
      Cashback
    );
  },

  listBankAccounts(token: string) {
    return paged<RampBankAccount>(token, "/bank-accounts", BankAccount);
  },
};
