"use server";

import { z } from "zod";
import { revalidateBooks } from "@/lib/cache";
import { accountLabel, lineLabel, noteWeb, txnLabel } from "@/lib/activity";
import { requireEditor } from "@/lib/auth/workspace";
import { reclassifyLine, recategorizeLine, undoRecategorization, type RecategorizeUndo } from "@/lib/journalEdits";
import { mergeManualIntoFeed } from "@/lib/duplicates";
import { MAX_LABELLED_AT_ONCE, setLabels } from "@/lib/labels";
import { withinTime } from "@/lib/timeBudget";

const Input = z.object({
  lineId: z.string().min(1),
  accountId: z.string().min(1),
});

// Repoints a journal line to another account and teaches the categoriser
// where it can. lib/journalEdits.ts → recategorizeLine has the rules: the
// entry's bank line is refused, a rule is learned for any account but a
// connected bank (lib/categorize/rules.ts) and only from a description that
// isn't generic, and the move and the rule commit together.
export async function recategorize(
  raw: unknown
): Promise<
  | { ok: true; siblingsFixed: number; learned: boolean; reason?: string; undo?: RecategorizeUndo }
  | { ok: false; error: string }
> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = Input.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const r = await recategorizeLine(db, parsed.data.lineId, parsed.data.accountId);
  if (!r.ok) return r;
  revalidateBooks();
  if (r.from !== parsed.data.accountId) {
    const [what, to] = await Promise.all([lineLabel(db, parsed.data.lineId), accountLabel(db, parsed.data.accountId)]);
    await noteWeb(ws.ctx, "Categorised", `${what} → ${to}${r.siblingsFixed ? `, and ${r.siblingsFixed} more like it` : ""}`);
  }
  // What the toast's Undo hands back (S57): only worth offering when the
  // pick moved more than the one line.
  const undo: RecategorizeUndo | undefined =
    r.from && r.undo && r.siblingsFixed > 0
      ? { lineId: parsed.data.lineId, from: r.from, to: parsed.data.accountId, swept: r.undo.swept, rule: r.undo.rule }
      : undefined;
  return { ok: true, siblingsFixed: r.siblingsFixed, learned: r.learned, reason: r.reason, undo };
}

const Undo = z.object({
  lineId: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  swept: z.array(z.object({ id: z.string().min(1), from: z.string().min(1) })).max(10_000),
  rule: z
    .object({ matchKey: z.string().min(1).max(200), direction: z.enum(["IN", "OUT"]), before: z.string().min(1).nullable() })
    .nullable(),
});

/** The Undo on a category pick's toast (S57). lib/journalEdits.ts says what it may move. */
export async function undoRecategorize(raw: unknown): Promise<{ ok: true; restored: number } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = Undo.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Nothing to undo." };
  const r = await undoRecategorization(db, parsed.data);
  // Nothing moved (someone has re-picked since): nothing to redraw or to note.
  if (r.ok && r.restored > 0) {
    revalidateBooks();
    await noteWeb(ws.ctx, "Undid a categorisation", `${await lineLabel(db, parsed.data.lineId)}, ${r.restored} lines back`);
  }
  return r;
}

const Many = z.object({ lineIds: z.array(z.string().min(1)).min(1).max(500), accountId: z.string().min(1) });

// What one request may spend on a bulk pick or on undoing one, well inside
// the load balancer's 60 s: each distinct payee is a rule and a sweep of every
// uncategorised line, and a request cut off there still commits while the
// browser shows "Check your connection" over a page never revalidated (R-M42).
const BULK_BUDGET_MS = 40_000;

/**
 * "Categorise selected as…" in To review (S55): each line through
 * recategorizeLine, so each refuses what a single pick would and teaches its
 * rule; a line its predecessor's rule already moved is skipped as done. Lines
 * left when the time is up come back in `left`, still ticked, for another go;
 * `undo` is every move made, for the toast's Undo (R-M41).
 */
export async function recategorizeMany(
  raw: unknown
): Promise<
  | { ok: true; moved: number; alsoMoved: number; refused: string[]; left: string[]; undo: RecategorizeUndo[] }
  | { ok: false; error: string }
> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = Many.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Pick some transactions and a category." };
  const { lineIds, accountId } = parsed.data;
  let moved = 0;
  let alsoMoved = 0;
  const refused: string[] = [];
  const undo: RecategorizeUndo[] = [];
  const left = await withinTime(lineIds, BULK_BUDGET_MS, async (lineId) => {
    const r = await recategorizeLine(db, lineId, accountId);
    if (!r.ok) {
      refused.push(r.error);
      return;
    }
    if (r.from === accountId) return;
    moved++;
    alsoMoved += r.siblingsFixed;
    // A move that learned nothing is still one line to put back.
    if (r.from) undo.push({ lineId, from: r.from, to: accountId, swept: r.undo?.swept ?? [], rule: r.undo?.rule ?? null });
  });
  if (moved > 0) revalidateBooks();
  if (moved > 0) await noteWeb(ws.ctx, "Categorised", `${moved} at once → ${await accountLabel(db, accountId)}${alsoMoved ? `, and ${alsoMoved} more like them` : ""}`);
  return { ok: true, moved, alsoMoved, refused: [...new Set(refused)], left, undo };
}

/**
 * The Undo on a bulk pick's toast (R-M41): each line's own undo, latest
 * first, so a rule two lines both touched ends where it began. It keeps to the
 * same time as the pick did: what it didn't reach comes back in `left`, in the
 * order it was sent, for the toast to send again.
 */
export async function undoRecategorizeMany(
  raw: unknown
): Promise<{ ok: true; restored: number; refused: string[]; left: RecategorizeUndo[] } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = z.array(Undo).min(1).max(500).safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Nothing to undo." };
  let restored = 0;
  const refused: string[] = [];
  const latestFirst = [...parsed.data].reverse();
  const unreached = await withinTime(latestFirst, BULK_BUDGET_MS, async (u) => {
    const r = await undoRecategorization(db, u);
    if (r.ok) restored += r.restored;
    else refused.push(r.error);
  });
  if (restored > 0) revalidateBooks();
  if (restored > 0) {
    await noteWeb(ws.ctx, "Undid a categorisation", `${parsed.data.length - unreached.length} picked at once, ${restored} lines back`);
  }
  return { ok: true, restored, refused: [...new Set(refused)], left: unreached.reverse() };
}

const Labels = z.object({
  transactionIds: z.array(z.string().min(1)).min(1).max(MAX_LABELLED_AT_ONCE),
  classId: z.string().min(1).nullable().optional(),
  locationId: z.string().min(1).nullable().optional(),
  addTagIds: z.array(z.string().min(1)).max(200).optional(),
  removeTagIds: z.array(z.string().min(1)).max(200).optional(),
});

/** The class, location and tags of a row, or of every ticked one. lib/labels.ts → setLabels has the rules. */
export async function labelTransactions(
  raw: unknown
): Promise<{ ok: true; changed: number; lockedRows: number } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const parsed = Labels.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Pick some transactions and what to set on them." };
  const { db } = ws.ctx;
  const r = await setLabels(db, parsed.data);
  if (!r.ok) return r;
  if (r.changed > 0) {
    revalidateBooks();
    const { transactionIds: ids, classId, locationId, addTagIds = [], removeTagIds = [] } = parsed.data;
    const names = new Map((await db.label.findMany({ select: { id: true, name: true } })).map((l) => [l.id, l.name]));
    const one = (word: string, id: string | null | undefined) => (id === undefined ? [] : [`${word}: ${id ? names.get(id) : "none"}`]);
    const what = [
      ...one("class", classId),
      ...one("location", locationId),
      ...addTagIds.map((id) => `+ ${names.get(id)}`),
      ...removeTagIds.map((id) => `- ${names.get(id) ?? "a tag"}`),
    ].join(", ");
    await noteWeb(ws.ctx, "Labelled", `${ids.length === 1 ? await txnLabel(db, ids[0]) : `${r.changed} transactions`} → ${what}${r.lockedRows > 0 ? ` (${r.lockedRows} in the closed period kept class and location)` : ""}`);
  }
  return r;
}

/** "Merge with the bank's" on a hand-added row the feed has since imported (S95). */
export async function mergeDuplicate(rawId: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  if (typeof rawId !== "string" || !rawId) return { ok: false, error: "Nothing to merge." };
  const what = await txnLabel(ws.ctx.db, rawId);
  const r = await mergeManualIntoFeed(ws.ctx.db, rawId);
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, "Merged a duplicate", `${what} into the bank's copy`);
  return { ok: true };
}

/**
 * "Reclassify…" on a transaction in a closed period (S34): a correcting entry
 * dated today moves its category, the bank line untouched. lib/journalEdits.ts
 * → reclassifyLine has the rules.
 */
export async function reclassify(raw: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const parsed = Input.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Pick an account." };
  const [what, to] = await Promise.all([lineLabel(ws.ctx.db, parsed.data.lineId), accountLabel(ws.ctx.db, parsed.data.accountId)]);
  const r = await reclassifyLine(ws.ctx.db, parsed.data.lineId, parsed.data.accountId);
  if (!r.ok) return r;
  revalidateBooks();
  await noteWeb(ws.ctx, "Reclassified", `${what} → ${to}, dated today`);
  return { ok: true };
}
