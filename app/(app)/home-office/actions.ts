"use server";

import { Day, firstProblem, Id } from "@/lib/actionSchemas";
import { noteWeb } from "@/lib/activity";
import { requireEditor, requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import * as homeOffice from "@/lib/homeOffice";

// Auth + input shape only; the rules live in lib/homeOffice.ts.

const Form = homeOffice.HomeOfficeInput.extend({ startedOn: Day.nullable(), endedOn: Day.nullable() });
const label = (o: { year: number; person: string }) => (o.person ? `${o.person}, ${o.year}` : String(o.year));

// The rendered company: a new one names no row that would stop it landing in
// one switched to in another tab.
export async function saveHomeOffice(workspaceId: string, rawId: unknown, raw: unknown): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const row = Id.nullable().safeParse(rawId);
  if (!row.success) return firstProblem(row.error);
  const id = row.data;
  const parsed = Form.safeParse(raw);
  if (!parsed.success) return firstProblem(parsed.error);
  const r = await homeOffice.saveHomeOffice(ws.ctx.db, parsed.data, id ?? undefined);
  if (!r.ok) return r;
  await noteWeb(ws.ctx, id ? "Edited a home office" : "Added a home office", label(parsed.data));
  revalidateBooks();
  return { ok: true, message: id ? "Saved." : "Home office added." };
}

export async function removeHomeOffice(raw: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const p = Id.safeParse(raw);
  if (!p.success) return firstProblem(p.error);
  const id = p.data;
  const row = await db.homeOffice.findUnique({ where: { id }, select: { year: true, person: true } });
  const r = await homeOffice.removeHomeOffice(db, id);
  if (r.ok) {
    await noteWeb(ws.ctx, "Removed a home office", row ? label(row) : "a home office");
    revalidateBooks();
  }
  return r;
}
