// Minimal Mercury API client. One Read Only API token per Mercury
// organization, created by an admin at Settings → Tokens; sent as a bearer.
// Docs: https://docs.mercury.com/reference — each reference page's .md
// variant embeds that operation's OpenAPI definition, which is what can be
// read (the full spec download is disabled). docs/mercury/ has the contract
// (spec.yaml) and the archaeology (DECISIONS.md).
//
// Grounded in the docs (2026-10-18) and tied out against Mercury's sandbox
// before it shipped (verify:mercury's sandbox half). What shapes this file:
//   - GET /account/{id}/transactions defaults `start` to 30 days ago and pages
//     by offset; GET /transactions (every account) defaults to the first
//     transaction, filters on createdAt and pages by cursor. We use the
//     latter and always send `start` anyway.
//   - `amount` is signed dollars (positive in, negative out); the sign is
//     documented only on the Events page.
//   - The org-wide list's accountId filter is re-applied by the sync: a
//     filter the API ignored must not let another account's rows in. Every
//     status is asked for by name: the docs give the filter no default.
//   - A Read and Write token needs a whitelisted IP; Frac's tasks have none,
//     so only a Read Only token works from here. We never send anything but
//     GET with it.
// Rows are checked with zod at this boundary (M25), as for the other banks.

import { z } from "zod";
import { fetchJson, HttpError, type Pulled } from "@/lib/http";

// MERCURY_API_BASE points a local run at the sandbox
// (https://api-sandbox.mercury.com/api/v1). Production never sets it: a
// sandbox token does not work against api.mercury.com, which is the right
// answer for a real company's books.
function base(): string {
  return (process.env.MERCURY_API_BASE || "https://api.mercury.com/api/v1").replace(/\/+$/, "");
}

const PREFIX = "secret-token:";

/** The token as Mercury wants it: with its `secret-token:` prefix, added once when pasted without. */
export function normalizeMercuryToken(raw: string): string {
  const t = raw.trim().replace(/^bearer\s+/i, "");
  return t.startsWith(PREFIX) ? t : `${PREFIX}${t}`;
}

const Account = z
  .object({
    id: z.string().min(1),
    name: z.string().catch(""),
    kind: z.string().catch(""),
    type: z.string().catch(""),
    status: z.string().catch(""),
    currentBalance: z.number().nullable().optional(),
    createdAt: z.string().min(1),
    legalBusinessName: z.string().nullable().optional(),
  })
  .passthrough();

// The row's dates are what it's booked on (lib/syncMercury.ts → mercuryDateOf).
// One that doesn't read is the row's problem, reported with it: read later,
// outside the per-row handling, it failed the whole pull on every sync.
const readable = (d: string) => !Number.isNaN(Date.parse(d));

const Txn = z
  .object({
    id: z.string().min(1),
    accountId: z.string().min(1),
    amount: z.number(),
    // Any word: only "sent" is booked, and a status or kind Mercury adds
    // later must not reject the row at the boundary.
    status: z.string().min(1),
    kind: z.string().min(1),
    createdAt: z.string().min(1).refine(readable, "unreadable createdAt"),
    postedAt: z
      .string()
      .nullable()
      .optional()
      .refine((d) => !d || readable(d), "unreadable postedAt"),
    counterpartyId: z.string().nullable().optional(),
    counterpartyName: z.string().nullable().optional(),
    counterpartyNickname: z.string().nullable().optional(),
    bankDescription: z.string().nullable().optional(),
    mercuryCategory: z.string().nullable().optional(),
    // Set on card payments and refunds (debit or IO), whatever the kind: the
    // sandbox's card refunds come as kind "other" with it (2026-10-18).
    cardId: z.string().nullable().optional(),
    merchant: z.object({ category: z.string().nullable().optional() }).passthrough().nullable().optional(),
    // Required in the docs; a row without it, or with one malformed, reads as
    // linked to nothing rather than being refused.
    relatedTransactions: z
      .array(z.object({ id: z.string(), accountId: z.string().optional(), relationKind: z.string() }).passthrough())
      .catch([])
      .optional(),
  })
  .passthrough();

export type MercuryAccount = z.infer<typeof Account>;
export type MercuryTxn = z.infer<typeof Txn>;


type Envelope = { errors?: { message?: string } | string };

function mercuryMessage(e: HttpError): string | null {
  try {
    const errors = (JSON.parse(e.body) as Envelope).errors;
    return typeof errors === "string" ? errors : errors?.message ?? null;
  } catch {
    return null;
  }
}

// What a person can do about each failure, in place of an HTTP status. The
// HttpError stays its cause: a 429 or a 5xx is still one to retry.
function explain(e: HttpError): Error {
  if (e.status === 401 || e.status === 403) {
    return new Error(
      `Mercury refused the token (${e.status} on ${e.path}). Create a Read Only token at Mercury → Settings → Tokens and paste it whole.`,
      { cause: e }
    );
  }
  const said = mercuryMessage(e);
  return new Error(`Mercury ${said ? `${e.status} on ${e.path}: ${said}` : e.message}`, { cause: e });
}

async function get<T>(token: string, path: string): Promise<T> {
  try {
    return await fetchJson<T>(`${base()}${path}`, {
      headers: { Authorization: `Bearer ${normalizeMercuryToken(token)}`, Accept: "application/json" },
      label: path.split("?")[0],
    });
  } catch (e) {
    throw e instanceof HttpError ? explain(e) : e;
  }
}

// The same runaway guard as lib/brex.ts's PULL_CAP; not a page budget. A
// cursor seen twice ends the walk too: a server answering pages with the
// same `nextPage` would otherwise never reach the row cap.
const PULL_CAP = 50_000;
const PAGE_SIZE = 1000;
const PAGE_CAP = PULL_CAP / PAGE_SIZE + 5;

export type CursorPage = { rows: unknown[]; nextPage?: string | null };

/**
 * Every page, by cursor: each page's `page.nextPage` goes back as
 * `start_after`. Exported so verify:mercury can drive it with a fake fetch.
 */
export async function walkPages<T>(
  fetchPage: (startAfter: string | null) => Promise<CursorPage>,
  row: z.ZodTypeAny,
  cap = PULL_CAP
): Promise<Pulled<T>> {
  const items: T[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  let startAfter: string | null = null;
  for (let pages = 1; ; pages++) {
    const page = await fetchPage(startAfter);
    for (const raw of page.rows) {
      const parsed = row.safeParse(raw);
      if (parsed.success) items.push(parsed.data as T);
      else rejected.push(`${describe(raw)}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    const next = typeof page.nextPage === "string" && page.nextPage ? page.nextPage : null;
    if (!next) return { items, rejected, truncated: false };
    if (seen.has(next) || items.length >= cap || pages >= PAGE_CAP) return { items, rejected, truncated: true };
    seen.add(next);
    startAfter = next;
  }
}

/** "row <id>", and the account it's on when it says: lib/syncMercury.ts reads that back. */
function describe(raw: unknown): string {
  const r = raw && typeof raw === "object" ? (raw as { id?: unknown; accountId?: unknown }) : {};
  const id = r.id !== undefined ? String(r.id) : "?";
  return typeof r.accountId === "string" ? `row ${id} on account ${r.accountId}` : `row ${id}`;
}

type Paginated = { page?: { nextPage?: string | null } | null };

// TransactionStatus, every value: asked for by name (lib/syncMercury.ts books only sent).
const STATUSES = ["pending", "sent", "cancelled", "failed", "reversed", "blocked"];

export const mercury = {
  /**
   * The connect check: reads every endpoint the sync reads, so a token that
   * can't is found now, with the form open, rather than by the first sync.
   */
  async check(token: string): Promise<{ ok: true; accounts: MercuryAccount[] } | { ok: false; error: string }> {
    try {
      const [accounts] = await Promise.all([
        mercury.listAccounts(token),
        get(token, `/transactions?limit=1`),
      ]);
      if (accounts.truncated) return { ok: false, error: "Mercury kept returning more account pages; stopped." };
      return { ok: true, accounts: accounts.items };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },

  /**
   * The organization's IO credit accounts' ids (GET /credit, business only),
   * to know a payment to the card from one to anyone else. A 403 or 404 is
   * `refused`: a personal organization has no IO card, but so says a token
   * that may not read /credit, and once the card is live the sync can't take
   * that for "no card" (R-H4). Anything else throws, and the sync holds back
   * the rows it would have needed it for.
   */
  async listCreditAccountIds(token: string): Promise<{ ids: string[]; refused: boolean }> {
    try {
      const r = await fetchJson<{ accounts?: Array<{ id?: unknown }> }>(`${base()}/credit`, {
        headers: { Authorization: `Bearer ${normalizeMercuryToken(token)}`, Accept: "application/json" },
        label: "/credit",
      });
      return { ids: (r.accounts ?? []).map((a) => a.id).filter((id): id is string => typeof id === "string"), refused: false };
    } catch (e) {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404)) return { ids: [], refused: true };
      throw e instanceof HttpError ? explain(e) : e;
    }
  },

  listAccounts(token: string): Promise<Pulled<MercuryAccount>> {
    return walkPages<MercuryAccount>(
      async (startAfter) => {
        const q = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (startAfter) q.set("start_after", startAfter);
        const page = await get<Paginated & { accounts?: unknown[] }>(token, `/accounts?${q}`);
        return { rows: page.accounts ?? [], nextPage: page.page?.nextPage };
      },
      Account,
      // An organization has a handful; twenty pages of a thousand is a server
      // that never runs out, as Meow's guard (A3-24).
      20 * PAGE_SIZE
    );
  },

  /**
   * Transactions of the given accounts, every status, created from `start`
   * (a UTC day) to `end`, and posted from `postedStart` when given. The
   * array filters are repeated keys.
   */
  listTransactions(
    token: string,
    opts: { accountIds: string[]; start: string; end?: string; postedStart?: string }
  ): Promise<Pulled<MercuryTxn>> {
    return walkPages<MercuryTxn>(async (startAfter) => {
      const q = new URLSearchParams({ limit: String(PAGE_SIZE), start: opts.start });
      if (opts.end) q.set("end", opts.end);
      if (opts.postedStart) q.set("postedStart", opts.postedStart);
      for (const id of opts.accountIds) q.append("accountId", id);
      for (const s of STATUSES) q.append("status", s);
      if (startAfter) q.set("start_after", startAfter);
      const page = await get<Paginated & { transactions?: unknown[] }>(token, `/transactions?${q}`);
      return { rows: page.transactions ?? [], nextPage: page.page?.nextPage };
    }, Txn);
  },
};
