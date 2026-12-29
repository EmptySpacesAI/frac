import { pickBankLine, UNCATEGORIZED_CODES } from "@/lib/accounts";
import { containsPhrase, merchantKey, normalizeText, searchText } from "@/lib/categorize/normalize";
import { INFLOW_VENDORS } from "@/lib/categorize/vendors";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { recategorizeLine } from "@/lib/journalEdits";
import { likeText } from "@/lib/likeText";
import { booksLockedThrough, isLocked } from "@/lib/lock";
import { addDays, DAY_MS, toInputDate } from "@/lib/period";
import { clearingAccountOf, LINE } from "@/lib/tools/accounts";
import { reclassifiedTo } from "@/lib/reclassify";
import type { ToolDef } from "@/lib/tools/formats";
import { toolPrefix } from "@/lib/tools/read";

// The bank's side of an imported sale or payroll. A payout filed as income, or
// a payroll's withdrawal filed as wages, counts what the import booked a second
// time: the bank's row belongs on the tool's clearing account instead, where
// the two cancel. The categorizer can't know that a company imports (the vendor
// table files "STRIPE TRANSFER" as revenue, and for a company that doesn't
// import it is right), so this finds those rows, and moves the ones the person
// picks. Moving teaches the rule any other category pick does, so the tool's
// next payouts go to clearing on their own.

const dayOf = (d: Date) => Math.floor(d.getTime() / DAY_MS);
/** Most tools pay out the next working day: over a weekend and a holiday, four days. */
const PAYOUT = { least: 1, most: 4 };
/** A payroll is collected before its pay day, and a paper check clears after it. */
const COLLECTED = { before: 5, after: 3 };
export const MAX_MOVED = 300;

type BankRow = {
  lineId: string;
  date: string;
  description: string;
  cents: number;
  /** Where it is filed now, and where it belongs. */
  from: string;
  to: string;
  /** Why it can't be moved here. */
  stuck: "closed" | "split" | null;
  /** Most likely for something that wasn't imported, and so in the books once: listed, not counted and not picked. */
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

type Account = { id: string; code: string; name: string };
type Found = Omit<BankRow, "to"> & { to: Account; key: string; learn: boolean };

/** Words that say a deposit from a processor isn't a payout: a refund from them, a loan. */
const NOT_A_PAYOUT = INFLOW_VENDORS[0].unless ?? [];
/** A payroll company's own charge, and what it pays to people who aren't on the payroll. Costs of their own. */
const NOT_PAYROLL = /\b(fees?|invoice|billing|subscription|contractors?|cnd|1099)\b/;
const TAX = /\b(tax|taxes)\b/;
const BENEFIT = /\b(401k|401 k|retirement|benefits?|insurance|hsa|fsa|garnish\w*)\b/;

/** `search` is what the person says their bank writes, when it isn't the tool's name ("BANKCARD DEP"). */
async function find(db: TenantDb, tool: ToolDef, search?: string | null) {
  const sales = tool.kind === "sales";
  const memo = LINE[tool.kind];
  const prefix = toolPrefix(tool.id);
  const [clearing, dates, lines] = await Promise.all([
    clearingAccountOf(db, tool),
    // The days something is due from: not a refund's, which can be months
    // after its sale. Told apart by the database, since a year is a line a sale.
    db.$queryRaw<Array<{ date: Date }>>`
      SELECT DISTINCT e."date" FROM "JournalEntry" e
      JOIN "JournalLine" l ON l."workspaceId" = current_workspace_id() AND l."journalEntryId" = e."id" AND l."memo" = ${memo.clearing}
      WHERE e."workspaceId" = current_workspace_id() AND e."clientReference" LIKE ${`${prefix}%`}
        AND (CASE WHEN ${sales} THEN l."debitCents" ELSE l."creditCents" END) > 0
        AND NOT EXISTS (SELECT 1 FROM "JournalEntry" r WHERE r."workspaceId" = current_workspace_id() AND r."reversesId" = e."id")`,
    sales
      ? []
      : db.journalLine.findMany({
          where: {
            memo: { in: [memo.clearing!, memo.wages!, memo.employerTaxes!, memo.benefits!, memo.taxesOwed!, memo.deductionsOwed!] },
            journalEntry: { clientReference: { startsWith: prefix }, reversedBy: { is: null } },
          },
          select: { memo: true, creditCents: true, account: { select: { id: true, code: true, name: true } } },
        }),
  ]);
  if (!clearing || dates.length === 0) return null;
  const said = (what: string | undefined) => lines.filter((l) => l.memo === what);
  const due = new Set(dates.map((d) => dayOf(d.date)));
  const { least, most } = tool.lag ?? PAYOUT;
  const near = (from: number, to: number) => {
    for (let d = from; d <= to; d++) if (due.has(d)) return true;
    return false;
  };
  const covered = (d: number) => (sales ? near(d - most, d - least) : near(d - COLLECTED.after, d + COLLECTED.before));

  const taxes: Account | undefined = said(memo.taxesOwed)[0]?.account;
  const deductions: Account | undefined = said(memo.deductionsOwed)[0]?.account;
  const centsOf = (what: string | undefined) => new Set(said(what).map((l) => Number(l.creditCents)));
  const taxCents = centsOf(memo.taxesOwed);
  const netCents = centsOf(memo.clearing);
  const deductionCents = centsOf(memo.deductionsOwed);
  const codesOf = (what: string | undefined) => said(what).map((l) => l.account.code);
  const wageCodes = new Set(["5200", ...UNCATEGORIZED_CODES, ...codesOf(memo.wages)]);
  const taxCodes = new Set(codesOf(memo.employerTaxes).filter((c) => !wageCodes.has(c)));
  const benefitCodes = new Set([...wageCodes, ...codesOf(memo.benefits)]);

  /** Where the words of a bank line send it, or null: a cost of its own, or nothing the import booked. */
  const byWords = (text: string): Account | null => {
    if (sales) return NOT_A_PAYOUT.some((w) => containsPhrase(text, w)) ? null : clearing;
    if (NOT_PAYROLL.test(text)) return null;
    if (taxes && TAX.test(text)) return taxes;
    return BENEFIT.test(text) ? (deductions ?? null) : clearing;
  };

  const typed = normalizeText(search ?? "");
  const phrases = typed.length >= 3 ? [typed] : tool.bank;
  // A loop, not Math.min(...): a year of sales is a year of days, but a search reads them all.
  let [first, last] = [Infinity, -Infinity];
  for (const d of due) [first, last] = [Math.min(first, d), Math.max(last, d)];
  const [txns, lockedThrough] = await Promise.all([
    db.transaction.findMany({
      where: {
        date: {
          gte: new Date((first - (sales ? 0 : COLLECTED.before)) * DAY_MS),
          lt: addDays(new Date(last * DAY_MS), (sales ? most + 7 : COLLECTED.after) + 1),
        },
        amountCents: sales ? { gt: 0 } : { lt: 0 },
        isPending: false,
        isIgnored: false,
        transferPairId: null,
        // Every word of one phrase is in it; which rows really say it is decided below, on whole words.
        OR: phrases.map((p) => ({ AND: p.split(" ").map((w) => ({ description: { contains: likeText(w), mode: "insensitive" as const } })) })),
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

  // One in a closed period is put right by a correcting entry, which leaves its
  // own line as it was: what counts is where the amount sits now.
  const closed = txns.filter((t) => isLocked(t.date, lockedThrough)).flatMap((t) => t.journalEntry?.lines.map((l) => l.id) ?? []);
  const corrected = await reclassifiedTo(db, closed);

  const rows = txns.flatMap((t): Found[] => {
    const text = searchText(t.description);
    if (!phrases.some((p) => containsPhrase(text, p))) return [];
    let to = byWords(text);
    if (!to) return [];
    const parts = (t.journalEntry?.lines ?? []).map((l) => ({ ...l, debitCents: Number(l.debitCents), creditCents: Number(l.creditCents) }));
    const bank = pickBankLine(t.source, parts, Number(t.amountCents));
    const counted = parts
      .filter((l) => l !== bank)
      .map((l) => ({ ...l, account: corrected.get(l.id) ?? l.account }))
      .filter((l) => l.account.type === (sales ? "INCOME" : "EXPENSE"));
    if (counted.length === 0) return [];
    const total = Math.abs(Number(t.amountCents));
    // A payroll's taxes leave the bank on their own. Not told by the words,
    // they are by an amount the import knows, or by being filed as the employer's taxes.
    const filed = counted[0].account.code;
    let byWord = true;
    if (!sales && to === clearing && taxes && !netCents.has(total) && (taxCents.has(total) || taxCodes.has(filed))) [to, byWord] = [taxes, false];
    // Filed by a person to something other than pay, and for no amount that was imported: their word stands.
    const pay =
      sales ||
      to === taxes ||
      (to === deductions ? benefitCodes.has(filed) || deductionCents.has(total) : wageCodes.has(filed) || netCents.has(total));
    return [
      {
        lineId: counted[0].id,
        date: toInputDate(t.date),
        description: t.description,
        cents: counted.reduce((n, l) => n + Math.abs(l.debitCents - l.creditCents), 0),
        from: `${counted[0].account.code} ${counted[0].account.name}`,
        stuck: isLocked(t.date, lockedThrough) ? "closed" : parts.length !== 2 ? "split" : null,
        outside: !covered(dayOf(t.date)) || !pay,
        to,
        key: merchantKey(t.description),
        learn: byWord,
      },
    ];
  });
  // A bank that writes net pay and taxes the same way: one rule can't send each to its own account.
  const goes = new Map<string, Set<string>>();
  for (const r of rows) goes.set(r.key, (goes.get(r.key) ?? new Set()).add(r.to.id));
  /**
   * Whether a rule sending this bank line to `to` would be right, going by its
   * words and by what it is filed to. A deposit split into sales, fees, tax and
   * tips is a payout all the same; one with a loan in it isn't, nor is a
   * withdrawal split between pay and taxes one or the other.
   */
  const agrees = (text: string, filed: Array<{ id: string; code: string; name: string; type: string }>, to: Account): boolean =>
    byWords(text)?.id === to.id &&
    filed.every((a) => {
      if (a.id === to.id) return true;
      if (sales) return a.type === "INCOME" || (filed.length > 1 && (a.type === "EXPENSE" || (a.type === "LIABILITY" && /\b(sales tax|tips|gift)\b/i.test(a.name))));
      return to === taxes ? a.type === "EXPENSE" : (to === deductions ? benefitCodes : wageCodes).has(a.code);
    });
  return { clearing, phrases, agrees, rows: rows.map((r) => ({ ...r, learn: r.learn && goes.get(r.key)!.size === 1 })) };
}

/** What a tool's clearing account has left on it, and the bank's rows that count an import a second time. */
export async function toolBank(db: TenantDb, tool: ToolDef, search?: string | null): Promise<ToolBank | null> {
  const found = await find(db, tool, search);
  if (!found) return null;
  const { clearing, rows } = found;
  const sum = await db.journalLine.aggregate({ where: { accountId: clearing.id }, _sum: { debitCents: true, creditCents: true } });
  const debit = Number(sum._sum.debitCents ?? 0) - Number(sum._sum.creditCents ?? 0);
  return {
    clearing,
    leftCents: tool.kind === "sales" ? debit : -debit || 0,
    rows: rows.map(({ lineId, date, description, cents, from, to, stuck, outside }) => ({ lineId, date, description, cents, from, to: to.name, stuck, outside })),
    twiceCents: rows.filter((r) => !r.outside).reduce((n, r) => n + r.cents, 0),
  };
}

/**
 * Moves the picked rows to where they belong, each as a category pick is
 * (lib/journalEdits.ts): refused in a closed period, and learned. The ids come
 * from the browser, so only rows this finds itself are moved. Each is its own
 * write, so one refused partway leaves the ones before it moved (`partial`).
 *
 * A rule files every row under its name, now and at each sync, so none is
 * learned from a name that isn't the tool's alone ("ORIG CO NAME GUSTO" is its
 * contractors' and its fees' too), nor while a row that wasn't picked is
 * uncategorized under it: one from before the first import pays out sales
 * nothing else books (`taught` false says so).
 */
export async function moveToClearing(
  db: WorkspaceDb,
  tool: ToolDef,
  lineIds: string[],
  search?: string | null
): Promise<{ ok: true; moved: number; taught: boolean } | { ok: false; error: string; partial?: { moved: number } }> {
  const found = await find(db, tool, search);
  const picked = new Set(lineIds);
  const rows = (found?.rows ?? []).filter((r) => picked.has(r.lineId) && !r.stuck).slice(0, MAX_MOVED);
  if (!found || rows.length === 0) return { ok: false, error: "Those bank transactions have been changed since. Reload the page." };
  const moving = new Set(rows.map((r) => r.lineId));
  const words = (key: string) => key.split(" ").filter(Boolean);
  const keys = [...new Set(rows.map((r) => r.key))].filter((k) =>
    // Cut to four words, a key can lose the tool's name and be any company's.
    found.phrases.some((p) => words(merchantKey(p)).length > 0 && words(merchantKey(p)).every((w) => words(k).includes(w)))
  );
  const lockedThrough = await booksLockedThrough(db);
  const others = keys.length
    ? await db.transaction.findMany({
        where: {
          amountCents: tool.kind === "sales" ? { gt: 0 } : { lt: 0 },
          OR: keys.map((k) => ({ AND: words(k).map((w) => ({ description: { contains: likeText(w), mode: "insensitive" as const } })) })),
          journalEntry: { is: { reversesId: null, reversedBy: { is: null } } },
        },
        select: {
          date: true,
          description: true,
          source: true,
          amountCents: true,
          journalEntry: { select: { lines: { select: { id: true, debitCents: true, creditCents: true, account: { select: { id: true, code: true, type: true, isCash: true, name: true } } } } } },
        },
      })
    : [];
  const teaches = new Map(keys.map((k) => [k, true]));
  const goes = new Map(rows.map((r) => [r.key, r.to]));
  for (const t of others) {
    const key = merchantKey(t.description);
    const to = goes.get(key);
    if (!to || !teaches.get(key)) continue;
    const parts = (t.journalEntry?.lines ?? []).map((l) => ({ ...l, debitCents: Number(l.debitCents), creditCents: Number(l.creditCents) }));
    const bank = pickBankLine(t.source, parts, Number(t.amountCents));
    const text = searchText(t.description);
    const side = parts.filter((l) => l !== bank);
    if (side.some((l) => moving.has(l.id))) continue;
    // Nor does one touch a closed period.
    const open = side.some((l) => UNCATEGORIZED_CODES.has(l.account.code)) && !isLocked(t.date, lockedThrough);
    const fits = found.agrees(text, side.map((l) => l.account), to) && !open;
    if (!fits) teaches.set(key, false);
  }
  let moved = 0;
  let taught = true;
  for (const r of rows) {
    const learn = r.learn && teaches.get(r.key) === true;
    const done = await recategorizeLine(db, r.lineId, r.to.id, { learn });
    // What moved before the one that was refused is in the books: said, so it is shown and recorded.
    if (!done.ok) return moved ? { ok: false, error: `${done.error} ${moved} of ${rows.length} were moved before that.`, partial: { moved } } : { ok: false, error: done.error };
    moved++;
    if (!done.learned) taught = false;
  }
  return { ok: true, moved, taught };
}
