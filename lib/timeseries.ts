import type { TenantDb } from "@/lib/db";
import { isCashAccount } from "@/lib/accounts";
import { startOfMonth, monthKey } from "@/lib/period";
import { STATEMENT_ENTRY_SQL } from "@/lib/balances";

export interface MonthlyFlowPoint {
  month: Date;
  incomeCents: number;
  expenseCents: number;
  netCents: number;
}

interface Row {
  ym: string;
  income_cents: bigint | number | null;
  expense_cents: bigint | number | null;
}

/** How far back both series go: a year of months, the current one included. */
const MONTHS = 12;

/**
 * One row per calendar month for the last twelve (oldest first),
 * zero-filled for gaps. Income is credit-normal; Expense is debit-normal.
 */
export async function monthlyFlow(
  db: TenantDb,
  now: Date = new Date()
): Promise<MonthlyFlowPoint[]> {
  const start = startOfMonth(now, -(MONTHS - 1));

  // Prisma's Postgres tables and columns are camelCase, so every identifier
  // is double-quoted. je.date is a UTC `timestamp`, so to_char buckets by
  // UTC month — the same month boundaries monthKey() draws on the (UTC) box.
  // SUM over integers comes back as bigint; the Number() below handles it.
  // No workspace filter: RLS scopes all three tables to the caller's workspace.
  const rows = await db.$queryRaw<Row[]>`
    SELECT
      to_char(je."date", 'YYYY-MM') AS ym,
      SUM(CASE WHEN a."type" = 'INCOME'  THEN (jl."creditCents" - jl."debitCents") ELSE 0 END) AS income_cents,
      SUM(CASE WHEN a."type" = 'EXPENSE' THEN (jl."debitCents"  - jl."creditCents") ELSE 0 END) AS expense_cents
    FROM "JournalLine" jl
    JOIN "Account" a       ON a."workspaceId" = current_workspace_id() AND a."id" = jl."accountId"
    JOIN "JournalEntry" je ON je."workspaceId" = current_workspace_id() AND je."id" = jl."journalEntryId"
    WHERE jl."workspaceId" = current_workspace_id() AND je."date" >= ${start} AND ${STATEMENT_ENTRY_SQL}
    GROUP BY ym
    ORDER BY ym
  `;

  const byYm = new Map<string, { income: number; expense: number }>();
  for (const r of rows) {
    byYm.set(r.ym, {
      income: Number(r.income_cents ?? 0),
      expense: Number(r.expense_cents ?? 0),
    });
  }

  const out: MonthlyFlowPoint[] = [];
  for (let i = 0; i < MONTHS; i++) {
    const d = startOfMonth(start, i);
    const v = byYm.get(monthKey(d)) ?? { income: 0, expense: 0 };
    out.push({
      month: d,
      incomeCents: v.income,
      expenseCents: v.expense,
      netCents: v.income - v.expense,
    });
  }
  return out;
}

export interface CashPoint {
  month: Date;
  /** Cash at the end of the month; for the current month, cash now. */
  cashCents: number;
}

/**
 * Cash on hand at each month end for the last twelve months (oldest first),
 * the current month's point being today's balance — so the last point is the
 * Overview's cash-on-hand figure. Cash is what isCashAccount says it is (the
 * banks, Wise's per-currency band and clearing), debit-normal.
 */
export async function cashByMonth(db: TenantDb, now: Date = new Date()): Promise<CashPoint[]> {
  const start = startOfMonth(now, -(MONTHS - 1));

  // Every asset account's movement by month, from the beginning: the opening
  // balance is the sum of everything before `start`. Filtered to cash here
  // rather than in SQL, since Wise's codes are allocated on demand
  // (isCashAccount, lib/accounts.ts) — this way it is one query.
  const rows = await db.$queryRaw<Array<{ code: string; isCash: boolean; ym: string; delta: bigint | number | null }>>`
    SELECT a."code" AS code, a."isCash" AS "isCash", to_char(je."date", 'YYYY-MM') AS ym,
      SUM(jl."debitCents" - jl."creditCents") AS delta
    FROM "JournalLine" jl
    JOIN "Account" a       ON a."workspaceId" = current_workspace_id() AND a."id" = jl."accountId"
    JOIN "JournalEntry" je ON je."workspaceId" = current_workspace_id() AND je."id" = jl."journalEntryId"
    WHERE jl."workspaceId" = current_workspace_id() AND a."type" = 'ASSET'
    GROUP BY a."code", a."isCash", ym
  `;

  const byYm = new Map<string, number>();
  for (const r of rows) {
    if (!isCashAccount(r)) continue;
    byYm.set(r.ym, (byYm.get(r.ym) ?? 0) + Number(r.delta ?? 0));
  }

  const startKey = monthKey(start);
  const thisKey = monthKey(now);
  let running = 0;
  let later = 0;
  for (const [ym, delta] of byYm) {
    if (ym < startKey) running += delta;
    // Dated after this month: in the cash-on-hand total, so in the last point.
    else if (ym > thisKey) later += delta;
  }

  const out: CashPoint[] = [];
  for (let i = 0; i < MONTHS; i++) {
    const d = startOfMonth(start, i);
    running += byYm.get(monthKey(d)) ?? 0;
    out.push({ month: d, cashCents: running + (i === MONTHS - 1 ? later : 0) });
  }
  return out;
}
