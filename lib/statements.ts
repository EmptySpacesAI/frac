import { Prisma } from "@prisma/client";
import { RAMP_CLEARING_CODE, WISE_CLEARING_CODE, isCardCode, isCashAccount } from "@/lib/accounts";
import { companyToday } from "@/lib/companyClock";
import { formatMoney } from "@/lib/currency";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { addMonths } from "@/lib/loanMath";
import { formatDate, startOfDay } from "@/lib/period";
import { Refused, fail, type Result } from "@/lib/result";

// Reconciling an account against the statement its bank sent: a person ticks
// what is on the statement, and what was already there plus what is ticked has
// to come to the statement's balance, to the cent. It finds what a balance
// can't name: a payment booked twice, one that never reached the bank.
//
// Not lib/reconcile.ts, which compares today's books with the balance a bank's
// feed reports, and books opening balances.
//
// Nothing here changes a booked amount. Each thing on the account is one item,
// named by what a rebuild keeps: its transaction, or its journal entry when no
// transaction is behind it. A matched transfer is one entry on two banks, and
// on each it is that bank's own half, hidden or not, so ticks outlive matching
// and unmatching. A tick also keeps the amount and the day it was made with, so
// something changed or removed later is found and said (changedSince).
//
// Amounts are in the account's own currency and signed as the statement's
// balance moves: up for money into a bank, and up for a charge on a card,
// whose statement says what is owed.

export type StatementAccount = { id: string; code: string; name: string; currency: string; isCard: boolean; isArchived: boolean };

const ACCOUNT_SELECT = { id: true, code: true, name: true, type: true, currency: true, isCash: true, isArchived: true } as const;

type AccountRow = { id: string; code: string; name: string; type: string; currency: string; isCash: boolean; isArchived: boolean };

/** A bank or card account as this file reads it, or null for one that gets no statement: no bank sends one for a clearing account. */
function asStatementAccount(a: AccountRow): StatementAccount | null {
  if (a.code === WISE_CLEARING_CODE || a.code === RAMP_CLEARING_CODE) return null;
  const isCard = a.type === "LIABILITY" && isCardCode(a.code);
  if (!isCard && !(a.type === "ASSET" && isCashAccount(a))) return null;
  return { id: a.id, code: a.code, name: a.name, currency: (a.currency || "USD").toUpperCase(), isCard, isArchived: a.isArchived };
}

// ── Statement dates ─────────────────────────────────────────────────────────

/** The day a month on from another (or back): the 12th to the 12th, a month's last day to the next one's last. */
function monthOn(d: Date, months: number): Date {
  const endsMonth = addDays(d, 1).getUTCDate() === 1;
  return endsMonth ? new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months + 1, 0)) : addMonths(d, months);
}
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

/** When the next statement likely ends: a month after the last, or the last month that is over. */
export function nextStatementEnd(last: Date | null, today: Date): Date {
  if (!last) return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0));
  const next = monthOn(last, 1);
  return next > today ? today : next;
}

/** The last day before a statement likely starts. */
export const dayBeforeStatement = (end: Date): Date => monthOn(end, -1);

// ── What is on an account ───────────────────────────────────────────────────

export type StatementItem = {
  key: string;
  date: Date;
  description: string;
  amountCents: number;
  entryId: string;
};

/**
 * The account's items, as a CTE named `item`. A pending charge is none yet: a
 * statement lists what settled. Nor is an entry that moves nothing in the
 * account's own currency, like a rate difference booked in dollars alone.
 *
 * An entry's transaction is the one that points at it; for a matched transfer
 * that is one of two, and the other is this account's when the money went the
 * other way here (lib/transfers.ts pairs an outflow with an inflow).
 */
function itemsSql(a: StatementAccount): Prisma.Sql {
  const inOut =
    a.currency === "USD"
      ? Prisma.sql`SUM(jl."debitCents" - jl."creditCents")`
      : Prisma.sql`SUM(CASE WHEN upper(jl."nativeCurrency") = ${a.currency}
                        THEN COALESCE(jl."nativeDebitCents", 0) - COALESCE(jl."nativeCreditCents", 0) ELSE 0 END)`;
  return Prisma.sql`
    side AS (
      SELECT jl."journalEntryId" AS "entryId", ${inOut} AS "netIn"
      FROM "JournalLine" jl WHERE jl."accountId" = ${a.id}
      GROUP BY 1 HAVING ${inOut} <> 0
    ),
    item AS (
      SELECT CASE WHEN t."id" IS NULL THEN 'e:' || je."id" ELSE 't:' || t."id" END AS "key",
             COALESCE(t."date", je."date") AS "date",
             COALESCE(t."description", je."memo", 'Journal entry') AS "description",
             ${a.isCard ? Prisma.sql`-side."netIn"` : Prisma.sql`side."netIn"`}::bigint AS "amountCents",
             je."id" AS "entryId"
      FROM side
      JOIN "JournalEntry" je ON je."id" = side."entryId"
      LEFT JOIN "Transaction" own ON own."journalEntryId" = je."id"
      LEFT JOIN "Transaction" half ON half."transferPairId" = own."transferPairId" AND half."id" <> own."id"
        AND sign(own."amountCents") <> sign(side."netIn")
      LEFT JOIN "Transaction" t ON t."id" = COALESCE(half."id", own."id")
      WHERE own."id" IS NULL OR NOT own."isPending"
    )`;
}

type ItemRow = { key: string; date: Date; description: string; amountCents: bigint; entryId: string };
const asItem = (r: ItemRow): StatementItem => ({ key: r.key, date: r.date, description: r.description, amountCents: Number(r.amountCents), entryId: r.entryId });

/** What could be on this statement, oldest first: everything through its end date that no finished one has. */
async function openItems(db: TenantDb, a: StatementAccount, rec: { endDate: Date }): Promise<Array<StatementItem & { ticked: boolean }>> {
  const rows = await db.$queryRaw<Array<ItemRow & { ticked: boolean }>>`
    WITH ${itemsSql(a)}
    SELECT item.*, sl."itemKey" IS NOT NULL AS "ticked"
    FROM item
    LEFT JOIN "StatementLine" sl ON sl."accountId" = ${a.id} AND sl."itemKey" = item."key"
    LEFT JOIN "StatementReconciliation" r ON r."id" = sl."reconciliationId"
    WHERE item."date" < ${dayAfter(rec.endDate)} AND (sl."itemKey" IS NULL OR r."finishedAt" IS NULL)
    ORDER BY item."date", item."key"`;
  return rows.map((r) => ({ ...asItem(r), ticked: r.ticked }));
}

/** The account's items through a day that no finished statement has, oldest first. */
export const unreconciledItems = (db: TenantDb, account: StatementAccount, through: Date) => openItems(db, account, { endDate: through });

const dayAfter = (d: Date) => addDays(startOfDay(d), 1);

export type ChangedItem = {
  key: string;
  description: string;
  date: Date;
  amountCents: number;
  /** The end date of the statement it was ticked on. */
  statement: Date;
  /** What it is now; null when it is off this account altogether. */
  now: { amountCents: number; date: Date; entryId: string } | null;
};

/** What finished statements ticked that the books no longer say: gone, another amount, or dated after the statement. */
async function changedSince(db: TenantDb, a: StatementAccount): Promise<ChangedItem[]> {
  const rows = await db.$queryRaw<
    Array<{ key: string; description: string; date: Date; amountCents: bigint; statement: Date; nowCents: bigint | null; nowDate: Date | null; entryId: string | null }>
  >`
    WITH ${itemsSql(a)}
    SELECT sl."itemKey" AS "key", sl."description", sl."date", sl."amountCents", r."endDate" AS "statement",
           item."amountCents" AS "nowCents", item."date" AS "nowDate", item."entryId"
    FROM "StatementLine" sl
    JOIN "StatementReconciliation" r ON r."id" = sl."reconciliationId" AND r."finishedAt" IS NOT NULL
    LEFT JOIN item ON item."key" = sl."itemKey"
    WHERE sl."accountId" = ${a.id}
      AND (item."key" IS NULL OR item."amountCents" <> sl."amountCents" OR item."date" >= r."endDate" + INTERVAL '1 day')
    ORDER BY sl."date", sl."itemKey"`;
  return rows.map((r) => ({
    key: r.key,
    description: r.description,
    date: r.date,
    amountCents: Number(r.amountCents),
    statement: r.statement,
    now: r.entryId === null ? null : { amountCents: Number(r.nowCents), date: r.nowDate!, entryId: r.entryId },
  }));
}

// ── Reading ─────────────────────────────────────────────────────────────────

export type FinishedStatement = { id: string; endDate: Date; openingCents: number; endingCents: number; finishedAt: Date; items: number };

export type StatementStanding = {
  account: StatementAccount;
  /** The one under way, if there is one. */
  open: { id: string; endDate: Date; endingCents: number } | null;
  /** Newest first. */
  finished: FinishedStatement[];
  changed: ChangedItem[];
};

/** Every bank and card account with anything on it: what is under way, what was finished, what changed since. */
export async function statementStandings(db: TenantDb): Promise<StatementStanding[]> {
  const [accounts, recs] = await Promise.all([
    db.account.findMany({
      // Every chart has an account for each feed, used or not.
      where: { type: { in: ["ASSET", "LIABILITY"] }, OR: [{ lines: { some: {} } }, { statements: { some: {} } }] },
      select: ACCOUNT_SELECT,
      orderBy: { code: "asc" },
    }),
    db.statementReconciliation.findMany({ orderBy: { endDate: "desc" }, include: { _count: { select: { lines: true } } } }),
  ]);
  const out: StatementStanding[] = [];
  for (const row of accounts) {
    const account = asStatementAccount(row);
    if (!account) continue;
    const mine = recs.filter((r) => r.accountId === account.id);
    if (account.isArchived && mine.length === 0) continue;
    const open = mine.find((r) => r.finishedAt === null);
    const finished = mine.flatMap((r) =>
      r.finishedAt ? [{ id: r.id, endDate: r.endDate, openingCents: r.openingCents, endingCents: r.endingCents, finishedAt: r.finishedAt, items: r._count.lines }] : []
    );
    out.push({
      account,
      open: open ? { id: open.id, endDate: open.endDate, endingCents: open.endingCents } : null,
      finished,
      changed: finished.length > 0 ? await changedSince(db, account) : [],
    });
  }
  return out;
}

export type StatementWork = {
  id: string;
  account: StatementAccount;
  endDate: Date;
  openingCents: number;
  endingCents: number;
  finishedAt: Date | null;
  /** The statement this one carries on from; null for the account's first. */
  previous: Date | null;
  /** Under way: what could be on it, ticked or not. Finished: what was. */
  items: Array<StatementItem & { ticked: boolean }>;
  tickedCents: number;
  /** Statement − opening − ticked: zero is reconciled. */
  differenceCents: number;
  /** On this account's finished statements. */
  changed: ChangedItem[];
};

/** One statement, under way or finished; null when it isn't there. */
export async function statementWork(db: TenantDb, id: string): Promise<StatementWork | null> {
  const rec = await db.statementReconciliation.findUnique({ where: { id }, include: { account: { select: ACCOUNT_SELECT } } });
  const account = rec && asStatementAccount(rec.account);
  if (!rec || !account) return null;
  const [previous, changed, items] = await Promise.all([
    db.statementReconciliation.findFirst({
      where: { accountId: account.id, finishedAt: { not: null }, endDate: { lt: rec.endDate } },
      orderBy: { endDate: "desc" },
      select: { endDate: true },
    }),
    changedSince(db, account),
    rec.finishedAt
      ? db.statementLine
          .findMany({ where: { reconciliationId: id }, orderBy: [{ date: "asc" }, { itemKey: "asc" }] })
          .then((ls) => ls.map((l) => ({ key: l.itemKey, date: l.date, description: l.description, amountCents: l.amountCents, entryId: "", ticked: true })))
      : openItems(db, account, rec),
  ]);
  const tickedCents = items.reduce((s, i) => s + (i.ticked ? i.amountCents : 0), 0);
  return {
    id,
    account,
    endDate: rec.endDate,
    openingCents: rec.openingCents,
    endingCents: rec.endingCents,
    finishedAt: rec.finishedAt,
    previous: previous?.endDate ?? null,
    items,
    tickedCents,
    differenceCents: rec.endingCents - rec.openingCents - tickedCents,
    changed,
  };
}

// ── Doing it ────────────────────────────────────────────────────────────────

/** The account's row held until the transaction ends: one change at a time to its statements. */
async function holdAccount(tx: TenantDb, accountId: string): Promise<StatementAccount> {
  await tx.$queryRaw`SELECT 1 FROM "Account" WHERE "id" = ${accountId} FOR UPDATE`;
  const row = await tx.account.findUnique({ where: { id: accountId }, select: ACCOUNT_SELECT });
  const account = row && asStatementAccount(row);
  if (!account) throw new Refused("Only a bank or card account has statements to reconcile.");
  return account;
}

/** The statement and its account, both held. */
async function hold(tx: TenantDb, id: string, want: "open" | "finished") {
  const first = await tx.statementReconciliation.findUnique({ where: { id }, select: { accountId: true } });
  if (!first) throw new Refused("That statement is gone. Reload the page.");
  const account = await holdAccount(tx, first.accountId);
  const rec = await tx.statementReconciliation.findUnique({ where: { id } });
  if (!rec) throw new Refused("That statement is gone. Reload the page.");
  if (want === "open" && rec.finishedAt) throw new Refused("That statement is finished. Undo it first to change it.");
  if (want === "finished" && !rec.finishedAt) throw new Refused("That statement isn't finished.");
  return { account, rec };
}

const lastFinished = (tx: TenantDb, accountId: string) =>
  tx.statementReconciliation.findFirst({ where: { accountId, finishedAt: { not: null } }, orderBy: { endDate: "desc" } });

async function checkEnd(tx: TenantDb, accountId: string, endDate: Date): Promise<Date> {
  const day = startOfDay(endDate);
  if (Number.isNaN(day.getTime()) || day.getUTCFullYear() < 2000) throw new Refused("Pick the statement's end date.");
  if (day > (await companyToday(tx))) throw new Refused("The statement's end date hasn't come yet.");
  const last = await lastFinished(tx, accountId);
  if (last && day <= last.endDate) {
    throw new Refused(`This account is reconciled through ${formatDate(last.endDate)}. Pick a later statement, or undo that one.`);
  }
  return day;
}

const checkCents = (cents: number) => {
  if (!Number.isSafeInteger(cents)) throw new Refused("Type the balance as an amount, like 1,234.50.");
};

/** Starts a statement: its last day, and the balance printed on it. */
export async function startStatement(
  db: WorkspaceDb,
  input: { accountId: string; endDate: Date; endingCents: number }
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  try {
    return await db.$tx(async (tx) => {
      const account = await holdAccount(tx, input.accountId);
      if (account.isArchived) throw new Refused("That account is archived.");
      checkCents(input.endingCents);
      const open = await tx.statementReconciliation.findFirst({ where: { accountId: account.id, finishedAt: null }, select: { endDate: true } });
      if (open) throw new Refused(`The statement of ${formatDate(open.endDate)} is under way. Finish it or discard it first.`);
      const endDate = await checkEnd(tx, account.id, input.endDate);
      const last = await lastFinished(tx, account.id);
      const made = await tx.statementReconciliation.create({
        data: { accountId: account.id, endDate, openingCents: last?.endingCents ?? 0, endingCents: input.endingCents },
        select: { id: true },
      });
      return { ok: true as const, id: made.id };
    });
  } catch (e) {
    return fail(e);
  }
}

/** Another end date or balance for the one under way: a typing mistake. The ticks stay. */
export async function editStatement(db: WorkspaceDb, id: string, input: { endDate: Date; endingCents: number }): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      const { account } = await hold(tx, id, "open");
      checkCents(input.endingCents);
      await tx.statementReconciliation.update({ where: { id }, data: { endDate: await checkEnd(tx, account.id, input.endDate), endingCents: input.endingCents } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** More than a page has. */
export const MAX_TICKS_AT_ONCE = 2000;

export type Ticks = {
  on?: string[];
  off?: string[];
  /** Everything dated on or before this day, but for what `except` lists. */
  through?: Date;
  except?: string[];
};

/**
 * Ticks items as on the statement, or takes the tick off. What is not (or no
 * longer) there to tick is passed over: the page shows what stuck. `only`
 * first takes every tick off, so the list given is all there is.
 */
export async function tickItems(db: WorkspaceDb, id: string, t: Ticks & { only?: boolean }): Promise<Result> {
  if ((t.on?.length ?? 0) + (t.off?.length ?? 0) > MAX_TICKS_AT_ONCE) return { ok: false, error: `That's more than ${MAX_TICKS_AT_ONCE} at once.` };
  try {
    await db.$tx(async (tx) => {
      const { account, rec } = await hold(tx, id, "open");
      if (t.only) await tx.statementLine.deleteMany({ where: { reconciliationId: id } });
      else if (t.off?.length) await tx.statementLine.deleteMany({ where: { reconciliationId: id, itemKey: { in: t.off } } });
      if (!t.on?.length && !t.through) return;
      const on = new Set(t.on);
      const except = new Set(t.except);
      const until = t.through && dayAfter(t.through);
      const items = (await openItems(tx, account, rec)).filter((i) => !i.ticked && !except.has(i.key) && (on.has(i.key) || (until && i.date < until)));
      await keepLines(tx, id, account.id, items);
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

async function keepLines(tx: TenantDb, reconciliationId: string, accountId: string, items: StatementItem[]): Promise<void> {
  // In parts: a statement's first run can hold years, and a query takes 32,767 values.
  for (let i = 0; i < items.length; i += 2000) {
    await tx.statementLine.createMany({
      data: items.slice(i, i + 2000).map((x) => ({ reconciliationId, accountId, itemKey: x.key, date: x.date, description: x.description, amountCents: x.amountCents })),
    });
  }
}

/**
 * Finishes it, if what is ticked comes to the statement's balance: worked out
 * here from the books as they are, not from what the page last showed. Each
 * tick then keeps what it was finished with.
 */
export async function finishStatement(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      const { account, rec } = await hold(tx, id, "open");
      const ticked = (await openItems(tx, account, rec)).filter((i) => i.ticked);
      const difference = rec.endingCents - rec.openingCents - ticked.reduce((s, i) => s + i.amountCents, 0);
      if (difference !== 0) {
        throw new Refused(`It is ${formatMoney(Math.abs(difference), account.currency)} off the statement. It can be finished when the difference is zero.`);
      }
      await tx.statementLine.deleteMany({ where: { reconciliationId: id } });
      await keepLines(tx, id, account.id, ticked);
      await tx.statementReconciliation.update({ where: { id }, data: { finishedAt: new Date() } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** Opens the account's last finished statement again, its ticks on it. The last only: the next one's opening balance is its. */
export async function undoStatement(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      const { account, rec } = await hold(tx, id, "finished");
      const later = await tx.statementReconciliation.findFirst({ where: { accountId: account.id, endDate: { gt: rec.endDate } }, orderBy: { endDate: "desc" } });
      if (later) {
        throw new Refused(
          later.finishedAt ? `Undo the statement of ${formatDate(later.endDate)} first: it carries on from this one.` : `Discard the statement of ${formatDate(later.endDate)} first: it carries on from this one.`
        );
      }
      await tx.statementReconciliation.update({ where: { id }, data: { finishedAt: null } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** Throws the one under way out, ticks and all. Nothing in the books changes. */
export async function discardStatement(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      await hold(tx, id, "open");
      await tx.statementReconciliation.delete({ where: { id } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Hands one transaction's ticks to the row that takes its place, inside the
 * caller's transaction (lib/duplicates.ts). Where both were ticked, the old
 * row's stays behind: it was on the statement twice in these books and once at
 * the bank, which changedSince then says.
 */
export async function moveTicks(tx: TenantDb, fromId: string, toId: string): Promise<void> {
  const [from, to] = [`t:${fromId}`, `t:${toId}`];
  const there = await tx.statementLine.findMany({ where: { itemKey: to }, select: { accountId: true } });
  await tx.statementLine.updateMany({ where: { itemKey: from, accountId: { notIn: there.map((l) => l.accountId) } }, data: { itemKey: to } });
}

/** "First Bank, Nov 30, 2026" for Activity. */
export async function statementLabel(db: TenantDb, id: string): Promise<string> {
  const r = await db.statementReconciliation.findUnique({ where: { id }, select: { endDate: true, account: { select: { name: true } } } });
  return r ? `${r.account.name}, ${formatDate(r.endDate)}` : "a statement";
}
