"use server";

import { z } from "zod";
import { revalidateBooks } from "@/lib/cache";
import { requireEditor } from "@/lib/auth/workspace";
import { forgetRule as forget } from "@/lib/categorize/rules";
import { noteWeb } from "@/lib/activity";

const Input = z.object({ id: z.string().min(1) });

// Forgets one rule; lib/categorize/rules.ts → forgetRule says what that does
// and doesn't undo.
export async function forgetRule(raw: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = Input.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const rule = await db.categoryRule.findUnique({ where: { id: parsed.data.id }, select: { matchKey: true, direction: true } });
  const r = await forget(db, parsed.data.id);
  // A rule moves lines when it is taught, and names and codes show on every
  // page: the whole of the books, as every other edit does (D5-21).
  if (r.ok) revalidateBooks();
  if (r.ok && rule) await noteWeb(ws.ctx, "Forgot a rule", `money ${rule.direction === "IN" ? "in from" : "out to"} “${rule.matchKey}”`);
  return r;
}
