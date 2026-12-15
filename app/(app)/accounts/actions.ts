"use server";

import { requireEditor, requireRenderedWorkspace } from "@/lib/auth/workspace";
import * as edits from "@/lib/accountEdits";
import type { Result } from "@/lib/result";
import { z } from "zod";
import { bookOpeningBalance } from "@/lib/reconcile";
import { parseInputDate } from "@/lib/period";
import { parseMoneyInput } from "@/lib/money";
import { revalidateBooks } from "@/lib/cache";
import { accountLabel, noteWeb } from "@/lib/activity";

// Auth + input shape only. The rules — reserved codes, archive instead of
// delete — live in lib/accountEdits.ts, where the MCP tools reach them too.

// Takes the rendered workspace: a new account names no existing row, so nothing
// else would stop it landing in a workspace switched to in another tab.
export async function createAccount(workspaceId: string, raw: unknown): Promise<Result> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const parsed = edits.CreateAccountInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const r = await edits.createAccount(ws.ctx.db, parsed.data);
  if (r.ok) await noteWeb(ws.ctx, "Created an account", `${parsed.data.code} ${parsed.data.name}`);
  if (r.ok) {
    revalidateBooks();
  }
  return r;
}

export async function deleteAccount(
  id: unknown
): Promise<{ ok: true; mode: "deleted" | "archived" } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  if (typeof id !== "string" || !id) return { ok: false, error: "Missing id." };
  const what = await accountLabel(db, id);
  const r = await edits.removeAccount(db, id);
  if (r.ok) await noteWeb(ws.ctx, r.mode === "archived" ? "Archived an account" : "Deleted an account", what);
  if (r.ok) {
    revalidateBooks();
  }
  return r;
}

/** Archived → back on the chart (S56). */
export async function restoreAccount(id: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  if (typeof id !== "string" || !id) return { ok: false, error: "Missing id." };
  const r = await edits.restoreAccount(db, id);
  if (r.ok) await noteWeb(ws.ctx, "Restored an account", await accountLabel(db, id));
  if (r.ok) {
    revalidateBooks();
  }
  return r;
}

export async function updateAccount(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = edits.UpdateAccountInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const before = await accountLabel(db, parsed.data.id);
  const r = await edits.updateAccount(db, parsed.data);
  if (r.ok) await noteWeb(ws.ctx, "Edited an account", `${before} → ${parsed.data.code} ${parsed.data.name}`);
  if (r.ok) {
    revalidateBooks();
  }
  return r;
}

const OpeningInput = z.object({
  accountId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the statement's date."),
  balance: z.string().min(1, "Type the statement's balance."),
});

/**
 * "The bank's statement said $X on this day": books the difference from the
 * books as an opening balance (lib/reconcile.ts). For a bank Frac has no
 * balance feed for — Meow, SVB — or a history that starts late.
 */
export async function setOpeningBalance(
  raw: unknown
): Promise<{ ok: true; differenceCents: number } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = OpeningInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const date = parseInputDate(parsed.data.date);
  if (!date) return { ok: false, error: "That isn't a date." };
  const statementCents = parseMoneyInput(parsed.data.balance, { allowNegative: true });
  if (statementCents === null) return { ok: false, error: "Type the balance like 12,345.67." };
  const r = await bookOpeningBalance(db, { accountId: parsed.data.accountId, date, statementCents });
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, "Matched a statement", `${await accountLabel(db, parsed.data.accountId)} on ${parsed.data.date}: ${parsed.data.balance}`);
  return { ok: true, differenceCents: r.differenceCents };
}
