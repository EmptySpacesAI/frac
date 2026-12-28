"use server";

import { z } from "zod";
import { Cents as AnyCents, Day, Id, Text, firstProblem, type Fail } from "@/lib/actionSchemas";
import { noteWeb } from "@/lib/activity";
import { requireEditor, requireRenderedWorkspace } from "@/lib/auth/workspace";
import * as bills from "@/lib/bills";
import { revalidateBooks } from "@/lib/cache";
import type { TenantDb } from "@/lib/db";
import type { Candidate } from "@/lib/documentPayments";
import { MAX_LINES, MAX_QUANTITY_MILLI } from "@/lib/documentMath";
import { formatUSD } from "@/lib/money";

// Auth and input shape only; the rules are in lib/bills.ts.

// On a bill nothing is for nothing: a line, a match and a payment are each above zero.
const Cents = AnyCents.positive("Enter an amount above zero.");
/** The `updatedAt` the form loaded its bill with, sent back so a change made since isn't written over. */
const Seen = z.string().datetime().transform((s) => new Date(s));

async function billLabel(db: TenantDb, id: string): Promise<string> {
  const b = await db.bill.findUnique({ where: { id }, select: { vendorName: true, number: true, totalCents: true } });
  return b ? `${b.vendorName}${b.number ? `, ${b.number}` : ""}, ${formatUSD(b.totalCents)}` : "a bill";
}

const Bill = z.object({
  workspaceId: Id,
  id: Id.optional(),
  seen: Seen.optional(),
  vendorName: z.string().max(500),
  number: Text(500),
  date: Day,
  dueDate: Day,
  notes: Text(10_000),
  lines: z
    .array(z.object({ description: Text(5000), amountCents: Cents, accountId: z.string().min(1, "Pick what each line was for.").max(64), itemId: Id.nullable().optional(), quantityMilli: z.number().int().positive().max(MAX_QUANTITY_MILLI).nullable().optional() }))
    .min(1, "Add at least one line.")
    .max(MAX_LINES),
  clientReference: z.string().uuid().optional(),
});

export async function saveBill(raw: unknown): Promise<{ ok: true; id: string } | Fail> {
  const p = Bill.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const ws = await requireRenderedWorkspace(p.data.workspaceId);
  if (!ws.ok) return ws;
  const { workspaceId: _, id, seen, ...input } = p.data;
  const r = await bills.saveBill(ws.ctx.db, input, id, { seen });
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, id ? "Changed a bill" : "Added a bill", () => billLabel(ws.ctx.db, r.id));
  }
  return r;
}

export async function removeBill(raw: unknown): Promise<{ ok: true; mode: "deleted" | "voided"; message: string } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const label = await billLabel(ws.ctx.db, p.data);
  const r = await bills.removeBill(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, r.mode === "deleted" ? "Deleted a bill" : "Voided a bill", label);
    // Not only the button knows: one with an open date can still have to be kept (lib/bills.ts).
    return { ...r, message: r.mode === "deleted" ? "Bill deleted." : "Bill voided." };
  }
  return r;
}

const Search = z.object({ documentId: Id, search: z.string().max(200) });

/** Looks only: a payment further back than the Match dialog's own list. */
export async function searchPayments(raw: unknown): Promise<{ ok: true; candidates: Candidate[] } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Search.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  return { ok: true, candidates: await bills.paymentsFor(ws.ctx.db, p.data.documentId, p.data.search) };
}

const Match = z.object({ documentId: Id, transactionId: Id, amountCents: Cents.optional(), refile: z.boolean() });

export async function matchPayment(raw: unknown): Promise<{ ok: true; amountCents: number; openCents: number } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Match.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const { documentId: billId, ...input } = p.data;
  const r = await bills.matchPayment(ws.ctx.db, { billId, ...input });
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Matched a payment to a bill", async () => `${formatUSD(r.amountCents)} to ${await billLabel(ws.ctx.db, billId)}`);
  }
  return r;
}

const Record = z.object({
  documentId: Id,
  date: Day,
  amountCents: Cents,
  fundsAccountId: z.string().min(1, "Pick what it was paid from.").max(64),
  clientReference: z.string().uuid(),
});

export async function recordPayment(raw: unknown): Promise<{ ok: true; openCents: number } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Record.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const { documentId: billId, ...input } = p.data;
  const r = await bills.recordPayment(ws.ctx.db, { billId, ...input });
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Recorded a payment of a bill", async () => `${formatUSD(p.data.amountCents)} on ${await billLabel(ws.ctx.db, billId)}`);
  }
  return r;
}

export async function removePayment(raw: unknown): Promise<{ ok: true; deletedTransaction: boolean } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const payment = await ws.ctx.db.billPayment.findUnique({ where: { id: p.data }, select: { billId: true, amountCents: true } });
  const r = await bills.removePayment(ws.ctx.db, p.data);
  if (r.ok && payment) {
    revalidateBooks();
    await noteWeb(
      ws.ctx,
      r.deletedTransaction ? "Deleted a recorded payment" : "Took a payment off a bill",
      async () => `${formatUSD(payment.amountCents)} from ${await billLabel(ws.ctx.db, payment.billId)}`
    );
  }
  return r;
}

export async function removeFile(raw: unknown): Promise<{ ok: true } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const r = await bills.removeBillFile(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Removed a bill's file", () => billLabel(ws.ctx.db, p.data));
  }
  return r;
}
