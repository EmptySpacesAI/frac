import { z } from "zod";
import { fetchJson, HttpError } from "@/lib/http";

// SimpleFIN Bridge: one read-only connection to whatever banks the person has
// linked at bridge.simplefin.org (they pay SimpleFIN; there is no developer
// account and no key of ours). The person makes a setup token there and pastes
// it here; claiming it, once, returns the access URL — a URL with Basic auth
// credentials in it, which is the whole credential.
//
// docs/simplefin/spec.yaml is the contract and says what was measured against
// the live bridge; DECISIONS.md beside it says why.

// The claim URL comes out of a token a person pasted, and the server POSTs to
// it: only the bridge's own hosts, over HTTPS, or it is a request to anywhere.
const BRIDGE_HOSTS = new Set(["bridge.simplefin.org", "beta-bridge.simplefin.org"]);

/**
 * The most one request should span. Measured on the live bridge: past 45 days
 * it answers with a gen.api warning that the range "may be capped" in future,
 * and past 90 it answers 200 with the range already cut short.
 */
export const SIMPLEFIN_MAX_RANGE_DAYS = 45;

function bridgeUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  return url.protocol === "https:" && BRIDGE_HOSTS.has(url.hostname) && (url.port === "" || url.port === "443") ? url : null;
}

/** An access URL split into what a request needs: fetch refuses a URL with credentials in it. */
function accessParts(accessUrl: string): { base: string; authorization: string } {
  const url = bridgeUrl(accessUrl);
  const invalid = () => new Error("The saved SimpleFIN connection isn't a SimpleFIN Bridge address. Connect it again with a new setup token.");
  if (!url || !url.username) throw invalid();
  let user: string;
  let password: string;
  try {
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    // A stray "%" in the credentials: the same thing to the person as any
    // other address that isn't the bridge's, not a bare "URI malformed".
    throw invalid();
  }
  const authorization = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
  return { base: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, authorization };
}

const Epoch = z.number().int().nonnegative();
// "12.50", "-33293.43", "100": the bridge sends amounts as decimal strings.
const Decimal = z.string().regex(/^-?\d+(\.\d+)?$/);

const Transaction = z
  .object({
    id: z.string().min(1),
    posted: Epoch,
    amount: Decimal,
    description: z.string(),
    // The optional ones may come as null as well as be left out: a row isn't
    // turned away over a field its booking can do without. transacted_at is
    // kept as it came (passthrough), unread.
    pending: z.boolean().nullish(),
    // Not in the protocol; the bridge sends them.
    payee: z.string().nullish(),
    memo: z.string().nullish(),
  })
  .passthrough();

const Account = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    conn_id: z.string().min(1),
    currency: z.string(),
    balance: Decimal,
    "balance-date": Epoch,
  })
  .passthrough();

const Connection = z.object({ conn_id: z.string().min(1), name: z.string().nullish(), org_name: z.string().nullish() }).passthrough();

const ErrorItem = z
  .object({ code: z.string(), msg: z.string(), conn_id: z.string().nullish(), account_id: z.string().nullish() })
  .passthrough();

export type SimplefinTxn = z.infer<typeof Transaction>;
export type SimplefinAccount = z.infer<typeof Account> & { transactions: SimplefinTxn[] };
type SimplefinError = z.infer<typeof ErrorItem>;
export type SimplefinAccountSet = {
  accounts: SimplefinAccount[];
  /** conn_id → the bank's name, for telling two "Checking"s apart. */
  connections: Map<string, string>;
  errors: SimplefinError[];
  /** Rows the bridge sent that didn't read, in words. */
  rejected: string[];
};

/** What the bridge refused, in a sentence; the status on a path, so lib/syncWorkspace.ts → syncProblem reads a 403 as refused credentials. */
function refusal(e: unknown): Error {
  if (e instanceof HttpError && e.status === 402) {
    return new Error("SimpleFIN says this subscription needs a payment. Renew it at bridge.simplefin.org, then sync again.");
  }
  return e instanceof Error ? e : new Error(String(e));
}

export const simplefin = {
  /**
   * Trades a setup token for the access URL. Once: the bridge answers 403 to
   * a token already claimed, which is also what a mistyped one gets.
   */
  async claim(setupToken: string): Promise<{ ok: true; accessUrl: string } | { ok: false; error: string }> {
    const compact = setupToken.replace(/\s+/g, "");
    const claimUrl = /^[A-Za-z0-9+/_-]+=*$/.test(compact) ? bridgeUrl(Buffer.from(compact, "base64").toString("utf8")) : null;
    if (!claimUrl || !claimUrl.pathname.includes("/claim/")) {
      return { ok: false, error: "That isn't a SimpleFIN setup token. Copy the whole token from bridge.simplefin.org." };
    }
    let res: Response;
    try {
      res = await fetch(claimUrl, {
        method: "POST",
        headers: { "content-length": "0" },
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      return { ok: false, error: "Couldn't reach SimpleFIN. Try again in a minute; the token is still good." };
    }
    if (res.status === 403) {
      return { ok: false, error: "SimpleFIN says that setup token was already used, or isn't one of its own. A token works once: make a new one at bridge.simplefin.org." };
    }
    const body = (await res.text().catch(() => "")).trim();
    if (!res.ok) return { ok: false, error: `SimpleFIN didn't accept the token (${res.status}). Try again, or make a new one.` };
    const access = bridgeUrl(body);
    if (!access || !access.username || !access.password) {
      return { ok: false, error: "SimpleFIN answered with something that isn't a connection. Make a new setup token and try again." };
    }
    return { ok: true, accessUrl: access.toString() };
  },

  /**
   * GET /accounts, protocol version 2 (without `version=2` the bridge answers
   * in the old shape, with no connections and errors as bare strings).
   * `start` and `end` are instants; `end` is exclusive and may be left out
   * for "up to now". The caller keeps the span within
   * SIMPLEFIN_MAX_RANGE_DAYS. Pending rows aren't asked for. Each call counts
   * against the bridge's allowance of about 24 a day.
   */
  async accounts(accessUrl: string, opts: { start?: Date; end?: Date; balancesOnly?: boolean } = {}): Promise<SimplefinAccountSet> {
    const { base, authorization } = accessParts(accessUrl);
    const params = new URLSearchParams({ version: "2" });
    if (opts.balancesOnly) params.set("balances-only", "1");
    if (opts.start) params.set("start-date", String(Math.floor(opts.start.getTime() / 1000)));
    if (opts.end) params.set("end-date", String(Math.floor(opts.end.getTime() / 1000)));
    let raw: { accounts?: unknown; connections?: unknown; errlist?: unknown };
    try {
      raw = await fetchJson(`${base}/accounts?${params}`, { headers: { authorization }, label: "/accounts" });
    } catch (e) {
      throw refusal(e);
    }
    const rejected: string[] = [];
    const accounts: SimplefinAccount[] = [];
    for (const a of Array.isArray(raw.accounts) ? raw.accounts : []) {
      const parsed = Account.safeParse(a);
      if (!parsed.success) {
        // Without its id, currency or balance an account can't be told from
        // another or booked: the whole answer is no good.
        throw new Error(`SimpleFIN listed an account it didn't describe properly (${parsed.error.issues[0]?.path.join(".")}: ${parsed.error.issues[0]?.message ?? "invalid"}).`);
      }
      const transactions: SimplefinTxn[] = [];
      const rows = (a as { transactions?: unknown }).transactions;
      for (const t of Array.isArray(rows) ? rows : []) {
        const row = Transaction.safeParse(t);
        if (row.success) transactions.push(row.data);
        else rejected.push(`${parsed.data.name}, row ${String((t as { id?: unknown })?.id ?? "?")}: ${row.error.issues[0]?.path.join(".")} ${row.error.issues[0]?.message ?? "invalid"}`);
      }
      accounts.push({ ...parsed.data, transactions });
    }
    const connections = new Map<string, string>();
    for (const c of Array.isArray(raw.connections) ? raw.connections : []) {
      const parsed = Connection.safeParse(c);
      if (parsed.success) connections.set(parsed.data.conn_id, parsed.data.name || parsed.data.org_name || "");
    }
    const errors: SimplefinError[] = [];
    for (const e of Array.isArray(raw.errlist) ? raw.errlist : []) {
      const parsed = ErrorItem.safeParse(e);
      errors.push(parsed.success ? parsed.data : { code: "gen.", msg: typeof e === "string" ? e : "SimpleFIN reported a problem it didn't describe." });
    }
    return { accounts, connections, errors, rejected };
  },
};
