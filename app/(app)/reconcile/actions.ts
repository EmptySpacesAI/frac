"use server";

import { z } from "zod";
import { noteWeb } from "@/lib/activity";
import { requireEditor, requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { parseInputDate } from "@/lib/period";
import type { Result } from "@/lib/result";
import * as st from "@/lib/statements";

// Auth + input shape only; the rules live in lib/statements.ts.

const Day = z.string().transform((s, c) => {
  const d = parseInputDate(s);
  if (!d) c.addIssue({ code: "custom", message: "Pick a date." });
  return d ?? z.NEVER;
});
const Balance = z.object({ endDate: Day, endingCents: z.number().int() });
const Keys = z.array(z.string().min(3).max(60)).max(st.MAX_TICKS_AT_ONCE);
const Ticks = z.object({ on: Keys, off: Keys });
const Id = z.string().min(1);
const BAD = { ok: false as const, error: "Check your inputs." };

// The rendered company: the account is the only thing named, and one switched
// to in another tab would answer for its own (L17).
export async function startStatement(workspaceId: unknown, accountId: unknown, raw: unknown): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const [account, parsed] = [Id.safeParse(accountId), Balance.safeParse(raw)];
  if (!account.success || !parsed.success) return BAD;
  const r = await st.startStatement(ws.ctx.db, { accountId: account.data, ...parsed.data });
  if (!r.ok) return r;
  await noteWeb(ws.ctx, "Started reconciling", await st.statementLabel(ws.ctx.db, r.id));
  revalidateBooks();
  return r;
}

/**
 * One thing done to one statement. `redraw: false` for a save the page that
 * made it already shows, so nothing is rendered again for it.
 */
async function change(
  rawId: unknown,
  note: string | null,
  run: (db: Parameters<typeof st.finishStatement>[0], id: string) => Promise<Result>,
  { redraw = true }: { redraw?: boolean } = {}
): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const id = Id.safeParse(rawId);
  if (!id.success) return BAD;
  // Read first: one that is discarded has no name afterwards.
  const label = note ? await st.statementLabel(ws.ctx.db, id.data) : "";
  const r = await run(ws.ctx.db, id.data);
  if (!r.ok) return r;
  if (note) await noteWeb(ws.ctx, note, label);
  if (redraw) revalidateBooks();
  return r;
}

export async function editStatement(id: unknown, raw: unknown): Promise<Result> {
  const parsed = Balance.safeParse(raw);
  if (!parsed.success) return BAD;
  return change(id, "Changed a statement's date or balance", (db, i) => st.editStatement(db, i, parsed.data));
}

// Not in Activity: a tick is a pencil mark, and finishing is what counts. Nor
// a reason to render every page again: the worksheet shows its ticks as they
// are made and saves them every half second, no figure anywhere else moves
// until the statement is finished, and the next page opened reads them fresh.
// The browser's Back is the exception, since it shows the router's own copy
// of the worksheet: the worksheet reads itself again then (savedSinceDrawn).
export async function saveTicks(id: unknown, raw: unknown): Promise<Result> {
  const parsed = Ticks.safeParse(raw);
  if (!parsed.success) return BAD;
  return change(id, null, (db, i) => st.tickItems(db, i, parsed.data), { redraw: false });
}

export async function tickThrough(id: unknown, day: unknown): Promise<Result> {
  const through = Day.safeParse(day);
  if (!through.success) return { ok: false, error: "Pick a date." };
  return change(id, null, (db, i) => st.tickItems(db, i, { through: through.data }));
}

export async function finishStatement(id: unknown): Promise<Result> {
  return change(id, "Reconciled", st.finishStatement);
}

export async function undoStatement(id: unknown): Promise<Result> {
  return change(id, "Undid a reconciliation", st.undoStatement);
}

export async function discardStatement(id: unknown): Promise<Result> {
  return change(id, "Discarded a statement", st.discardStatement);
}
