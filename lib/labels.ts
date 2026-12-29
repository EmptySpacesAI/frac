import { Prisma } from "@prisma/client";
import { onOneSnapshot, type TenantDb, type WorkspaceDb } from "@/lib/db";
import { signedBalanceCents } from "@/lib/accounts";
import { STATEMENT_ENTRY_SQL } from "@/lib/balances";
import { lockForEdit } from "@/lib/journal";
import { booksLockedThrough, isLocked, lockedMessage } from "@/lib/lock";
import { RECLASS_PREFIX } from "@/lib/reclassify";
import { Refused, fail, type Result } from "@/lib/result";
import { VISIBLE_TRANSACTIONS } from "@/lib/transactions";
import type { ColumnRow } from "@/lib/reports";
import { LABEL_KINDS, LABEL_WORDS, NO_LABEL, type LabelKind, type LabelOption } from "@/lib/labelKinds";

// Classes, locations and tags: what a company sorts its transactions by besides
// the account. One class and one location at most per transaction, any number
// of tags. They sit on the Transaction, not its journal entry: a rebuild
// deletes and rewrites the entry (lib/rebuild.ts) and leaves the transaction.
//
// None of them changes a booked amount. A class or a location does move money
// between the columns of the P&L by class, so those two are refused on a
// transaction in the closed period, like any edit that would change a figure
// already reported; tags, which no statement reads, are not.

const asKind = (kind: string): LabelKind => {
  const found = LABEL_KINDS.find((k) => k === kind);
  if (!found) throw new Error(`Unknown label kind ${kind}`);
  return found;
};

/** Every label, by kind and name; the archived ones only when asked for. */
export async function listLabels(db: TenantDb, opts: { archived?: boolean } = {}): Promise<LabelOption[]> {
  const rows = await db.label.findMany({
    where: opts.archived ? {} : { isArchived: false },
    select: { id: true, kind: true, name: true, isArchived: true },
  });
  return rows
    // Field by field: a spread would carry the extended client's symbol
    // properties, which can't go to the browser.
    .map((r) => ({ id: r.id, kind: asKind(r.kind), name: r.name, isArchived: r.isArchived }))
    .sort((a, b) => LABEL_KINDS.indexOf(a.kind) - LABEL_KINDS.indexOf(b.kind) || a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
}

/** How many transactions on the lists carry each label. */
export async function labelCounts(db: TenantDb): Promise<Map<string, number>> {
  const [classes, locations, tags] = await Promise.all([
    db.transaction.groupBy({ by: ["classId"], where: { AND: [VISIBLE_TRANSACTIONS, { classId: { not: null } }] }, _count: { _all: true } }),
    db.transaction.groupBy({ by: ["locationId"], where: { AND: [VISIBLE_TRANSACTIONS, { locationId: { not: null } }] }, _count: { _all: true } }),
    db.transactionTag.groupBy({ by: ["labelId"], where: { transaction: VISIBLE_TRANSACTIONS }, _count: { _all: true } }),
  ]);
  return new Map([
    ...classes.map((r) => [r.classId!, r._count._all] as const),
    ...locations.map((r) => [r.locationId!, r._count._all] as const),
    ...tags.map((r) => [r.labelId, r._count._all] as const),
  ]);
}

// ── The lists ───────────────────────────────────────────────────────────────

const LABEL_NAME_MAX = 60;
/** Of one kind, archived ones aside: a picker's worth, and a P&L's worth of columns. */
const MAX_LABELS_PER_KIND = 200;

function cleanName(raw: string): string {
  const name = raw.replace(/\s+/g, " ").trim();
  if (!name) throw new Refused("Give it a name.");
  if (name.length > LABEL_NAME_MAX) throw new Refused(`Keep the name to ${LABEL_NAME_MAX} characters.`);
  return name;
}

const isNameClash = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

type SameName = { name: string; isArchived: boolean } | undefined;

/** The one of this kind already called `name`, whatever the capitals; `exceptId` is the one being renamed. */
async function sameName(db: TenantDb, kind: LabelKind, name: string, exceptId?: string): Promise<SameName> {
  return (await db.label.findMany({ where: { kind, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { name: true, isArchived: true } })).find(
    (l) => l.name.toLowerCase() === name.toLowerCase()
  );
}

/** The refusal for a name already taken: an archived one is brought back, not made again. */
function nameTaken(kind: LabelKind, name: string, same: SameName): { ok: false; error: string } {
  const word = LABEL_WORDS[kind].one;
  return {
    ok: false,
    error: same?.isArchived
      ? `There is an archived ${word} called ${same.name}. Restore it instead.`
      : `There is already a ${word} called ${same?.name ?? name}.`,
  };
}

export async function createLabel(
  db: WorkspaceDb,
  input: { kind: LabelKind; name: string }
): Promise<{ ok: true; id: string; name: string } | { ok: false; error: string }> {
  try {
    const name = cleanName(input.name);
    if ((await db.label.count({ where: { kind: input.kind, isArchived: false } })) >= MAX_LABELS_PER_KIND) {
      throw new Refused(`That's ${MAX_LABELS_PER_KIND} ${LABEL_WORDS[input.kind].many} already. Archive some first.`);
    }
    try {
      const made = await db.label.create({ data: { kind: input.kind, name }, select: { id: true } });
      return { ok: true, id: made.id, name };
    } catch (e) {
      if (isNameClash(e)) return nameTaken(input.kind, name, await sameName(db, input.kind, name));
      throw e;
    }
  } catch (e) {
    return fail(e);
  }
}

/**
 * A new name everywhere at once, reports of closed years included: the amounts
 * stay where they were. On a `tx` as well, for a caller making it one change
 * with another: a refusal there is the caller's to throw, to roll both back.
 */
export async function renameLabel(db: TenantDb, id: string, raw: string): Promise<Result> {
  try {
    const name = cleanName(raw);
    const label = await db.label.findUnique({ where: { id }, select: { kind: true } });
    if (!label) throw new Refused("That one is gone. Reload the page.");
    const kind = asKind(label.kind);
    // Looked for before the write, not once it has failed: inside a
    // transaction a refused write leaves nothing more that can be asked.
    const same = await sameName(db, kind, name, id);
    if (same) return nameTaken(kind, name, same);
    try {
      await db.label.update({ where: { id }, data: { name } });
    } catch (e) {
      // Taken in the moment since the look.
      if (isNameClash(e)) return nameTaken(kind, name, undefined);
      throw e;
    }
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Archived: out of the pickers, still on the transactions and the reports that
 * have it. There is no delete, which would silently move a year's money to
 * Unassigned. On a `tx` as well, as renameLabel is.
 */
export async function archiveLabel(db: TenantDb, id: string, archived: boolean): Promise<Result> {
  try {
    const { count } = await db.label.updateMany({ where: { id }, data: { isArchived: archived } });
    if (count === 0) throw new Refused("That one is gone. Reload the page.");
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

// ── On the transactions ─────────────────────────────────────────────────────

type LabelChange = {
  transactionIds: string[];
  /** Undefined leaves it, null takes it off. */
  classId?: string | null;
  locationId?: string | null;
  addTagIds?: string[];
  removeTagIds?: string[];
};

/** What one call may touch: the page's own rows and then some. */
export const MAX_LABELLED_AT_ONCE = 500;

/**
 * Sets the class, the location and the tags of one transaction or many. Rows in
 * the closed period keep their class and location; how many were left is in
 * `lockedRows`. When that is all there was to do, or it is one row, it is refused.
 */
export async function setLabels(
  db: WorkspaceDb,
  change: LabelChange
): Promise<{ ok: true; changed: number; lockedRows: number } | { ok: false; error: string }> {
  const ids = [...new Set(change.transactionIds)];
  const add = [...new Set(change.addTagIds ?? [])];
  const remove = [...new Set(change.removeTagIds ?? [])].filter((id) => !add.includes(id));
  const one = { classId: change.classId, locationId: change.locationId };
  if (ids.length === 0) return { ok: false, error: "Pick some transactions first." };
  if (ids.length > MAX_LABELLED_AT_ONCE) return { ok: false, error: `That's more than ${MAX_LABELLED_AT_ONCE} transactions at once.` };
  if (one.classId === undefined && one.locationId === undefined && add.length === 0 && remove.length === 0) {
    return { ok: false, error: "Nothing to change." };
  }
  try {
    return await db.$tx(async (tx) => {
      await lockForEdit(tx, { transactionIds: ids });
      const rows = await tx.transaction.findMany({
        where: { AND: [{ id: { in: ids } }, VISIBLE_TRANSACTIONS] },
        select: { id: true, date: true, classId: true, locationId: true, tags: { select: { labelId: true } } },
      });
      if (rows.length !== ids.length) {
        throw new Refused(ids.length === 1 ? "That transaction is gone. Reload the page." : "Some of those transactions are gone. Reload the page.");
      }
      // Each label must be ours (`tx` finds no other company's), of the kind its place
      // takes, and not archived.
      const wanted: Array<[string, LabelKind]> = [
        ...(one.classId ? [[one.classId, "CLASS"] as [string, LabelKind]] : []),
        ...(one.locationId ? [[one.locationId, "LOCATION"] as [string, LabelKind]] : []),
        ...add.map((id) => [id, "TAG"] as [string, LabelKind]),
      ];
      const found = new Map((await tx.label.findMany({ where: { id: { in: wanted.map(([id]) => id) } } })).map((l) => [l.id, l]));
      for (const [id, kind] of wanted) {
        const label = found.get(id);
        if (!label || label.kind !== kind) throw new Refused(`That ${LABEL_WORDS[kind].one} is gone. Reload the page.`);
        if (label.isArchived) throw new Refused(`${label.name} is archived. Restore it first.`);
      }

      const lockedThrough = await booksLockedThrough(tx);
      const changed = new Set<string>();
      const locked = new Set<string>();
      for (const column of ["classId", "locationId"] as const) {
        const value = one[column];
        if (value === undefined) continue;
        const differing = rows.filter((r) => r[column] !== value);
        const open = differing.filter((r) => !isLocked(r.date, lockedThrough));
        for (const r of differing) (open.includes(r) ? changed : locked).add(r.id);
        if (open.length) await tx.transaction.updateMany({ where: { id: { in: open.map((r) => r.id) } }, data: { [column]: value } });
      }
      const missing = rows.flatMap((r) => add.filter((id) => !r.tags.some((t) => t.labelId === id)).map((labelId) => ({ transactionId: r.id, labelId })));
      const gone = rows.filter((r) => r.tags.some((t) => remove.includes(t.labelId)));
      if (missing.length) await tx.transactionTag.createMany({ data: missing, skipDuplicates: true });
      if (gone.length) await tx.transactionTag.deleteMany({ where: { transactionId: { in: gone.map((r) => r.id) }, labelId: { in: remove } } });
      for (const m of missing) changed.add(m.transactionId);
      for (const r of gone) changed.add(r.id);
      // One row is all or nothing, or "Saved" would be half true; of many, the open ones are done.
      if (lockedThrough && locked.size > 0 && (changed.size === 0 || ids.length === 1)) throw new Refused(lockedMessage(lockedThrough));
      return { ok: true as const, changed: changed.size, lockedRows: locked.size };
    });
  } catch (e) {
    return fail(e);
  }
}

/**
 * Hands one transaction's labels to the row that takes its place, inside the
 * caller's transaction and with both rows locked: a pending charge that settled
 * under a new id, a hand-added row merged into the bank's. What the other row
 * already has of its own stays. One in the closed period takes the tags alone,
 * as in setLabels, unless the row it replaces is in there too: its class is in
 * the figures already reported, and dropping it would be what changes them.
 */
export async function moveLabels(tx: TenantDb, fromId: string, toId: string): Promise<void> {
  const select = { date: true, classId: true, locationId: true, tags: { select: { labelId: true } } } as const;
  const [from, to] = await Promise.all([
    tx.transaction.findUnique({ where: { id: fromId }, select }),
    tx.transaction.findUnique({ where: { id: toId }, select }),
  ]);
  if (!from || !to || (!from.classId && !from.locationId && from.tags.length === 0)) return;
  const lockedThrough = await booksLockedThrough(tx);
  if (!isLocked(to.date, lockedThrough) || isLocked(from.date, lockedThrough)) {
    await tx.transaction.update({
      where: { id: toId },
      data: { classId: to.classId ?? from.classId, locationId: to.locationId ?? from.locationId },
    });
  }
  if (from.tags.length) {
    await tx.transactionTag.createMany({ data: from.tags.map((t) => ({ transactionId: toId, labelId: t.labelId })), skipDuplicates: true });
    await tx.transactionTag.deleteMany({ where: { transactionId: fromId } });
  }
  await tx.transaction.update({ where: { id: fromId }, data: { classId: null, locationId: null } });
}

/** A Transactions filter by label ids; NO_LABEL is the rows with no class, or no location. */
export function labelFilter(f: { classId?: string; locationId?: string; tagId?: string }): Prisma.TransactionWhereInput {
  const one = (id: string) => (id === NO_LABEL ? null : id);
  return {
    ...(f.classId ? { classId: one(f.classId) } : {}),
    ...(f.locationId ? { locationId: one(f.locationId) } : {}),
    ...(f.tagId ? { tags: { some: { labelId: f.tagId } } } : {}),
  };
}

/** Why there is no such report: for a download and an assistant; the page says it with a link. */
export const NO_ACCRUAL_BY_LABEL =
  "Classes and locations are set on transactions, and an accrual profit & loss is made of invoices and bills, which have neither. Ask for it on the cash basis.";

// ── The P&L by class or by location ─────────────────────────────────────────

export type LabelledProfitAndLoss = {
  /** The classes or locations with money in the period, by name, then Unassigned (id null), always last. */
  columns: Array<{ id: string | null; name: string }>;
  income: ColumnRow[];
  expense: ColumnRow[];
  totals: { income: number[]; expense: number[]; net: number[] };
  /** Of the Unassigned column's net income, what no transaction is behind: entries written by hand, depreciation, mileage. */
  noTransactionCents: number;
};

/**
 * The P&L with a column per class, or per location. Every line of the plain P&L
 * is in exactly one column, so they add up to it: the same entries
 * (STATEMENT_ENTRY_SQL), grouped once more.
 *
 * The label is the transaction's, so an entry has the one of the transaction it
 * books. A reversal, and a correcting entry that reclassifies a closed line,
 * have no transaction of their own and go with the one they correct, or a
 * reversed sale would stay in Retail and come off Unassigned. An entry with
 * none at all (written by hand, depreciation, mileage, stock going out) is
 * Unassigned, and the report says how much.
 *
 * Cash basis: on accrual the figures come from invoices and bills, which have
 * no class.
 */
export async function profitAndLossByLabel(
  db: TenantDb,
  from: Date,
  to: Date,
  kind: "CLASS" | "LOCATION"
): Promise<LabelledProfitAndLoss> {
  const column = Prisma.raw(kind === "CLASS" ? `t."classId"` : `t."locationId"`);
  const { rows, accounts, labels } = await onOneSnapshot(db, async (tx) => ({
    rows: await tx.$queryRaw<Array<{ accountId: string; labelId: string | null; noTransaction: boolean; debit: bigint; credit: bigint }>>`
      SELECT jl."accountId", ${column} AS "labelId", t."id" IS NULL AS "noTransaction",
             SUM(jl."debitCents") AS debit, SUM(jl."creditCents") AS credit
      FROM "JournalLine" jl
      JOIN "JournalEntry" je ON je."workspaceId" = current_workspace_id() AND je."id" = jl."journalEntryId"
      JOIN "Account" a ON a."workspaceId" = current_workspace_id() AND a."id" = jl."accountId" AND a."type" IN ('INCOME', 'EXPENSE')
      LEFT JOIN "JournalEntry" ro ON ro."workspaceId" = current_workspace_id() AND ro."id" = je."reversesId"
      LEFT JOIN "JournalLine" moved ON moved."workspaceId" = current_workspace_id() AND moved."id" = CASE
        WHEN COALESCE(ro."clientReference", je."clientReference") LIKE ${`${RECLASS_PREFIX}%`}
        THEN split_part(COALESCE(ro."clientReference", je."clientReference"), ':', 2) END
      LEFT JOIN "Transaction" own ON own."workspaceId" = current_workspace_id() AND own."journalEntryId" = je."id"
      LEFT JOIN "Transaction" reversed ON reversed."workspaceId" = current_workspace_id() AND reversed."journalEntryId" = ro."id"
      LEFT JOIN "Transaction" corrected ON corrected."workspaceId" = current_workspace_id() AND corrected."journalEntryId" = moved."journalEntryId"
      LEFT JOIN "Transaction" t ON t."workspaceId" = current_workspace_id() AND t."id" = COALESCE(own."id", reversed."id", corrected."id")
      WHERE jl."workspaceId" = current_workspace_id() AND ${STATEMENT_ENTRY_SQL} AND je."date" >= ${from} AND je."date" <= ${to}
      GROUP BY 1, 2, 3`,
    accounts: await tx.account.findMany({ where: { type: { in: ["INCOME", "EXPENSE"] } }, select: { id: true, code: true, name: true, type: true } }),
    labels: await tx.label.findMany({ where: { kind }, select: { id: true, name: true } }),
  }));

  const used = new Set(rows.map((r) => r.labelId));
  const columns: LabelledProfitAndLoss["columns"] = [
    ...labels.filter((l) => used.has(l.id)).sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" })),
    { id: null, name: "Unassigned" },
  ];
  const at = new Map(columns.map((c, i) => [c.id, i]));
  let noTransactionCents = 0;
  const section = (type: "INCOME" | "EXPENSE"): ColumnRow[] =>
    accounts
      .filter((a) => a.type === type)
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((a) => {
        const amounts = columns.map(() => 0);
        for (const r of rows) {
          if (r.accountId !== a.id) continue;
          const cents = signedBalanceCents(type, Number(r.debit), Number(r.credit));
          amounts[at.get(r.labelId) ?? columns.length - 1] += cents;
          if (r.noTransaction) noTransactionCents += type === "INCOME" ? cents : -cents;
        }
        return { id: a.id, code: a.code, name: a.name, amounts, total: amounts.reduce((s, x) => s + x, 0) };
      })
      .filter((r) => r.amounts.some((x) => x !== 0));
  const income = section("INCOME");
  const expense = section("EXPENSE");
  const sum = (rs: ColumnRow[]) => columns.map((_, i) => rs.reduce((s, r) => s + r.amounts[i], 0));
  const totals = { income: sum(income), expense: sum(expense) };
  return { columns, income, expense, totals: { ...totals, net: totals.income.map((v, i) => v - totals.expense[i]) }, noTransactionCents };
}
