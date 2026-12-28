import { z } from "zod";
import { MAX_DOCUMENT_CENTS } from "@/lib/documentMath";
import { parseInputDate } from "@/lib/period";

// The input shapes the server actions share, so "an id", "a day" and "an
// amount" mean the same thing on every form. The bookkeeping rules stay in the
// lib module each action calls; these only say what may cross the wire.

export type Fail = { ok: false; error: string };

/** A row id. Bounded, so a crafted value is refused here and not by the database. */
export const Id = z.string().min(1).max(64);

/** A date input's value (YYYY-MM-DD), as the ledger day it names. */
export const Day = z
  .string()
  .transform((s) => parseInputDate(s))
  .refine((d): d is Date => d !== undefined, "Pick a real date.");

/** Whole cents, zero or more, within what one document can carry. */
export const Cents = z.number().int().nonnegative().max(MAX_DOCUMENT_CENTS, "That amount is too large.");

/** Optional free text, cut off at `max` characters. */
export const Text = (max: number) => z.string().max(max).nullable();

/** The first thing wrong with a form, in the words its schema gave it. */
export function firstProblem(e: z.ZodError): Fail {
  return { ok: false, error: e.issues[0]?.message ?? "Check what you entered." };
}
