"use server";

import { z } from "zod";
import { noteWeb, txnLabel } from "@/lib/activity";
import { requireEditor, requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import * as loans from "@/lib/loans";
import { formatUSD } from "@/lib/money";
import { parseInputDate } from "@/lib/period";

// Auth + input shape only; the rules live in lib/loans.ts.

const Day = z.string().transform((s, c) => {
  const d = parseInputDate(s);
  if (!d) c.addIssue({ code: "custom", message: "Pick a date." });
  return d ?? z.NEVER;
});
const Form = loans.LoanInput.extend({ startedOn: Day, firstPaymentOn: Day, openingOn: Day.nullable() });

// The rendered company: a new loan names no row that would stop it landing in
// one switched to in another tab.
export async function saveLoan(
  workspaceId: string,
  id: string | null,
  raw: unknown
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = Form.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the form." };
  const r = await loans.saveLoan(db, parsed.data, id ?? undefined);
  if (!r.ok) return r;
  await noteWeb(ws.ctx, id ? "Edited a loan" : "Added a loan", loans.loanLabel(parsed.data));
  revalidateBooks();
  return { ok: true, id: r.id };
}

export async function removeLoan(id: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  if (typeof id !== "string" || !id) return { ok: false, error: "Missing id." };
  const loan = await ws.ctx.db.loan.findUnique({ where: { id }, select: { name: true } });
  const r = await loans.removeLoan(ws.ctx.db, id);
  if (r.ok) {
    await noteWeb(ws.ctx, "Removed a loan", loan?.name ?? "a loan");
    revalidateBooks();
  }
  return r;
}

export async function splitPayments(loanId: unknown): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  if (typeof loanId !== "string" || !loanId) return { ok: false, error: "Missing id." };
  const loan = await db.loan.findUnique({ where: { id: loanId }, select: { name: true } });
  if (!loan) return { ok: false, error: "That loan is no longer here." };
  const r = await loans.splitLoanPayments(db, { loanId });
  if (r.split > 0) {
    await noteWeb(ws.ctx, "Split loan payments", `${r.split} on ${loan.name}, into principal and interest`);
    revalidateBooks();
  }
  if (r.split === 0) return { ok: false, error: "Nothing could be split. Reload to see why." };
  return { ok: true, message: `Split ${r.split} ${r.split === 1 ? "payment" : "payments"} into principal and interest.` };
}

const Interest = z.object({
  loanId: z.string().min(1),
  transactionId: z.string().min(1),
  interestCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
});

export async function setInterest(raw: unknown): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const ws = await requireEditor();
  if (!ws.ok) return ws;
  const { db } = ws.ctx;
  const parsed = Interest.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Type the interest as an amount, like 48.20." };
  const { loanId, transactionId, interestCents } = parsed.data;
  const r = await loans.setPaymentInterest(db, loanId, transactionId, interestCents);
  if (!r.ok) return r;
  const parts = `${formatUSD(r.principalCents)} principal and ${formatUSD(r.interestCents)} interest`;
  await noteWeb(ws.ctx, "Split a loan payment", `${await txnLabel(db, transactionId)} → ${parts}`);
  revalidateBooks();
  return { ok: true, message: `Booked as ${parts}.` };
}
