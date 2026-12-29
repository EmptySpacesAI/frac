"use server";

import { z } from "zod";
import { Day, firstProblem, Id } from "@/lib/actionSchemas";
import { noteWeb } from "@/lib/activity";
import * as assets from "@/lib/assets";
import { requireEditor, requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { formatUSD } from "@/lib/money";
import { formatDate } from "@/lib/period";

// Auth + input shape only; the rules live in lib/assets.ts.

type Answer = { ok: true; message: string } | { ok: false; error: string };

const Form = assets.AssetInput.extend({ inServiceOn: Day, depreciateFrom: Day.nullable() });
const months = (n: number) => `${n} ${n === 1 ? "month" : "months"} of depreciation`;

// The rendered company: a new asset names no row that would stop it landing in
// one switched to in another tab.
export async function saveAsset(workspaceId: string, rawId: unknown, raw: unknown): Promise<(Answer & { ok: false }) | { ok: true; message: string; id: string }> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const row = Id.nullable().safeParse(rawId);
  if (!row.success) return firstProblem(row.error);
  const id = row.data;
  const parsed = Form.safeParse(raw);
  if (!parsed.success) return firstProblem(parsed.error);
  const r = await assets.saveAsset(ws.ctx.db, parsed.data, id ?? undefined);
  if (!r.ok) return r;
  await noteWeb(ws.ctx, id ? "Edited an asset" : "Added an asset", assets.assetLabel(parsed.data));
  revalidateBooks();
  const what = id ? "Saved." : `Added ${parsed.data.name}.`;
  return { ok: true, id: r.id, message: r.booked > 0 ? `${what} Booked ${months(r.booked)}.` : what };
}

// The rendered company: it names no row, so without that it would book the
// months due in whichever company another tab had switched to.
export async function bookDepreciation(workspaceId: string): Promise<Answer> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const { booked } = await assets.bookDepreciation(ws.ctx.db);
  if (booked > 0) {
    await noteWeb(ws.ctx, "Booked depreciation", months(booked));
    revalidateBooks();
  }
  return { ok: true, message: booked > 0 ? `Booked ${months(booked)}.` : "Everything due is booked already." };
}

const Disposal = z.object({ id: Id, on: Day, proceedsCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) });

export async function disposeAsset(raw: unknown): Promise<Answer> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = Disposal.safeParse(raw);
  if (!parsed.success) return firstProblem(parsed.error);
  const { id, on, proceedsCents } = parsed.data;
  const asset = await db.fixedAsset.findUnique({ where: { id }, select: { name: true } });
  const r = await assets.disposeAsset(db, id, { on, proceedsCents });
  if (!r.ok) return r;
  const outcome = r.gainCents === 0 ? "no gain or loss" : `a ${r.gainCents > 0 ? "gain" : "loss"} of ${formatUSD(Math.abs(r.gainCents))}`;
  await noteWeb(ws.ctx, "Disposed of an asset", `${asset?.name ?? "An asset"}, ${formatDate(on)}, ${formatUSD(proceedsCents)}, ${outcome}`);
  revalidateBooks();
  return { ok: true, message: `Booked with ${outcome}.${proceedsCents > 0 ? ` File the money you got for it to ${r.assetAccount}.` : ""}` };
}

export async function undoDisposal(id: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  return onAsset(id, "Undid an asset's disposal", assets.undoDisposal);
}

export async function removeAsset(id: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  return onAsset(id, "Removed an asset", assets.removeAsset);
}

async function onAsset(raw: unknown, action: string, run: typeof assets.removeAsset): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const id = p.data;
  const asset = await db.fixedAsset.findUnique({ where: { id }, select: { name: true } });
  const r = await run(db, id);
  if (r.ok) {
    await noteWeb(ws.ctx, action, asset?.name ?? "an asset");
    revalidateBooks();
  }
  return r;
}
