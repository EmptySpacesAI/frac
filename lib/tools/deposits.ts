import { pickBankLine } from "@/lib/accounts";
import { containsPhrase, normalizeText, searchText } from "@/lib/categorize/normalize";
import { INFLOW_VENDORS } from "@/lib/categorize/vendors";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { recategorizeLine } from "@/lib/journalEdits";
import { booksLockedThrough, isLocked } from "@/lib/lock";
import { clearingAccountOf, TAXES_OWED } from "@/lib/tools/accounts";
import type { ToolDef } from "@/lib/tools/formats";
import { toolPrefix } from "@/lib/tools/read";

// The bank's side of an imported sale or payroll. A payout filed as income, or
// a payroll's withdrawal filed as wages, counts what the import booked a second
// time: the bank's row belongs on the tool's clearing account instead, where
// the two cancel. The categorizer can't know that a company imports (the vendor
// table files "STRIPE TRANSFER" as revenue, and for a company that doesn't
// import it is right), so this finds those rows, and moves the ones the person
// picks. Moving teaches the rule every other category pick does, so the tool's
// next payouts go to clearing on their own.

const DAY = 86_400_000;
const daysFrom = (d: Date, days: number) => new Date(d.getTime() + days * DAY);
/** How far around the imported days to look: payouts land after the sale, and a payroll is collected before the pay day. */
const LOOK = { sales: { before: 0, after: 10 }, payroll: { before: 5, after: 3 } };
/** Over a weekend and a holiday, a payout is this late at most. One later still pays out sales from after the import. */
const PAYOUT_DAYS = 4;
export const MAX_MOVED = 300;

export type BankRow = {
  lineId: string;
  date: string;
  description: string;
  cents: number;
  /** Where it is filed now, and where it belongs. */
  from: string;
  to: string;
  /** Why it can't be moved here. */
  stuck: "closed" | "split" | null;
  /** Most likely for sales from before the first imported day or after the last, which nothing else books. */
  outside: boolean;
};
export type ToolBank = {
  clearing: { id: string; code: string; name: string };
  /** What is left on the clearing account, as the tool's side: still to come for sales, still owed for a payroll. Below zero, the bank has moved more than was imported. */
  leftCents: number;
  rows: BankRow[];
  /** What is in the books twice: the rows above, but for the ones outside. */
  twiceCents: number;
};

type Found = Omit<BankRow, "to"> & { toId: string; learn: boolean };

/** Words that say a deposit from a processor isn't a payout: a refund from them, a loan. */
const NOT_A_PAYOUT = INFLOW_VENDORS[0].unless ?? [];
const FEE = /\b(fees?|invoice|billing|subscription)\b/;
const TAX = /\b(tax|taxes)\b/;

/** `search` is what the person says their bank writes, when it isn't the tool's name ("BANKCARD DEP"). */
async function find(db: TenantDb, tool: ToolDef, search?: string | null) {
  const imported = { clientReference: { startsWith: toolPrefix(tool.id) } };
  const [span, clearing] = await Promise.all([
    db.journalEntry.aggregate({ where: { ...imported, reversedBy: { is: null } }, _min: { date: true }, _max: { date: true } }),
    clearingAccountOf(db, tool),
  ]);
  const first = span._min.date;
  if (!first || !clearing) return null;
  const last = span._max.date!;
  const sales = tool.kind === "sales";
  const look = LOOK[tool.kind];

  // A payroll's taxes leave the bank on their own, for an amount the import knows.
  const taxLines = sales
    ? []
    : await db.journalLine.findMany({ where: { memo: TAXES_OWED, journalEntry: imported, account: { type: "LIABILITY" } }, select: { accountId: true, creditCents: true, account: { select: { code: true, name: true } } } });
  const taxes = taxLines[0] && { id: taxLines[0].accountId, code: taxLines[0].account.code, name: taxLines[0].account.name };
  const taxCents = new Set(taxLines.map((l) => Number(l.creditCents)));

  const typed = normalizeText(search ?? "");
  const phrases = typed.length >= 3 ? [typed] : tool.bank;
  const [txns, lockedThrough] = await Promise.all([
    db.transaction.findMany({
      where: {
        date: { gte: daysFrom(first, -look.before), lt: daysFrom(last, look.after + 1) },
        amountCents: sales ? { gt: 0 } : { lt: 0 },
        isPending: false,
        isIgnored: false,
        transferPairId: null,
        // Every word of one phrase is in it; which rows really say it is decided below, on whole words.
        OR: phrases.map((p) => ({ AND: p.split(" ").map((w) => ({ description: { contains: w, mode: "insensitive" as const } })) })),
        journalEntry: { is: { reversesId: null, reversedBy: { is: null }, lines: { some: { account: { type: sales ? "INCOME" : "EXPENSE" } } } } },
      },
      orderBy: [{ date: "asc" }, { id: "asc" }],
      select: {
        date: true,
        description: true,
        source: true,
        amountCents: true,
        journalEntry: {
          select: {
            lines: { select: { id: true, debitCents: true, creditCents: true, account: { select: { code: true, name: true, type: true, isCash: true } } } },
          },
        },
      },
    }),
    booksLockedThrough(db, { view: true }),
  ]);

  const rows = txns.flatMap((t): Found[] => {
    const text = searchText(t.description);
    if (!phrases.some((p) => containsPhrase(text, p))) return [];
    if (sales ? NOT_A_PAYOUT.some((w) => containsPhrase(text, w)) : FEE.test(text)) return [];
    const lines = (t.journalEntry?.lines ?? []).map((l) => ({ ...l, debitCents: Number(l.debitCents), creditCents: Number(l.creditCents) }));
    const bank = pickBankLine(t.source, lines, Number(t.amountCents));
    const counted = lines.filter((l) => l !== bank && l.account.type === (sales ? "INCOME" : "EXPENSE"));
    if (counted.length === 0) return [];
    const total = Math.abs(Number(t.amountCents));
    // Told by its words, or else by its amount, which teaches nothing: the bank writes both the same way.
    const says = !sales && !!taxes && TAX.test(text);
    const isTax = says || (!sales && !!taxes && taxCents.has(total));
    const to = isTax ? taxes! : clearing;
    return [
      {
        lineId: counted[0].id,
        date: t.date.toISOString().slice(0, 10),
        description: t.description,
        cents: counted.reduce((n, l) => n + Math.abs(l.debitCents - l.creditCents), 0),
        from: `${counted[0].account.code} ${counted[0].account.name}`,
        stuck: isLocked(t.date, lockedThrough) ? "closed" : lines.length !== 2 ? "split" : null,
        outside: sales && (t.date < daysFrom(first, 1) || t.date >= daysFrom(last, PAYOUT_DAYS + 1)),
        toId: to.id,
        learn: !isTax || says,
      },
    ];
  });
  // What a rule may not sweep along: the bank's rows from before anything was imported.
  const since = sales ? daysFrom(first, 1) : daysFrom(first, -look.before);
  return { clearing, taxes, since, rows };
}

/** What a tool's clearing account has left on it, and the bank's rows that count an import a second time. */
export async function toolBank(db: TenantDb, tool: ToolDef, search?: string | null): Promise<ToolBank | null> {
  const found = await find(db, tool, search);
  if (!found) return null;
  const { clearing, taxes, rows } = found;
  const sum = await db.journalLine.aggregate({ where: { accountId: clearing.id }, _sum: { debitCents: true, creditCents: true } });
  const debit = Number(sum._sum.debitCents ?? 0) - Number(sum._sum.creditCents ?? 0);
  return {
    clearing,
    leftCents: tool.kind === "sales" ? debit : -debit || 0,
    rows: rows.map(({ toId, learn: _, ...r }) => ({ ...r, to: toId === clearing.id ? clearing.name : taxes!.name })),
    twiceCents: rows.filter((r) => !r.outside).reduce((n, r) => n + r.cents, 0),
  };
}

/**
 * Moves the picked rows to where they belong, each as a category pick is
 * (lib/journalEdits.ts): refused in a closed period, and learned. The ids come
 * from the browser, so only rows this finds itself are moved.
 */
export async function moveToClearing(
  db: WorkspaceDb,
  tool: ToolDef,
  lineIds: string[],
  search?: string | null
): Promise<{ ok: true; moved: number; more: number } | { ok: false; error: string }> {
  const found = await find(db, tool, search);
  const picked = new Set(lineIds);
  const rows = (found?.rows ?? []).filter((r) => picked.has(r.lineId) && !r.stuck).slice(0, MAX_MOVED);
  if (!found || rows.length === 0) return { ok: false, error: "Those bank transactions have been changed since. Reload the page." };
  let moved = 0;
  let more = 0;
  for (const r of rows) {
    const done = await recategorizeLine(db, r.lineId, r.toId, { learn: r.learn });
    if (!done.ok) return { ok: false, error: moved ? `${done.error} ${moved} of ${rows.length} were moved before that.` : done.error };
    moved++;
    // The rule sweeps up uncategorized rows from the same counterparty. Ones
    // from before the first import pay out sales nothing else books: they go back.
    const swept = done.undo?.swept ?? [];
    // A picked one swept up is only one of them, reached before its turn.
    more += swept.filter((s) => !picked.has(s.id)).length;
    for (const from of new Set(swept.map((s) => s.from))) {
      const { count } = await db.journalLine.updateMany({
        where: {
          id: { in: swept.filter((s) => s.from === from).map((s) => s.id) },
          accountId: r.toId,
          journalEntry: { date: { lt: found.since } },
        },
        data: { accountId: from },
      });
      more -= count;
    }
  }
  return { ok: true, moved, more };
}
