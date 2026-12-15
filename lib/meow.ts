// Minimal Meow Bank API client.
// Docs: https://developer.meow.com/api-reference/overview
// Auth: x-api-key header (created in Meow Dashboard → Developer settings).
// Rows are checked with zod at this boundary (M25).

import { z } from "zod";
import { fetchJson, HttpError, type Pulled } from "@/lib/http";

const BASE = "https://api.meow.com/v1";

const DepositTxn = z
  .object({
    transactionId: z.string().min(1),
    referenceTransactionId: z.string().nullable().optional(),
    postedTimestamp: z.string().nullable().optional(),
    transactionTimestamp: z.string().min(1),
    description: z.string().catch(""),
    debitCreditMemo: z.enum(["CREDIT", "DEBIT", "MEMO", "NONE"]),
    category: z.string().nullable().optional(),
    subCategory: z.string().nullable().optional(),
    // Any word: only POSTED is booked, and a status Meow adds later must not
    // reject the row at the boundary (A3-32).
    status: z.string().optional(),
    amount: z.number(),
    foreignAmount: z.number().nullable().optional(),
    foreignCurrency: z.string().nullable().optional(),
    transactionType: z.string().nullable().optional(),
    payee: z.string().nullable().optional(),
  })
  .passthrough();

// The id goes into every transaction request's URL.
const DepositAccount = z
  .object({
    accountId: z.string().min(1),
    accountType: z.string().optional().catch(undefined),
    accountNumberDisplay: z.string().nullable().optional().catch(undefined),
    productName: z.string().optional().catch(undefined),
    nickname: z.string().nullable().optional().catch(undefined),
    status: z.string().optional().catch(undefined),
    currency: z.object({ currencyCode: z.string().optional() }).optional().catch(undefined),
  })
  .passthrough();

export type MeowDepositAccount = {
  accountId: string;
  accountType?: string;
  accountNumberDisplay?: string | null;
  productName?: string;
  nickname?: string | null;
  status?: string;
  currency?: { currencyCode?: string };
};

type AccountsResponse = {
  page?: { nextOffset?: string | null } | null;
  accounts: Array<{
    depositAccount?: unknown;
    investmentAccount?: unknown;
    digitalWallet?: unknown;
  }>;
};

export type MeowDepositTxn = {
  transactionId: string;
  referenceTransactionId?: string | null;
  postedTimestamp?: string | null;
  transactionTimestamp: string;
  description: string;
  // CREDIT = money INTO the account, DEBIT = money OUT.
  debitCreditMemo: "CREDIT" | "DEBIT" | "MEMO" | "NONE";
  category?: string | null;
  subCategory?: string | null;
  /** AUTHORIZATION | MEMO | PENDING | POSTED as documented; only POSTED is booked. */
  status?: string;
  amount: number; // decimal dollars, always positive
  foreignAmount?: number | null;
  foreignCurrency?: string | null;
  transactionType?: string | null; // DEPOSIT, FEE, TRANSFER, WITHDRAWAL, etc.
  payee?: string | null;
};

function headers(apiKey: string, entityId?: string | null): HeadersInit {
  const h: Record<string, string> = {
    "x-api-key": apiKey,
    Accept: "application/json",
  };
  if (entityId) h["x-entity-id"] = entityId;
  return h;
}

async function get<T>(apiKey: string, path: string, entityId?: string | null): Promise<T> {
  try {
    return await fetchJson<T>(`${BASE}${path}`, { headers: headers(apiKey, entityId), label: path });
  } catch (e) {
    if (e instanceof HttpError) throw new Error(`Meow ${e.message}`, { cause: e });
    throw e;
  }
}


// Rows one listing may return before it is stopped: a runaway guard, as
// lib/brex.ts's, not a page budget — and pages, for a server answering empty
// pages with a new offset each time, which would never reach the row cap.
const PULL_CAP = 50_000;
const PAGE_CAP = PULL_CAP / 50;

export const meow = {
  async ping(
    apiKey: string,
    entityId?: string | null
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await get<unknown>(apiKey, "/accounts", entityId);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },

  async listDepositAccounts(
    apiKey: string,
    entityId?: string | null
  ): Promise<MeowDepositAccount[]> {
    const out: MeowDepositAccount[] = [];
    let offset: string | null | undefined;
    // A guard against an offset that never runs out, which would otherwise
    // loop inside a server action for good (A3-24).
    for (let n = 0; n < 20; n++) {
      const url = `/accounts${offset ? `?offset=${encodeURIComponent(offset)}` : ""}`;
      const page = await get<AccountsResponse>(apiKey, url, entityId);
      for (const a of page.accounts ?? []) {
        if (!a.depositAccount) continue;
        // Without its id the account's rows can't be asked for: the sync
        // fails, said, and the cursor stays where it was.
        const parsed = DepositAccount.safeParse(a.depositAccount);
        if (!parsed.success) {
          throw new Error(`Meow listed a deposit account it didn't describe properly (${parsed.error.issues[0]?.message ?? "invalid"}).`);
        }
        out.push(parsed.data as MeowDepositAccount);
      }
      offset = page.page?.nextOffset ?? null;
      if (!offset) return out;
    }
    throw new Error("Meow kept returning more account pages; stopped after 20.");
  },

  async listTransactions(
    apiKey: string,
    accountId: string,
    opts: {
      entityId?: string | null;
      startTime?: string; // ISO 8601
    } = {}
  ): Promise<Pulled<MeowDepositTxn>> {
    const { entityId, startTime } = opts;
    const items: MeowDepositTxn[] = [];
    const rejected: string[] = [];
    let offset: string | null | undefined;
    let truncated = false;
    // An offset seen before would walk the same pages again until the cap.
    const seen = new Set<string>();
    for (let pages = 1; ; pages++) {
      const params = new URLSearchParams({ limit: "100" });
      if (startTime) params.set("startTime", startTime);
      if (offset) params.set("offset", offset);
      const url = `/accounts/${encodeURIComponent(accountId)}/transactions?${params}`;
      const page = await get<{ page?: { nextOffset?: string | null } | null; transactions: Array<{ depositTransaction?: unknown }> }>(apiKey, url, entityId);
      for (const t of page.transactions ?? []) {
        if (!t.depositTransaction) continue;
        const parsed = DepositTxn.safeParse(t.depositTransaction);
        if (parsed.success) items.push(parsed.data as MeowDepositTxn);
        else {
          const id = (t.depositTransaction as { transactionId?: unknown }).transactionId ?? "?";
          rejected.push(`row ${String(id)}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
        }
      }
      offset = page.page?.nextOffset ?? null;
      if (!offset) break;
      if (items.length >= PULL_CAP || pages >= PAGE_CAP || seen.has(offset)) {
        truncated = true;
        break;
      }
      seen.add(offset);
    }
    return { items, rejected, truncated };
  },
};
