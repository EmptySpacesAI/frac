"use server";

import { z } from "zod";
import { revalidateBooks } from "@/lib/cache";
import { accountLabel, entryLabel, noteWeb, txnLabel } from "@/lib/activity";
import { requireEditor, requireWorkspace } from "@/lib/auth/workspace";
import { displayCents } from "@/lib/feedSigns";
import { formatUSD } from "@/lib/money";
import {
  pairTransfer,
  unpairTransfer,
  transferCandidatesFor as candidatesFor,
  type TransferCandidate,
} from "@/lib/transfers";
import * as edits from "@/lib/journalEdits";
import type { Result } from "@/lib/result";

// Auth + input shape only. The rules live in lib/journalEdits.ts and
// lib/transfers.ts, where the verify scripts can reach them.

/**
 * A candidate as the Match dialog shows it: its amount signed the way a
 * person reads it — a Ramp payment out is "−" though the feed stores it
 * positive (R-L18) — and the account a difference is booked to by name, not
 * only its code (R-L70).
 */
export type CandidateView = TransferCandidate & { shownCents: number; differenceName: string | null };

export async function transferCandidatesFor(primaryTxnId: string): Promise<CandidateView[]> {
  // A read: a viewer may look, and is refused at pairing.
  const { db } = await requireWorkspace();
  if (typeof primaryTxnId !== "string" || !primaryTxnId) return [];
  const found = await candidatesFor(db, primaryTxnId);
  if (found.length === 0) return [];
  const [rows, accounts] = await Promise.all([
    db.transaction.findMany({ where: { id: { in: found.map((c) => c.id) } }, select: { id: true, source: true } }),
    db.account.findMany({ where: { code: { in: ["4950", "5900"] } }, select: { code: true, name: true } }),
  ]);
  const source = new Map(rows.map((r) => [r.id, r.source]));
  const name = new Map(accounts.map((a) => [a.code, a.name]));
  return found.map((c) => ({
    ...c,
    shownCents: displayCents(source.get(c.id) ?? "", c.amountCents),
    differenceName: c.differenceCode ? (name.get(c.differenceCode) ?? null) : null,
  }));
}

const EditMemo = z.object({
  entryId: z.string().min(1),
  memo: z.string().trim().min(1).max(200),
});

export async function editEntryMemo(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = EditMemo.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const what = await entryLabel(db, parsed.data.entryId);
  const r = await edits.editEntryMemo(db, parsed.data.entryId, parsed.data.memo);
  if (r.ok) revalidateBooks();
  if (r.ok) await noteWeb(ws.ctx, "Changed a memo", `${what} → “${parsed.data.memo}”`);
  return r;
}

const EntryId = z.object({ entryId: z.string().min(1) });

export async function deleteJournalEntry(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = EntryId.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const what = await entryLabel(db, parsed.data.entryId);
  const r = await edits.deleteEntry(db, parsed.data.entryId);
  if (r.ok) revalidateBooks();
  if (r.ok) await noteWeb(ws.ctx, "Deleted", what);
  return r;
}

export async function reverseEntry(
  raw: unknown
): Promise<{ ok: true; reversedId: string } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = EntryId.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const r = await edits.reverseEntry(db, parsed.data.entryId);
  if (r.ok) revalidateBooks();
  if (r.ok) await noteWeb(ws.ctx, "Reversed", await entryLabel(db, parsed.data.entryId));
  return r;
}

const MatchTransfer = z.object({
  primaryTxnId: z.string().min(1),
  mirrorTxnId: z.string().min(1),
});

// Links two transactions as the two halves of one transfer between our own
// bank accounts — the button for the pairs autoMatchTransfers leaves alone
// (an amount that doesn't quite agree, a description that doesn't say
// "transfer"). lib/transfers.ts has the booking and the rules.
export async function matchTransfer(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = MatchTransfer.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const [a, b] = await Promise.all([txnLabel(db, parsed.data.primaryTxnId), txnLabel(db, parsed.data.mirrorTxnId)]);
  const r = await pairTransfer(db, parsed.data.primaryTxnId, parsed.data.mirrorTxnId);
  if (r.ok) revalidateBooks();
  if (r.ok) await noteWeb(ws.ctx, "Matched a transfer", `${a} with ${b}`);
  return r;
}

const TxnId = z.object({ transactionId: z.string().min(1) });

export async function unmatchTransfer(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = TxnId.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check your inputs." };
  const what = await txnLabel(db, parsed.data.transactionId);
  const r = await unpairTransfer(db, parsed.data.transactionId);
  if (r.ok) revalidateBooks();
  if (r.ok) await noteWeb(ws.ctx, "Unmatched a transfer", what);
  return r;
}

const Split = z.object({
  transactionId: z.string().min(1),
  splits: z
    // Past MAX_SAFE_INTEGER a number isn't the cents typed (R-L74).
    .array(
      z.object({
        accountId: z.string().min(1),
        amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER, "That amount is too large."),
      })
    )
    .min(1)
    .max(200, "A transaction can be split 200 ways at most."),
});

export async function splitTransaction(raw: unknown): Promise<Result> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = Split.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid splits" };
  }
  const r = await edits.splitTransaction(db, parsed.data.transactionId, parsed.data.splits);
  if (r.ok) revalidateBooks();
  if (r.ok) {
    // formatUSD, not toFixed: "$1,234.50" as everywhere else (R-L79).
    const parts = await Promise.all(parsed.data.splits.map(async (p) => `${await accountLabel(db, p.accountId)} ${formatUSD(p.amountCents)}`));
    await noteWeb(ws.ctx, parsed.data.splits.length === 1 ? "Unsplit" : "Split", `${await txnLabel(db, parsed.data.transactionId)} → ${parts.join(", ")}`);
  }
  return r;
}
