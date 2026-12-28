"use server";

import { after } from "next/server";
import { z } from "zod";
import { requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { noteWeb } from "@/lib/activity";
import { ledgerDay } from "@/lib/period";
import { withinBudget } from "@/lib/syncWorkspace";
import { toolOf } from "@/lib/tools/formats";
import { MAX_MOVED, moveToClearing, toolBank, type ToolBank } from "@/lib/tools/deposits";
import { removeToolEntries } from "@/lib/tools/write";

const Remove = z.object({ ws: z.string(), tool: z.string(), from: z.string(), to: z.string() });

/** What a slow one answers: it carries on after the answer, and Activity says how it ended. */
const STILL_GOING = { ok: true as const, background: true as const };

/**
 * Takes back what was imported from a tool between two days (lib/tools/write.ts).
 * A year of sales is thousands of entries, and outlasts the load balancer's
 * 60 s: past the budget it carries on after the answer, as the upload routes do.
 */
export async function removeImported(input: z.infer<typeof Remove>) {
  const parsed = Remove.safeParse(input);
  const tool = parsed.success ? toolOf(parsed.data.tool) : null;
  // Entries sit at UTC midnight of their day, whatever zone this server is in.
  const from = parsed.success ? ledgerDay(parsed.data.from) : undefined;
  const to = parsed.success ? ledgerDay(parsed.data.to) : undefined;
  if (!parsed.success || !tool || !from || !to) return { ok: false as const, error: "Pick both days." };
  if (from > to) return { ok: false as const, error: "The first day is after the last." };
  const auth = await requireRenderedWorkspace(parsed.data.ws);
  if (!auth.ok) return auth;
  const work = removeToolEntries(auth.ctx.db, tool, from, to);
  const noted = async (r: Awaited<typeof work> | null, background = false) => {
    const removed = r?.ok ? r.removed : (r?.partial?.removed ?? 0);
    if (removed) {
      revalidateBooks();
      await noteWeb(auth.ctx, `Removed an import from ${tool.name}`, `${removed} entries, ${parsed.data.from} to ${parsed.data.to}${r?.ok ? "" : "; stopped partway"}`);
    } else if (background) {
      await noteWeb(auth.ctx, `Removing an import from ${tool.name} didn't finish`, r && !r.ok ? r.error : "Nothing was removed.");
    }
  };
  const done = await withinBudget(work);
  if (!done.done) {
    after(async () => noted(await work.catch(() => null), true));
    return STILL_GOING;
  }
  await noted(done.value);
  return done.value;
}

const Move = z.object({ ws: z.string(), tool: z.string(), lineIds: z.array(z.string().min(1)).min(1).max(MAX_MOVED), search: z.string().max(80).optional() });

/** Files a tool's payouts, or a payroll's withdrawals, against what was imported (lib/tools/deposits.ts). */
export async function moveDeposits(input: z.infer<typeof Move>) {
  const parsed = Move.safeParse(input);
  const tool = parsed.success ? toolOf(parsed.data.tool) : null;
  if (!parsed.success || !tool) return { ok: false as const, error: "Pick the bank transactions to move." };
  const auth = await requireRenderedWorkspace(parsed.data.ws);
  if (!auth.ok) return auth;
  const work = moveToClearing(auth.ctx.db, tool, parsed.data.lineIds, parsed.data.search);
  const noted = async (r: Awaited<typeof work> | null) => {
    // Even when refused: some may have moved before the one that was, and those are recorded too.
    revalidateBooks();
    const moved = r?.ok ? r.moved : (r?.partial?.moved ?? 0);
    if (moved) await noteWeb(auth.ctx, `Matched ${tool.name}'s bank transactions`, `${moved} filed against what was imported${r?.ok ? "" : "; stopped partway"}`);
  };
  // Each row is a write of its own, up to MAX_MOVED of them: past the budget they carry on after the answer.
  const done = await withinBudget(work);
  if (!done.done) {
    after(async () => noted(await work.catch(() => null)));
    return STILL_GOING;
  }
  await noted(done.value);
  return done.value;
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
