"use server";

import { z } from "zod";
import { revalidateBooks } from "@/lib/cache";
import { requireEditor } from "@/lib/auth/workspace";
import { removeDocument as remove, shownFilename } from "@/lib/documents";
import { noteWeb, txnLabel } from "@/lib/activity";
import type { Result } from "@/lib/result";

// Attaching is the /api/documents route (a server action's body stops at
// 1 MB); removing is an ordinary action. lib/documents.ts has the rules.

const Input = z.object({ documentId: z.string().min(1) });

export async function removeDocument(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = Input.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const doc = await db.document.findUnique({ where: { id: parsed.data.documentId }, select: { filename: true, contentType: true, transactionId: true } });
  const r = await remove(db, parsed.data.documentId);
  if (r.ok) revalidateBooks();
  if (r.ok && doc) await noteWeb(ws.ctx, "Removed a file", `${shownFilename(doc)} from ${await txnLabel(db, doc.transactionId)}`);
  return r;
}
