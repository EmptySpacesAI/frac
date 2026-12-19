"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { requireSession } from "@/lib/auth/session";
import { resolveUserId, WORKSPACE_COOKIE, workspaceCookieOptions } from "@/lib/auth/workspace";
import { CompanyProfileInput } from "@/lib/companyProfile";
import { COMPANIES_PER_CREATOR, CompanyLimitReached, companyNameError, createWorkspace } from "@/lib/workspaces";

// Creates a company with the signed-in user as its owner and lands them in it.
// requireSession, not requireWorkspace: the whole point is that they may have
// no workspace yet. Also used from inside the app to add a second company.
export async function createCompany(
  raw: unknown,
  rawProfile: unknown
): Promise<{ ok: false; error: string } | never> {
  const session = await requireSession();
  // Under the dev bypass the user row is made on demand; make sure it exists
  // before it becomes the owner.
  const userId = await resolveUserId(session);
  const name = typeof raw === "string" ? raw.trim() : "";
  const badName = companyNameError(name);
  if (badName) return { ok: false, error: badName };
  const profile = CompanyProfileInput.safeParse(rawProfile);
  if (!profile.success) return { ok: false, error: "Pick a business type and an industry." };
  let workspace: { id: string };
  try {
    workspace = await createWorkspace({ name, ownerEmail: session.email, ownerUserId: userId, profile: profile.data });
  } catch (e) {
    // Each company is a chart, a settings row and a cron sync; nobody running
    // a startup needs more than a handful (S63). Counted inside the create, so
    // two tabs at once can't pass it together (R-L9).
    if (!(e instanceof CompanyLimitReached)) throw e;
    return {
      ok: false,
      error: `You've set up ${COMPANIES_PER_CREATOR} companies, the most one person can. Delete one you no longer use (Settings), or write to us.`,
    };
  }
  (await cookies()).set(WORKSPACE_COOKIE, workspace.id, workspaceCookieOptions());
  redirect("/");
}
