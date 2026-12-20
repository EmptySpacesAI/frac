"use server";

import { z } from "zod";
import { noteWeb } from "@/lib/activity";
import { requireRenderedWorkspace } from "@/lib/auth/workspace";
import { BudgetLinesInput, budgetYears, setBudget } from "@/lib/budget";
import { revalidateBooks } from "@/lib/cache";
import { companyNow } from "@/lib/companyClock";
import { fiscalYearLabel } from "@/lib/fiscalYear";
import { fail, type Result } from "@/lib/result";
import { fiscalStartMonth } from "@/lib/settings";

const SaveBudgetInput = z.object({ year: z.number().int(), lines: BudgetLinesInput });

// The rendered workspace, not just an editor: a year names no row of one
// company's, so nothing else would stop a budget landing in a company
// switched to in another tab.
export async function saveBudget(workspaceId: string, raw: unknown): Promise<Result> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const parsed = SaveBudgetInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the amounts." };
  const { db } = ws.ctx;
  const { year, lines } = parsed.data;
  try {
    const fiscalStart = await fiscalStartMonth(db);
    if (!budgetYears(await companyNow(db), fiscalStart).includes(year)) {
      return { ok: false, error: `There is no budget to write for ${year}. Reload the page and try again.` };
    }
    const changed = await setBudget(db, year, lines);
    if (changed > 0) {
      await noteWeb(ws.ctx, "Changed the budget", `${fiscalYearLabel(year, fiscalStart)}: ${changed} ${changed === 1 ? "account" : "accounts"}`);
      revalidateBooks();
    }
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}
