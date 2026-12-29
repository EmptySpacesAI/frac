import { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { accountBalances } from "@/lib/balances";
import { isCashAccount, NORMAL_BALANCE, RAMP_CLEARING_CODE } from "@/lib/accounts";
import { companyToday } from "@/lib/companyClock";
import { apportion, divideRounded, formatQuantity, MAX_DOCUMENT_CENTS, MAX_QUANTITY_MILLI, QUANTITY_ONE, type Share } from "@/lib/documentMath";
import { createJournalEntry } from "@/lib/journal";
import { bookReversal } from "@/lib/journalEdits";
import { booksLockedThrough, isLocked, lockError } from "@/lib/lock";
import { manualDateError } from "@/lib/manual";
import { STOCK_PREFIX } from "@/lib/ownEntries";
import { formatDate } from "@/lib/period";
import { Refused, fail, type Result } from "@/lib/result";
import { billSettlements } from "@/lib/settlements";

// What the company has to sell, at what it cost. See docs/inventory.md.
//
// Stock is a list of movements, and what is there now is their sum: nothing
// keeps a running figure that could drift from it. Cost is a moving average
// of what had come in by the day: what goes out takes its share of that, and
// the last of it takes whatever value is left, so an empty shelf is worth
// nothing to the cent.
//
// Goods going out book an entry at once (cost of goods sold against Inventory);
// it is in the journal with every other, and undone from here. Goods coming in
// on a bill book nothing: the bill's line is filed to Inventory, so the money
// reaches that account when the bill is paid, and on accrual when it is dated.

export type MovementKind = "PURCHASE" | "SALE" | "COUNT";

const unlocked = async (tx: TenantDb, date: Date) => {
  const locked = await lockError(tx, date);
  if (locked) throw new Refused(locked);
};

// ── Items ───────────────────────────────────────────────────────────────────

type ItemInput = { name: string; sku: string | null; unitPriceCents: number; clientReference?: string };

function cleanItem(input: ItemInput) {
  const name = input.name.replace(/\s+/g, " ").trim();
  if (!name) throw new Refused("Give the item a name.");
  if (name.length > 120) throw new Refused("That name is too long: 120 characters at most.");
  const sku = input.sku?.trim() || null;
  if (sku && sku.length > 60) throw new Refused("That SKU is too long: 60 characters at most.");
  if (!Number.isInteger(input.unitPriceCents) || input.unitPriceCents < 0 || input.unitPriceCents > MAX_DOCUMENT_CENTS) throw new Refused("Give a price in dollars and cents, or 0.");
  return { name, sku, unitPriceCents: input.unitPriceCents };
}

/**
 * Whether an asset's name says it is where goods for sale wait. "Inventory" as
 * a word, or a name that is "Stock" itself ("Stock", "Stock on hand"): the
 * word alone is as often shares ("Stock Subscription Receivable", "Investment
 * in Common Stock"), and an item tied to one of those posts every purchase
 * and every cost of goods sold to it.
 */
export function isInventoryName(name: string): boolean {
  const n = name.replace(/\s+/g, " ").trim();
  if (/\b(subscriptions?|receivables?|investments?|common|preferred|reserves?)\b/i.test(n)) return false;
  return /\binventory\b/i.test(n) || /^(stock|stock (on|in) hand|stock held for (sale|resale))$/i.test(n);
}

/** The account goods wait on, or the one they cost when sold: the chart's own, else one made in its usual place. */
async function stockAccount(tx: TenantDb, which: "inventory" | "cogs"): Promise<string> {
  const all = await tx.account.findMany({ orderBy: { code: "asc" }, select: { id: true, code: true, name: true, type: true, taxLine: true, isCash: true, isArchived: true } });
  const want =
    which === "inventory"
      ? { type: "ASSET" as const, code: "1300", last: 1399, name: "Inventory", description: "Goods bought to sell, at cost, until they sell.", taxLine: null, is: (a: (typeof all)[number]) => isInventoryName(a.name) && !isCashAccount(a) }
      : { type: "EXPENSE" as const, code: "6000", last: 6099, name: "Cost of Goods Sold", description: "What the goods you sold cost you.", taxLine: "cogs", is: (a: (typeof all)[number]) => (a.taxLine === "cogs" || a.taxLine === null) && /cost of (goods|sales)|\bcogs\b/i.test(a.name) };
  const named = all.filter((a) => a.type === want.type && !a.isArchived && want.is(a));
  // One on the tax form's own line before one with none, as an imported chart's has.
  // Every asset has no tax line, so that test picks nothing among them: there, a name that says Inventory before one that says Stock.
  const found =
    named.find((a) => a.code === want.code) ??
    (which === "inventory" ? named.find((a) => /\binventory\b/i.test(a.name)) : named.find((a) => a.taxLine === want.taxLine)) ??
    named[0];
  if (found) return found.id;
  const taken = new Set(all.map((a) => a.code));
  let code = Number(want.code);
  while (taken.has(String(code)) && code <= want.last) code++;
  if (code > want.last) throw new Refused(`Add an account called ${want.name} on the Chart of accounts first.`);
  const made = await tx.account.create({
    data: { code: String(code), name: want.name, type: want.type, normalBalance: NORMAL_BALANCE[want.type], description: want.description, taxLine: want.taxLine },
    select: { id: true },
  });
  return made.id;
}

const uniqueClash = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

export async function saveItem(db: WorkspaceDb, input: ItemInput, id?: string, retried = false): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const again = async () =>
    !id && input.clientReference ? await db.item.findFirst({ where: { clientReference: input.clientReference }, select: { id: true } }) : null;
  try {
    const data = cleanItem(input);
    const before = await again();
    if (before) return await saveItem(db, input, before.id);
    return await db.$tx(async (tx) => {
      if (id) {
        const r = await tx.item.updateMany({ where: { id }, data });
        if (r.count === 0) throw new Refused("Item not found.");
        return { ok: true as const, id };
      }
      const made = await tx.item.create({
        data: { ...data, clientReference: input.clientReference ?? null, inventoryAccountId: await stockAccount(tx, "inventory"), cogsAccountId: await stockAccount(tx, "cogs") },
        select: { id: true },
      });
      return { ok: true as const, id: made.id };
    });
  } catch (e) {
    if (!uniqueClash(e)) return fail(e);
    const raced = await again();
    if (raced) return { ok: true, id: raced.id };
    // Asked of the table, not of the error: a write refused inside a scoped
    // batch doesn't say which index refused it.
    const sku = input.sku?.trim();
    if (sku && (await db.item.count({ where: { sku, ...(id ? { NOT: { id } } : {}) } })) > 0) return { ok: false, error: `Another item already has the SKU ${sku}.` };
    // Not the SKU: two first items at once each made the Inventory account,
    // and this one lost. The account is there now, so once more finds it.
    if (!id && !retried) return await saveItem(db, input, undefined, true);
    return fail(e);
  }
}

/** Deleted if nothing ever moved or was written with it, else archived: off the pickers, its history kept. */
export async function removeItem(db: WorkspaceDb, id: string): Promise<{ ok: true; mode: "deleted" | "archived" } | { ok: false; error: string }> {
  try {
    return await db.$tx(async (tx) => {
      const [item] = await lockItems(tx, [id]);
      const used = (await tx.stockMovement.count({ where: { itemId: id } })) + (await tx.invoiceLine.count({ where: { itemId: id } })) + (await tx.billLine.count({ where: { itemId: id } }));
      if (used === 0) {
        await tx.item.delete({ where: { id }, select: { id: true } });
        return { ok: true as const, mode: "deleted" as const };
      }
      const left = await onHand(tx, id);
      if (left.quantityMilli !== 0) throw new Refused(`There are still ${formatQuantity(left.quantityMilli)} of ${item.name} in stock. Count it as 0 first.`);
      await tx.item.update({ where: { id }, data: { isArchived: true }, select: { id: true } });
      return { ok: true as const, mode: "archived" as const };
    });
  } catch (e) {
    return fail(e);
  }
}

export async function restoreItem(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    const r = await db.item.updateMany({ where: { id }, data: { isArchived: false } });
    return r.count ? { ok: true } : { ok: false, error: "Item not found." };
  } catch (e) {
    return fail(e);
  }
}

// ── Moving stock ────────────────────────────────────────────────────────────

/** The items' rows, locked in id order: every movement of an item waits its turn here. */
async function lockItems(tx: TenantDb, ids: string[]) {
  const sorted = [...new Set(ids)].sort();
  await tx.$queryRaw`SELECT 1 FROM "Item" WHERE "Item"."workspaceId" = current_workspace_id() AND "id" IN (${Prisma.join(sorted)}) ORDER BY "id" FOR UPDATE`;
  const items = await tx.item.findMany({ where: { id: { in: sorted } }, select: { id: true, name: true, isArchived: true, inventoryAccountId: true, cogsAccountId: true } });
  if (items.length !== sorted.length) throw new Refused("Item not found. It may have been deleted.");
  return items;
}
type LockedItem = Awaited<ReturnType<typeof lockItems>>[number];

type OnHand = { quantityMilli: number; valueCents: number };

async function onHand(tx: TenantDb, itemId: string, through?: Date): Promise<OnHand> {
  const s = await tx.stockMovement.aggregate({ where: { itemId, ...(through ? { date: { lte: through } } : {}) }, _sum: { quantityMilli: true, costCents: true } });
  return { quantityMilli: Number(s._sum.quantityMilli ?? 0), valueCents: Number(s._sum.costCents ?? 0) };
}

/** What `quantityMilli` of it costs at the average, the last of it taking all that is left. */
export function costOf(quantityMilli: number, there: OnHand): number {
  if (quantityMilli >= there.quantityMilli) return there.valueCents;
  return divideRounded(BigInt(there.valueCents) * BigInt(quantityMilli), BigInt(there.quantityMilli));
}

/** One of them, at the average: to show, never to book with. */
export const averageCents = (there: OnHand): number => (there.quantityMilli > 0 ? divideRounded(BigInt(there.valueCents) * BigInt(QUANTITY_ONE), BigInt(there.quantityMilli)) : 0);

/**
 * What goods going out on `date` cost: the average of what had come in by
 * then, so a sale entered late isn't costed at a price paid since. The last of
 * them takes all that is left, whatever the order things were entered in.
 */
async function goingOut(tx: TenantDb, itemId: string, quantityMilli: number, date: Date): Promise<number> {
  const now = await onHand(tx, itemId);
  return quantityMilli >= now.quantityMilli ? now.valueCents : costOf(quantityMilli, await onHand(tx, itemId, date));
}

/**
 * What must hold once something moved: never less than nothing in stock, or
 * worth less than nothing, on any day, and no value without goods. Checked after the fact, inside the same
 * transaction, so there is one rule for a sale, a count, an edit and an undo.
 */
export function stockProblem(name: string, moves: Array<{ date: Date; quantityMilli: number; costCents: number }>): string | null {
  const byDay = [...moves].sort((a, b) => a.date.getTime() - b.date.getTime());
  let quantity = 0;
  let value = 0;
  for (const [i, m] of byDay.entries()) {
    quantity += m.quantityMilli;
    value += m.costCents;
    // The whole day's comings and goings count together.
    if (byDay[i + 1]?.date.getTime() === m.date.getTime()) continue;
    if (quantity < 0) {
      return `That would leave ${name} ${formatQuantity(-quantity)} short on ${formatDate(m.date)}: more going out than had come in by then. Add the stock that came in first, or count what is there.`;
    }
    if (value < 0) {
      return `That would leave ${name} worth less than nothing on ${formatDate(m.date)}: what went out around then was costed with goods this changes. Use a later date, or count what is there.`;
    }
  }
  if (quantity === 0 && value !== 0) {
    return `Some of that ${name} has gone out since, at an average cost it was part of. Count what is there instead.`;
  }
  return null;
}

async function checkStock(tx: TenantDb, item: { id: string; name: string; isArchived: boolean }): Promise<void> {
  const moves = await tx.stockMovement.findMany({ where: { itemId: item.id }, select: { date: true, quantityMilli: true, costCents: true } });
  const problem = stockProblem(item.name, moves);
  if (problem) throw new Refused(problem);
  // Goods come back to an archived item (its last invoice is voided): so does the item, or their value has no row to be on.
  if (item.isArchived && moves.reduce((s, m) => s + m.quantityMilli, 0) > 0) {
    await tx.item.update({ where: { id: item.id }, data: { isArchived: false }, select: { id: true } });
  }
}

type NewMovement = {
  date: Date;
  kind: MovementKind;
  /** Above zero in, below out. */
  quantityMilli: number;
  costCents: number;
  /** The entry's other account, when it books one: Inventory is always the one side. */
  against: string | null;
  memo: string;
  note?: string | null;
  invoiceId?: string;
  billId?: string;
  clientReference?: string | null;
};

const side = (cents: number) => (cents > 0 ? { debitCents: cents } : { creditCents: -cents });

async function move(tx: TenantDb, item: LockedItem, m: NewMovement): Promise<string> {
  const { id } = await tx.stockMovement.create({
    data: {
      itemId: item.id, date: m.date, kind: m.kind, quantityMilli: m.quantityMilli, costCents: m.costCents, note: m.note ?? null,
      invoiceId: m.invoiceId ?? null, billId: m.billId ?? null, clientReference: m.clientReference ?? null,
    },
    select: { id: true },
  });
  // Goods that cost nothing have nothing to book.
  if (m.against && m.costCents !== 0) {
    const entry = await createJournalEntry(
      {
        date: m.date,
        memo: m.memo.slice(0, 500),
        clientReference: `${STOCK_PREFIX}${id}`,
        lines: [
          { accountId: item.inventoryAccountId, ...side(m.costCents) },
          { accountId: m.against, ...side(-m.costCents) },
        ],
      },
      tx
    );
    await tx.stockMovement.update({ where: { id }, data: { journalEntryId: entry.id }, select: { id: true } });
  }
  return id;
}

async function unmove(tx: TenantDb, m: { id: string; journalEntryId: string | null }): Promise<void> {
  await tx.stockMovement.delete({ where: { id: m.id }, select: { id: true } });
  if (m.journalEntryId) await tx.journalEntry.delete({ where: { id: m.journalEntryId }, select: { id: true } });
}

/** Out of a closed period nothing can be taken: the same goods go back today, and so does their entry. */
async function moveBack(tx: TenantDb, id: string, today: Date): Promise<void> {
  const m = await tx.stockMovement.findUniqueOrThrow({
    where: { id },
    select: { itemId: true, kind: true, quantityMilli: true, costCents: true, invoiceId: true, billId: true, journalEntry: { include: { lines: true } } },
  });
  const journalEntryId = m.journalEntry ? await bookReversal(tx, m.journalEntry, today) : null;
  const back = await tx.stockMovement.create({
    data: { itemId: m.itemId, kind: m.kind, invoiceId: m.invoiceId, billId: m.billId, date: today, quantityMilli: -m.quantityMilli, costCents: -m.costCents, reversesId: id, journalEntryId },
    select: { id: true },
  });
  if (journalEntryId) await tx.journalEntry.update({ where: { id: journalEntryId }, data: { clientReference: `${STOCK_PREFIX}${back.id}` }, select: { id: true } });
}

/**
 * Goods that came in go back only while nothing has gone out, or been counted,
 * since: what did was costed at an average they were part of, so taking them
 * away leaves the rest worth something nobody paid.
 */
async function notSoldFrom(tx: TenantDb, m: { id: string; itemId: string; quantityMilli: number; createdAt: Date }, name: string): Promise<void> {
  if (m.quantityMilli < 0) return;
  const since = await tx.stockMovement.count({ where: { itemId: m.itemId, id: { not: m.id }, createdAt: { gte: m.createdAt }, OR: [{ quantityMilli: { lt: 0 } }, { kind: "COUNT" }], ...STANDING } });
  if (since > 0) throw new Refused(`${name} has gone out or been counted since, at an average cost these were part of. Undo that first, or count what is there instead.`);
}

/** Still standing: neither undone nor the undoing of another. */
const STANDING = { reversesId: null, reversedBy: { is: null } } as const;

const positive = (quantityMilli: number, what: string) => {
  if (!Number.isInteger(quantityMilli) || quantityMilli <= 0 || quantityMilli > MAX_QUANTITY_MILLI) throw new Refused(what);
};

function checkedNote(note: string | null | undefined): string | null {
  const t = note?.trim() || null;
  if (t && t.length > 500) throw new Refused("The note is too long: 500 characters at most.");
  return t;
}

type Booked = { date: Date; quantityMilli: number; costCents: number };

/**
 * One movement by hand: the shared frame of a date, a lock, a retry and the
 * check after. `again`: what a press that was booked already came to, or null
 * when this one asks for something else.
 */
async function byHand<T>(
  db: WorkspaceDb,
  input: { itemId: string; date: Date; clientReference: string },
  fn: (tx: TenantDb, item: LockedItem) => Promise<T>,
  again: (tx: TenantDb, booked: Booked) => Promise<T | null>
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    const bad = manualDateError(input.date, await companyToday(db));
    if (bad) throw new Refused(bad);
    return await db.$tx(async (tx) => {
      const [item] = await lockItems(tx, [input.itemId]);
      // Pressed twice: the second waited for the first, and finds it done.
      const booked = await tx.stockMovement.findFirst({ where: { clientReference: input.clientReference }, select: { itemId: true, date: true, quantityMilli: true, costCents: true } });
      if (booked) {
        const value = booked.itemId === item.id && booked.date.getTime() === input.date.getTime() ? await again(tx, booked) : null;
        if (value === null) throw new Refused(`It was saved the first time, as ${formatQuantity(Math.abs(booked.quantityMilli))} on ${formatDate(booked.date)}. Close this, and undo that one if it is wrong.`);
        return { ok: true as const, value };
      }
      if (item.isArchived) throw new Refused(`${item.name} is archived. Restore it first.`);
      await unlocked(tx, input.date);
      const value = await fn(tx, item);
      await checkStock(tx, item);
      return { ok: true as const, value };
    });
  } catch (e) {
    return fail(e);
  }
}

/** Where the cost of stock added by hand may come off: not money, which the bank's own rows move. */
export function stockSource(a: { type: string; code: string; isCash: boolean }): boolean {
  return !isCashAccount(a) && a.type !== "INCOME" && a.code !== RAMP_CLEARING_CODE;
}

/**
 * Goods that came in without a bill. `fromAccountId` is where what they cost
 * was filed when it was paid (an expense, usually), which the entry moves onto
 * Inventory; null when the payment was filed to Inventory in the first place.
 */
export async function addStock(
  db: WorkspaceDb,
  input: { itemId: string; date: Date; quantityMilli: number; costCents: number; fromAccountId: string | null; note?: string | null; clientReference: string }
): Promise<Result> {
  const r = await byHand(db, input, async (tx, item) => {
    positive(input.quantityMilli, "Enter how many came in.");
    if (!Number.isInteger(input.costCents) || input.costCents < 0 || input.costCents > MAX_DOCUMENT_CENTS) throw new Refused("Enter what they cost altogether, or 0.");
    if (input.fromAccountId) {
      const a = await tx.account.findUnique({ where: { id: input.fromAccountId }, select: { id: true, code: true, name: true, type: true, isCash: true, isArchived: true } });
      if (!a) throw new Refused("Pick where the cost was filed.");
      if (a.isArchived) throw new Refused(`${a.code} ${a.name} is archived.`);
      if (a.id === item.inventoryAccountId || !stockSource(a)) throw new Refused(`The cost can't come off ${a.code} ${a.name}. Pick the account the purchase was filed to, or say it is already in Inventory.`);
    }
    await move(tx, item, {
      date: input.date, kind: "PURCHASE", quantityMilli: input.quantityMilli, costCents: input.costCents, against: input.fromAccountId,
      memo: `Stock in: ${formatQuantity(input.quantityMilli)} × ${item.name}`, note: checkedNote(input.note), clientReference: input.clientReference,
    });
    return true;
  }, async (_, m) => (m.quantityMilli === input.quantityMilli && m.costCents === input.costCents ? true : null));
  return r.ok ? { ok: true } : r;
}

/** Goods sold with no invoice here: over the counter, or on another shop's site. */
export async function recordSale(
  db: WorkspaceDb,
  input: { itemId: string; date: Date; quantityMilli: number; note?: string | null; clientReference: string }
): Promise<{ ok: true; costCents: number } | { ok: false; error: string }> {
  const r = await byHand(db, input, async (tx, item) => {
    positive(input.quantityMilli, "Enter how many were sold.");
    const cost = await goingOut(tx, item.id, input.quantityMilli, input.date);
    await move(tx, item, {
      date: input.date, kind: "SALE", quantityMilli: -input.quantityMilli, costCents: -cost, against: item.cogsAccountId,
      memo: `Cost of ${formatQuantity(input.quantityMilli)} × ${item.name} sold`, note: checkedNote(input.note), clientReference: input.clientReference,
    });
    return cost;
  }, async (_, m) => (m.quantityMilli === -input.quantityMilli ? -m.costCents : null));
  return r.ok ? { ok: true, costCents: r.value } : r;
}

/** Sets what is there to what was counted. The difference is booked to cost of goods sold, at the average. */
export async function countStock(
  db: WorkspaceDb,
  input: { itemId: string; date: Date; countedMilli: number; note?: string | null; clientReference: string }
): Promise<{ ok: true; differenceMilli: number } | { ok: false; error: string }> {
  const r = await byHand(db, input, async (tx, item) => {
    if (!Number.isInteger(input.countedMilli) || input.countedMilli < 0 || input.countedMilli > MAX_QUANTITY_MILLI) throw new Refused("Enter how many are there, or 0.");
    const then = await onHand(tx, item.id, input.date);
    const difference = input.countedMilli - then.quantityMilli;
    if (difference === 0) return 0;
    if (difference > 0 && then.quantityMilli <= 0) throw new Refused(`There is no ${item.name} in stock to take a cost from. Add the stock with what it cost instead.`);
    const cost = difference < 0 ? -(await goingOut(tx, item.id, -difference, input.date)) : divideRounded(BigInt(then.valueCents) * BigInt(difference), BigInt(then.quantityMilli));
    await move(tx, item, {
      date: input.date, kind: "COUNT", quantityMilli: difference, costCents: cost, against: item.cogsAccountId,
      memo: `${item.name} counted: ${formatQuantity(Math.abs(difference))} ${difference < 0 ? "fewer" : "more"} than the books had`, note: checkedNote(input.note), clientReference: input.clientReference,
    });
    return difference;
  }, async (tx, m) => ((await onHand(tx, input.itemId, input.date)).quantityMilli === input.countedMilli ? m.quantityMilli : null));
  return r.ok ? { ok: true, differenceMilli: r.value } : r;
}

/** Takes one movement made by hand back, and its entry with it; in a closed period, both are reversed today. */
export async function undoMovement(db: WorkspaceDb, id: string): Promise<{ ok: true; mode: "deleted" | "reversed" } | { ok: false; error: string }> {
  try {
    const at = await db.stockMovement.findUnique({ where: { id }, select: { itemId: true } });
    if (!at) throw new Refused("That movement is gone. Reload the page.");
    return await db.$tx(async (tx) => {
      const [item] = await lockItems(tx, [at.itemId]);
      const m = await tx.stockMovement.findUnique({
        where: { id },
        select: { id: true, itemId: true, quantityMilli: true, createdAt: true, date: true, journalEntryId: true, reversesId: true, reversedBy: { select: { id: true } }, invoice: { select: { number: true } }, bill: { select: { vendorName: true } } },
      });
      if (!m) throw new Refused("That movement is gone. Reload the page.");
      if (m.invoice) throw new Refused(`It went out on ${m.invoice.number}. Change or void that invoice, and the stock follows.`);
      if (m.bill) throw new Refused(`It came in on the bill from ${m.bill.vendorName}. Change or delete that bill, and the stock follows.`);
      if (m.reversesId || m.reversedBy) throw new Refused("It has been undone already.");
      await notSoldFrom(tx, m, item.name);
      const closed = isLocked(m.date, await booksLockedThrough(tx));
      if (closed) {
        const today = await companyToday(tx);
        await unlocked(tx, today);
        await moveBack(tx, m.id, today);
      } else await unmove(tx, m);
      await checkStock(tx, item);
      return { ok: true as const, mode: closed ? ("reversed" as const) : ("deleted" as const) };
    });
  } catch (e) {
    return fail(e);
  }
}

// ── Invoices and bills ──────────────────────────────────────────────────────

type DocumentRef = { invoiceId: string; billId?: undefined } | { billId: string; invoiceId?: undefined };

/**
 * Makes an invoice's or a bill's stock what its lines say, inside the caller's
 * transaction, with the document's row already locked and its day open. What
 * hasn't changed is left alone, so fixing a typo doesn't cost the goods again.
 * Goods on a bill that have been sold from can't come off it, or be fewer; a
 * corrected price goes to what is left of them, as a moving average has it.
 */
async function sync(tx: TenantDb, doc: DocumentRef, date: Date, wanted: Map<string, { quantityMilli: number; costCents: number | null }>, label: string): Promise<void> {
  const there = await tx.stockMovement.findMany({ where: { ...doc, ...STANDING }, select: { id: true, itemId: true, createdAt: true, date: true, quantityMilli: true, costCents: true, journalEntryId: true } });
  if (there.length === 0 && wanted.size === 0) return;
  const items = await lockItems(tx, [...there.map((m) => m.itemId), ...wanted.keys()]);
  const kept = new Set<string>();
  for (const m of there) {
    const w = wanted.get(m.itemId);
    if (w && w.quantityMilli === m.quantityMilli && m.date.getTime() === date.getTime() && (w.costCents === null || w.costCents === m.costCents)) kept.add(m.itemId);
    else if (doc.billId) {
      if (!w || w.quantityMilli < m.quantityMilli) await notSoldFrom(tx, m, items.find((i) => i.id === m.itemId)!.name);
      if (!w) {
        await unmove(tx, m);
        continue;
      }
      // The same row, so what has gone out since still counts as since. It booked nothing to change.
      await tx.stockMovement.update({ where: { id: m.id }, data: { date, quantityMilli: w.quantityMilli, costCents: w.costCents! }, select: { id: true } });
      kept.add(m.itemId);
    } else await unmove(tx, m);
  }
  for (const item of items) {
    const w = wanted.get(item.id);
    if (w && !kept.has(item.id)) {
      if (item.isArchived) throw new Refused(`${item.name} is archived. Restore it under Inventory first.`);
      const out = w.quantityMilli < 0;
      await move(tx, item, {
        date, kind: out ? "SALE" : "PURCHASE", quantityMilli: w.quantityMilli,
        costCents: w.costCents ?? -(await goingOut(tx, item.id, -w.quantityMilli, date)),
        against: out ? item.cogsAccountId : null,
        memo: `Cost of ${formatQuantity(Math.abs(w.quantityMilli))} × ${item.name} on ${label}`, ...doc,
      });
    }
    await checkStock(tx, item);
  }
}

function add(m: Map<string, { quantityMilli: number; costCents: number | null }>, itemId: string, quantityMilli: number, costCents: number | null) {
  const w = m.get(itemId);
  m.set(itemId, { quantityMilli: (w?.quantityMilli ?? 0) + quantityMilli, costCents: costCents === null ? null : (w?.costCents ?? 0) + costCents });
}

/** What an issued invoice sold leaves stock on its date, at cost. A draft moves nothing. */
export async function syncInvoiceStock(tx: TenantDb, invoiceId: string): Promise<void> {
  const i = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { number: true, date: true, lines: { where: { itemId: { not: null } }, select: { itemId: true, quantityMilli: true } } } });
  const wanted = new Map<string, { quantityMilli: number; costCents: number | null }>();
  for (const l of i.lines) add(wanted, l.itemId!, -l.quantityMilli, null);
  await sync(tx, { invoiceId }, i.date, wanted, i.number ?? "an invoice");
}

/** What a bill bought comes into stock on its date, at what the lines say. Nothing is booked: the bill's own line is filed to Inventory. */
export async function syncBillStock(tx: TenantDb, billId: string): Promise<void> {
  const b = await tx.bill.findUniqueOrThrow({ where: { id: billId }, select: { vendorName: true, date: true, lines: { where: { itemId: { not: null } }, select: { itemId: true, quantityMilli: true, amountCents: true } } } });
  const wanted = new Map<string, { quantityMilli: number; costCents: number | null }>();
  for (const l of b.lines) add(wanted, l.itemId!, l.quantityMilli!, l.amountCents);
  await sync(tx, { billId }, b.date, wanted, `a bill from ${b.vendorName}`);
}

/** Puts back everything an invoice or a bill moved: it is being voided or deleted. `closed`: its day is in closed books, so as of today. */
export async function returnStock(tx: TenantDb, doc: DocumentRef, closed: boolean): Promise<void> {
  const there = await tx.stockMovement.findMany({ where: { ...doc, ...STANDING }, select: { id: true, itemId: true, journalEntryId: true, quantityMilli: true, createdAt: true } });
  if (there.length === 0) return;
  const items = await lockItems(tx, there.map((m) => m.itemId));
  const today = closed ? await companyToday(tx) : null;
  if (today) await unlocked(tx, today);
  for (const m of there) await notSoldFrom(tx, m, items.find((i) => i.id === m.itemId)!.name);
  for (const m of there) await (today ? moveBack(tx, m.id, today) : unmove(tx, m));
  for (const item of items) await checkStock(tx, item);
}

// ── Reading it ──────────────────────────────────────────────────────────────

type ItemRow = {
  id: string;
  name: string;
  sku: string | null;
  unitPriceCents: number;
  isArchived: boolean;
  inventoryAccountId: string;
  quantityMilli: number;
  /** What is there, at cost. */
  valueCents: number;
};

export async function listItems(db: TenantDb, where: Prisma.ItemWhereInput = {}): Promise<ItemRow[]> {
  const [items, sums] = await Promise.all([
    db.item.findMany({ where, orderBy: [{ name: "asc" }, { id: "asc" }], select: { id: true, name: true, sku: true, unitPriceCents: true, isArchived: true, inventoryAccountId: true } }),
    db.stockMovement.groupBy({ by: ["itemId"], _sum: { quantityMilli: true, costCents: true } }),
  ]);
  const there = new Map(sums.map((s) => [s.itemId, s._sum]));
  return items.map((i) => ({
    id: i.id, name: i.name, sku: i.sku, unitPriceCents: i.unitPriceCents, isArchived: i.isArchived, inventoryAccountId: i.inventoryAccountId,
    quantityMilli: Number(there.get(i.id)?.quantityMilli ?? 0),
    valueCents: Number(there.get(i.id)?.costCents ?? 0),
  }));
}

type InventoryTie = {
  stockCents: number;
  cashCents: number;
  accrualCents: number;
  /** Bills whose goods are paid for by money filed to some other account, and how much of it. */
  misfiled: Array<{ billId: string; vendorName: string; cents: number }>;
};

/**
 * The stock's cost beside what the balance sheet has on its accounts. On
 * accrual the two agree; on cash the books run behind by bills not yet paid,
 * and by payments that were never filed to Inventory.
 */
export async function inventoryTie(db: TenantDb, items: ItemRow[]): Promise<InventoryTie> {
  const ids = new Set(items.map((i) => i.inventoryAccountId));
  const on = async (basis: "cash" | "accrual") => (await accountBalances(db, { basis })).filter((b) => ids.has(b.id)).reduce((s, b) => s + b.signedCents, 0);
  const [cashCents, accrualCents, bills] = await Promise.all([
    on("cash"),
    on("accrual"),
    db.bill.findMany({ where: { status: "ISSUED", payments: { some: {} }, lines: { some: { itemId: { not: null } } } }, orderBy: [{ date: "asc" }, { id: "asc" }], select: { id: true, vendorName: true, lines: { select: { accountId: true, amountCents: true } } } }),
  ]);
  const paid = await billSettlements(db, bills.map((b) => b.id));
  const toStock = (shares: Share[]) => shares.filter((s) => ids.has(s.accountId)).reduce((s, x) => s + x.amountCents, 0);
  const misfiled = bills.flatMap((b) => {
    const own = paid.filter((p) => p.documentId === b.id);
    const cents = toStock(apportion(b.lines, 0, own.reduce((s, p) => s + p.amountCents, 0))) - toStock(own.flatMap((p) => p.takes));
    // Under a dollar is the cents a part payment rounds.
    return cents >= 100 ? [{ billId: b.id, vendorName: b.vendorName, cents }] : [];
  });
  return { stockCents: items.reduce((s, i) => s + i.valueCents, 0), cashCents, accrualCents, misfiled };
}

export type MovementRow = {
  id: string;
  date: Date;
  kind: MovementKind;
  quantityMilli: number;
  costCents: number;
  note: string | null;
  /** The memo of the entry it booked, which finds it on the Journal; null when it booked none. */
  entryMemo: string | null;
  invoice: { id: string; number: string | null } | null;
  bill: { id: string; vendorName: string } | null;
  /** An undoing, or undone: it nets to nothing with its other half. */
  undone: boolean;
};

export async function itemMovements(db: TenantDb, itemId: string, take: number, skip = 0): Promise<MovementRow[]> {
  const rows = await db.stockMovement.findMany({
    where: { itemId },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    take,
    skip,
    select: {
      id: true, date: true, kind: true, quantityMilli: true, costCents: true, note: true, journalEntry: { select: { memo: true } }, reversesId: true,
      reversedBy: { select: { id: true } }, invoice: { select: { id: true, number: true } }, bill: { select: { id: true, vendorName: true } },
    },
  });
  return rows.map(({ kind, journalEntry, reversesId, reversedBy, ...m }) => ({ ...m, kind: kind as MovementKind, entryMemo: journalEntry?.memo ?? null, undone: !!(reversesId || reversedBy) }));
}

export type ItemChoice = { id: string; name: string; unitPriceCents: number; quantityMilli: number; inventoryAccountId: string };

/** What the invoice and bill forms offer: the items still sold, and `keep`, those already on the document, with what is there. */
export async function itemChoices(db: TenantDb, keep: Array<string | null> = []): Promise<ItemChoice[]> {
  const rows = await listItems(db, { OR: [{ isArchived: false }, { id: { in: keep.filter((id): id is string => !!id) } }] });
  return rows.map(({ id, name, unitPriceCents, quantityMilli, inventoryAccountId }) => ({ id, name, unitPriceCents, quantityMilli, inventoryAccountId }));
}

/** The items a document's lines name, or a refusal. */
export async function itemsOn(tx: TenantDb, ids: Array<string | null | undefined>): Promise<Map<string, { id: string; inventoryAccountId: string }>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return new Map();
  const items = await tx.item.findMany({ where: { id: { in: wanted } }, select: { id: true, inventoryAccountId: true } });
  if (items.length !== wanted.length) throw new Refused("An item on it has been deleted. Pick it again.");
  return new Map(items.map((i) => [i.id, i]));
}
