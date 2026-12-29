// One fetch for the bank clients: a timeout, a short backoff on the responses
// worth retrying, and the error shape the Integrations page shows.
//
// Without a timeout undici waits ~300 s for a stalled provider, and the cron
// syncs workspaces one after another inside one HTTP request — one stalled
// feed used to hold every workspace behind it (M17).

const REQUEST_TIMEOUT_MS = 30_000;

/** A page-walk's result: the rows that parsed, the ones that didn't, and whether the walk hit its cap (M16). */
export type Pulled<T> = { items: T[]; rejected: string[]; truncated: boolean };

/**
 * What a sync says of a truncated pull. The cursor is held on one, so the
 * next sync meets the same cap: "sync again" would be no help.
 */
export const PAST_PULL_CAP = "more rows than one pull reads, so the ones past that weren't fetched, and syncing again won't reach them. Write to us.";

/**
 * Rows one listing may return before it is stopped. A guard against a runaway
 * walk (a cursor that never comes back empty), far above any plausible
 * history: a pull that hits it is reported, and since the sync's cursor does
 * not advance on a truncated pull, it is a signal to look, not a page budget
 * the next sync could ever get past.
 */
export const PULL_CAP = 50_000;

/** One page as a bank's client read it: its rows, and the cursor for the next page (null at the end). */
export type WalkedPage = {
  rows: unknown[];
  next: string | null;
  /** The bank said there is more but gave no cursor this client can read: the walk stops, truncated. */
  unreadableNext?: boolean;
};

/** A row's shape, as zod checks it: all the walk needs of a schema. */
type RowSchema<T> = { safeParse(raw: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ message?: string }> } } };

/** "row <id>", for a row that didn't parse. */
export function describeRow(raw: unknown): string {
  const id = raw && typeof raw === "object" && "id" in raw ? String((raw as { id: unknown }).id) : "?";
  return `row ${id}`;
}

/**
 * Every page of a cursor-paged listing, each row checked against `row`. One
 * walk for every bank's client, so the guards can't drift apart: it stops,
 * `truncated`, at `cap` rows, at `pageCap` pages (a server answering empty
 * pages with a new cursor each time would never reach the row cap), on a
 * cursor it has already followed (the same pages again until the cap), and on
 * a next page whose cursor can't be read. `fetchPage` gets null for the first
 * page.
 */
export async function walkPages<T>(
  fetchPage: (cursor: string | null) => Promise<WalkedPage>,
  row: RowSchema<unknown>,
  opts: { cap?: number; pageCap?: number; describe?: (raw: unknown) => string } = {}
): Promise<Pulled<T>> {
  const cap = opts.cap ?? PULL_CAP;
  const pageCap = opts.pageCap ?? PULL_CAP / 50;
  const describe = opts.describe ?? describeRow;
  const items: T[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let pages = 1; ; pages++) {
    const page = await fetchPage(cursor);
    for (const raw of page.rows) {
      const parsed = row.safeParse(raw);
      if (parsed.success) items.push(parsed.data as T);
      else rejected.push(`${describe(raw)}: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    if (page.unreadableNext) return { items, rejected, truncated: true };
    if (!page.next) return { items, rejected, truncated: false };
    if (items.length >= cap || pages >= pageCap || seen.has(page.next)) return { items, rejected, truncated: true };
    seen.add(page.next);
    cursor = page.next;
  }
}
const RETRIES = 2;
// A rate limit gets longer: Ramp's 429 carries no Retry-After, and three
// quick tries inside two seconds lost the whole walk to one busy minute.
const RATE_LIMIT_RETRIES = 4;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

export class HttpError extends Error {
  constructor(
    public status: number,
    public statusText: string,
    public body: string,
    public path: string
  ) {
    super(`${status} ${statusText} on ${path}: ${body.slice(0, 300)}`);
  }
}

function backoffMs(attempt: number, retryAfter: string | null, rateLimited = false): number {
  const hinted = retryAfter ? Number(retryAfter) * 1000 : NaN;
  if (Number.isFinite(hinted) && hinted > 0) return Math.min(hinted, 10_000);
  const base = rateLimited ? Math.min(2000 * 2 ** attempt, 10_000) : 500 * 2 ** attempt;
  return base + Math.floor(Math.random() * 250);
}

/**
 * GET (or whatever `init.method` says) `url`, parsed as JSON. Retries 429 and
 * 5xx with backoff and honours Retry-After; a timeout or a network error is
 * retried too. Anything else non-2xx throws an HttpError with the first 300
 * bytes of the body — never the request headers. A redirect is not followed:
 * fetch would carry a key in a custom header (Meow's x-api-key) to wherever
 * it pointed, and a bank's API has no business sending one elsewhere.
 */
export async function fetchJson<T>(url: string, init: RequestInit & { label?: string } = {}): Promise<T> {
  const { label, ...request } = init;
  const path = label ?? new URL(url).pathname;
  let lastError: unknown;
  for (let attempt = 0; attempt <= RATE_LIMIT_RETRIES; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { ...request, cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (e) {
      lastError = e instanceof Error && e.name === "TimeoutError" ? new Error(`Timed out after ${REQUEST_TIMEOUT_MS / 1000}s on ${path}`) : e;
      if (attempt >= RETRIES) break;
      await sleep(backoffMs(attempt, null));
      continue;
    }
    if (res.ok) {
      // The body streams after the headers: a timeout or a dropped connection
      // part-way is retried like any network error, and a 200 that isn't JSON
      // (a proxy's HTML page) is an HttpError carrying the path, so the
      // provider's label reaches the message (A3-23).
      let text: string;
      try {
        text = await res.text();
      } catch (e) {
        lastError = e instanceof Error && e.name === "TimeoutError" ? new Error(`Timed out after ${REQUEST_TIMEOUT_MS / 1000}s reading ${path}`) : e;
        if (attempt >= RETRIES) break;
        await sleep(backoffMs(attempt, null));
        continue;
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new HttpError(res.status, "not JSON", text, path);
      }
    }
    const body = await res.text().catch(() => "");
    if (res.status >= 300 && res.status < 400) {
      throw new HttpError(res.status, res.statusText, `redirected to ${res.headers.get("location") ?? "?"}; not followed`, path);
    }
    const err = new HttpError(res.status, res.statusText, body, path);
    const rateLimited = res.status === 429;
    if (!RETRY_STATUSES.has(res.status) || attempt >= (rateLimited ? RATE_LIMIT_RETRIES : RETRIES)) throw err;
    lastError = err;
    await sleep(backoffMs(attempt, res.headers.get("retry-after"), rateLimited));
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
