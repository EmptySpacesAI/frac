"use server";

import { z } from "zod";
import { noteWeb } from "@/lib/activity";
import { requireEditor, requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { formatUSD } from "@/lib/money";
import { formatDate, parseInputDate } from "@/lib/period";
import { scheduleLabel } from "@/lib/recurrence";
import * as recurring from "@/lib/recurring";

// Auth + input shape only; the rules live in lib/recurring.ts.

type Answer = { ok: true; message: string } | { ok: false; error: string };

const Day = z.string().transform((s, c) => {
  const d = parseInputDate(s);
  if (!d) c.addIssue({ code: "custom", message: "Pick a date." });
  return d ?? z.NEVER;
});
const Form = recurring.RecurringInput.extend({ firstOn: Day, lastOn: Day.nullable() });
const Id = z.string().min(1);

// The rendered company: a new one names no row that would stop it landing in
// one switched to in another tab.
export async function saveRecurring(workspaceId: string, raw: unknown, opts: { id?: string; fromEntryId?: string }): Promise<Answer> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const parsed = Form.safeParse(raw);
  const which = z.object({ id: Id.optional(), fromEntryId: Id.optional() }).safeParse(opts);
  if (!parsed.success || !which.success) return { ok: false, error: parsed.error?.issues[0]?.message ?? "Check the form." };
  const r = await recurring.saveRecurring(ws.ctx.db, parsed.data, which.data);
  if (!r.ok) return r;
  const { name, lines } = parsed.data;
  const cents = lines.reduce((n, l) => n + l.debitCents, 0);
  await noteWeb(ws.ctx, which.data.id ? "Edited a recurring entry" : "Added a recurring entry", `${name}, ${formatUSD(cents)}, ${scheduleLabel(parsed.data).toLowerCase()}`);
  revalidateBooks();
  const what = which.data.id ? "Saved." : `Added ${name}.`;
  return { ok: true, message: [what, r.booked > 0 && `Booked ${r.booked} that ${r.booked === 1 ? "was" : "were"} due.`, r.due > 0 && `${r.due} due and waiting.`].filter(Boolean).join(" ") };
}

export async function bookOne(id: unknown, date: unknown): Promise<Answer> {
  return onOne(id, date, "Booked a recurring entry", recurring.bookOne, (on) => `Booked for ${on}.`);
}

export async function skipOne(id: unknown, date: unknown): Promise<Answer> {
  return onOne(id, date, "Skipped a recurring entry", recurring.skipOne, (on) => `Skipped ${on}.`);
}

async function onOne(id: unknown, date: unknown, action: string, run: typeof recurring.bookOne, done: (on: string) => string): Promise<Answer> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = z.object({ id: Id, date: Day }).safeParse({ id, date });
  if (!parsed.success) return { ok: false, error: "Reload the page, then try again." };
  const on = formatDate(parsed.data.date);
  const r = await run(db, parsed.data.id, parsed.data.date);
  if (!r.ok) return r;
  const row = await db.recurringEntry.findUnique({ where: { id: parsed.data.id }, select: { name: true } });
  await noteWeb(ws.ctx, action, `${row?.name ?? "A recurring entry"}, ${on}`);
  revalidateBooks();
  return { ok: true, message: done(on) };
}

export async function removeRecurring(id: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  if (typeof id !== "string" || !id) return { ok: false, error: "Missing id." };
  const row = await db.recurringEntry.findUnique({ where: { id }, select: { name: true } });
  const r = await recurring.removeRecurring(db, id);
  if (r.ok) {
    await noteWeb(ws.ctx, "Removed a recurring entry", row?.name ?? "a recurring entry");
    revalidateBooks();
  }
  return r;
}
