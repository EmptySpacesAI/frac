// Minimal Wise Business API client. Bearer auth via a personal API token
// created at Wise → Your Account → Connect and manage apps → API tokens.
//
// Docs: https://docs.wise.com/api-reference  (every page also serves as
// <path>.md, which is the only readable form — the HTML site is an SPA.)
// Integration decisions, traps and the live-probe checklist: docs/wise.md.
//
// Read-only by construction: this module issues GET exclusively. Note that the
// *token* is not read-only — Wise personal tokens have no read-only scope.

import { z } from "zod";
import { fetchJson, HttpError } from "@/lib/http";
import { Refused } from "@/lib/result";
import { DAY_MS } from "@/lib/period";
import { BRAND } from "@/lib/brand";

const BASE = "https://api.wise.com";

// The statement rows are checked with zod at this boundary (M25): the live
// probe saw numbers throughout, and this is what makes a string amount a
// reported error rather than a NaN booked as 0.
const WiseAmountSchema = z.object({ value: z.number(), currency: z.string().min(1) });
const StatementTxn = z
  .object({
    referenceNumber: z.string().min(1),
    type: z.enum(["DEBIT", "CREDIT"]),
    // A date that doesn't read is the row's problem, reported with it: read
    // later, outside the per-row handling, it failed the whole balance on
    // every sync.
    date: z
      .string()
      .min(1)
      .refine((d) => !Number.isNaN(Date.parse(d)), "unreadable date"),
    amount: WiseAmountSchema,
    // What a booking can do without may come as null as well as be left out:
    // a rejected row doesn't hold the sync's cursor, so one turned away over a
    // null description would never be pulled again.
    totalFees: WiseAmountSchema.nullish(),
    runningBalance: WiseAmountSchema.nullish(),
    details: z
      .object({
        type: z.string().nullish(),
        description: z.string().nullish(),
        senderName: z.string().nullish(),
        senderAccount: z.string().nullish(),
        paymentReference: z.string().nullish(),
        category: z.string().nullish(),
        merchant: z.object({ name: z.string().nullish(), country: z.string().nullish(), category: z.string().nullish() }).nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

// Wise uses global calendar versioning in the URL path, released quarterly.
// 2026Q3 is the Latest GA version as of 2026-08-26; 2026Q4 becomes Latest on
// 1 Oct 2026. Breaking changes only ever land on a version bump, so pinning is
// correct — but this constant needs a deliberate bump-and-test now and then.
// If every call suddenly 404s, this is the first thing to check.
//
// Not bumped in the 2026-09-30 deep review (L24): a version change is only
// safe with a live sync against the real account to compare, and that review
// ran offline. The probe showed 2026Q4 answering with the same shape, so the
// bump is expected to be a one-line change plus one Integrations → Sync.
const API_VERSION = "2026Q3";

type WiseAmount = { value: number; currency: string };

type WiseProfile = {
  id: number;
  // Documented as Enum: "PERSONAL" only, which is a docs bug — business
  // profiles are the whole point of a personal token. Typed as a plain string
  // deliberately; see docs/wise.md → "Where docs and reality disagree".
  type?: string;
  fullName?: string;
  name?: string;
};

/** resolveProfileId's choice, pure for verify:wise. Throws, in words, when it won't choose. */
export function pickWiseProfile(profiles: WiseProfile[]): number {
  if (profiles.length === 0) throw new Refused("Wise returned no profiles for this token.");
  const label = (p: WiseProfile) => `${p.fullName || p.name || "unnamed"} (${(p.type ?? "?").toLowerCase()}, ID ${p.id})`;
  const businesses = profiles.filter((p) => (p.type ?? "").toUpperCase() === "BUSINESS");
  if (businesses.length === 1) return businesses[0].id;
  if (businesses.length > 1) {
    throw new Refused(
      `This Wise login sees ${businesses.length} business profiles: ${businesses.map(label).join("; ")}. ` +
        "Type this company's profile ID to connect it."
    );
  }
  throw new Refused(
    `This Wise login has no business profile — only ${profiles.map(label).join("; ")}. ${BRAND.name} books a company's ` +
      "money: connect the company's Wise Business account, or type a profile ID to use that one anyway."
  );
}

/** One currency's balance, as wise.findBalances finds it: its ID keys the rows booked from it. */
export type WiseBalance = {
  id: number;
  currency: string;
  /** The statement's closing balance, now: what the books are reconciled to, and the sync's proof it saw this balance. */
  amount: WiseAmount;
};

// What an account-and-currency statement says about the balance it read.
// `request.balanceId` is the only place a personal token can still learn a
// balance's ID (docs/wise.md → "Personal tokens can't list balances").
const BalanceProbe = z.object({
  request: z.object({ balanceId: z.number().int().positive() }),
  endOfStatementBalance: WiseAmountSchema,
});

// The multi-currency account's id goes into every balance probe's URL.
const MultiCurrencyAccount = z.object({ id: z.number().int().positive() });

// How many currencies findBalances asks about at once. Wise offers ~50; one
// at a time is ~50 serial round-trips inside a sync.
const PROBE_CONCURRENCY = 6;

export type WiseStatementTxn = {
  // "Wise assigned unique transaction reference number. Can be used to map
  // refunds to the original transfer." Those two claims are in tension — see
  // the dedupe note in docs/wise.md. Treated as not-provably-unique.
  referenceNumber: string;
  type: "DEBIT" | "CREDIT";
  date: string;
  // Signed: negative for debits. (Meow, by contrast, is always-positive plus a
  // direction field — do not copy the Meow sign handling here.)
  amount: WiseAmount;
  // Several of these are declared though nothing reads them (runningBalance,
  // exchangeDetails, senderAccount, the source and target amounts): they say
  // what the statement carries, and are kept in the stored payload. totalFees
  // is unread on purpose (lib/syncWise.ts → wiseLinesFor).
  totalFees?: WiseAmount | null;
  runningBalance?: WiseAmount | null;
  exchangeDetails?: { forAmount?: WiseAmount; rate?: number | null } | null;
  details?: {
    type?: string | null;
    description?: string | null;
    senderName?: string | null;
    senderAccount?: string | null;
    paymentReference?: string | null;
    category?: string | null;
    merchant?: { name?: string | null; country?: string | null; category?: string | null } | null;
    sourceAmount?: WiseAmount;
    targetAmount?: WiseAmount;
    fee?: WiseAmount;
    rate?: number;
    amount?: WiseAmount;
  } | null;
};

export type WiseStatement = {
  transactions: WiseStatementTxn[];
  /** Rows Wise returned that didn't match the shape above, for the sync's errors[]. */
  rejected: string[];
  /** The balance at the window's two ends, when Wise gave them: lib/syncWise.ts → statementGap. */
  startOfStatementBalance?: WiseAmount;
  endOfStatementBalance?: WiseAmount;
};

type WiseRate = { rate: number; source: string; target: string; time: string };

// The documented statement-interval limit. It did not reproduce live (docs/
// wise.md — intervals up to 3650 days were accepted), but the probe account
// had five months of history, so the windowing stays as belt-and-braces. The
// endpoint has no pagination, so the window is the only way to bound a pull.
const MAX_STATEMENT_DAYS = 469;

function fetchWise<T>(token: string, path: string): Promise<T> {
  return fetchJson<T>(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    label: path,
  });
}

async function get<T>(token: string, path: string): Promise<T> {
  try {
    return await fetchWise<T>(token, path);
  } catch (e) {
    throw wiseError(e, path);
  }
}

/**
 * A failed call as the Integrations page should say it. Wise's answer in
 * words is a refusal, fit to show; anything else (the network, a bug) is
 * passed on as it is, for the caller to log and say plainly.
 */
function wiseError(e: unknown, path: string): unknown {
  if (!(e instanceof HttpError)) return e;
  // Neither 403 is a bad token, and "403 Forbidden" reads as one and sends
  // you re-pasting a token that was fine. Wise says which it is in the body:
  // `not-allowed.action` is a call it no longer lets a personal token make
  // (the balance list went that way, docs/wise.md); anything else is its
  // Strong Customer Authentication challenge, which a profile in the UK or
  // EEA gets and which needs a one-time-token flow we deliberately did not
  // build.
  if (e.status === 403) {
    const endpoint = path.split("?")[0];
    if (/not-allowed\.action/.test(e.body)) {
      console.warn(`[wise] 403 not-allowed.action on ${endpoint} (docs/wise.md): ${e.body.slice(0, 200)}`);
      return new Refused(
        `Wise doesn't let a personal API token make one of the requests ${BRAND.name} syncs with (${endpoint}, ` +
          `not-allowed.action). A new token won't change that: it's for ${BRAND.name} to work around.`,
        { cause: e }
      );
    }
    console.warn(`[wise] 403 on ${endpoint} (SCA, docs/wise.md): ${e.body.slice(0, 200)}`);
    return new Refused(
      "Wise asks for Strong Customer Authentication before it shows statements for this profile — " +
        "UK and EEA profiles, and personal tokens outside the US, Canada, Australia, New Zealand, Singapore " +
        `and Malaysia. ${BRAND.name} can't take that step yet, so this balance can't be synced.`,
      { cause: e }
    );
  }
  return new Refused(`Wise ${e.message}`, { cause: e });
}

/** get, or null where Wise answers `status` with `code` in the body: "there isn't one". */
async function getOrNone<T>(token: string, path: string, status: number, code?: string): Promise<T | null> {
  try {
    return await fetchWise<T>(token, path);
  } catch (e) {
    if (e instanceof HttpError && e.status === status && (!code || e.body.includes(code))) return null;
    throw wiseError(e, path);
  }
}

function v(path: string): string {
  return `/${API_VERSION}${path}`;
}

// Splits [start, end] into chunks no longer than MAX_STATEMENT_DAYS.
export function statementWindows(start: Date, end: Date): Array<{ from: Date; to: Date }> {
  const windows: Array<{ from: Date; to: Date }> = [];
  const spanMs = (MAX_STATEMENT_DAYS - 1) * DAY_MS;
  let cursor = start.getTime();
  const endMs = end.getTime();
  while (cursor < endMs) {
    const to = Math.min(cursor + spanMs, endMs);
    windows.push({ from: new Date(cursor), to: new Date(to) });
    cursor = to + 1;
  }
  return windows;
}

export const wise = {
  listProfiles(token: string) {
    return get<WiseProfile[]>(token, v("/profiles"));
  },

  // Picks the business profile when there is exactly one. Never guesses
  // between several — the other could be a previous company's, whose
  // statements would land in these books — and never falls back to a personal
  // profile, whose spending isn't the company's (S41). A typed profile ID is
  // the person choosing, and is taken as is (Integrations → saveWiseToken).
  async resolveProfileId(token: string): Promise<number> {
    return pickWiseProfile(await wise.listProfiles(token));
  },

  // The profile's balances, found without the balance list. Wise stopped
  // giving personal tokens that list around 2026-10-30 (`200 []` on every
  // version, `403 not-allowed.action` on one balance), but still answers
  // these, so: the multi-currency account, the currencies it can hold, and
  // for each, a one-day statement by account and currency — which carries the
  // balance's ID and closing amount, or 422 when no balance holds it. The
  // statement pull then goes through the documented by-balance endpoint as
  // before, keyed by the same IDs. Jars (SAVINGS) can't be found this way and
  // are not synced. null: the profile has no multi-currency account at all
  // (a 404, for a profile this token still sees — otherwise the profile is
  // what's gone, and that is the error).
  // `held`: currencies the books already keep a Wise account for. They are
  // asked about too, because the list is of currencies a balance can be
  // *opened* in: one Wise stops offering can still hold money, and would
  // otherwise stop syncing without a word. One of them that no balance
  // answers for is the caller's to notice (lib/syncWise.ts → closedBalances).
  // Live-probed 2026-12-14; docs/wise.md → "Personal tokens can't list balances".
  async findBalances(
    token: string,
    profileId: number | string,
    now = new Date(),
    held: Iterable<string> = []
  ): Promise<WiseBalance[] | null> {
    const profile = encodeURIComponent(String(profileId));
    const raw = await getOrNone<unknown>(token, v(`/profiles/${profile}/multi-currency-account`), 404);
    if (raw === null) {
      // A 404 also answers a profile the token can't see (one typed, then
      // removed from the login): "open a balance" would be no help there.
      const profiles = await wise.listProfiles(token);
      if (!profiles.some((p) => String(p.id) === String(profileId))) {
        throw new Error(
          `This Wise token can't see profile ${profileId} any more. Update the credentials on Integrations with the company's profile ID.`
        );
      }
      return null;
    }
    const parsedAccount = MultiCurrencyAccount.safeParse(raw);
    if (!parsedAccount.success) throw new Error("Wise's multi-currency account came back without an ID.");
    const account = parsedAccount.data;
    const offered = z
      .array(z.string().min(1))
      .safeParse(await get<unknown>(token, v(`/borderless-accounts-configuration/profiles/${profile}/available-currencies`)));
    if (!offered.success) throw new Error("Wise's list of balance currencies wasn't a list of currency codes.");
    const currencies = [...new Set([...offered.data, ...held].map((c) => c.toUpperCase()))];

    const params = (currency: string) =>
      new URLSearchParams({
        currency,
        intervalStart: new Date(now.getTime() - DAY_MS).toISOString(),
        intervalEnd: now.toISOString(),
        type: "COMPACT",
      });
    const found = new Map<string, WiseBalance>();
    const queue = [...currencies];
    try {
      await Promise.all(
        Array.from({ length: Math.min(PROBE_CONCURRENCY, queue.length) }, async () => {
          for (let currency = queue.shift(); currency; currency = queue.shift()) {
            // Unversioned and undocumented: Wise has no CalVer form of this path.
            const path = `/v3/profiles/${profile}/borderless-accounts/${account.id}/statement.json?${params(currency)}`;
            const raw = await getOrNone<unknown>(token, path, 422, "request.invalid.balance_id");
            if (raw === null) continue;
            const parsed = BalanceProbe.safeParse(raw);
            if (!parsed.success) throw new Error(`Wise's ${currency} statement didn't say which balance it read and what it holds.`);
            found.set(currency, { id: parsed.data.request.balanceId, currency, amount: parsed.data.endOfStatementBalance });
          }
        })
      );
    } catch (e) {
      queue.length = 0; // stop the other workers: one failure fails the lot
      throw e;
    }
    // Wise's order, not the order the answers came back in: a new currency's
    // account code is allocated in this order (lib/syncWise.ts).
    return currencies.flatMap((c) => found.get(c) ?? []);
  },

  // type=FLAT is Wise's "accounting statement" shape: transaction fees arrive
  // as their own lines instead of being folded into the transaction amount,
  // which is exactly what double-entry wants.
  async statement(
    token: string,
    profileId: number | string,
    balanceId: number | string,
    currency: string,
    intervalStart: Date,
    intervalEnd: Date
  ): Promise<WiseStatement> {
    const params = new URLSearchParams({
      currency,
      intervalStart: intervalStart.toISOString(),
      intervalEnd: intervalEnd.toISOString(),
      type: "FLAT",
    });
    const raw = await get<{ transactions?: unknown[]; startOfStatementBalance?: unknown; endOfStatementBalance?: unknown }>(
      token,
      v(
        `/profiles/${encodeURIComponent(String(profileId))}` +
          `/balance-statements/${encodeURIComponent(String(balanceId))}/statement.json?${params}`
      )
    );
    const transactions: WiseStatementTxn[] = [];
    const rejected: string[] = [];
    for (const t of raw.transactions ?? []) {
      const parsed = StatementTxn.safeParse(t);
      if (parsed.success) transactions.push(parsed.data as WiseStatementTxn);
      else {
        const ref = (t as { referenceNumber?: unknown })?.referenceNumber ?? "?";
        rejected.push(`row ${String(ref)}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
      }
    }
    const amount = (value: unknown) => {
      const parsed = WiseAmountSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    };
    return {
      transactions,
      rejected,
      startOfStatementBalance: amount(raw.startOfStatementBalance),
      endOfStatementBalance: amount(raw.endOfStatementBalance),
    };
  },

  // Historical rate at a point in time. Wise's own rate — the one that actually
  // applied — rather than a third-party FX feed.
  async rateToUsd(token: string, source: string, at: Date): Promise<number> {
    if (source.toUpperCase() === "USD") return 1;
    const params = new URLSearchParams({
      source: source.toUpperCase(),
      target: "USD",
      // Wise wants a naive-ish timestamp; the trailing Z form is accepted and
      // the offset is optional per the reference.
      time: at.toISOString().replace(/\.\d{3}Z$/, "Z"),
    });
    const res = await get<WiseRate[] | WiseRate>(token, v(`/rates?${params}`));
    const first = Array.isArray(res) ? res[0] : res;
    if (!first || typeof first.rate !== "number") {
      throw new Error(`No USD rate for ${source} at ${at.toISOString()}`);
    }
    return first.rate;
  },
};
