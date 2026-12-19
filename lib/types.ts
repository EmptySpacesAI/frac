export const ACCOUNT_TYPES = ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

const NORMAL_BALANCES = ["DEBIT", "CREDIT"] as const;
export type NormalBalance = (typeof NORMAL_BALANCES)[number];

export const TXN_SOURCES = [
  "MANUAL",
  "BREX_CARD",
  "BREX_CASH",
  "MEOW_CHECKING",
  "WISE_BALANCE",
  "CSV",
  "RAMP_CARD",
  "RAMP_PAYMENT",
  "MERCURY_CHECKING",
  "MERCURY_CARD",
  "SIMPLEFIN",
] as const;
export type TxnSource = (typeof TXN_SOURCES)[number];

const SOURCE_LABEL: Record<TxnSource, string> = {
  MANUAL: "Manual",
  BREX_CARD: "Brex card",
  BREX_CASH: "Brex checking",
  MEOW_CHECKING: "Meow checking",
  WISE_BALANCE: "Wise",
  CSV: "Statement",
  RAMP_CARD: "Ramp card",
  RAMP_PAYMENT: "Ramp card payment",
  MERCURY_CHECKING: "Mercury",
  MERCURY_CARD: "Mercury IO card",
  SIMPLEFIN: "SimpleFIN",
};

export function sourceLabel(s: string | null | undefined): string {
  if (!s) return "Manual";
  // An unknown source shows as itself rather than passing for a manual entry (L13).
  return (SOURCE_LABEL as Record<string, string>)[s] ?? s;
}

/** Narrows a stored `type` string, throwing on a value the chart can't hold (L13). */
export function asAccountType(v: string): AccountType {
  if (!isAccountType(v)) throw new Error(`Unknown account type "${v}"`);
  return v;
}

function isAccountType(v: unknown): v is AccountType {
  return typeof v === "string" && (ACCOUNT_TYPES as readonly string[]).includes(v);
}
