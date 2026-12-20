"use server";

import { z } from "zod";
import { requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { noteWeb } from "@/lib/activity";
import { parseInputDate } from "@/lib/period";
import { toolOf } from "@/lib/tools/formats";
import { MAX_MOVED, moveToClearing, toolBank, type ToolBank } from "@/lib/tools/deposits";
import { removeToolEntries } from "@/lib/tools/write";

const Remove = z.object({ ws: z.string(), tool: z.string(), from: z.string(), to: z.string() });

/** Takes back what was imported from a tool between two days (lib/tools/write.ts). */
export async function removeImported(input: z.infer<typeof Remove>) {
  const parsed = Remove.safeParse(input);
  const tool = parsed.success ? toolOf(parsed.data.tool) : null;
  // Entries sit at UTC midnight of their day, whatever zone this server is in.
  const day = (v: string) => (parseInputDate(v) ? new Date(`${v}T00:00:00.000Z`) : null);
  const from = parsed.success ? day(parsed.data.from) : null;
  const to = parsed.success ? day(parsed.data.to) : null;
  if (!parsed.success || !tool || !from || !to) return { ok: false as const, error: "Pick both days." };
  if (from > to) return { ok: false as const, error: "The first day is after the last." };
  const auth = await requireRenderedWorkspace(parsed.data.ws);
  if (!auth.ok) return auth;
  const r = await removeToolEntries(auth.ctx.db, tool, from, to);
  const removed = r.ok ? r.removed : (r.partial?.removed ?? 0);
  if (removed) {
    revalidateBooks();
    await noteWeb(auth.ctx, `Removed an import from ${tool.name}`, `${removed} entries, ${parsed.data.from} to ${parsed.data.to}`);
  }
  return r;
}

const Move = z.object({ ws: z.string(), tool: z.string(), lineIds: z.array(z.string().min(1)).min(1).max(MAX_MOVED), search: z.string().max(80).optional() });

/** Files a tool's payouts, or a payroll's withdrawals, against what was imported (lib/tools/deposits.ts). */
export async function moveDeposits(input: z.infer<typeof Move>) {
  const parsed = Move.safeParse(input);
  const tool = parsed.success ? toolOf(parsed.data.tool) : null;
  if (!parsed.success || !tool) return { ok: false as const, error: "Pick the bank transactions to move." };
  const auth = await requireRenderedWorkspace(parsed.data.ws);
  if (!auth.ok) return auth;
  const r = await moveToClearing(auth.ctx.db, tool, parsed.data.lineIds, parsed.data.search);
  // Even when refused: some may have moved before the one that was.
  revalidateBooks();
  if (r.ok) await noteWeb(auth.ctx, `Matched ${tool.name}'s bank transactions`, `${r.moved} filed against what was imported`);
  return r;
}

const Find = z.object({ ws: z.string(), tool: z.string(), search: z.string().trim().min(3).max(80) });

/** The bank transactions that say something else than the tool's name: "BANKCARD DEP". */
export async function findDeposits(input: z.infer<typeof Find>): Promise<{ ok: true; bank: ToolBank | null } | { ok: false; error: string }> {
  const parsed = Find.safeParse(input);
  const tool = parsed.success ? toolOf(parsed.data.tool) : null;
  if (!parsed.success || !tool) return { ok: false, error: "Type at least three letters of what your bank writes." };
  const auth = await requireRenderedWorkspace(parsed.data.ws);
  if (!auth.ok) return auth;
  return { ok: true, bank: await toolBank(auth.ctx.db, tool, parsed.data.search) };
}
