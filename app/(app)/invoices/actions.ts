"use server";

import { headers } from "next/headers";
import { z } from "zod";
import { noteWeb } from "@/lib/activity";
import { originFromHeaders } from "@/lib/auth/constants";
import { requireEditor, requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import type { TenantDb } from "@/lib/db";
import type { Candidate } from "@/lib/documentPayments";
import { MAX_DOCUMENT_CENTS, MAX_QUANTITY_MILLI } from "@/lib/documentMath";
import { emailInvoice } from "@/lib/invoiceEmail";
import { invoicePath, makeInvoiceLink, revokeInvoiceLink } from "@/lib/invoiceLinks";
import * as invoices from "@/lib/invoices";
import { formatUSD } from "@/lib/money";
import { parseInputDate } from "@/lib/period";

// Auth and input shape only; the rules are in lib/invoices.ts.

type Fail = { ok: false; error: string };
const Id = z.string().min(1).max(64);
const Text = (max: number) => z.string().max(max).nullable();
const Day = z
  .string()
  .transform((s) => parseInputDate(s))
  .refine((d): d is Date => d !== undefined, "Pick a real date.");
const Cents = z.number().int().nonnegative().max(MAX_DOCUMENT_CENTS, "That amount is too large.");

function firstProblem(e: z.ZodError): Fail {
  return { ok: false, error: e.issues[0]?.message ?? "Check what you entered." };
}

async function invoiceLabel(db: TenantDb, id: string): Promise<string> {
  const i = await db.invoice.findUnique({ where: { id }, select: { number: true, totalCents: true, customer: { select: { name: true } } } });
  return i ? `${i.number ?? "Draft"}, ${i.customer.name}, ${formatUSD(i.totalCents)}` : "an invoice";
}

const Customer = z.object({ workspaceId: Id, id: Id.optional(), name: z.string().max(500), email: Text(300), address: Text(2000) });

export async function saveCustomer(raw: unknown): Promise<{ ok: true; id: string } | Fail> {
  const p = Customer.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const ws = await requireRenderedWorkspace(p.data.workspaceId);
  if (!ws.ok) return ws;
  const { workspaceId: _, id, ...input } = p.data;
  const r = await invoices.saveCustomer(ws.ctx.db, input, id);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, id ? "Changed a customer" : "Added a customer", input.name);
  }
  return r;
}

export async function removeCustomer(raw: unknown): Promise<{ ok: true; mode: "deleted" | "archived" } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const name = (await ws.ctx.db.customer.findUnique({ where: { id: p.data }, select: { name: true } }))?.name ?? "";
  const r = await invoices.removeCustomer(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, r.mode === "deleted" ? "Deleted a customer" : "Archived a customer", name);
  }
  return r;
}

export async function restoreCustomer(raw: unknown): Promise<{ ok: true } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const r = await invoices.restoreCustomer(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Restored a customer", (await ws.ctx.db.customer.findUnique({ where: { id: p.data }, select: { name: true } }))?.name ?? "");
  }
  return r;
}

const Defaults = z.object({
  workspaceId: Id,
  prefix: z.string().max(50),
  nextNumber: z.number(),
  termsDays: z.number(),
  fromDetails: Text(5000),
  notes: Text(10_000),
  paymentUrl: Text(5000),
  taxName: Text(200),
  taxRateMilli: z.number(),
});

export async function saveInvoiceDefaults(raw: unknown): Promise<{ ok: true } | Fail> {
  const p = Defaults.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const ws = await requireRenderedWorkspace(p.data.workspaceId);
  if (!ws.ok) return ws;
  const { workspaceId: _, ...input } = p.data;
  const r = await invoices.saveInvoiceDefaults(ws.ctx.db, input);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Changed invoice settings", `Numbers from ${input.prefix}${input.nextNumber}`);
  }
  return r;
}

const Invoice = z.object({
  workspaceId: Id,
  id: Id.optional(),
  issue: z.boolean(),
  wasIssued: z.boolean().optional(),
  customerId: z.string().min(1, "Pick who the invoice is for.").max(64),
  date: Day,
  dueDate: Day,
  notes: Text(10_000),
  paymentUrl: Text(5000),
  taxName: Text(200),
  taxRateMilli: z.number(),
  lines: z
    .array(
      z.object({
        description: z.string().max(5000),
        quantityMilli: z.number().int().positive().max(MAX_QUANTITY_MILLI),
        unitPriceCents: Cents,
        accountId: z.string().min(1, "Pick what each line is booked to.").max(64),
        taxable: z.boolean(),
        itemId: Id.nullable().optional(),
      })
    )
    .min(1, "Add at least one line.")
    .max(invoices.MAX_LINES),
  clientReference: z.string().uuid().optional(),
});

export async function saveInvoice(raw: unknown): Promise<{ ok: true; id: string; number: string | null } | Fail> {
  const p = Invoice.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const ws = await requireRenderedWorkspace(p.data.workspaceId);
  if (!ws.ok) return ws;
  const { workspaceId: _, id, issue, wasIssued, ...input } = p.data;
  const r = await invoices.saveInvoice(ws.ctx.db, input, { id, issue, wasIssued });
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, issue ? "Issued an invoice" : id ? "Changed an invoice" : "Drafted an invoice", await invoiceLabel(ws.ctx.db, r.id));
  }
  return r;
}

export async function issueInvoice(raw: unknown): Promise<{ ok: true; number: string } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const r = await invoices.issueInvoice(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Issued an invoice", await invoiceLabel(ws.ctx.db, p.data));
  }
  return r;
}

export async function deleteDraft(raw: unknown): Promise<{ ok: true } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const label = await invoiceLabel(ws.ctx.db, p.data);
  const r = await invoices.deleteDraft(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Deleted a draft invoice", label);
  }
  return r;
}

export async function voidInvoice(raw: unknown): Promise<{ ok: true } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const r = await invoices.voidInvoice(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Voided an invoice", await invoiceLabel(ws.ctx.db, p.data));
  }
  return r;
}

const Search = z.object({ documentId: Id, search: z.string().max(200) });

/** Looks only: a deposit further back than the Match dialog's own list. */
export async function searchDeposits(raw: unknown): Promise<{ ok: true; candidates: Candidate[] } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Search.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  return { ok: true, candidates: await invoices.depositsFor(ws.ctx.db, p.data.documentId, p.data.search) };
}

const Match = z.object({ documentId: Id, transactionId: Id, amountCents: Cents.positive().optional(), feeCents: Cents.positive().optional(), refile: z.boolean() });

export async function matchPayment(raw: unknown): Promise<{ ok: true; amountCents: number; openCents: number } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Match.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const { documentId: invoiceId, ...input } = p.data;
  const r = await invoices.matchPayment(ws.ctx.db, { invoiceId, ...input });
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Matched a payment", `${formatUSD(r.amountCents)} to ${await invoiceLabel(ws.ctx.db, invoiceId)}`);
  }
  return r;
}

const Record = z.object({
  documentId: Id,
  date: Day,
  amountCents: Cents.positive(),
  fundsAccountId: z.string().min(1, "Pick where the money went.").max(64),
  clientReference: z.string().uuid(),
});

export async function recordPayment(raw: unknown): Promise<{ ok: true; openCents: number } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Record.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const { documentId: invoiceId, ...input } = p.data;
  const r = await invoices.recordPayment(ws.ctx.db, { invoiceId, ...input });
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Recorded a payment", `${formatUSD(p.data.amountCents)} on ${await invoiceLabel(ws.ctx.db, invoiceId)}`);
  }
  return r;
}

export async function removePayment(raw: unknown): Promise<{ ok: true; deletedTransaction: boolean } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const payment = await ws.ctx.db.invoicePayment.findUnique({ where: { id: p.data }, select: { invoiceId: true, amountCents: true } });
  const r = await invoices.removePayment(ws.ctx.db, p.data);
  if (r.ok && payment) {
    revalidateBooks();
    await noteWeb(
      ws.ctx,
      r.deletedTransaction ? "Deleted a recorded payment" : "Took a payment off an invoice",
      `${formatUSD(payment.amountCents)} from ${await invoiceLabel(ws.ctx.db, payment.invoiceId)}`
    );
  }
  return r;
}

export async function makeLink(raw: unknown): Promise<{ ok: true; url: string } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const token = await makeInvoiceLink(ws.ctx.db, p.data);
  if (!token) return { ok: false, error: "Issue the invoice before sharing it." };
  revalidateBooks();
  await noteWeb(ws.ctx, "Made an invoice link", await invoiceLabel(ws.ctx.db, p.data));
  return { ok: true, url: `${originFromHeaders(await headers())}${invoicePath(token)}` };
}

export async function revokeLink(raw: unknown): Promise<{ ok: true } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  if (await revokeInvoiceLink(ws.ctx.db, p.data)) await noteWeb(ws.ctx, "Took back an invoice link", await invoiceLabel(ws.ctx.db, p.data));
  revalidateBooks();
  return { ok: true };
}

export async function emailLink(raw: unknown): Promise<{ ok: true; to: string } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const r = await emailInvoice(ws.ctx.db, p.data, { userId: ws.ctx.userId, email: ws.ctx.session.email }, originFromHeaders(await headers()));
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Emailed an invoice", `${await invoiceLabel(ws.ctx.db, p.data)} to ${r.to}`);
  }
  return r;
}
