import { Prisma } from "@prisma/client";
import type { TenantDb, WorkspaceDb } from "@/lib/db";
import { isCashAccount, isFeedBank, NORMAL_BALANCE, UNCATEGORIZED_INCOME_CODE } from "@/lib/accounts";
import { companyToday } from "@/lib/companyClock";
import {
  apportion, invoiceTotals, MAX_DOCUMENT_CENTS, MAX_QUANTITY_MILLI, stateOf, type DocumentState, type Share,
} from "@/lib/documentMath";
import { MONEY_OUT } from "@/lib/feedSigns";
import { deleteEntry, otherSideProblem, splitTransactionIn } from "@/lib/journalEdits";
import { lockForEdit } from "@/lib/journal";
import { booksLockedThrough, isLocked, lockError } from "@/lib/lock";
import { addTransactionIn, manualDateError } from "@/lib/manual";
import { formatUSD, parseMoneyInput } from "@/lib/money";
import { likeText } from "@/lib/search";
import { Refused, fail, type Result } from "@/lib/result";
import { invoiceSettlements, paidByDocument, payableLines, PAYING_TRANSACTION, type Settlement } from "@/lib/settlements";
import { simplefinFeeds } from "@/lib/syncSimplefin";

// Customers and invoices. Nothing here writes to the books but a payment
// typed in by hand (a cash sale's money, which no bank will report): an
// invoice is paid by pointing it at a deposit the books already have. See
// docs/invoices.md; what a payment is worth is lib/settlements.ts.

export const MAX_LINES = 50;
export const PREFIX_PATTERN = /^[A-Za-z0-9#/_-]{0,10}$/;
/** A payment recorded on an invoice names its own entry with this, so taking it back takes the money with it. */
const RECORDED_PREFIX = "invpay:";

// ── Customers ───────────────────────────────────────────────────────────────

export type CustomerInput = { name: string; email: string | null; address: string | null };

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

export async function saveCustomer(db: WorkspaceDb, input: CustomerInput, id?: string): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  try {
    const data = cleanCustomer(input);
    if (id) {
      if ((await db.customer.updateMany({ where: { id }, data })).count === 0) throw new Refused("Customer not found.");
      return { ok: true, id };
    }
    return { ok: true, id: (await db.customer.create({ data, select: { id: true } })).id };
  } catch (e) {
    return fail(e);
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
  const r = await db.customer.updateMany({ where: { id }, data: { isArchived: false } });
  return r.count ? { ok: true } : { ok: false, error: "Customer not found." };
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

const trimmed = (s: string | null | undefined, max: number, what: string): string | null => {
  const t = s?.trim() || null;
  if (t && t.length > max) throw new Refused(`${what} is too long: ${max.toLocaleString("en-US")} characters at most.`);
  return t;
};

/**
 * The owner's own payment page: an https address and nothing else, since it
 * becomes a button a customer presses. No user:password@ in it, which is how
 * a link is dressed up as another site's.
 */
export function cleanPaymentUrl(raw: string | null | undefined): string | null {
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
    await db.invoiceSettings.upsert({ where: { workspaceId: db.workspaceId }, update: data, create: data });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

/** The next free number, taken under the settings row's lock so two invoices issued at once can't both get it. */
async function takeNumber(tx: TenantDb): Promise<string> {
  await tx.$executeRaw`INSERT INTO "InvoiceSettings" ("workspaceId") VALUES (current_workspace_id()) ON CONFLICT DO NOTHING`;
  const [row] = await tx.$queryRaw<Array<{ prefix: string; nextNumber: number }>>`
    SELECT "prefix", "nextNumber" FROM "InvoiceSettings" FOR UPDATE`;
  for (let n = row.nextNumber; ; n++) {
    const number = `${row.prefix}${String(n).padStart(4, "0")}`;
    if (await tx.invoice.findFirst({ where: { number }, select: { id: true } })) continue;
    await tx.invoiceSettings.updateMany({ data: { nextNumber: n + 1 } });
    return number;
  }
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

export type InvoiceLineInput = { description: string; quantityMilli: number; unitPriceCents: number; accountId: string; taxable: boolean };

export type InvoiceInput = {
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

function checkDates(date: Date, dueDate: Date): void {
  const bad = manualDateError(date);
  if (bad) throw new Refused(bad);
  if (Number.isNaN(dueDate.getTime()) || dueDate.getTime() < date.getTime()) throw new Refused("The due date can't be before the invoice's own date.");
  if (dueDate.getTime() - date.getTime() > 5 * 366 * 86_400_000) throw new Refused("That due date is more than five years away. Check the year.");
}

/** The columns and lines an invoice is written with, checked. */
async function prepared(tx: TenantDb, input: InvoiceInput, keepCustomer?: string) {
  checkDates(input.date, input.dueDate);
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
  await tx.$queryRaw`SELECT 1 FROM "Invoice" WHERE "id" = ${id} FOR UPDATE`;
  const invoice = await tx.invoice.findUnique({
    where: { id },
    select: {
      id: true, number: true, status: true, date: true, customerId: true, totalCents: true, taxCents: true, taxAccountId: true,
      customer: { select: { name: true, address: true } },
      lines: { orderBy: { position: "asc" }, select: { accountId: true, amountCents: true } },
    },
  });
  if (!invoice) throw new Refused("Invoice not found. It may have been deleted.");
  return invoice;
}

type LockedInvoice = Awaited<ReturnType<typeof lockInvoice>>;

/** What an invoice is made of, account by account: its sales, and the tax. */
export function invoiceShares(i: { taxCents: number; taxAccountId: string | null; lines: Share[] }): Share[] {
  return [...i.lines, ...(i.taxCents > 0 && i.taxAccountId ? [{ accountId: i.taxAccountId, amountCents: i.taxCents }] : [])];
}

async function paidOn(tx: TenantDb, invoiceId: string): Promise<number> {
  return paidByDocument(await invoiceSettlements(tx, [invoiceId])).get(invoiceId) ?? 0;
}

/** An account the invoice is booked to may have been archived since: nothing more can be filed there, and this says which one to bring back. */
async function refuseArchived(tx: TenantDb, shares: Share[]): Promise<void> {
  const a = await tx.account.findFirst({ where: { id: { in: shares.map((s) => s.accountId) }, isArchived: true }, select: { code: true, name: true } });
  if (a) throw new Refused(`${a.code} ${a.name}, which this invoice is booked to, is archived. Restore it on the Chart of accounts first.`);
}

/** Gives a draft its number and the words it was issued with. Its day must be open. */
async function issueLocked(tx: TenantDb, invoice: LockedInvoice): Promise<string> {
  const locked = await lockError(tx, invoice.date);
  if (locked) throw new Refused(locked);
  await refuseArchived(tx, invoiceShares(invoice));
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
 * else has issued since isn't rewritten under its customer.
 */
export async function saveInvoice(db: WorkspaceDb, input: InvoiceInput, opts: { id?: string; issue?: boolean; wasIssued?: boolean } = {}): Promise<Saved> {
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
      const p = await prepared(tx, input, old?.customerId);
      if (old?.status === "ISSUED") {
        const locked = await lockError(tx, old.date, input.date);
        if (locked) throw new Refused(locked);
        const paid = await paidOn(tx, old.id);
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
      if ((await paidOn(tx, id)) > 0) throw new Refused("It has payments on it. Take them off first, or leave it as it is.");
      // Ones worth nothing (the check bounced) go: nothing may come back to life on a void invoice.
      await tx.invoicePayment.deleteMany({ where: { invoiceId: id } });
      const closed = isLocked(invoice.date, await booksLockedThrough(tx));
      await tx.invoice.update({ where: { id }, data: { status: "VOID", voidedOn: closed ? await companyToday(tx) : invoice.date }, select: { id: true } });
    });
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

// ── Getting paid ────────────────────────────────────────────────────────────

/** Files what a deposit brought by what the invoice sold, sales tax apart, leaving any of it that paid something else where it was. */
async function refile(tx: TenantDb, transactionId: string, takes: Settlement["takes"], parts: Share[]): Promise<void> {
  const t = await tx.transaction.findUniqueOrThrow({ where: { id: transactionId }, select: PAYING_TRANSACTION });
  const taken = new Map(takes.map((x) => [x.lineId, x.amountCents]));
  const rest = payableLines(t, "IN").map((l) => ({ accountId: l.accountId, amountCents: l.amountCents - (taken.get(l.id) ?? 0) }));
  await splitTransactionIn(tx, transactionId, [...rest.filter((r) => r.amountCents > 0), ...parts]);
}

/**
 * Says a deposit in the books paid an invoice, or `amountCents` of it. Books
 * nothing: the deposit was income (or whatever it was filed to) when the bank
 * sent it, and stays the one record of the money. `refile` also moves it to
 * the accounts the invoice was sold under, for a deposit nobody had
 * categorised or one that holds sales tax.
 */
export async function matchPayment(
  db: WorkspaceDb,
  input: { invoiceId: string; transactionId: string; amountCents?: number; refile?: boolean }
): Promise<{ ok: true; amountCents: number; openCents: number } | { ok: false; error: string }> {
  try {
    return await db.$tx(async (tx) => {
      // The transaction first, as every edit of one takes it; the invoice after.
      await lockForEdit(tx, { transactionIds: [input.transactionId] });
      const invoice = await lockInvoice(tx, input.invoiceId);
      if (invoice.status !== "ISSUED") throw new Refused(invoice.status === "VOID" ? "It's void, so it can't be paid." : "Issue it before matching a payment to it.");
      const t = await tx.transaction.findUnique({ where: { id: input.transactionId }, select: PAYING_TRANSACTION });
      if (!t) throw new Refused("Deposit not found.");
      const lines = payableLines(t, "IN");
      if (lines.length === 0) throw new Refused("That isn't a deposit that can pay an invoice: it was money out, a transfer, still pending, or reversed.");
      const locked = await lockError(tx, t.journalEntry!.date);
      if (locked) throw new Refused(locked);
      const others = await tx.invoicePayment.findMany({ where: { transactionId: t.id }, select: { invoiceId: true } });
      if (others.some((p) => p.invoiceId === invoice.id)) throw new Refused("That deposit is already matched to this invoice. Take it off to change the amount.");
      const settled = await invoiceSettlements(tx, [invoice.id, ...others.map((p) => p.invoiceId)]);
      const open = invoice.totalCents - (paidByDocument(settled).get(invoice.id) ?? 0);
      if (open <= 0) throw new Refused("It's already paid in full.");
      const available = lines.reduce((s, l) => s + l.amountCents, 0) - settled.filter((s) => s.transaction.id === t.id).reduce((n, s) => n + s.amountCents, 0);
      if (available <= 0) throw new Refused("All of that deposit is already matched to other invoices.");
      const amountCents = input.amountCents ?? Math.min(open, available);
      if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Refused("Enter an amount above zero.");
      if (amountCents > open) throw new Refused(`Only ${formatUSD(open)} of it is still owed.`);
      if (amountCents > available) throw new Refused(`Only ${formatUSD(available)} of that deposit is left to match.`);
      if (input.refile) await refuseArchived(tx, invoiceShares(invoice));
      const made = await tx.invoicePayment.create({ data: { invoiceId: invoice.id, transactionId: t.id, amountCents }, select: { id: true } });
      if (input.refile) {
        const mine = (await invoiceSettlements(tx, [invoice.id])).find((s) => s.paymentId === made.id)!;
        await refile(tx, t.id, mine.takes, apportion(invoiceShares(invoice), invoice.totalCents - open, amountCents));
      }
      return { ok: true as const, amountCents, openCents: open - amountCents };
    });
  } catch (e) {
    return fail(e);
  }
}

/**
 * Records money no bank will report: cash, a check that went to an account
 * Frac doesn't see, an owner paid personally. This one does write to the
 * books, the only thing on an invoice that does, because nothing else will:
 * a transaction for the money, filed to what the invoice sold. Refused into a
 * bank that is connected, whose own deposit will arrive and be matched.
 */
export async function recordPayment(
  db: WorkspaceDb,
  input: { invoiceId: string; date: Date; amountCents: number; fundsAccountId: string; clientReference: string }
): Promise<{ ok: true; openCents: number } | { ok: false; error: string }> {
  const clientReference = `${RECORDED_PREFIX}${input.clientReference}`;
  try {
    return await db.$tx(async (tx) => {
      const invoice = await lockInvoice(tx, input.invoiceId);
      // Read under the invoice's lock, so a second press waits for the first and finds it.
      const before = await tx.invoicePayment.count({ where: { invoiceId: invoice.id, transaction: { journalEntry: { clientReference } } } });
      if (before > 0) return { ok: true as const, openCents: invoice.totalCents - (await paidOn(tx, invoice.id)) };
      if (invoice.status !== "ISSUED") throw new Refused(invoice.status === "VOID" ? "It's void, so it can't be paid." : "Issue it before recording a payment on it.");
      const paid = await paidOn(tx, invoice.id);
      const open = invoice.totalCents - paid;
      if (open <= 0) throw new Refused("It's already paid in full.");
      if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) throw new Refused("Enter an amount above zero.");
      if (input.amountCents > open) throw new Refused(`Only ${formatUSD(open)} of it is still owed.`);
      await refuseFedBank(tx, input.fundsAccountId);
      await refuseArchived(tx, invoiceShares(invoice));
      const transactionId = await addTransactionIn(tx, {
        direction: "IN",
        date: input.date,
        description: `${invoice.customer.name}, ${invoice.number}`.slice(0, 200),
        fundsAccountId: input.fundsAccountId,
        parts: apportion(invoiceShares(invoice), paid, input.amountCents),
        clientReference,
      });
      await tx.invoicePayment.create({ data: { invoiceId: invoice.id, transactionId, amountCents: input.amountCents }, select: { id: true } });
      return { ok: true as const, openCents: open - input.amountCents };
    });
  } catch (e) {
    return fail(e);
  }
}

/** A bank whose own feed will bring this money in: typing it in as well books it twice. */
export async function refuseFedBank(tx: TenantDb, accountId: string): Promise<void> {
  const account = await tx.account.findUnique({ where: { id: accountId }, select: { id: true, code: true, name: true, type: true, isCash: true, isArchived: true } });
  if (!account) throw new Refused("Pick where the money went.");
  const fed =
    (isFeedBank(account) && (await otherSideProblem(tx, account, undefined, "MANUAL")) !== null) ||
    (isCashAccount(account) && (await simplefinFeeds(tx, account.id)));
  if (fed && !account.isArchived) {
    throw new Refused(`${account.name} is connected, so this will arrive by itself and would be counted twice. Match it once the bank sends it.`);
  }
}

/**
 * Takes a payment off an invoice. A deposit stays in the books as it is. A
 * payment that was recorded here goes altogether, its money with it: left
 * behind, it would count a second time when the right one is put in.
 */
export async function removePayment(db: WorkspaceDb, paymentId: string): Promise<{ ok: true; deletedTransaction: boolean } | { ok: false; error: string }> {
  try {
    const p = await db.invoicePayment.findUnique({
      where: { id: paymentId },
      select: {
        transactionId: true,
        transaction: { select: { source: true, journalEntry: { select: { id: true, clientReference: true } }, _count: { select: { invoicePayments: true } } } },
      },
    });
    if (!p) throw new Refused("Payment not found. It may have been taken off already.");
    const entry = p.transaction.journalEntry;
    if (p.transaction.source === "MANUAL" && entry?.clientReference?.startsWith(RECORDED_PREFIX) && p.transaction._count.invoicePayments === 1) {
      const r = await deleteEntry(db, entry.id);
      return r.ok ? { ok: true, deletedTransaction: true } : r;
    }
    await db.$tx(async (tx) => {
      await lockForEdit(tx, { transactionIds: [p.transactionId] });
      const t = await tx.transaction.findUnique({ where: { id: p.transactionId }, select: { date: true, journalEntry: { select: { date: true } } } });
      const locked = t ? await lockError(tx, t.journalEntry?.date ?? t.date) : null;
      if (locked) throw new Refused(locked);
      await tx.invoicePayment.deleteMany({ where: { id: paymentId } });
    });
    return { ok: true, deletedTransaction: false };
  } catch (e) {
    return fail(e);
  }
}

export type Deposit = {
  id: string;
  date: Date;
  description: string;
  /** What of it isn't matched to an invoice yet. */
  availableCents: number;
  accounts: string[];
  /** Comes to exactly what is owed. */
  exact: boolean;
  /** Whether it can be filed by the invoice's own accounts, and whether that would change anything. */
  refile: "no" | "offer" | "suggest";
};

const DEPOSITS_READ = 400;
const DEPOSITS_SHOWN = 40;

/**
 * Deposits that could have paid an invoice: the ones for exactly what is owed
 * first, however old, then the newest. `search`: words on the bank's line, or
 * an amount, for one further back than the list goes.
 */
export async function depositsFor(db: TenantDb, invoiceId: string, search?: string): Promise<Deposit[]> {
  const invoice = await db.invoice.findUnique({
    where: { id: invoiceId },
    select: { id: true, date: true, totalCents: true, taxCents: true, taxAccountId: true, lines: { select: { accountId: true } } },
  });
  if (!invoice) return [];
  const [lockedThrough, paid] = await Promise.all([booksLockedThrough(db, { view: true }), paidOn(db, invoiceId)]);
  const open = invoice.totalCents - paid;
  const could: Prisma.TransactionWhereInput = {
    NOT: MONEY_OUT,
    isIgnored: false,
    isPending: false,
    transferPairId: null,
    journalEntry: { reversedBy: { is: null }, ...(lockedThrough ? { date: { gt: lockedThrough } } : {}) },
    // A customer may pay before the invoice is written; a quarter is early enough.
    date: { gte: new Date(invoice.date.getTime() - 92 * 86_400_000) },
    invoicePayments: { none: { invoiceId } },
  };
  const read = (where: Prisma.TransactionWhereInput, take: number) =>
    db.transaction.findMany({ where: { AND: [could, where] }, orderBy: [{ date: "desc" }, { id: "desc" }], take, select: PAYING_TRANSACTION });
  const words = search?.trim();
  const amount = words ? parseMoneyInput(words) : null;
  // The newest, and the exact ones on their own: a busy shop's February deposit is thousands of rows down by December.
  const [exact, newest] = await Promise.all([
    words ? [] : read({ amountCents: open }, DEPOSITS_SHOWN),
    read(words ? { OR: [{ description: { contains: likeText(words), mode: "insensitive" } }, ...(amount ? [{ amountCents: amount }] : [])] } : {}, DEPOSITS_READ),
  ]);
  const rows = [...new Map([...exact, ...newest].map((t) => [t.id, t])).values()];
  const ids = rows.map((t) => t.id);
  const busy = await db.invoicePayment.findMany({ where: { transactionId: { in: ids } }, select: { invoiceId: true } });
  const used = new Map<string, number>();
  for (const s of await invoiceSettlements(db, [...new Set(busy.map((b) => b.invoiceId))])) {
    used.set(s.transaction.id, (used.get(s.transaction.id) ?? 0) + s.amountCents);
  }
  const names = new Map((await db.account.findMany({ select: { id: true, code: true, name: true } })).map((a) => [a.id, a]));
  const own = new Set(invoice.lines.map((l) => l.accountId));
  const out: Deposit[] = [];
  for (const t of rows) {
    if (isLocked(t.journalEntry!.date, lockedThrough)) continue;
    const lines = payableLines(t, "IN");
    const availableCents = lines.reduce((s, l) => s + l.amountCents, 0) - (used.get(t.id) ?? 0);
    if (availableCents <= 0) continue;
    const bothSides = t.journalEntry!.lines.filter((l) => l.debitCents > 0).length > 1;
    const filed = lines.every((l) => own.has(l.accountId)) && invoice.taxCents === 0;
    const undecided = lines.some((l) => names.get(l.accountId)?.code === UNCATEGORIZED_INCOME_CODE);
    out.push({
      id: t.id,
      date: t.date,
      description: t.description,
      availableCents,
      accounts: [...new Set(lines.map((l) => `${names.get(l.accountId)?.code} ${names.get(l.accountId)?.name}`))],
      exact: availableCents === open,
      refile: bothSides || filed ? "no" : undecided || (invoice.taxCents > 0 && !lines.some((l) => l.accountId === invoice.taxAccountId)) ? "suggest" : "offer",
    });
  }
  return out.sort((a, b) => Number(b.exact) - Number(a.exact)).slice(0, DEPOSITS_SHOWN);
}

// ── Reading them ────────────────────────────────────────────────────────────

export type InvoiceRow = {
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

/** Every invoice with what it is owed, newest first. */
export async function listInvoices(db: TenantDb, where: Prisma.InvoiceWhereInput = {}): Promise<InvoiceRow[]> {
  const [today, rows, settlements] = await Promise.all([
    companyToday(db),
    db.invoice.findMany({
      where,
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      select: { id: true, number: true, status: true, date: true, dueDate: true, totalCents: true, customerId: true, billToName: true, customer: { select: { name: true } } },
    }),
    invoiceSettlements(db),
  ]);
  const paid = paidByDocument(settlements);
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
  const [paidCents, today, defaults] = await Promise.all([paidOn(db, id), companyToday(db), i.status === "DRAFT" ? invoiceDefaults(db) : null]);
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

export type InvoicePaymentRow = {
  id: string;
  transactionId: string;
  date: Date;
  description: string;
  matchedCents: number;
  /** Less than was matched when the deposit changed since; nothing when it no longer counts. */
  amountCents: number;
  recorded: boolean;
  locked: boolean;
};

export async function invoicePayments(db: TenantDb, id: string): Promise<InvoicePaymentRow[]> {
  const [settled, lockedThrough] = await Promise.all([invoiceSettlements(db, [id]), booksLockedThrough(db, { view: true })]);
  const entries = settled.flatMap((s) => (s.transaction.journalEntry ? [s.transaction.journalEntry.id] : []));
  const recorded = new Set(
    (await db.journalEntry.findMany({ where: { id: { in: entries }, clientReference: { startsWith: RECORDED_PREFIX } }, select: { id: true } })).map((e) => e.id)
  );
  return settled.map((s) => ({
    id: s.paymentId, transactionId: s.transaction.id, date: s.date, description: s.transaction.description,
    matchedCents: s.matchedCents, amountCents: s.amountCents,
    recorded: s.transaction.source === "MANUAL" && recorded.has(s.transaction.journalEntry?.id ?? ""),
    locked: isLocked(s.date, lockedThrough),
  }));
}
