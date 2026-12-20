"use server";

import { z } from "zod";
import { requireEditor } from "@/lib/auth/workspace";
import { noteWeb, txnLabel, webActor } from "@/lib/activity";
import { revalidateBooks } from "@/lib/cache";
import { addNote as add, deleteNote as remove, MAX_NOTE } from "@/lib/notes";
import type { Result } from "@/lib/result";

// lib/notes.ts has the rules. A viewer reads notes and writes none.

const Add = z.object({ transactionId: z.string().min(1), text: z.string().max(MAX_NOTE * 2) });

export async function addNote(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const parsed = Add.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "That note is too long." };
  const r = await add(ws.ctx.db, { ...parsed.data, by: webActor(ws.ctx) });
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, "Added a note", `on ${await txnLabel(ws.ctx.db, parsed.data.transactionId)}`);
  return { ok: true };
}

export async function deleteNote(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const id = z.string().min(1).safeParse(raw);
  if (!id.success) return { ok: false, error: "Which note?" };
  const r = await remove(ws.ctx.db, id.data, ws.ctx);
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, "Deleted a note", `from ${await txnLabel(ws.ctx.db, r.transactionId)}`);
  return { ok: true };
}
