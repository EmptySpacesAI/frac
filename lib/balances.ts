import { Prisma } from "@prisma/client";
import type { TenantDb } from "@/lib/db";
import { ACCRUAL_ACCOUNTS, accrualPostings, type Basis } from "@/lib/accrual";
import { RETAINED_EARNINGS_CODE, signedBalanceCents } from "@/lib/accounts";
import { RECLASS_PREFIX } from "@/lib/reclassify";
import { addDays } from "@/lib/period";
import { asAccountType, type AccountType } from "@/lib/types";

export type AccountBalance = {
  id: string;
  code: string;
  name: string;
  description: string | null;
  type: AccountType;
  currency: string;
  /** A bank account (lib/accounts.ts → isCashAccount). */
  isCash: boolean;
  isArchived: boolean;
  /** Its tax category (lib/taxForms.ts), for an income or expense account that has one. */
  taxLine: string | null;
  debitCents: number;
  creditCents: number;
  // Signed using normal-balance convention.
  signedCents: number;
};

// The statements close every year themselves: income and expense open each
// fiscal year at zero, and earlier years' net income is retained earnings
// (sweep S4). A closing entry booked by hand — a person or their CPA moving
// the year's income and expense onto 3900 — would close it a second time: on
// Dec 31 the closed year's P&L read zero, on Jan 1 retained earnings doubled
// and this year's earnings sank by the same amount (A6-22, re-sweep #3). So
// every statement and ledger figure leaves such entries out, and the Journal
// lists them, marked. Each entry balances, so nothing stops tying.
//
// Only what is unmistakably a closing entry (re-sweep #4, #5, #6): typed by
// hand (no transaction behind it, not a reclassification), nothing on it but
// 3900 and income or expense, both present — lines with an amount; a 0/0 line
// from older data doesn't count either way — and dated on the fiscal year's
// edge, its last day or its first (Dec 31 or Jan 1 for a calendar year). Whole entries are left out, so one that also moves other
// equity (the 3950 clean-up folded in) is NOT one: leaving it out would drop
// that move too. It counts, closes the year twice, and the Journal says to
// book the equity move as its own entry. A prior-period
// adjustment booked mid-year, or anything touching a bank, stays in the
// statements. A reversal is judged by what it reverses, not its own date: the
// reversal of a closing entry is left out with it, and one of an ordinary
// entry counts whenever it's dated.
const CLOSING_ENTRIES = Prisma.sql`
  WITH closing AS (
    SELECT ce."id" FROM "JournalEntry" ce
    WHERE ce."workspaceId" = current_workspace_id() AND ce."reversesId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "Transaction" ct WHERE ct."workspaceId" = current_workspace_id() AND ct."journalEntryId" = ce."id")
      AND (ce."clientReference" IS NULL OR ce."clientReference" NOT LIKE ${`${RECLASS_PREFIX}%`})
      AND EXISTS (SELECT 1 FROM (VALUES (ce."date"), (ce."date" + INTERVAL '1 day')) AS edge(d)
                  WHERE EXTRACT(DAY FROM edge.d) = 1
                    AND EXTRACT(MONTH FROM edge.d) = COALESCE(
                      (SELECT ws."fiscalYearStartMonth" FROM "WorkspaceSettings" ws WHERE ws."workspaceId" = current_workspace_id() AND ws."workspaceId" = ce."workspaceId"), 1))
      AND EXISTS (SELECT 1 FROM "JournalLine" rl JOIN "Account" ra ON ra."workspaceId" = current_workspace_id() AND ra."id" = rl."accountId"
                  WHERE rl."workspaceId" = current_workspace_id() AND rl."journalEntryId" = ce."id" AND ra."code" = ${RETAINED_EARNINGS_CODE}
                    AND (rl."debitCents" > 0 OR rl."creditCents" > 0))
      AND EXISTS (SELECT 1 FROM "JournalLine" pl JOIN "Account" pa ON pa."workspaceId" = current_workspace_id() AND pa."id" = pl."accountId"
                  WHERE pl."workspaceId" = current_workspace_id() AND pl."journalEntryId" = ce."id" AND pa."type" IN ('INCOME', 'EXPENSE')
                    AND (pl."debitCents" > 0 OR pl."creditCents" > 0))
      AND NOT EXISTS (SELECT 1 FROM "JournalLine" ol JOIN "Account" oa ON oa."workspaceId" = current_workspace_id() AND oa."id" = ol."accountId"
                      WHERE ol."workspaceId" = current_workspace_id() AND ol."journalEntryId" = ce."id" AND oa."code" <> ${RETAINED_EARNINGS_CODE}
                        AND oa."type" NOT IN ('INCOME', 'EXPENSE')
                        AND (ol."debitCents" > 0 OR ol."creditCents" > 0))
  )
  SELECT "id" FROM closing
  UNION
  SELECT r."id" FROM "JournalEntry" r WHERE r."workspaceId" = current_workspace_id() AND r."reversesId" IN (SELECT "id" FROM closing)`;

/**
 * A hand-typed closing entry that also moves other equity (the 3950 clean-up
 * folded in): it can't be left out of the statements whole without dropping
 * that move, so CLOSING_ENTRIES above does not take it. It counts, and closes
 * the year a second time; the Journal says so on its row rather than guess
 * (re-sweep #6). The same reading of an entry as that query's, on one already
 * in hand: change the two together.
 */
export function closesTheYearAgain(
  e: {
    date: Date;
    reversesId: string | null;
    clientReference: string | null;
    transaction: unknown;
    lines: Array<{ debitCents: number; creditCents: number; account: { code: string; type: string } }>;
  },
  /** The month the fiscal year starts in (lib/settings.ts → fiscalStartMonth). */
  fiscalStart: number
): boolean {
  // The fiscal year's edge: its first day, or the day before it (Jan 1 or
  // Dec 31 on a calendar year).
  const startsYear = (d: Date) => d.getUTCDate() === 1 && d.getUTCMonth() === fiscalStart - 1;
  const onEdge = startsYear(e.date) || startsYear(addDays(e.date, 1));
  const pnl = (t: string) => t === "INCOME" || t === "EXPENSE";
  const moved = e.lines.filter((l) => l.debitCents > 0 || l.creditCents > 0);
  return (
    onEdge &&
    !e.transaction &&
    !e.reversesId &&
    !e.clientReference?.startsWith(RECLASS_PREFIX) &&
    moved.some((l) => l.account.code === RETAINED_EARNINGS_CODE) &&
    moved.some((l) => pnl(l.account.type)) &&
    moved.some((l) => l.account.code !== RETAINED_EARNINGS_CODE && l.account.type === "EQUITY") &&
    moved.every((l) => pnl(l.account.type) || l.account.type === "EQUITY")
  );
}

/** For raw queries whose JournalEntry alias is `je`: one uncorrelated subquery. */
export const STATEMENT_ENTRY_SQL = Prisma.sql`je."id" NOT IN (${CLOSING_ENTRIES})`;

/** The closing entries and their reversals, by id — what the Journal marks. */
export async function closingEntryIds(db: TenantDb): Promise<Set<string>> {
  const rows = await db.$queryRaw<Array<{ id: string }>>(CLOSING_ENTRIES);
  return new Set(rows.map((r) => r.id));
}

/** For Prisma queries: a JournalEntry filter that leaves the closing entries out. */
export async function statementEntries(db: TenantDb): Promise<Prisma.JournalEntryWhereInput> {
  const ids = await closingEntryIds(db);
  return ids.size ? { id: { notIn: [...ids] } } : {};
}

// One round-trip to aggregate every account's debit/credit totals.
// Use this from any page that needs report-style balances.
//
// Every account, archived or not: an archived account keeps its lines (that is
// why it was archived rather than deleted), and a report that dropped it would
// stop balancing by exactly that amount (H1). Pickers filter on isArchived;
// reports filter on "has a balance".
export async function accountBalances(
  db: TenantDb,
  opts: {
    from?: Date;
    to?: Date;
    basis?: Basis;
  }
): Promise<AccountBalance[]> {
  // One window of windowedBalances: the same aggregate, the same closing-entry
  // rule, the same late-account fill.
  const { window } = await windowedBalances(db, [{ key: "window", from: opts.from, to: opts.to }], opts.basis);
  return window;
}

type AccountRow = Awaited<ReturnType<TenantDb["account"]["findMany"]>>[number];

/**
 * The account list and the line sums are two reads; an account created
 * between them (a sync opening a Wise currency account and booking to it)
 * had its lines summed but no row to show them on, and the trial balance
 * read "out of balance" until a reload (A4-30). One aggregate sees whole
 * entries, so filling in the accounts it names is all a consistent report
 * needs.
 */
async function withSummedAccounts(db: TenantDb, accounts: AccountRow[], summedIds: string[]): Promise<AccountRow[]> {
  const have = new Set(accounts.map((a) => a.id));
  const missing = summedIds.filter((id) => !have.has(id));
  if (missing.length === 0) return accounts;
  const late = await db.account.findMany({ where: { id: { in: missing } } });
  return [...accounts, ...late].sort((a, b) => a.code.localeCompare(b.code));
}

type BalanceWindow = { key: string; from?: Date; to?: Date };

/**
 * Several date windows over every account in one query — the dashboard wants
 * four, the runway page six, and each used to be a full account scan of its
 * own (M39). Returns, per window key, the same shape as accountBalances.
 *
 * On the accrual basis the invoices and bills are added to the same sums
 * (lib/accrual.ts), with a row for each of the accounts only accrual has. Cash
 * is the default, and reads nothing of them.
 */
export async function windowedBalances(
  db: TenantDb,
  windows: BalanceWindow[],
  basis: Basis = "cash"
): Promise<Record<string, AccountBalance[]>> {
  const out: Record<string, AccountBalance[]> = {};
  if (windows.length === 0) return out;

  // One SUM(CASE …) pair per window. Identifiers are quoted because Prisma's
  // tables and columns are camelCase; raw SQL names the
  // workspace on every table itself (lib/db.ts → "Two layers").
  const cases = windows.map((w, i) => {
    const cond =
      w.from && w.to
        ? Prisma.sql`je."date" >= ${w.from} AND je."date" <= ${w.to}`
        : w.from
          ? Prisma.sql`je."date" >= ${w.from}`
          : w.to
            ? Prisma.sql`je."date" <= ${w.to}`
            : Prisma.sql`TRUE`;
    return Prisma.sql`
      SUM(CASE WHEN ${cond} THEN jl."debitCents" ELSE 0 END) AS ${Prisma.raw(`d${i}`)},
      SUM(CASE WHEN ${cond} THEN jl."creditCents" ELSE 0 END) AS ${Prisma.raw(`c${i}`)}`;
  });
  // When every window is bounded, so is the scan: a one-period P&L reads that
  // period's lines, not the whole ledger (re-sweep #5).
  const earliest = windows.every((w) => w.from) ? new Date(Math.min(...windows.map((w) => w.from!.getTime()))) : null;
  const latest = windows.every((w) => w.to) ? new Date(Math.max(...windows.map((w) => w.to!.getTime()))) : null;
  const outer = Prisma.sql`${earliest ? Prisma.sql`AND je."date" >= ${earliest}` : Prisma.empty} ${latest ? Prisma.sql`AND je."date" <= ${latest}` : Prisma.empty}`;
  // The account list and the sums side by side (R-M66): withSummedAccounts
  // fills in an account the sums name that the list, read first or last,
  // doesn't have.
  const [listed, rows, postings] = await Promise.all([
    db.account.findMany({ orderBy: { code: "asc" } }),
    db.$queryRaw<Array<Record<string, bigint | number | string | null>>>`
      SELECT jl."accountId" AS "accountId", ${Prisma.join(cases, ",")}
      FROM "JournalLine" jl
      JOIN "JournalEntry" je ON je."workspaceId" = current_workspace_id() AND je."id" = jl."journalEntryId"
      WHERE jl."workspaceId" = current_workspace_id() AND ${STATEMENT_ENTRY_SQL} ${outer}
      GROUP BY jl."accountId"
    `,
    basis === "accrual" ? accrualPostings(db) : [],
  ]);
  const byAccount = new Map(rows.map((r) => [String(r.accountId), r]));
  const synthetic = new Set<string>(ACCRUAL_ACCOUNTS.map((a) => a.id));
  const accounts = await withSummedAccounts(db, listed, [...byAccount.keys(), ...new Set(postings.map((p) => p.accountId).filter((id) => !synthetic.has(id)))]);

  windows.forEach((w, i) => {
    const added = new Map<string, { debit: number; credit: number }>();
    for (const p of postings) {
      if ((w.from && p.date < w.from) || (w.to && p.date > w.to)) continue;
      const a = added.get(p.accountId) ?? { debit: 0, credit: 0 };
      if (p.cents > 0) a.debit += p.cents;
      else a.credit -= p.cents;
      added.set(p.accountId, a);
    }
    out[w.key] = accounts.map((a) => {
      const r = byAccount.get(a.id);
      const debitCents = Number(r?.[`d${i}`] ?? 0) + (added.get(a.id)?.debit ?? 0);
      const creditCents = Number(r?.[`c${i}`] ?? 0) + (added.get(a.id)?.credit ?? 0);
      const t = asAccountType(a.type);
      return {
        id: a.id,
        code: a.code,
        name: a.name,
        description: a.description,
        type: t,
        currency: a.currency,
        isCash: a.isCash,
        isArchived: a.isArchived,
        taxLine: a.taxLine,
        debitCents,
        creditCents,
        signedCents: signedBalanceCents(t, debitCents, creditCents),
      };
    });
    if (basis === "cash") return;
    for (const s of ACCRUAL_ACCOUNTS) {
      const { debit, credit } = added.get(s.id) ?? { debit: 0, credit: 0 };
      // Their rows are one running figure each, not a ledger: what moved in and out again isn't shown.
      const net = debit - credit;
      const row: AccountBalance = {
        id: s.id, code: "", name: s.name, description: null, type: s.type, currency: "USD", isCash: false, isArchived: false, taxLine: null,
        debitCents: Math.max(net, 0),
        creditCents: Math.max(-net, 0),
        signedCents: signedBalanceCents(s.type, debit, credit),
      };
      const at = out[w.key].findIndex((b) => b.code > s.at);
      out[w.key].splice(at < 0 ? out[w.key].length : at, 0, row);
    }
  });
  return out;
}
