// Currency handling for the multi-currency (Wise) accounts.
//
// The books have one reporting currency — USD — and every JournalLine's
// debit/creditCents is in USD. A foreign-currency line carries its own amount
// alongside, in that currency's minor units, which is what this file is for.

// Minor-unit exponents that are NOT 2. Everything else defaults to 2, so
// `toMinorUnits(1500, "JPY")` is 1500 and not 150000 — Wise will hand us a JPY
// balance quite happily and `x * 100` would be a silent 100x error.
// Source: ISO 4217.
const MINOR_UNITS: Record<string, number> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0,
  PYG: 0, RWF: 0, UGX: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

function minorUnits(currency: string): number {
  return MINOR_UNITS[currency.toUpperCase()] ?? 2;
}

// Decimal amount → integer minor units for that currency.
export function toMinorUnits(amount: number, currency: string): number {
  return Math.round(amount * 10 ** minorUnits(currency));
}

function fromMinorUnits(units: number, currency: string): number {
  return units / 10 ** minorUnits(currency);
}

/** The decimal amount as plain text, "1500" for JPY and "12.50" for EUR — for a CSV. */
export function plainMoney(units: number, currency: string): string {
  return fromMinorUnits(units, currency).toFixed(minorUnits(currency));
}

// Converts an amount in `currency`'s minor units to USD cents at `rate`
// (USD per 1 unit of `currency`). Goes via the decimal amount because the two
// currencies can have different exponents — JPY minor units are whole yen.
export function toUsdCents(units: number, currency: string, rate: number): number {
  if (currency.toUpperCase() === "USD") return units;
  return Math.round(fromMinorUnits(units, currency) * rate * 100);
}

// One formatter per currency, built on first use (M40). `null` marks a code
// Intl doesn't know, so the fallback below isn't retried on every call.
const FORMATTERS = new Map<string, Intl.NumberFormat | null>();

function formatterFor(cur: string, digits: number): Intl.NumberFormat | null {
  if (FORMATTERS.has(cur)) return FORMATTERS.get(cur)!;
  let f: Intl.NumberFormat | null;
  try {
    f = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: cur,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  } catch {
    f = null;
  }
  FORMATTERS.set(cur, f);
  return f;
}

export function formatMoney(units: number, currency: string): string {
  const cur = currency.toUpperCase();
  const digits = minorUnits(cur);
  const negative = units < 0;
  const abs = Math.abs(fromMinorUnits(units, cur));
  // Intl throws on a currency code it doesn't know; fall back to a plain
  // number with the code appended rather than blowing up a report render.
  const formatted = formatterFor(cur, digits)?.format(abs) ?? `${abs.toFixed(digits)} ${cur}`;
  return negative ? `(${formatted})` : formatted;
}
