"use server";

import { z } from "zod";
import { revalidateBooks } from "@/lib/cache";
import { accountLabel, entryLabel, noteWeb, txnLabel } from "@/lib/activity";
import { requireEditor } from "@/lib/auth/workspace";
import { parseInputDate } from "@/lib/period";
import { addTransaction as add, createManualEntry as create } from "@/lib/manual";

// Auth + input shape only; the booking lives in lib/manual.ts.

// "YYYY-MM-DD", the way DatePicker gives it. parseInputDate refuses anything
// else (and impossible dates such as 2026-02-31), so an unparseable string
// can't slip past the books lock as an Invalid Date (M14).
const InputDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date.");

// Past MAX_SAFE_INTEGER a number isn't the cents typed (R-L74).
const Cents = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER, "That amount is too large.");

// The form's own id for the draft, made when it opens: a retry after a
// response that never arrived gets the first booking back instead of a second
// (lib/manual.ts → alreadyBooked, S70).
const ClientReference = z.string().uuid().optional();

const Line = z
  .object({
    accountId: z.string().min(1),
    debitCents: Cents,
    creditCents: Cents,
    memo: z.string().trim().max(200).optional().or(z.literal("")),
  })
  .refine((l) => (l.debitCents > 0) !== (l.creditCents > 0), {
    message: "Each line must have either a debit or a credit (not both, not neither).",
  });

const Entry = z.object({
  date: InputDate,
  memo: z.string().trim().min(1).max(200),
  // As many lines as a recurring entry may have (lib/recurring.ts).
  lines: z.array(Line).min(2).max(200, "An entry can have 200 lines at most."),
  clientReference: ClientReference,
});

export async function createManualEntry(
  raw: unknown
): Promise<{ ok: true; id: string; repeated?: boolean } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = Entry.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid entry" };
  }
  const date = parseInputDate(parsed.data.date);
  if (!date) return { ok: false, error: "Pick a real date." };
  const r = await create(db, { ...parsed.data, date });
  if (r.ok) revalidateBooks();
  // A retry that found the first booking added nothing to note.
  if (r.ok && !r.repeated) await noteWeb(ws.ctx, "Wrote a journal entry", await entryLabel(db, r.id));
  return r;
}

const AddTransaction = z.object({
  direction: z.enum(["OUT", "IN"]),
  date: InputDate,
  description: z.string().trim().min(1).max(200),
  amountCents: Cents.positive(),
  fundsAccountId: z.string().min(1),
  categoryAccountId: z.string().min(1),
  clientReference: ClientReference,
});

export async function addTransaction(
  raw: unknown
): Promise<{ ok: true; id: string; repeated?: boolean } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = AddTransaction.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid transaction" };
  }
  const date = parseInputDate(parsed.data.date);
  if (!date) return { ok: false, error: "Pick a real date." };
  const r = await add(db, { ...parsed.data, date });
  if (r.ok) revalidateBooks();
  if (r.ok && !r.repeated) await noteWeb(ws.ctx, "Added a transaction", `${await txnLabel(db, r.id)} → ${await accountLabel(db, parsed.data.categoryAccountId)}`);
  return r;
}
