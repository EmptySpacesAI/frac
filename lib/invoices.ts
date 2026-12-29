import { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { NORMAL_BALANCE } from "@/lib/accounts";
import { companyToday } from "@/lib/companyClock";
import { ageing, invoiceNumber, invoiceTotals, MAX_DOCUMENT_CENTS, MAX_LINES, MAX_QUANTITY_MILLI, nextFreeNumber, stateOf, type Aged, type DocumentState } from "@/lib/documentMath";
import * as payments from "@/lib/documentPayments";
import { checkDates, paidOn, refuseArchived, refuseChangedSince, settledFor, trimmed, type DocumentKind } from "@/lib/documentPayments";
import { itemsOn, returnStock, syncInvoiceStock } from "@/lib/inventory";
import { booksLockedThrough, isLocked, lockError } from "@/lib/lock";
import { likeText } from "@/lib/likeText";
import { formatUSD } from "@/lib/money";
import { Refused, fail, type Result } from "@/lib/result";
import { INVOICE_PAYMENT_PREFIX } from "@/lib/ownEntries";
import { invoiceSettlements, invoiceShares, paidByDocument } from "@/lib/settlements";

// Customers and invoices. Nothing here writes to the books but a payment
// typed in by hand (a cash sale's money, which no bank will report): an
// invoice is paid by pointing it at a deposit the books already have. See
// docs/invoices.md; what a payment is worth is lib/settlements.ts.

const PREFIX_PATTERN = /^[A-Za-z0-9#/_-]{0,10}$/;

// ── Customers ───────────────────────────────────────────────────────────────

type CustomerInput = { name: string; email: string | null; address: string | null };

const EMAIL = /^[^\s@<>"(),:;\\[\]]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

function cleanCustomer(input: CustomerInput): CustomerInput {
  const name = input.name.replace(/\s+/g, " ").trim();
  const email = input.email?.trim() || null;
  const address = input.address?.trim() || null;
  if (!name) throw new Refused("Give the customer a name.");
  if (name.length > 120) throw new Refused("That name is too long: 120 characters at most.");
  if (email && (email.length > 254 || !EMAIL.test(email))) throw new Refused("That isn't an email address.");
  if (address && address.length > 500) throw new Refused("That address is too long: 500 characters at most.");
  return { name, email, address };
}

/** `clientReference`: the form's own name for a new customer, so a retry whose first answer was lost changes that one and adds no second. */
export async function saveCustomer(db: WorkspaceDb, input: CustomerInput & { clientReference?: string }, id?: string): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const { clientReference, ...fields } = input;
  const again = async () => {
    if (!clientReference || id) return null;
    const before = await db.customer.findFirst({ where: { clientReference }, select: { id: true } });
    return before && saveCustomer(db, fields, before.id);
  };
  try {
    const data = cleanCustomer(fields);
    if (id) {
      if ((await db.customer.updateMany({ where: { id }, data })).count === 0) throw new Refused("Customer not found.");
      return { ok: true, id };
    }
    const before = await again();
    if (before) return before;
    return { ok: true, id: (await db.customer.create({ data: { ...data, clientReference: clientReference ?? null }, select: { id: true } })).id };
  } catch (e) {
    const raced = e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002" ? await again() : null;
    return raced ?? fail(e);
  }
}

/** Deletes a customer nothing was ever invoiced to; hides one that has invoices. */
export async function removeCustomer(db: WorkspaceDb, id: string): Promise<{ ok: true; mode: "deleted" | "archived" } | { ok: false; error: string }> {
  try {
    const mode = await db.$tx(async (tx) => {
      const c = await tx.customer.findUnique({ where: { id }, select: { _count: { select: { invoices: true } } } });
      if (!c) throw new Refused("Customer not found.");
      if (c._count.invoices === 0) {
        await tx.customer.delete({ where: { id } });
        return "deleted" as const;
      }
      await tx.customer.update({ where: { id }, data: { isArchived: true } });
      return "archived" as const;
    });
    return { ok: true, mode };
  } catch (e) {
    return fail(e);
  }
}

export async function restoreCustomer(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    const r = await db.customer.updateMany({ where: { id }, data: { isArchived: false } });
    return r.count ? { ok: true } : { ok: false, error: "Customer not found." };
  } catch (e) {
    return fail(e);
  }
}

// ── What a new invoice starts from ──────────────────────────────────────────

export type InvoiceDefaults = {
  prefix: string;
  nextNumber: number;
  termsDays: number;
  fromDetails: string | null;
  notes: string | null;
  paymentUrl: string | null;
  taxName: string | null;
  taxRateMilli: number;
};

const DEFAULTS: InvoiceDefaults = {
  prefix: "INV-", nextNumber: 1, termsDays: 30, fromDetails: null, notes: null, paymentUrl: null, taxName: null, taxRateMilli: 0,
};

export async function invoiceDefaults(db: TenantDb): Promise<InvoiceDefaults> {
  return (
    (await db.invoiceSettings.findFirst({
      select: { prefix: true, nextNumber: true, termsDays: true, fromDetails: true, notes: true, paymentUrl: true, taxName: true, taxRateMilli: true },
    })) ?? DEFAULTS
  );
}

/**
 * The owner's own payment page: an https address and nothing else, since it
 * becomes a button a customer presses. No user:password@ in it, which is how
 * a link is dressed up as another site's.
 */
function cleanPaymentUrl(raw: string | null | undefined): string | null {
  const s = raw?.trim();
  if (!s) return null;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new Refused("The payment link isn't a web address. Paste the whole of it, starting with https://.");
  }
  if (url.protocol !== "https:") throw new Refused("The payment link must start with https://.");
  if (url.username || url.password || !url.hostname.includes(".")) throw new Refused("That payment link isn't one a customer could open.");
  if (url.href.length > 1000) throw new Refused("That payment link is too long.");
  return url.href;
}

function cleanTax(name: string | null | undefined, rateMilli: number): { taxName: string | null; taxRateMilli: number } {
  if (!Number.isInteger(rateMilli) || rateMilli < 0 || rateMilli > 50_000) throw new Refused("The tax rate is a percentage from 0 to 50.");
  return rateMilli === 0 ? { taxName: null, taxRateMilli: 0 } : { taxName: trimmed(name, 40, "The tax's name") ?? "Sales tax", taxRateMilli: rateMilli };
}

export async function saveInvoiceDefaults(db: WorkspaceDb, input: InvoiceDefaults): Promise<Result> {
  try {
    if (!PREFIX_PATTERN.test(input.prefix)) throw new Refused("A prefix is up to 10 letters, digits, or - _ / #.");
    if (!Number.isInteger(input.nextNumber) || input.nextNumber < 1 || input.nextNumber > 99_999_999) throw new Refused("The next number is a whole number from 1.");
    if (!Number.isInteger(input.termsDays) || input.termsDays < 0 || input.termsDays > 365) throw new Refused("Days to pay is from 0 to 365.");
    const data = {
      prefix: input.prefix,
      nextNumber: input.nextNumber,
      termsDays: input.termsDays,
      fromDetails: trimmed(input.fromDetails, 500, "Your details"),
      notes: trimmed(input.notes, 2000, "The note"),
      paymentUrl: cleanPaymentUrl(input.paymentUrl),
      ...cleanTax(input.taxName, input.taxRateMilli),
    };
    await db.invoiceSettings.upsert({ where: { workspaceId: db.workspaceId }, update: data, create: { ...data, workspaceId: db.workspaceId } });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** The next free number, taken under the settings row's lock so two invoices issued at once can't both get it. */
async function takeNumber(tx: TenantDb): Promise<string> {
  await tx.$executeRaw`INSERT INTO "InvoiceSettings" ("workspaceId") VALUES (current_workspace_id()) ON CONFLICT DO NOTHING`;
  const [row] = await tx.$queryRaw<Array<{ prefix: string; nextNumber: number }>>`
    SELECT "prefix", "nextNumber" FROM "InvoiceSettings" WHERE "InvoiceSettings"."workspaceId" = current_workspace_id() FOR UPDATE`;
  // Every number under the prefix in one read: with the next number set back
  // to 1 over thousands of invoices, asking for them one at a time outlasts
  // the transaction.
  const used = new Set(
    (await tx.invoice.findMany({ where: { number: { startsWith: likeText(row.prefix) } }, select: { number: true } })).map((i) => i.number)
  );
  const n = nextFreeNumber(row.prefix, row.nextNumber, used);
  await tx.invoiceSettings.updateMany({ data: { nextNumber: n + 1 } });
  return invoiceNumber(row.prefix, n);
}

/**
 * Where sales tax collected is owed from: the chart's Sales Tax Payable
 * (2100 on the charts of a business that charges it), any liability with
 * sales tax in its name, else one made here.
 */
async function salesTaxAccount(tx: TenantDb): Promise<string> {
  const liabilities = await tx.account.findMany({
    where: { type: "LIABILITY", isArchived: false, name: { contains: "sales", mode: "insensitive" } },
    orderBy: { code: "asc" },
    select: { id: true, code: true, name: true },
  });
  const named = liabilities.filter((a) => /\bsales\b.*\btax\b/i.test(a.name));
  const found = named.find((a) => a.code === "2100") ?? named[0];
  if (found) return found.id;
  const taken = new Set((await tx.account.findMany({ where: { code: { gte: "2100", lte: "2199" } }, select: { code: true } })).map((a) => a.code));
  const code = Array.from({ length: 100 }, (_, i) => String(2100 + i)).find((c) => !taken.has(c));
  if (!code) throw new Refused("Add a liability account called Sales Tax Payable on the Chart of accounts first.");
  const made = await tx.account.create({
    data: {
      code, name: "Sales Tax Payable", type: "LIABILITY", normalBalance: NORMAL_BALANCE.LIABILITY,
      description: "Sales tax collected from customers, owed to the state. Not income; paying it over isn't an expense.",
    },
    select: { id: true },
  });
  return made.id;
}

// ── Writing an invoice ──────────────────────────────────────────────────────

type InvoiceLineInput = {
  description: string;
  quantityMilli: number;
  unitPriceCents: number;
  accountId: string;
  taxable: boolean;
  /** What it takes out of stock, if it is an item (lib/inventory.ts). */
  itemId?: string | null;
};

type InvoiceInput = {
  customerId: string;
  date: Date;
  dueDate: Date;
  notes: string | null;
  paymentUrl: string | null;
  taxName: string | null;
  taxRateMilli: number;
  lines: InvoiceLineInput[];
  /** The form's own name for a new draft: a retry gets the first one back. */
  clientReference?: string;
};

/** The columns and lines an invoice is written with, checked. */
async function prepared(tx: TenantDb, input: InvoiceInput, keepCustomer?: string) {
  checkDates("invoice", input.date, input.dueDate, await companyToday(tx));
  if (input.lines.length === 0) throw new Refused("Add at least one line.");
  if (input.lines.length > MAX_LINES) throw new Refused(`An invoice takes ${MAX_LINES} lines at most.`);
  const lines = input.lines.map((l, i) => {
    const description = l.description.trim();
    if (!description) throw new Refused(`Line ${i + 1} needs a description.`);
    if (description.length > 500) throw new Refused(`Line ${i + 1}'s description is too long: 500 characters at most.`);
    if (!Number.isInteger(l.quantityMilli) || l.quantityMilli <= 0 || l.quantityMilli > MAX_QUANTITY_MILLI) throw new Refused(`Line ${i + 1} needs a quantity above zero.`);
    if (!Number.isInteger(l.unitPriceCents) || l.unitPriceCents < 0 || l.unitPriceCents > MAX_DOCUMENT_CENTS) throw new Refused(`Line ${i + 1} needs a price, in dollars and cents.`);
    return { ...l, description };
  });
  const customer = await tx.customer.findUnique({ where: { id: input.customerId }, select: { id: true, name: true, address: true, isArchived: true } });
  if (!customer) throw new Refused("Pick who the invoice is for.");
  if (customer.isArchived && customer.id !== keepCustomer) throw new Refused(`${customer.name} is archived. Restore them under Customers first.`);
  const ids = [...new Set(lines.map((l) => l.accountId))];
  const accounts = await tx.account.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true, type: true, isArchived: true } });
  if (accounts.length !== ids.length) throw new Refused("Pick what each line is booked to.");
  const wrong = accounts.find((a) => a.type !== "INCOME");
  if (wrong) throw new Refused(`${wrong.code} ${wrong.name} isn't an income account: an invoice's lines are what you sold.`);
  const archived = accounts.find((a) => a.isArchived);
  if (archived) throw new Refused(`${archived.code} ${archived.name} is archived.`);
  await itemsOn(tx, lines.map((l) => l.itemId));
  const tax = cleanTax(input.taxName, input.taxRateMilli);
  const totals = invoiceTotals(lines, tax.taxRateMilli);
  if (totals.totalCents <= 0) throw new Refused("The invoice comes to nothing. Give a line a price.");
  if (totals.totalCents > MAX_DOCUMENT_CENTS) throw new Refused("That's more than one invoice can hold. Check the quantities and prices.");
  return {
    customer,
    data: {
      customerId: customer.id,
      date: input.date,
      dueDate: input.dueDate,
      notes: trimmed(input.notes, 2000, "The note"),
      paymentUrl: cleanPaymentUrl(input.paymentUrl),
      ...tax,
      taxAccountId: totals.taxCents > 0 ? await salesTaxAccount(tx) : null,
      subtotalCents: totals.subtotalCents,
      taxCents: totals.taxCents,
      totalCents: totals.totalCents,
    },
    lines: lines.map((l, position) => ({ ...l, position, amountCents: totals.amounts[position] })),
  };
}

/** The invoice's row, locked: every change to one, and every payment on it, waits its turn here. */
async function lockInvoice(tx: TenantDb, id: string) {
  await tx.$queryRaw`SELECT 1 FROM "Invoice" WHERE "Invoice"."workspaceId" = current_workspace_id() AND "id" = ${id} FOR UPDATE`;
  const invoice = await tx.invoice.findUnique({
    where: { id },
    select: {
      id: true, number: true, status: true, date: true, customerId: true, totalCents: true, taxCents: true, taxAccountId: true, updatedAt: true,
      customer: { select: { name: true, address: true } },
      lines: { orderBy: { position: "asc" }, select: { accountId: true, amountCents: true } },
    },
  });
  if (!invoice) throw new Refused("Invoice not found. It may have been deleted.");
  return invoice;
}

type LockedInvoice = Awaited<ReturnType<typeof lockInvoice>>;

const INVOICE: DocumentKind = {
  way: "IN",
  noun: "invoice",
  money: "deposit",
  recorded: INVOICE_PAYMENT_PREFIX,
  async lock(tx, id) {
    const i = await lockInvoice(tx, id);
    return { id, status: i.status, totalCents: i.totalCents, shares: invoiceShares(i), label: `${i.customer.name}, ${i.number}` };
  },
  async read(db, id) {
    const i = await db.invoice.findUnique({
      where: { id },
      select: { date: true, totalCents: true, taxCents: true, taxAccountId: true, lines: { select: { accountId: true, amountCents: true } } },
    });
    return i && { date: i.date, totalCents: i.totalCents, shares: invoiceShares(i), apart: i.taxCents > 0 && i.taxAccountId ? [i.taxAccountId] : [] };
  },
  settlements: invoiceSettlements,
  async paidBy(db, transactionIds) {
    const rows = await db.invoicePayment.findMany({ where: { transactionId: { in: transactionIds } }, select: { invoiceId: true } });
    return [...new Set(rows.map((r) => r.invoiceId))];
  },
  notPaying: (id) => ({ invoicePayments: { none: { invoiceId: id } } }),
  add: async (tx, invoiceId, transactionId, amountCents, feeCents) =>
    (await tx.invoicePayment.create({ data: { invoiceId, transactionId, amountCents, feeCents }, select: { id: true } })).id,
  transactionOf: async (db, id) => (await db.invoicePayment.findUnique({ where: { id }, select: { transactionId: true } }))?.transactionId ?? null,
  async remove(tx, id) {
    await tx.invoicePayment.deleteMany({ where: { id } });
  },
};

/** Gives a draft its number and the words it was issued with. Its day must be open. */
async function issueLocked(tx: TenantDb, invoice: LockedInvoice): Promise<string> {
  const locked = await lockError(tx, invoice.date);
  if (locked) throw new Refused(locked);
  await refuseArchived(INVOICE, tx, invoiceShares(invoice));
  const number = await takeNumber(tx);
  await tx.invoice.update({
    where: { id: invoice.id },
    data: {
      status: "ISSUED", number,
      billToName: invoice.customer.name, billToAddress: invoice.customer.address,
      fromDetails: (await invoiceDefaults(tx)).fromDetails,
    },
    select: { id: true },
  });
  // The goods on it leave stock now, or it isn't issued.
  await syncInvoiceStock(tx, invoice.id);
  return number;
}

type Saved = { ok: true; id: string; number: string | null } | { ok: false; error: string };

/**
 * Saves a new invoice or changes one. A draft is nobody's business but the
 * company's: it counts nowhere. `issue` also gives it its number, after which
 * it is owed. An issued invoice can still be corrected while both the day it
 * had and the day it gets are open and it stays at or above what has been paid.
 *
 * `wasIssued`: what the page it was changed on believed. A draft somebody
 * else has issued since isn't rewritten under its customer. `seen`: the
 * invoice's `updatedAt` as that page loaded it, so a change somebody else
 * saved in between isn't written over unread.
 */
export async function saveInvoice(db: WorkspaceDb, input: InvoiceInput, opts: { id?: string; issue?: boolean; wasIssued?: boolean; seen?: Date } = {}): Promise<Saved> {
  // A second press, or a retry whose first answer was lost: the invoice is
  // already there, so this is a change to it, with whatever was corrected
  // (and Issue pressed) in between.
  const again = async () => {
    if (!input.clientReference || opts.id) return null;
    const before = await db.invoice.findFirst({ where: { clientReference: input.clientReference }, select: { id: true } });
    return before && saveInvoice(db, input, { id: before.id, issue: opts.issue });
  };
  try {
    const before = await again();
    if (before) return before;
    return await db.$tx(async (tx) => {
      const old = opts.id ? await lockInvoice(tx, opts.id) : null;
      if (old?.status === "VOID") throw new Refused("A void invoice can't be changed. Write a new one.");
      if (old && opts.wasIssued === false && old.status === "ISSUED") throw new Refused(`It has been issued since you opened it, as ${old.number}. Reload to see it, then change that.`);
      if (old) refuseChangedSince("invoice", old.updatedAt, opts.seen);
      const p = await prepared(tx, input, old?.customerId);
      if (old?.status === "ISSUED") {
        const locked = await lockError(tx, old.date, input.date);
        if (locked) throw new Refused(locked);
        const paid = await paidOn(INVOICE, tx, old.id);
        if (p.data.totalCents < paid) throw new Refused(`${formatUSD(paid)} of it is already paid, so it can't come to less than that. Take a payment off first.`);
      }
      const id =
        old?.id ??
        (await tx.invoice.create({ data: { ...p.data, clientReference: input.clientReference ?? null }, select: { id: true } })).id;
      if (old) {
        await tx.invoiceLine.deleteMany({ where: { invoiceId: id } });
        await tx.invoice.update({
          where: { id },
          // It keeps the name and address it was issued with, unless it is now somebody else's.
          data: { ...p.data, ...(old.status === "ISSUED" && old.customerId !== p.customer.id ? { billToName: p.customer.name, billToAddress: p.customer.address } : {}) },
          select: { id: true },
        });
      }
      await tx.invoiceLine.createMany({ data: p.lines.map((l) => ({ ...l, invoiceId: id })) });
      if (old?.status === "ISSUED") await syncInvoiceStock(tx, id);
      const number = old?.status === "ISSUED" ? old.number : opts.issue ? await issueLocked(tx, await lockInvoice(tx, id)) : null;
      return { ok: true as const, id, number };
    });
  } catch (e) {
    const raced = e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002" ? await again() : null;
    return raced ?? fail(e);
  }
}

export async function issueInvoice(db: WorkspaceDb, id: string): Promise<{ ok: true; number: string } | { ok: false; error: string }> {
  try {
    return await db.$tx(async (tx) => {
      const invoice = await lockInvoice(tx, id);
      if (invoice.status !== "DRAFT") throw new Refused(invoice.number ? `It has already been issued, as ${invoice.number}.` : "It has already been issued.");
      return { ok: true as const, number: await issueLocked(tx, invoice) };
    });
  } catch (e) {
    return fail(e);
  }
}

/** Only a draft: an issued invoice keeps its number, and is voided instead. */
export async function deleteDraft(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      const invoice = await lockInvoice(tx, id);
      if (invoice.status !== "DRAFT") throw new Refused("It has been issued, so it keeps its number. Void it instead.");
      await tx.invoice.delete({ where: { id }, select: { id: true } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/**
 * Calls an issued invoice off. While its day is open it never was: the
 * accrual books lose it on its own date. Dated in a closed period, whose
 * numbers were filed with it, it comes off today instead.
 */
export async function voidInvoice(db: WorkspaceDb, id: string): Promise<Result> {
  try {
    await db.$tx(async (tx) => {
      const invoice = await lockInvoice(tx, id);
      if (invoice.status === "DRAFT") throw new Refused("It's a draft. Delete it instead.");
      if (invoice.status === "VOID") throw new Refused("It's already void.");
      if ((await paidOn(INVOICE, tx, id)) > 0) throw new Refused("It has payments on it. Take them off first, or leave it as it is.");
      const lockedThrough = await booksLockedThrough(tx);
      const closed = isLocked(invoice.date, lockedThrough);
      await returnStock(tx, { invoiceId: id }, closed);
      // One whose check bounced: in closed books it stays, as what paid the
      // invoice until it did (lib/accrual.ts), and so does one from closed
      // books for an invoice dated since. On a void invoice it is worth nothing, whatever becomes of it.
      if (!closed) await tx.invoicePayment.deleteMany({ where: { invoiceId: id, ...(lockedThrough ? { NOT: payments.paidInClosed(lockedThrough) } : {}) } });
      await tx.invoice.update({ where: { id }, data: { status: "VOID", voidedOn: closed ? await companyToday(tx) : invoice.date }, select: { id: true } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

// ── Getting paid ────────────────────────────────────────────────────────────
// The rules are lib/documentPayments.ts, the same ones a bill is paid by.

export const matchPayment = (db: WorkspaceDb, { invoiceId, ...input }: { invoiceId: string; transactionId: string; amountCents?: number; feeCents?: number; refile?: boolean }) =>
  payments.matchPayment(INVOICE, db, { documentId: invoiceId, ...input });

export const recordPayment = (
  db: WorkspaceDb,
  { invoiceId, ...input }: { invoiceId: string; date: Date; amountCents: number; fundsAccountId: string; clientReference: string }
) => payments.recordPayment(INVOICE, db, { documentId: invoiceId, ...input });

export const removePayment = (db: WorkspaceDb, paymentId: string) => payments.removePayment(INVOICE, db, paymentId);

export const depositsFor = (db: TenantDb, invoiceId: string, search?: string) => payments.candidatesFor(INVOICE, db, invoiceId, search);

export const invoicePayments = (db: TenantDb, id: string) => payments.paymentsOn(INVOICE, db, id);

// ── Reading them ────────────────────────────────────────────────────────────

type InvoiceRow = {
  id: string;
  number: string | null;
  customerId: string;
  customer: string;
  date: Date;
  dueDate: Date;
  totalCents: number;
  paidCents: number;
  openCents: number;
  state: DocumentState;
};

/**
 * Every invoice with what it is owed, newest first; with `page`, that many of
 * them. Narrowed by `where` or to a page, only those invoices' payments are
 * read: one invoice's page mustn't cost the company's whole history.
 */
export async function listInvoices(db: TenantDb, where: Prisma.InvoiceWhereInput = {}, page?: { skip: number; take: number }): Promise<InvoiceRow[]> {
  const [today, rows] = await Promise.all([
    companyToday(db),
    db.invoice.findMany({
      where,
      orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      ...page,
      select: { id: true, number: true, status: true, date: true, dueDate: true, totalCents: true, customerId: true, billToName: true, customer: { select: { name: true } } },
    }),
  ]);
  const paid = paidByDocument(await settledFor(INVOICE, db, rows, page !== undefined || Object.keys(where).length > 0));
  return rows.map((r) => {
    const paidCents = paid.get(r.id) ?? 0;
    const state = stateOf({ ...r, paidCents }, today);
    return {
      id: r.id, number: r.number, customerId: r.customerId, customer: r.customer.name, date: r.date, dueDate: r.dueDate,
      totalCents: r.totalCents, paidCents, state,
      openCents: r.status === "ISSUED" ? Math.max(0, r.totalCents - paidCents) : 0,
    };
  });
}

/** The figures above the list: how many there are, and what the issued ones still owe. Only issued invoices are read for it. */
export async function invoiceSummary(db: TenantDb, where: Prisma.InvoiceWhereInput = {}): Promise<{ count: number; drafts: number; openCents: number; overdueCents: number }> {
  const [count, drafts, issued] = await Promise.all([
    db.invoice.count({ where }),
    db.invoice.count({ where: { ...where, status: "DRAFT" } }),
    listInvoices(db, { ...where, status: "ISSUED" }),
  ]);
  return {
    count,
    drafts,
    openCents: issued.reduce((s, r) => s + r.openCents, 0),
    overdueCents: issued.filter((r) => r.state === "overdue").reduce((s, r) => s + r.openCents, 0),
  };
}

/** How many invoices each customer has, and what they still owe: the Customers page. */
export async function customerSums(db: TenantDb): Promise<Map<string, { n: number; open: number }>> {
  const [counts, issued] = await Promise.all([
    db.invoice.groupBy({ by: ["customerId"], _count: { _all: true } }),
    listInvoices(db, { status: "ISSUED" }),
  ]);
  const sums = new Map(counts.map((c) => [c.customerId, { n: c._count._all, open: 0 }]));
  for (const r of issued) {
    const s = sums.get(r.customerId);
    if (s) s.open += r.openCents;
  }
  return sums;
}

/** Rows already read, by customer and by how late: a caller that has listed them needn't read them again. */
export function ageInvoices(rows: InvoiceRow[], today: Date): Aged {
  return ageing(
    rows.filter((r) => r.openCents > 0).map((r) => ({ party: r.customer, partyId: r.customerId, dueDate: r.dueDate, openCents: r.openCents })),
    today
  );
}

/** What is still unpaid, by customer and by how late: the Who owes you page, and list_invoices. */
export async function invoicesOwed(db: TenantDb, where: Prisma.InvoiceWhereInput = {}): Promise<Aged> {
  const [rows, today] = await Promise.all([listInvoices(db, { ...where, status: "ISSUED" }), companyToday(db)]);
  return ageInvoices(rows, today);
}

/** What an invoice says, on the page, the public link and the PDF: nothing of the books behind it. */
export type InvoiceView = {
  number: string | null;
  state: DocumentState;
  date: Date;
  dueDate: Date;
  company: string;
  fromDetails: string | null;
  billToName: string;
  billToAddress: string | null;
  lines: Array<{ description: string; quantityMilli: number; unitPriceCents: number; amountCents: number; taxable: boolean }>;
  subtotalCents: number;
  taxName: string | null;
  taxRateMilli: number;
  taxCents: number;
  totalCents: number;
  paidCents: number;
  notes: string | null;
  paymentUrl: string | null;
};

const VIEW = {
  number: true, status: true, date: true, dueDate: true, fromDetails: true, billToName: true, billToAddress: true, notes: true,
  paymentUrl: true, taxName: true, taxRateMilli: true, subtotalCents: true, taxCents: true, totalCents: true,
  customer: { select: { name: true, address: true } },
  lines: { orderBy: { position: "asc" }, select: { description: true, quantityMilli: true, unitPriceCents: true, amountCents: true, taxable: true } },
} as const;

export async function invoiceView(db: TenantDb, id: string, company: string): Promise<InvoiceView | null> {
  const i = await db.invoice.findUnique({ where: { id }, select: VIEW });
  if (!i) return null;
  const [paidCents, today, defaults] = await Promise.all([paidOn(INVOICE, db, id), companyToday(db), i.status === "DRAFT" ? invoiceDefaults(db) : null]);
  const { status, customer, billToName, billToAddress, fromDetails, ...rest } = i;
  return {
    ...rest,
    company,
    state: stateOf({ status, totalCents: i.totalCents, dueDate: i.dueDate, paidCents }, today),
    fromDetails: defaults ? defaults.fromDetails : fromDetails,
    billToName: billToName ?? customer.name,
    billToAddress: billToName ? billToAddress : customer.address,
    paidCents,
  };
}
