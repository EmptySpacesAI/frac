"use server";

import { z } from "zod";
import { noteWeb } from "@/lib/activity";
import { requireEditor, requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import * as mileage from "@/lib/mileage";
import { formatUSD } from "@/lib/money";
import { formatDate, parseInputDate } from "@/lib/period";

// Auth + input shape only; the rules live in lib/mileage.ts.

type Answer = { ok: true; message: string } | { ok: false; error: string };

const Form = mileage.TripInput.extend({
  date: z.string().transform((s, c) => {
    const d = parseInputDate(s);
    if (!d) c.addIssue({ code: "custom", message: "Pick a date." });
    return d ?? z.NEVER;
  }),
});

// The rendered company: a new trip names no row that would stop it landing in
// one switched to in another tab.
export async function saveTrip(workspaceId: string, id: string | null, raw: unknown): Promise<Answer> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const parsed = Form.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the form." };
  const r = await mileage.saveTrip(ws.ctx.db, parsed.data, id ?? undefined);
  if (!r.ok) return r;
  await noteWeb(ws.ctx, id ? "Edited a trip" : "Logged a trip", mileage.tripLabel(parsed.data));
  revalidateBooks();
  return { ok: true, message: id ? "Saved." : "Trip added." };
}

export async function removeTrip(id: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  if (typeof id !== "string" || !id) return { ok: false, error: "Missing id." };
  const trip = await db.mileageTrip.findUnique({ where: { id }, select: { date: true, toPlace: true, milesTenths: true } });
  const r = await mileage.removeTrip(db, id);
  if (r.ok) {
    await noteWeb(ws.ctx, "Removed a trip", trip ? mileage.tripLabel(trip) : "a trip");
    revalidateBooks();
  }
  return r;
}

export async function bookMileage(workspaceId: string, year: unknown): Promise<Answer> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const parsed = z.number().int().min(2000).max(2100).safeParse(year);
  if (!parsed.success) return { ok: false, error: "Pick a year." };
  const r = await mileage.bookMileage(ws.ctx.db, parsed.data);
  if (!r.ok) return r;
  if (r.trips === 0) return { ok: true, message: "Every trip that can be booked is booked already." };
  const what = `${r.trips} ${r.trips === 1 ? "trip" : "trips"}, ${formatUSD(r.cents)}`;
  await noteWeb(ws.ctx, "Booked mileage", `${parsed.data}: ${what}, to ${r.account}`);
  revalidateBooks();
  return { ok: true, message: `Booked ${what}, to ${r.account}.` };
}

export async function undoBooking(entryId: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  if (typeof entryId !== "string" || !entryId) return { ok: false, error: "Missing id." };
  const entry = await db.journalEntry.findUnique({ where: { id: entryId }, select: { date: true, memo: true } });
  const r = await mileage.undoBooking(db, entryId);
  if (r.ok) {
    await noteWeb(ws.ctx, "Undid a mileage booking", entry ? `${formatDate(entry.date)}, ${entry.memo ?? ""}` : "a booking");
    revalidateBooks();
  }
  return r;
}
