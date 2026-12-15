"use server";

import { z } from "zod";
import { requireRenderedOwner, requireEditor } from "@/lib/auth/workspace";
import { bookResidual } from "@/lib/close";
import { formatUSD } from "@/lib/money";
import { revalidateBooks } from "@/lib/cache";
import { accountLabel, noteWeb } from "@/lib/activity";
import { closeBooks as close, setBooksLock } from "@/lib/lock";
import { parseInputDate } from "@/lib/period";

type Result = { ok: true } | { ok: false; error: string };

// Closing the books is an owner's call — it is the one action that stops
// every other member changing something, and a reopen undoes a decision made
// after filing.
const OWNER_ONLY = "Only an owner can close or reopen the books.";

const Close = z.object({ through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

export async function closeBooks(workspaceId: string, raw: unknown): Promise<Result> {
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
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
  const ws = await requireRenderedOwner(workspaceId, OWNER_ONLY);
  if (!ws.ok) return ws;
  await setBooksLock(ws.ctx.db, null);
  revalidateBooks();
  await noteWeb(ws.ctx, "Reopened the books", "everything is editable again");
  return { ok: true };
}

const Residual = z.object({ accountId: z.string().min(1), through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

/**
 * Books a Wise residual the close checklist found to 4950 (lib/close.ts). Not
 * owner-only: it is a correcting entry like any other, refused in the closed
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
