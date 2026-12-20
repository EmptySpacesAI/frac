"use server";

import { FISCAL_MONTHS } from "@/lib/fiscalYear";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  requireRenderedOwner,
  requireWorkspace,
  resolveUserId,
  WORKSPACE_COOKIE,
  workspaceCookieOptions,
} from "@/lib/auth/workspace";
import { requireSession } from "@/lib/auth/session";
import { safeNextPath } from "@/lib/auth/constants";
import { companyNameError, deleteUserAccount, deleteWorkspace, renameWorkspace, setCompanyProfile, setFiscalYearStart } from "@/lib/workspaces";
import { CompanyProfileInput, profileLabel } from "@/lib/companyProfile";
import { revalidateBooks } from "@/lib/cache";
import { Refused } from "@/lib/result";
import { SESSION_COOKIE_NAMES } from "@/lib/auth/constants";
import { updateWorkspaceSettings } from "@/lib/settings";
import { TIME_ZONES } from "@/lib/period";
import { noteWeb } from "@/lib/activity";
import { aiConfigured } from "@/lib/ai/config";

// Opens another company: the sidebar's switcher, the palette and the Clients
// page. Only a workspace the user is a member of is accepted. Anything else is
// refused out loud: carrying on to `next` would show the company still open as
// if it were the one picked, from a page loaded before they were removed.
export async function switchWorkspace(formData: FormData): Promise<{ ok: false; error: string }> {
  const { workspaces } = await requireWorkspace();
  const id = formData.get("workspaceId");
  if (typeof id !== "string" || !workspaces.some((w) => w.id === id)) {
    return { ok: false, error: "You no longer have access to that company. Reload the page to see the ones you do." };
  }
  (await cookies()).set(WORKSPACE_COOKIE, id, workspaceCookieOptions());
  redirect(withoutEntities(safeNextPath(formData.get("next"))));
}

/**
 * The page to land on in the other company: the same section, without what
 * names a row of the first one — /accounts/<id>, /loans/<id>, /assets/<id> or ?account=<id> would be a
 * not-found or an empty list there (A6-35). Period and view filters stay.
 */
function withoutEntities(next: string): string {
  const url = new URL(next, "http://x");
  const path = url.pathname.replace(/^\/(accounts|loans|assets)\/[^/]+$/, "/$1");
  url.searchParams.delete("account");
  url.searchParams.delete("page");
  const q = url.searchParams.toString();
  return q ? `${path}?${q}` : path;
}

// From the Settings dialog (components/SettingsDialog.tsx). Owners only.
export async function renameCompany(
  workspaceId: string,
  rawName: unknown
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId);
  if (!ws.ok) return ws;
  const name = typeof rawName === "string" ? rawName.trim() : "";
  const badName = companyNameError(name);
  if (badName) return { ok: false, error: badName };

  await renameWorkspace(workspaceId, name);
  await noteWeb(ws.ctx, "Renamed the company", `${ws.ctx.workspace.name} → ${name}`);
  // The name is in the sidebar on every page.
  revalidatePath("/", "layout");
  return { ok: true, message: `Renamed to ${name}.` };
}

/**
 * Deletes the company and everything in it (S64) — owners only, and only with
 * its name typed back, since there is no undo. Lands on the next company the
 * person belongs to, or /welcome.
 */
export async function deleteCompany(
  workspaceId: string,
  typedName: unknown
): Promise<{ ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, "Only an owner can delete the company.");
  if (!ws.ok) return ws;
  if (typeof typedName !== "string" || typedName.trim() !== ws.ctx.workspace.name) {
    return { ok: false, error: `Type ${ws.ctx.workspace.name} exactly to delete it.` };
  }
  await deleteWorkspace(workspaceId);
  (await cookies()).delete(WORKSPACE_COOKIE);
  revalidatePath("/", "layout");
  redirect("/");
}

/**
 * The company's time zone (S36): the day a bank's timestamp is booked on from
 * the next sync, and where "this month" is on the Overview. Rows already
 * booked keep their dates.
 */
export async function setTimeZone(
  workspaceId: string,
  raw: unknown
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, "Only an owner can change the company's time zone.");
  if (!ws.ok) return ws;
  if (typeof raw !== "string" || !(TIME_ZONES as readonly string[]).includes(raw)) {
    return { ok: false, error: "Pick a time zone from the list." };
  }
  await updateWorkspaceSettings(ws.ctx.db, { timeZone: raw });
  await noteWeb(ws.ctx, "Changed the time zone", raw);
  revalidatePath("/", "layout");
  return { ok: true, message: `Time zone set to ${raw.replace(/_/g, " ")}.` };
}

/**
 * The month the company's fiscal year starts in (Settings). Owners only. No
 * entry changes: the statements close the books at each year end themselves
 * (lib/reports.ts), so they close them at the new one from the next load.
 */
export async function setFiscalYear(
  workspaceId: string,
  raw: unknown
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, "Only an owner can change the fiscal year.");
  if (!ws.ok) return ws;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 12) {
    return { ok: false, error: "Pick a month from the list." };
  }
  let budgets: boolean;
  try {
    ({ budgets } = await setFiscalYearStart(ws.ctx.db, raw));
  } catch (e) {
    if (e instanceof Refused) return { ok: false, error: e.message };
    throw e;
  }
  const month = FISCAL_MONTHS[raw - 1].name;
  await noteWeb(ws.ctx, "Changed the fiscal year", `Starts in ${month}`);
  revalidateBooks();
  revalidatePath("/", "layout");
  return { ok: true, message: `The fiscal year now starts on ${month} 1.${budgets ? " Your budgets stay with their year, which now covers other months: look them over." : ""}` };
}

/**
 * Says what the company is, or changes it (Settings). Owners only: it adds
 * accounts to the chart, renames the owner's, and changes where an owner's
 * money books from here on (lib/workspaces.ts → setCompanyProfile).
 */
export async function setBusinessType(
  workspaceId: string,
  raw: unknown
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, "Only an owner can change the business type.");
  if (!ws.ok) return ws;
  const profile = CompanyProfileInput.safeParse(raw);
  if (!profile.success) return { ok: false, error: "Pick a business type and an industry." };
  let added: number, renamed: number;
  try {
    ({ added, renamed } = await setCompanyProfile(ws.ctx.db, profile.data));
  } catch (e) {
    if (e instanceof Refused) return { ok: false, error: e.message };
    throw e;
  }
  await noteWeb(ws.ctx, "Set the business type", profileLabel(profile.data));
  revalidateBooks();
  revalidatePath("/", "layout");
  const changes = [added ? `${added} account${added === 1 ? "" : "s"} added` : "", renamed ? `${renamed} renamed` : ""].filter(Boolean).join(", ");
  return { ok: true, message: `${profileLabel(profile.data)}. ${changes ? `${changes[0].toUpperCase()}${changes.slice(1)} on the chart.` : "The chart already had its accounts."}` };
}

/**
 * Turns the AI features on or off for the company (Settings, which says what
 * is sent to Anthropic). Owners only: it is the company's data that goes.
 */
export async function setAiEnabled(
  workspaceId: string,
  on: unknown
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const ws = await requireRenderedOwner(workspaceId, "Only an owner can turn AI on or off.");
  if (!ws.ok) return ws;
  if (typeof on !== "boolean") return { ok: false, error: "Turn it on or off." };
  if (on && !aiConfigured()) return { ok: false, error: "AI isn't set up on this server." };
  await updateWorkspaceSettings(ws.ctx.db, { aiEnabled: on });
  await noteWeb(ws.ctx, on ? "Turned AI on" : "Turned AI off", on ? "Anthropic is sent what a question or a suggestion needs" : "Nothing more is sent to Anthropic");
  revalidatePath("/", "layout");
  return { ok: true, message: on ? "AI is on." : "AI is off. Nothing more is sent to Anthropic." };
}

/**
 * Deletes the signed-in person's account (S64), with their email typed back.
 * Refused while they're the only owner of a company. Signs them out. A
 * session, not a workspace: someone in no company — on /welcome — can delete
 * theirs too (R-M3).
 */
export async function deleteMyAccount(typedEmail: unknown): Promise<{ ok: false; error: string }> {
  const session = await requireSession();
  const userId = await resolveUserId(session);
  if (typeof typedEmail !== "string" || typedEmail.trim().toLowerCase() !== session.email.toLowerCase()) {
    return { ok: false, error: `Type ${session.email} exactly to delete your account.` };
  }
  const r = await deleteUserAccount(userId);
  if (!r.ok) return r;
  const jar = await cookies();
  // A `__Secure-` cookie is only replaced by one set with Secure: deleted
  // without it, the browser kept the dead session's cookie (R-L5).
  for (const name of [...SESSION_COOKIE_NAMES, WORKSPACE_COOKIE]) {
    jar.delete({ name, path: "/", secure: name.startsWith("__Secure-") || workspaceCookieOptions().secure });
  }
  redirect("/login?deleted=1");
}
