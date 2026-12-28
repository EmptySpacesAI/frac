"use server";

import { z } from "zod";
import { Cents, Day, firstProblem as bad, Id } from "@/lib/actionSchemas";
import { noteWeb, txnLabel } from "@/lib/activity";
import { requireEditor } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { formatUSD } from "@/lib/money";
import { formatDate } from "@/lib/period";
import * as receipts from "@/lib/receipts";
import type { Result } from "@/lib/result";

// Auth and input shape only; the rules are in lib/receipts.ts. Each names a
// receipt, which another company's scope doesn't find.

const Says = z.object({
  id: Id,
  amountCents: Cents.positive("Enter an amount above zero.").nullable(),
  date: Day.nullable(),
});

export async function describeReceipt(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Says.safeParse(raw);
  if (!p.success) return bad(p.error);
  const { id, ...says } = p.data;
  const r = await receipts.describeReceipt(ws.ctx.db, id, says);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Described a receipt", async () => {
      const row = await receipts.readReceipt(ws.ctx.db, id);
      const said = [says.amountCents !== null ? formatUSD(says.amountCents) : null, says.date ? formatDate(says.date) : null].filter(Boolean).join(", ");
      return `${row?.filename ?? "a receipt"}: ${said || "amount and date cleared"}`;
    });
  }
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
  await noteWeb(ws.ctx, "Attached a file", async () => `${r.document.filename} to ${await txnLabel(ws.ctx.db, p.data.transactionId)}`);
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
