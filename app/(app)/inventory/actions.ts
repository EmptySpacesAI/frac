"use server";

import { z } from "zod";
import { noteWeb } from "@/lib/activity";
import { requireEditor, requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import type { TenantDb } from "@/lib/db";
import { formatQuantity, MAX_DOCUMENT_CENTS, MAX_QUANTITY_MILLI } from "@/lib/documentMath";
import * as inventory from "@/lib/inventory";
import { formatUSD } from "@/lib/money";
import { parseInputDate } from "@/lib/period";

// Auth and input shape only; the rules are in lib/inventory.ts.

type Fail = { ok: false; error: string };
const Id = z.string().min(1).max(64);
const Day = z
  .string()
  .transform((s) => parseInputDate(s))
  .refine((d): d is Date => d !== undefined, "Pick a real date.");
const Quantity = z.number().int().min(0).max(MAX_QUANTITY_MILLI, "That's more than an item can hold.");
const Cents = z.number().int().min(0).max(MAX_DOCUMENT_CENTS, "That amount is too large.");
const Note = z.string().max(5000).nullable();
const firstProblem = (e: z.ZodError): Fail => ({ ok: false, error: e.issues[0]?.message ?? "Check what you entered." });

const itemName = async (db: TenantDb, id: string) => (await db.item.findUnique({ where: { id }, select: { name: true } }))?.name ?? "an item";

const Item = z.object({ workspaceId: Id, id: Id.optional(), name: z.string().max(1000), sku: z.string().max(1000).nullable(), unitPriceCents: Cents, clientReference: z.string().uuid().optional() });

export async function saveItem(raw: unknown): Promise<{ ok: true; id: string } | Fail> {
  const p = Item.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const ws = await requireRenderedWorkspace(p.data.workspaceId);
  if (!ws.ok) return ws;
  const { workspaceId: _, id, ...input } = p.data;
  const r = await inventory.saveItem(ws.ctx.db, input, id);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, id ? "Changed an item" : "Added an item", await itemName(ws.ctx.db, r.id));
  }
  return r;
}

export async function removeItem(raw: unknown): Promise<{ ok: true; mode: "deleted" | "archived" } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const name = await itemName(ws.ctx.db, p.data);
  const r = await inventory.removeItem(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, r.mode === "deleted" ? "Deleted an item" : "Archived an item", name);
  }
  return r;
}

export async function restoreItem(raw: unknown): Promise<{ ok: true } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const r = await inventory.restoreItem(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Restored an item", await itemName(ws.ctx.db, p.data));
  }
  return r;
}

const Moved = { itemId: Id, date: Day, note: Note, clientReference: z.string().uuid() };
const Add = z.object({ ...Moved, quantityMilli: Quantity, costCents: Cents, fromAccountId: Id.nullable() });

export async function addStock(raw: unknown): Promise<{ ok: true } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Add.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const r = await inventory.addStock(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Added stock", `${formatQuantity(p.data.quantityMilli)} × ${await itemName(ws.ctx.db, p.data.itemId)}, ${formatUSD(p.data.costCents)}`);
  }
  return r;
}

const Sell = z.object({ ...Moved, quantityMilli: Quantity });

export async function recordSale(raw: unknown): Promise<{ ok: true; costCents: number } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Sell.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const r = await inventory.recordSale(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Recorded goods sold", `${formatQuantity(p.data.quantityMilli)} × ${await itemName(ws.ctx.db, p.data.itemId)}`);
  }
  return r;
}

const Count = z.object({ ...Moved, countedMilli: Quantity });

export async function countStock(raw: unknown): Promise<{ ok: true; differenceMilli: number } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Count.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const r = await inventory.countStock(ws.ctx.db, p.data);
  if (r.ok && r.differenceMilli !== 0) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Counted stock", `${await itemName(ws.ctx.db, p.data.itemId)}: ${formatQuantity(p.data.countedMilli)}`);
  }
  return r;
}

export async function undoMovement(raw: unknown): Promise<{ ok: true; mode: "deleted" | "reversed" } | Fail> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const m = await ws.ctx.db.stockMovement.findUnique({ where: { id: p.data }, select: { item: { select: { name: true } } } });
  const r = await inventory.undoMovement(ws.ctx.db, p.data);
  if (r.ok) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Undid a stock movement", m?.item.name ?? "an item");
  }
  return r;
}
