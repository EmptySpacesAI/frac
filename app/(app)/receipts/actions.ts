"use server";

import { z } from "zod";
import { noteWeb, txnLabel } from "@/lib/activity";
import { requireEditor } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { MAX_DOCUMENT_CENTS } from "@/lib/documentMath";
import { parseInputDate } from "@/lib/period";
import * as receipts from "@/lib/receipts";
import type { Result } from "@/lib/result";

// Auth and input shape only; the rules are in lib/receipts.ts. Each names a
// receipt, which another company's scope doesn't find.

const Id = z.string().min(1).max(64);
const bad = (e: z.ZodError): Result => ({ ok: false, error: e.issues[0]?.message ?? "Check what you entered." });

const Says = z.object({
  id: Id,
  amountCents: z.number().int().positive("Enter an amount above zero.").max(MAX_DOCUMENT_CENTS, "That amount is too large.").nullable(),
  date: z
    .string()
    .transform((s) => parseInputDate(s))
    .refine((d): d is Date => d !== undefined, "Pick a real date.")
    .nullable(),
});

export async function describeReceipt(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Says.safeParse(raw);
  if (!p.success) return bad(p.error);
  const { id, ...says } = p.data;
  const r = await receipts.describeReceipt(ws.ctx.db, id, says);
  if (r.ok) revalidateBooks();
  return r;
}

const Attach = z.object({ receiptId: Id, transactionId: Id });

export async function attachReceipt(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Attach.safeParse(raw);
  if (!p.success) return bad(p.error);
  const r = await receipts.attachReceipt(ws.ctx.db, p.data);
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, "Attached a file", `${r.document.filename} to ${await txnLabel(ws.ctx.db, p.data.transactionId)}`);
  return { ok: true };
}

export async function removeReceipt(id: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(id);
  if (!p.success) return bad(p.error);
  const row = await receipts.readReceipt(ws.ctx.db, p.data);
  const r = await receipts.removeReceipt(ws.ctx.db, p.data);
  if (r.ok) revalidateBooks();
  if (r.ok && row) await noteWeb(ws.ctx, "Deleted a receipt", row.filename);
  return r;
}
