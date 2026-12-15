// The burn baselines runway can be read against. Their own module, with no
// imports, because the runway form is a client component: importing them from
// lib/runway pulled lib/reports and lib/db into the browser, whose Prisma
// stub threw on load and took /reports/runway down (R-H1).

export type BaselineId = "lastMonth" | "3mo" | "6mo" | "12mo" | "ytd";
export const BASELINES: BaselineId[] = ["lastMonth", "3mo", "6mo", "12mo", "ytd"];

export const BASELINE_LABEL: Record<BaselineId, string> = {
  lastMonth: "Last month",
  "3mo": "Last 3 mo avg",
  "6mo": "Last 6 mo avg",
  "12mo": "Last 12 mo avg",
  ytd: "YTD avg",
};

export function isBaselineId(s: string | undefined): s is BaselineId {
  return (BASELINES as string[]).includes(s ?? "");
}
