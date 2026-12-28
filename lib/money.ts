// All amounts persisted as integer cents. Helpers below convert at the edges.

// Rounds half away from zero on both sides: Math.round(-1.5) is -1, which would
// turn a typed "-0.015" into a different cent from "0.015" (L17).
export function toCents(dollars: number): number {
  const cents = Math.round(Math.abs(dollars) * 100);
  return dollars < 0 ? -cents : cents;
}

/**
 * A dollar amount typed by a person, in cents — or null when it isn't one.
 * "1,234.50", "$1234.5", "-12" and "(12.00)" read as you'd expect; "12abc",
 * "1.234,50", "1e5" and "10.005" are refused rather than quietly turned into
 * a different amount (L3: three dialogs each had a parseFloat that did).
 * `allowNegative` for a balance, which can be overdrawn; amounts in the entry
 * dialogs are positive with a direction beside them.
 */
export function parseMoneyInput(raw: string, opts: { allowNegative?: boolean } = {}): number | null {
  let s = raw.trim().replace(/\s+/g, "");
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.startsWith("-") || s.startsWith("−")) {
    negative = !negative;
    s = s.slice(1);
  }
  s = s.replace(/^\$/, "");
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(s)) return null;
  const cents = toCents(Number(s.replace(/,/g, "")));
  if (!Number.isSafeInteger(cents)) return null;
  if (negative && !opts.allowNegative) return null;
  return negative ? -cents : cents;
}

/**
 * What a dialog adds up while a person is still typing: the amount in cents,
 * or 0 for an empty or malformed field (the field itself is marked).
 */
export function amountOrZero(raw: string): number {
  return parseMoneyInput(raw) ?? 0;
}

/**
 * Cents as the text an amount field starts with ("1234.50"): no symbol and no
 * grouping, so it reads back through parseMoneyInput unchanged.
 */
export function dollarsInput(cents: number): string {
  return (cents / 100).toFixed(2);
}

// Built once: Intl.NumberFormat with options is ~20–50 µs per construction,
// which on a 20k-line ledger render is seconds of CPU (M40).
const USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

// signed: a minus instead of the ledger's parentheses; "always" adds a plus to
// money in as well, for a change or a net ("+$1,200.00"). Zero has no sign.
export function formatUSD(cents: number, opts?: { signed?: boolean | "always" }): string {
  const negative = cents < 0;
  const formatted = USD.format(Math.abs(cents) / 100);
  if (opts?.signed === "always" && cents > 0) return "+" + formatted;
  if (opts?.signed) return (negative ? "−" : "") + formatted;
  return negative ? `(${formatted})` : formatted;
}
