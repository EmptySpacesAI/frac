import { Prisma } from "@prisma/client";
import { RAMP_CLEARING_CODE, WISE_CLEARING_CODE, isCardCode, isCashAccount } from "@/lib/accounts";
import { companyToday } from "@/lib/companyClock";
import { formatMoney } from "@/lib/currency";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { addMonths } from "@/lib/loanMath";
import { addDays, formatDate, startOfDay } from "@/lib/period";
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

/** When the next statement likely ends: a month after the last, or the last month that is over. */
export function nextStatementEnd(last: Date | null, today: Date): Date {
  if (!last) return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0));
  const next = monthOn(last, 1);
  return next > today ? today : next;
}

/** Whether a statement after the one that ended on `last` was out by then: nobody can reconcile a month that isn't over. */
export const statementDue = (last: Date, by: Date): boolean => monthOn(last, 1) <= startOfDay(by);

/** The last day before a statement likely starts. */
export const dayBeforeStatement = (end: Date): Date => monthOn(end, -1);

// ── What is on an account ───────────────────────────────────────────────────

type StatementItem = {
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
 * An entry's transaction is the one that points at it. A matched transfer has
 * two, the second with no entry of its own: what it debits is the half that
 * came in, what it credits the half that went out (lib/transfers.ts). Both can
 * be on this account, when two accounts at one bank share it, and are two
 * items then: the bank has two rows.
 */
function itemsSql(a: StatementAccount): Prisma.Sql {
  const inOut =
    a.currency === "USD"
      ? Prisma.sql`SUM(jl."debitCents" - jl."creditCents")`
      : Prisma.sql`SUM(CASE WHEN upper(jl."nativeCurrency") = ${a.currency}
                        THEN COALESCE(jl."nativeDebitCents", 0) - COALESCE(jl."nativeCreditCents", 0) ELSE 0 END)`;
  return Prisma.sql`
    side AS (
      SELECT jl."journalEntryId" AS "entryId", own."id" AS "ownId", own."transferPairId",
             CASE WHEN own."transferPairId" IS NOT NULL THEN sign(jl."debitCents" - jl."creditCents") END AS "way",
             ${inOut} AS "netIn"
      FROM "JournalLine" jl
      LEFT JOIN "Transaction" own ON own."workspaceId" = current_workspace_id() AND own."journalEntryId" = jl."journalEntryId"
      WHERE jl."workspaceId" = current_workspace_id() AND jl."accountId" = ${a.id} AND own."isPending" IS NOT TRUE
      GROUP BY 1, 2, 3, 4 HAVING ${inOut} <> 0
    ),
    item AS (
      SELECT CASE WHEN t."id" IS NULL THEN 'e:' || je."id" ELSE 't:' || t."id" END AS "key",
             COALESCE(t."date", je."date") AS "date",
             COALESCE(t."description", je."memo", 'Journal entry') AS "description",
             ${a.isCard ? Prisma.sql`-side."netIn"` : Prisma.sql`side."netIn"`}::bigint AS "amountCents",
             je."id" AS "entryId"
      FROM side
      JOIN "JournalEntry" je ON je."workspaceId" = current_workspace_id() AND je."id" = side."entryId"
      LEFT JOIN "Transaction" half ON half."workspaceId" = current_workspace_id() AND half."transferPairId" = side."transferPairId" AND sign(half."amountCents") = side."way"
      LEFT JOIN "Transaction" t ON t."workspaceId" = current_workspace_id() AND t."id" = COALESCE(half."id", side."ownId")
      -- A pending charge declined after its month was closed keeps its entry,
      -- and a reversal takes it off: neither was ever on a statement.
      WHERE NOT EXISTS (SELECT 1 FROM "Transaction" p WHERE p."workspaceId" = current_workspace_id() AND p."journalEntryId" = je."reversesId" AND p."isPending")
    )`;
}

/**
 * Everything on the account that a statement could have, oldest first; with
 * `through`, only what is dated on or before that day, left out by the
 * database rather than read and dropped here.
 */
async function itemsOn(db: TenantDb, a: StatementAccount, through?: Date): Promise<StatementItem[]> {
  const rows = await db.$queryRaw<Array<Omit<StatementItem, "amountCents"> & { amountCents: bigint }>>`
    WITH ${itemsSql(a)} SELECT * FROM item
    ${through ? Prisma.sql`WHERE "date" < ${dayAfter(through)}` : Prisma.empty}
    ORDER BY "date", "key"`;
  return rows.map((r) => ({ ...r, amountCents: Number(r.amountCents) }));
}

type Tick = { key: string; description: string; date: Date; amountCents: number; statement: { endDate: Date; finished: boolean } };

/**
 * Every tick on the account. Matched to its items here, not in the query:
 * Postgres has no statistics for ticks made a moment ago, took years of them
 * for one, and went through every item again for each.
 */
async function ticksOn(db: TenantDb, a: StatementAccount): Promise<Map<string, Tick>> {
  const recs = await db.statementReconciliation.findMany({ where: { accountId: a.id }, select: { id: true, endDate: true, finishedAt: true } });
  const lines = await db.statementLine.findMany({ where: { accountId: a.id }, orderBy: [{ date: "asc" }, { itemKey: "asc" }] });
  return ticksOf(recs, lines);
}

type TickLine = { reconciliationId: string; itemKey: string; description: string; date: Date; amountCents: number };

/** An account's ticks by item, from its statements and their lines. */
function ticksOf(recs: Array<{ id: string; endDate: Date; finishedAt: Date | null }>, lines: TickLine[]): Map<string, Tick> {
  const byId = new Map(recs.map((r) => [r.id, { endDate: r.endDate, finished: r.finishedAt !== null }]));
  return new Map(
    lines.flatMap((l) => {
      const statement = byId.get(l.reconciliationId);
      return statement ? [[l.itemKey, { key: l.itemKey, description: l.description, date: l.date, amountCents: l.amountCents, statement }] as const] : [];
    })
  );
}

/** What could be on a statement that ends on `endDate`: everything through it that no finished one has. */
function leftThrough(items: StatementItem[], ticks: Map<string, Tick>, endDate: Date): Array<StatementItem & { ticked: boolean }> {
  const end = dayAfter(endDate);
  return items.filter((i) => i.date < end && !ticks.get(i.key)?.statement.finished).map((i) => ({ ...i, ticked: ticks.has(i.key) }));
}

const openItems = async (db: TenantDb, a: StatementAccount, endDate: Date) => leftThrough(await itemsOn(db, a, endDate), await ticksOn(db, a), endDate);

/** The account's items through a day that no finished statement has, oldest first. */
export const unreconciledItems = openItems;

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
function changedSince(items: StatementItem[], ticks: Map<string, Tick>): ChangedItem[] {
  const byKey = new Map(items.map((i) => [i.key, i]));
  return [...ticks.values()].flatMap((t) => {
    const now = byKey.get(t.key);
    if (!t.statement.finished || (now && now.amountCents === t.amountCents && now.date < dayAfter(t.statement.endDate))) return [];
    return [{ key: t.key, description: t.description, date: t.date, amountCents: t.amountCents, statement: t.statement.endDate, now: now ? { amountCents: now.amountCents, date: now.date, entryId: now.entryId } : null }];
  });
}

// ── Reading ─────────────────────────────────────────────────────────────────

type FinishedStatement = { id: string; endDate: Date; openingCents: number; endingCents: number; finishedAt: Date; items: number };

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
  // Every reconciled account's ticks in one read, not two per account: the
  // statements are in hand already. The items stay a query each, one after
  // another: each is the account's whole history, and together they would
  // take a connection apiece from a pool of ten.
  const reconciled = [...new Set(recs.filter((r) => r.finishedAt).map((r) => r.accountId))];
  const lines = reconciled.length
    ? await db.statementLine.findMany({
        where: { accountId: { in: reconciled } },
        orderBy: [{ date: "asc" }, { itemKey: "asc" }],
        select: { accountId: true, reconciliationId: true, itemKey: true, description: true, date: true, amountCents: true },
      })
    : [];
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
      changed: finished.length > 0 ? changedSince(await itemsOn(db, account), ticksOf(mine, lines.filter((l) => l.accountId === account.id))) : [],
    });
  }
  return out;
}

type StatementWork = {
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
  const [previous, onAccount, ticks, onIt] = await Promise.all([
    db.statementReconciliation.findFirst({
      where: { accountId: account.id, finishedAt: { not: null }, endDate: { lt: rec.endDate } },
      orderBy: { endDate: "desc" },
      select: { endDate: true },
    }),
    itemsOn(db, account),
    ticksOn(db, account),
    rec.finishedAt
      ? db.statementLine
          .findMany({ where: { reconciliationId: id }, orderBy: [{ date: "asc" }, { itemKey: "asc" }] })
          .then((ls) => ls.map((l) => ({ key: l.itemKey, date: l.date, description: l.description, amountCents: l.amountCents, entryId: "", ticked: true })))
      : null,
  ]);
  const items = onIt ?? leftThrough(onAccount, ticks, rec.endDate);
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
    changed: changedSince(onAccount, ticks),
  };
}

// ── Doing it ────────────────────────────────────────────────────────────────

// An account's first statement has every year before it on it.
const WRITE_WAIT = { maxWait: 10_000, timeout: 30_000 };

/** The account's row held until the transaction ends: one change at a time to its statements. NO KEY: a sync booking to it doesn't wait. */
async function holdAccount(tx: TenantDb, accountId: string): Promise<StatementAccount> {
  await tx.$queryRaw`SELECT 1 FROM "Account" WHERE "Account"."workspaceId" = current_workspace_id() AND "id" = ${accountId} FOR NO KEY UPDATE`;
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

type Ticks = {
  on?: string[];
  off?: string[];
  /** Everything dated on or before this day, but for what `except` lists. */
  through?: Date;
  except?: string[];
};

/**
 * Ticks items as on the statement, or takes the tick off. What is not (or no
 * longer) there to tick is passed over without a word: a single tick doesn't
 * redraw the page, so what stuck shows the next time it loads. `only`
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
      const items = (await openItems(tx, account, rec.endDate)).filter((i) => !i.ticked && !except.has(i.key) && (on.has(i.key) || (until && i.date < until)));
      await keepLines(tx, id, account.id, items);
    }, WRITE_WAIT);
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
      const ticked = (await openItems(tx, account, rec.endDate)).filter((i) => i.ticked);
      const difference = rec.endingCents - rec.openingCents - ticked.reduce((s, i) => s + i.amountCents, 0);
      if (difference !== 0) {
        throw new Refused(`It is ${formatMoney(Math.abs(difference), account.currency)} off the statement. It can be finished when the difference is zero.`);
      }
      await tx.statementLine.deleteMany({ where: { reconciliationId: id } });
      await keepLines(tx, id, account.id, ticked);
      await tx.statementReconciliation.update({ where: { id }, data: { finishedAt: new Date() } });
    }, WRITE_WAIT);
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

export const transactionItem = (id: string) => `t:${id}`;
export const entryItem = (id: string) => `e:${id}`;

/**
 * Hands an item's tick to the one that takes its place, on one account or on
 * every one, inside the transaction that replaces it: a typed payment merged
 * into the bank's copy, a row filed onto a bank that then matches that bank's
 * own, a correction folded into its line. Where both are ticked, the finished
 * statement's tick is the one kept. With both on finished ones, the old stays
 * behind: the books had it twice where the bank had it once, and changedSince
 * then says so. The accounts are held first, as in every change to a
 * statement: one being finished right now would write the old item's tick back.
 */
export async function moveTick(tx: TenantDb, from: string, to: string, accountId?: string): Promise<void> {
  await tx.$queryRaw`
    SELECT 1 FROM "Account" WHERE "Account"."workspaceId" = current_workspace_id() AND "id" IN (SELECT "accountId" FROM "StatementLine" WHERE "StatementLine"."workspaceId" = current_workspace_id() AND "itemKey" IN (${from}, ${to}))
      ${accountId ? Prisma.sql`AND "id" = ${accountId}` : Prisma.empty}
    ORDER BY "id" FOR NO KEY UPDATE`;
  const ticks = await tx.statementLine.findMany({
    where: { itemKey: { in: [from, to] }, accountId },
    select: { accountId: true, itemKey: true, reconciliation: { select: { finishedAt: true } } },
  });
  for (const old of ticks.filter((t) => t.itemKey === from)) {
    const there = ticks.find((t) => t.itemKey === to && t.accountId === old.accountId);
    if (there?.reconciliation.finishedAt && old.reconciliation.finishedAt) continue;
    // One of the two goes: the one on the statement under way.
    if (there) await tx.statementLine.deleteMany({ where: { accountId: old.accountId, itemKey: there.reconciliation.finishedAt ? from : to } });
    if (!there?.reconciliation.finishedAt) await tx.statementLine.updateMany({ where: { accountId: old.accountId, itemKey: from }, data: { itemKey: to } });
  }
}

/** "First Bank, Nov 30, 2026" for Activity. */
export async function statementLabel(db: TenantDb, id: string): Promise<string> {
  const r = await db.statementReconciliation.findUnique({ where: { id }, select: { endDate: true, account: { select: { name: true } } } });
  return r ? `${r.account.name}, ${formatDate(r.endDate)}` : "a statement";
}
