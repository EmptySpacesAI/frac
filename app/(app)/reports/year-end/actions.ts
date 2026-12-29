"use server";

import { z } from "zod";
import { requireEditor, requireRenderedCloser } from "@/lib/auth/workspace";
import { bookResidual } from "@/lib/close";
import { formatUSD } from "@/lib/money";
import { revalidateBooks } from "@/lib/cache";
import { accountLabel, noteWeb } from "@/lib/activity";
import { closeBooks as close, reopenBooks as reopen } from "@/lib/lock";
import { parseInputDate } from "@/lib/period";

type Result = { ok: true } | { ok: false; error: string };

const Close = z.object({ through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

export async function closeBooks(workspaceId: string, raw: unknown): Promise<Result> {
  const ws = await requireRenderedCloser(workspaceId);
  if (!ws.ok) return ws;
  const parsed = Close.safeParse(raw);
  const date = parsed.success ? parseInputDate(parsed.data.through) : undefined;
  if (!date) return { ok: false, error: "Pick a date." };
  // Yesterday at the latest — lib/lock.ts → closeBooks says why.
  const r = await close(ws.ctx.db, date);
  if (r.ok) revalidateBooks();
  if (r.ok) await noteWeb(ws.ctx, "Closed the books", `through ${parsed.success ? parsed.data.through : ""}`);
  return r;
}

export async function reopenBooks(workspaceId: string): Promise<Result> {
  const ws = await requireRenderedCloser(workspaceId);
  if (!ws.ok) return ws;
  const r = await reopen(ws.ctx.db);
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, "Reopened the books", "everything is editable again");
  return { ok: true };
}

const Residual = z.object({ accountId: z.string().min(1), through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

/**
 * Books a Wise residual the close checklist found to 4950 (lib/close.ts). Any
 * member's: it is a correcting entry like any other, refused in the closed
 * period.
 */
export async function bookFxResidual(raw: unknown): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = Residual.safeParse(raw);
  const through = parsed.success ? parseInputDate(parsed.data.through) : undefined;
  if (!parsed.success || !through) return { ok: false, error: "Missing account or date." };
  const r = await bookResidual(db, parsed.data.accountId, through);
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, "Booked an FX residual", `${await accountLabel(db, parsed.data.accountId)}: ${formatUSD(Math.abs(r.cents))} to 4950`);
  return { ok: true, message: `Booked ${formatUSD(Math.abs(r.cents))} to 4950 Realized FX Gain / (Loss).` };
}
