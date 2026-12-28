// The arithmetic invoices and bills share, with no database in it: the form
// in the browser and the server work the same totals out with the same code.

/** Quantities are stored in thousandths: 1500 is 1.5. */
export const QUANTITY_ONE = 1000;
// Far above a small business's line, and small enough that every product and
// sum below stays a whole number in JavaScript.
export const MAX_DOCUMENT_CENTS = 100_000_000_000;
export const MAX_QUANTITY_MILLI = 1_000_000_000;
/** The most lines one invoice or bill takes: the forms stop offering more where the server stops taking them. */
export const MAX_LINES = 50;

/** n / d to the nearest whole, half up. BigInt: a quantity times a price passes 2^53. */
export function divideRounded(n: bigint, d: bigint): number {
  return Number((2n * n + d) / (2n * d));
}

export function lineAmountCents(quantityMilli: number, unitPriceCents: number): number {
  return divideRounded(BigInt(quantityMilli) * BigInt(unitPriceCents), BigInt(QUANTITY_ONE));
}

type TotalsLine = { quantityMilli: number; unitPriceCents: number; taxable: boolean };
type Totals = { amounts: number[]; subtotalCents: number; taxCents: number; totalCents: number };

/** Tax is worked out once, on the taxable lines together, as a till does: not line by line, whose roundings add up. */
export function invoiceTotals(lines: TotalsLine[], taxRateMilli: number): Totals {
  const amounts = lines.map((l) => lineAmountCents(l.quantityMilli, l.unitPriceCents));
  const subtotalCents = amounts.reduce((s, a) => s + a, 0);
  const taxable = lines.reduce((s, l, i) => s + (l.taxable ? amounts[i] : 0), 0);
  const taxCents = divideRounded(BigInt(taxable) * BigInt(taxRateMilli), 100_000n);
  return { amounts, subtotalCents, taxCents, totalCents: subtotalCents + taxCents };
}

/**
 * "1.5" → 1500; null when it isn't a quantity above zero with at most three
 * decimals. A comma only groups thousands ("1,000"): "2,5" is somebody's two
 * and a half, and read as 25 it would be invoiced as that.
 */
export function parseQuantity(raw: string): number | null {
  const grouped = raw.trim();
  if (grouped.includes(",") && !/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(grouped)) return null;
  const s = grouped.replace(/,/g, "");
  if (!/^(\d+(\.\d{1,3})?|\.\d{1,3})$/.test(s)) return null;
  const [whole, dec = ""] = s.split(".");
  const milli = Number(whole || "0") * QUANTITY_ONE + Number(dec.padEnd(3, "0"));
  return milli > 0 && milli <= MAX_QUANTITY_MILLI ? milli : null;
}

/** An invoice's number as it is printed: the company's prefix, then at least four digits. */
export const invoiceNumber = (prefix: string, n: number) => `${prefix}${String(n).padStart(4, "0")}`;

/** The first number from `from` that no invoice under `prefix` has yet. */
export function nextFreeNumber(prefix: string, from: number, used: ReadonlySet<string | null>): number {
  let n = from;
  while (used.has(invoiceNumber(prefix, n))) n++;
  return n;
}

/** 1500 → "1.5". */
export function formatQuantity(milli: number): string {
  const abs = Math.abs(milli);
  const dec = String(abs % QUANTITY_ONE).padStart(3, "0").replace(/0+$/, "");
  return `${milli < 0 ? "−" : ""}${Math.floor(abs / QUANTITY_ONE).toLocaleString("en-US")}${dec ? `.${dec}` : ""}`;
}

/** "8.875" → 8875 thousandths of a percent; null when it isn't 0 to 50 with at most three decimals. */
export function parseTaxRate(raw: string): number | null {
  const s = raw.trim().replace(/%$/, "").trim();
  if (s === "") return 0;
  if (!/^\d{1,2}(\.\d{1,3})?$/.test(s)) return null;
  const [whole, dec = ""] = s.split(".");
  const milli = Number(whole) * 1000 + Number(dec.padEnd(3, "0"));
  return milli <= 50_000 ? milli : null;
}

/** 8875 → "8.875". */
export function formatTaxRate(milli: number): string {
  return String(milli / 1000);
}

export type Share = { accountId: string; amountCents: number };

/** One amount per account, in first-seen order, without the zeros. */
function byAccount(shares: Share[]): Share[] {
  const sums = new Map<string, number>();
  for (const s of shares) sums.set(s.accountId, (sums.get(s.accountId) ?? 0) + s.amountCents);
  return [...sums].filter(([, c]) => c !== 0).map(([accountId, amountCents]) => ({ accountId, amountCents }));
}

/** `cents` of a document split over its accounts in proportion, to the cent (largest remainder). */
function splitOver(shares: Share[], cents: number): number[] {
  const total = shares.reduce((s, x) => s + x.amountCents, 0);
  if (total === 0) return shares.map(() => 0);
  const exact = shares.map((s) => BigInt(s.amountCents) * BigInt(cents));
  const out = exact.map((e) => Number(e / BigInt(total)));
  let left = cents - out.reduce((s, x) => s + x, 0);
  const order = exact.map((e, i) => ({ i, rest: e % BigInt(total) })).sort((a, b) => (a.rest === b.rest ? a.i - b.i : a.rest > b.rest ? -1 : 1));
  for (const { i } of order) {
    if (left === 0) break;
    out[i]++;
    left--;
  }
  return out;
}

/**
 * What a payment of `payCents`, after `paidCents` already paid, pays off on
 * each account of a document: in proportion, so a part payment carries its
 * share of the sales tax, and taken from a running total, so the parts of a
 * document paid in full add up to it exactly. Never negative.
 */
export function apportion(document: Share[], paidCents: number, payCents: number): Share[] {
  const shares = byAccount(document);
  const before = splitOver(shares, paidCents);
  const after = splitOver(shares, paidCents + payCents);
  const part = after.map((a, i) => a - before[i]);
  // A remainder cent can move to another account as the total grows: taken
  // from the account with the most, not written as a negative line.
  for (let i = 0; i < part.length; i++) {
    while (part[i] < 0) {
      part[part.indexOf(Math.max(...part))]--;
      part[i]++;
    }
  }
  return shares.map((s, i) => ({ accountId: s.accountId, amountCents: part[i] })).filter((s) => s.amountCents > 0);
}

/**
 * A payment typed in whose answer never came back: it may be in the books all
 * the same. `sent` is what was sent, and `reference` the name it went under,
 * kept until the server answers, however often the dialog is closed and opened.
 */
export type Unanswered = { reference: string; sent: string } | null;

/**
 * The reference the next press goes under. The same payment again goes under
 * the same one, so the server finds the first booking and makes no second. A
 * different payment while one is unanswered gets none ("changed"): under the
 * old reference the server would call it done and book nothing, and under a
 * new one it could be a second payment, so the caller reads the page again first.
 */
export function retryReference(unanswered: Unanswered, sent: string, fresh: () => string): { reference: string; unanswered: Unanswered } | "changed" {
  if (unanswered && unanswered.sent !== sent) return "changed";
  const kept = unanswered ?? { reference: fresh(), sent };
  return { reference: kept.reference, unanswered: kept };
}

export type DocumentState = "draft" | "open" | "part" | "paid" | "overdue" | "void";

export const STATE_LABEL: Record<DocumentState, string> = {
  draft: "Draft",
  open: "Open",
  part: "Part paid",
  paid: "Paid",
  overdue: "Overdue",
  void: "Void",
};

/** `today`: the company's day (lib/companyClock.ts → companyToday). */
export function stateOf(d: { status: string; totalCents: number; paidCents: number; dueDate: Date }, today: Date): DocumentState {
  if (d.status === "DRAFT") return "draft";
  if (d.status === "VOID") return "void";
  if (d.paidCents >= d.totalCents) return "paid";
  if (d.dueDate.getTime() < today.getTime()) return "overdue";
  return d.paidCents > 0 ? "part" : "open";
}

export const AGE_BUCKETS = ["Not due", "1–30 days", "31–60 days", "61–90 days", "Over 90 days"] as const;

/** How late something due on `due` is on `today`, as an index into AGE_BUCKETS. */
function ageBucket(due: Date, today: Date): number {
  const late = Math.floor((today.getTime() - due.getTime()) / 86_400_000);
  return late <= 0 ? 0 : late <= 30 ? 1 : late <= 60 ? 2 : late <= 90 ? 3 : 4;
}

type AgedRow = { party: string; partyId: string | null; buckets: number[]; totalCents: number };
export type Aged = { rows: AgedRow[]; buckets: number[]; totalCents: number };

/** What is still open, by who owes it (or is owed it), in age columns; the largest first. */
export function ageing(
  open: Array<{ party: string; partyId: string | null; dueDate: Date; openCents: number }>,
  today: Date
): Aged {
  const rows = new Map<string, AgedRow>();
  const buckets = AGE_BUCKETS.map(() => 0);
  for (const d of open) {
    const key = d.partyId ?? d.party.toLowerCase();
    const row = rows.get(key) ?? { party: d.party, partyId: d.partyId, buckets: AGE_BUCKETS.map(() => 0), totalCents: 0 };
    const b = ageBucket(d.dueDate, today);
    row.buckets[b] += d.openCents;
    row.totalCents += d.openCents;
    buckets[b] += d.openCents;
    rows.set(key, row);
  }
  return {
    rows: [...rows.values()].sort((a, b) => b.totalCents - a.totalCents || a.party.localeCompare(b.party)),
    buckets,
    totalCents: buckets.reduce((s, x) => s + x, 0),
  };
}
