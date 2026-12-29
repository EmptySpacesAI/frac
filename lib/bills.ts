import { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { isCashAccount, RAMP_CLEARING_CODE } from "@/lib/accounts";
import { companyToday } from "@/lib/companyClock";
import { ageing, MAX_DOCUMENT_CENTS, MAX_LINES, MAX_QUANTITY_MILLI, stateOf, type Aged, type DocumentState } from "@/lib/documentMath";
import * as payments from "@/lib/documentPayments";
import { checkDates, paidOn, refuseChangedSince, settledFor, trimmed, type DocumentKind } from "@/lib/documentPayments";
import { makeRoom, readUpload, shownFilename } from "@/lib/documents";
import { itemsOn, returnStock, syncBillStock } from "@/lib/inventory";
import { booksLockedThrough, isLocked, lockError, oneAtATime } from "@/lib/lock";
import { formatUSD } from "@/lib/money";
import { formatDate } from "@/lib/period";
import { likeText } from "@/lib/likeText";
import { Refused, fail, type Result } from "@/lib/result";
import { BILL_PAYMENT_PREFIX } from "@/lib/ownEntries";
import { billSettlements, paidByDocument } from "@/lib/settlements";

// Bills the company owes. As with invoices, nothing here writes to the books
// but a payment typed in by hand: a bill is paid by pointing it at a bank or
// card payment the books already have. See docs/bills.md.

type BillLineInput = {
  description: string | null;
  amountCents: number;
  /** For an item it is the item's Inventory account, whatever is sent. */
  accountId: string;
  /** What it brought into stock, and how many (lib/inventory.ts). */
  itemId?: string | null;
  quantityMilli?: number | null;
};
type BillInput = {
  vendorName: string;
  number: string | null;
  date: Date;
  dueDate: Date;
  notes: string | null;
  lines: BillLineInput[];
  /** The form's own name for a new bill: a retry gets the first one back. */
  clientReference?: string;
};

async function prepared(tx: TenantDb, input: BillInput, id?: string) {
  const vendorName = input.vendorName.replace(/\s+/g, " ").trim();
  if (!vendorName) throw new Refused("Say who the bill is from.");
  if (vendorName.length > 120) throw new Refused("That name is too long: 120 characters at most.");
  const number = trimmed(input.number, 60, "The bill's number");
  checkDates("bill", input.date, input.dueDate, await companyToday(tx));
  if (input.lines.length === 0) throw new Refused("Add at least one line.");
  if (input.lines.length > MAX_LINES) throw new Refused(`A bill takes ${MAX_LINES} lines at most.`);
  const items = await itemsOn(tx, input.lines.map((l) => l.itemId));
  const lines = input.lines.map((l, position) => {
    if (!Number.isInteger(l.amountCents) || l.amountCents <= 0 || l.amountCents > MAX_DOCUMENT_CENTS) throw new Refused(`Line ${position + 1} needs an amount above zero.`);
    const item = l.itemId ? items.get(l.itemId)! : null;
    if (item && (!Number.isInteger(l.quantityMilli) || l.quantityMilli! <= 0 || l.quantityMilli! > MAX_QUANTITY_MILLI)) throw new Refused(`Line ${position + 1} needs how many came in.`);
    return {
      position, description: trimmed(l.description, 500, `Line ${position + 1}'s description`), amountCents: l.amountCents,
      accountId: item ? item.inventoryAccountId : l.accountId, itemId: item?.id ?? null, quantityMilli: item ? l.quantityMilli! : null,
    };
  });
  const ids = [...new Set(lines.map((l) => l.accountId))];
  const accounts = await tx.account.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true, type: true, isCash: true, isArchived: true } });
  if (accounts.length !== ids.length) throw new Refused("Pick what each line was for.");
  for (const a of accounts) {
    if (!billable(a)) throw new Refused(`${a.code} ${a.name} isn't what a bill is for: pick an expense, or an asset the bill bought.`);
    if (a.isArchived) throw new Refused(`${a.code} ${a.name} is archived.`);
  }
  const totalCents = lines.reduce((s, l) => s + l.amountCents, 0);
  if (totalCents > MAX_DOCUMENT_CENTS) throw new Refused("That's more than one bill can hold. Check the amounts.");
  // The same bill typed in twice is paid twice.
  if (number) {
    const twin = await tx.bill.findFirst({
      where: { status: "ISSUED", number: { equals: likeText(number), mode: "insensitive" }, vendorName: { equals: likeText(vendorName), mode: "insensitive" }, ...(id ? { id: { not: id } } : {}) },
      select: { date: true, totalCents: true },
    });
    if (twin) throw new Refused(`${vendorName}'s bill ${number} is already here: ${formatUSD(twin.totalCents)}, dated ${formatDate(twin.date)}.`);
  }
  return { data: { vendorName, number, date: input.date, dueDate: input.dueDate, notes: trimmed(input.notes, 2000, "The note"), totalCents }, lines };
}

/** What a bill's line may be booked to: an expense, or something bought that isn't money (equipment, stock, a deposit paid; not the account Ramp's payments pass through). */
export function billable(a: { type: string; code: string; isCash: boolean }): boolean {
  return a.type === "EXPENSE" || (a.type === "ASSET" && !isCashAccount(a) && a.code !== RAMP_CLEARING_CODE);
}

/** The bill's row, locked: every change to one, and every payment on it, waits its turn here. */
async function lockBill(tx: TenantDb, id: string) {
  await tx.$queryRaw`SELECT 1 FROM "Bill" WHERE "Bill"."workspaceId" = current_workspace_id() AND "id" = ${id} FOR UPDATE`;
  const bill = await tx.bill.findUnique({
    where: { id },
    select: { id: true, vendorName: true, number: true, status: true, date: true, totalCents: true, updatedAt: true, lines: { orderBy: { position: "asc" }, select: { accountId: true, amountCents: true } } },
  });
  if (!bill) throw new Refused("Bill not found. It may have been deleted.");
  return bill;
}

const BILL: DocumentKind = {
  way: "OUT",
  noun: "bill",
  money: "payment",
  recorded: BILL_PAYMENT_PREFIX,
  async lock(tx, id) {
    const b = await lockBill(tx, id);
    return { id, status: b.status, totalCents: b.totalCents, shares: b.lines, label: b.number ? `${b.vendorName}, bill ${b.number}` : b.vendorName };
  },
  async read(db, id) {
    const b = await db.bill.findUnique({ where: { id }, select: { date: true, totalCents: true, lines: { select: { accountId: true, amountCents: true, itemId: true } } } });
    return b && { date: b.date, totalCents: b.totalCents, shares: b.lines, apart: b.lines.filter((l) => l.itemId).map((l) => l.accountId) };
  },
  settlements: billSettlements,
  async paidBy(db, transactionIds) {
    const rows = await db.billPayment.findMany({ where: { transactionId: { in: transactionIds } }, select: { billId: true } });
    return [...new Set(rows.map((r) => r.billId))];
  },
  notPaying: (id) => ({ billPayments: { none: { billId: id } } }),
  add: async (tx, billId, transactionId, amountCents) => (await tx.billPayment.create({ data: { billId, transactionId, amountCents }, select: { id: true } })).id,
  transactionOf: async (db, id) => (await db.billPayment.findUnique({ where: { id }, select: { transactionId: true } }))?.transactionId ?? null,
  async remove(tx, id) {
    await tx.billPayment.deleteMany({ where: { id } });
  },
};

/**
 * Saves a new bill or changes one. It is owed from the moment it is saved. It
 * can be corrected while both the day it had and the day it gets are open and
 * it stays at or above what has been paid. `seen`: the bill's `updatedAt` as
 * the page it was changed on loaded it, so a change somebody else saved in
 * between isn't written over unread.
 */
export async function saveBill(db: WorkspaceDb, input: BillInput, id?: string, opts: { seen?: Date } = {}): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  // A retry whose first answer was lost: the bill is there, so this changes it.
  const again = async () => {
    if (!input.clientReference || id) return null;
    const before = await db.bill.findFirst({ where: { clientReference: input.clientReference }, select: { id: true } });
    return before && saveBill(db, input, before.id);
  };
  try {
    const before = await again();
    if (before) return before;
    return await db.$tx(async (tx) => {
      // A new bill's number is checked against the ones already here, and no
      // index backs that: two people typing the same bill in at once wait
      // their turn, so the second finds the first.
      if (!id && input.number?.trim()) await oneAtATime(tx);
      const old = id ? await lockBill(tx, id) : null;
      if (old?.status === "VOID") throw new Refused("A void bill can't be changed. Add it again.");
      if (old) refuseChangedSince("bill", old.updatedAt, opts.seen);
      const p = await prepared(tx, input, id);
      const locked = await lockError(tx, input.date, ...(old ? [old.date] : []));
      if (locked) throw new Refused(locked);
      if (old) {
        const paid = await paidOn(BILL, tx, old.id);
        if (p.data.totalCents < paid) throw new Refused(`${formatUSD(paid)} of it is already paid, so it can't come to less than that. Take a payment off first.`);
        await tx.billLine.deleteMany({ where: { billId: old.id } });
        await tx.bill.update({ where: { id: old.id }, data: p.data, select: { id: true } });
      }
      const billId = old?.id ?? (await tx.bill.create({ data: { ...p.data, clientReference: input.clientReference ?? null }, select: { id: true } })).id;
      await tx.billLine.createMany({ data: p.lines.map((l) => ({ ...l, billId })) });
      await syncBillStock(tx, billId);
      return { ok: true as const, id: billId };
    });
  } catch (e) {
    const raced = e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002" ? await again() : null;
    return raced ?? fail(e);
  }
}

/**
 * Takes a bill away. While its day is open it is deleted, its file with it.
 * Dated in a closed period, whose numbers were filed with it, it is voided
 * instead and comes off the accrual books today. One dated since, but paid
 * early in a closed period by a payment that bounced, is voided as of its own
 * day: that period has the money as prepaid.
 */
export async function removeBill(db: WorkspaceDb, id: string): Promise<{ ok: true; mode: "deleted" | "voided" } | { ok: false; error: string }> {
  try {
    return await db.$tx(async (tx) => {
      const bill = await lockBill(tx, id);
      if (bill.status === "VOID") throw new Refused("It's already void.");
      if ((await paidOn(BILL, tx, id)) > 0) throw new Refused("It has payments on it. Take them off first, or leave it as it is.");
      const lockedThrough = await booksLockedThrough(tx);
      const closed = isLocked(bill.date, lockedThrough);
      await returnStock(tx, { billId: id }, closed);
      const before = lockedThrough ? payments.paidInClosed(lockedThrough) : null;
      if (!closed && before) await tx.billPayment.deleteMany({ where: { billId: id, NOT: before } });
      if (!closed && !(before && (await tx.billPayment.count({ where: { billId: id } })))) {
        await tx.bill.delete({ where: { id }, select: { id: true } });
        return { ok: true as const, mode: "deleted" as const };
      }
      // A payment that bounced stays, as what paid it until then (lib/accrual.ts), worth nothing on a void bill.
      await tx.bill.update({ where: { id }, data: { status: "VOID", voidedOn: closed ? await companyToday(tx) : bill.date }, select: { id: true } });
      return { ok: true as const, mode: "voided" as const };
    });
  } catch (e) {
    return fail(e);
  }
}

// ── Paying one: lib/documentPayments.ts, the same rules an invoice is paid by ──

export const matchPayment = (db: WorkspaceDb, { billId, ...input }: { billId: string; transactionId: string; amountCents?: number; refile?: boolean }) =>
  payments.matchPayment(BILL, db, { documentId: billId, ...input });

export const recordPayment = (
  db: WorkspaceDb,
  { billId, ...input }: { billId: string; date: Date; amountCents: number; fundsAccountId: string; clientReference: string }
) => payments.recordPayment(BILL, db, { documentId: billId, ...input });

export const removePayment = (db: WorkspaceDb, paymentId: string) => payments.removePayment(BILL, db, paymentId);

export const paymentsFor = (db: TenantDb, billId: string, search?: string) => payments.candidatesFor(BILL, db, billId, search);

export const billPayments = (db: TenantDb, id: string) => payments.paymentsOn(BILL, db, id);

// ── The file ────────────────────────────────────────────────────────────────

/** The bill itself, as a PDF or a photo. One per bill: another takes its place, unless the books are closed over it. */
export async function attachBillFile(
  db: WorkspaceDb,
  input: { billId: string; filename: string; bytes: Uint8Array; uploadedByUserId: string | null }
): Promise<{ ok: true; filename: string } | { ok: false; error: string }> {
  try {
    const { filename, contentType } = readUpload(input.filename, input.bytes);
    return await db.$tx(async (tx) => {
      const bill = await lockBill(tx, input.billId);
      const old = await tx.billFile.findUnique({ where: { billId: bill.id }, select: { billId: true } });
      if (old) {
        const locked = await lockError(tx, bill.date);
        if (locked) throw new Refused(locked);
        await tx.billFile.delete({ where: { billId: bill.id }, select: { billId: true } });
      }
      await makeRoom(tx, db.workspaceId, input.bytes.byteLength);
      await tx.billFile.create({
        data: {
          billId: bill.id, filename, contentType, sizeBytes: input.bytes.byteLength, uploadedByUserId: input.uploadedByUserId,
          bytes: input.bytes as Uint8Array<ArrayBuffer>,
        },
        select: { billId: true },
      });
      return { ok: true as const, filename };
    }, { timeout: 30_000 });
  } catch (e) {
    return fail(e);
  }
}

/** Refused once the books are closed over the bill: they keep the paperwork they were filed with. */
export async function removeBillFile(db: WorkspaceDb, billId: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      const bill = await lockBill(tx, billId);
      const locked = await lockError(tx, bill.date);
      if (locked) throw new Refused(locked);
      if ((await tx.billFile.deleteMany({ where: { billId } })).count === 0) throw new Refused("It has no file. It may have been removed already.");
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function billFile(db: TenantDb, billId: string): Promise<{ filename: string; contentType: string; bytes: Uint8Array } | null> {
  const f = await db.billFile.findUnique({ where: { billId }, select: { filename: true, contentType: true, bytes: true } });
  return f && { ...f, filename: shownFilename(f) };
}

// ── Reading them ────────────────────────────────────────────────────────────

type BillRow = {
  id: string;
  vendorName: string;
  number: string | null;
  date: Date;
  dueDate: Date;
  totalCents: number;
  paidCents: number;
  openCents: number;
  state: DocumentState;
  hasFile: boolean;
};

/**
 * Every bill with what is still owed on it, newest first; with `page`, that
 * many of them. Narrowed by `where` or to a page, only those bills' payments
 * are read: one bill's page mustn't cost the company's whole history.
 */
export async function listBills(db: TenantDb, where: Prisma.BillWhereInput = {}, page?: { skip: number; take: number }): Promise<BillRow[]> {
  const [today, rows] = await Promise.all([
    companyToday(db),
    db.bill.findMany({
      where,
      orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      ...page,
      select: { id: true, vendorName: true, number: true, status: true, date: true, dueDate: true, totalCents: true, file: { select: { billId: true } } },
    }),
  ]);
  const paid = paidByDocument(await settledFor(BILL, db, rows, page !== undefined || Object.keys(where).length > 0));
  return rows.map(({ status, file, ...r }) => {
    const paidCents = paid.get(r.id) ?? 0;
    return {
      ...r,
      paidCents,
      openCents: status === "ISSUED" ? Math.max(0, r.totalCents - paidCents) : 0,
      state: stateOf({ status, totalCents: r.totalCents, dueDate: r.dueDate, paidCents }, today),
      hasFile: file !== null,
    };
  });
}

/** One vendor whatever the capitals, as the ageing groups them. */
const vendorKey = (name: string) => name.toLowerCase();

/** Bills from one vendor, whatever the capitals: what vendorKey groups, asked of the database. */
export const fromVendor = (name: string): Prisma.BillWhereInput => ({ vendorName: { equals: likeText(name), mode: "insensitive" } });

/** The figures above the list: how many there are, what the open ones still owe, and when the next falls due. Only bills still standing are read for it. */
export async function billSummary(db: TenantDb, where: Prisma.BillWhereInput = {}): Promise<{ count: number; openCents: number; overdueCents: number; nextDue: Date | null }> {
  const [count, issued] = await Promise.all([db.bill.count({ where }), listBills(db, { ...where, status: "ISSUED" })]);
  const owed = issued.filter((r) => r.openCents > 0);
  return {
    count,
    openCents: owed.reduce((s, r) => s + r.openCents, 0),
    overdueCents: owed.filter((r) => r.state === "overdue").reduce((s, r) => s + r.openCents, 0),
    nextDue: owed.reduce<Date | null>((d, r) => (d === null || r.dueDate.getTime() < d.getTime() ? r.dueDate : d), null),
  };
}

/** Rows already read, by vendor and by how late: a caller that has listed them needn't read them again. */
export function ageBills(rows: BillRow[], today: Date): Aged {
  return ageing(
    rows.filter((r) => r.openCents > 0).map((r) => ({ party: r.vendorName, partyId: vendorKey(r.vendorName), dueDate: r.dueDate, openCents: r.openCents })),
    today
  );
}

/** What is still unpaid, by vendor and by how late: the What you owe page, and list_bills. */
export async function billsOwed(db: TenantDb, where: Prisma.BillWhereInput = {}): Promise<Aged> {
  const [rows, today] = await Promise.all([listBills(db, { ...where, status: "ISSUED" }), companyToday(db)]);
  return ageBills(rows, today);
}

/** Names bills were from before, for the form to offer. */
export async function vendorNames(db: TenantDb): Promise<string[]> {
  const rows = await db.bill.findMany({ orderBy: { createdAt: "desc" }, take: 500, select: { vendorName: true } });
  return [...new Map(rows.map((r) => [vendorKey(r.vendorName), r.vendorName])).values()].sort((a, b) => a.localeCompare(b));
}
