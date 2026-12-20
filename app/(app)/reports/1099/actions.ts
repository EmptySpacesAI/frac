"use server";

import { noteWeb } from "@/lib/activity";
import { requireRenderedWorkspace } from "@/lib/auth/workspace";
import { revalidateBooks } from "@/lib/cache";
import { ContractorInput, removeContractor, saveContractor, savePayer, TaxPartyInput } from "@/lib/form1099";
import { fail, type Result } from "@/lib/result";

// Names go to Activity, numbers and addresses never do.

export async function savePayerDetails(workspaceId: string, raw: unknown): Promise<Result> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const parsed = TaxPartyInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Check the details and try again." };
  try {
    const saved = await savePayer(ws.ctx.db, parsed.data);
    await noteWeb(ws.ctx, "Changed the company's 1099 details", saved.name);
    revalidateBooks();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function saveContractorDetails(workspaceId: string, raw: unknown): Promise<Result> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  const parsed = ContractorInput.safeParse(raw);
  if (!parsed.success) {
    const payees = parsed.error.issues.find((i) => i.path[0] === "payeeKeys");
    return { ok: false, error: payees?.message ?? "Check the details and try again." };
  }
  try {
    const saved = await saveContractor(ws.ctx.db, parsed.data);
    await noteWeb(ws.ctx, "Changed a contractor's 1099 details", saved.name);
    revalidateBooks();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

export async function removeContractorDetails(workspaceId: string, id: string): Promise<Result> {
  const ws = await requireRenderedWorkspace(workspaceId);
  if (!ws.ok) return ws;
  if (typeof id !== "string") return { ok: false, error: "Reload the page and try again." };
  try {
    const name = await removeContractor(ws.ctx.db, id);
    await noteWeb(ws.ctx, "Removed a contractor's 1099 details", name);
    revalidateBooks();
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}
