"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { requireRenderedOwner, requireRenderedWorkspace, WORKSPACE_COOKIE } from "@/lib/auth/workspace";
import { originFromHeaders } from "@/lib/auth/constants";
import { addMember, INVITATION_DAYS, removeMember, setMemberRole } from "@/lib/workspaces";
import { BRAND } from "@/lib/brand";
import { noteWeb } from "@/lib/activity";
import { systemDb } from "@/lib/db";

type Result = { ok: true; message: string } | { ok: false; error: string };

const ROLE_WORDS = { OWNER: "an owner", MEMBER: "a member", VIEWER: "view-only" } as const;

// Owners manage who is in the company (lib/auth/workspace.ts →
// requireRenderedOwner is also what gates renaming it, the bank connections
// and closing the books). Letting any member add or remove anyone else, or
// the last owner, would make the role meaningless.
const requireOwner = (workspaceId: string) => requireRenderedOwner(workspaceId);

const Role = z.enum(["OWNER", "MEMBER", "VIEWER"]);
const InviteInput = z.object({
  email: z.string().trim().toLowerCase().email(),
  role: Role,
});

export async function inviteTeammate(workspaceId: string, raw: unknown): Promise<Result> {
  const ws = await requireOwner(workspaceId);
  if (!ws.ok) return ws;
  const parsed = InviteInput.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Enter a valid email address." };
  const { email, role } = parsed.data;
  if (email === ws.ctx.session.email) return { ok: false, error: "That's you." };

  // A member's address typed again changes nothing: it logged a role change
  // that hadn't happened, or quietly demoted them. Their row has the role picker.
  const grant = await addMember(workspaceId, email, role, ws.ctx.userId, "leave");
  if (grant !== "invited") {
    return { ok: false, error: `${email} is already a member. Change their role on their row above.` };
  }
  revalidatePath("/team");
  await noteWeb(ws.ctx, "Invited someone", `${email} as ${ROLE_WORDS[role]}`);
  // Frac sends no invitation email, so say who has to tell them, and where to go (S19).
  // One message whether or not that address has an account — the difference
  // would tell an inviter who uses Frac (M32).
  const where = originFromHeaders(await headers()).replace(/^https?:\/\//, "");
  return {
    ok: true,
    message: `Invited ${email}. ${BRAND.name} doesn't email them — tell them to sign in at ${where} with that address within ${INVITATION_DAYS} days to join ${ws.ctx.workspace.name}.`,
  };
}

export async function removeTeammate(workspaceId: string, rawEmail: unknown): Promise<Result> {
  const ws = await requireOwner(workspaceId);
  if (!ws.ok) return ws;
  const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
  if (!email) return { ok: false, error: "No one to remove." };

  const result = await removeMember(workspaceId, email);
  revalidatePath("/team");
  if (result === "last owner") {
    return { ok: false, error: "That's the only owner. Make someone else an owner first." };
  }
  if (result !== "not a member") await noteWeb(ws.ctx, result === "removed" ? "Removed someone" : "Withdrew an invitation", email);
  if (result === "not a member") return { ok: false, error: `${email} wasn't a member.` };
  return {
    ok: true,
    message: result === "removed" ? `${email} no longer has access.` : `Invitation to ${email} withdrawn.`,
  };
}

/** The role picker on a member's row (S65). */
export async function changeRole(workspaceId: string, rawUserId: unknown, rawRole: unknown): Promise<Result> {
  const ws = await requireOwner(workspaceId);
  if (!ws.ok) return ws;
  const role = Role.safeParse(rawRole);
  if (typeof rawUserId !== "string" || !rawUserId || !role.success) return { ok: false, error: "Pick a role." };

  const result = await setMemberRole(workspaceId, rawUserId, role.data);
  revalidatePath("/team");
  if (result === "updated") {
    const who = await systemDb.user.findUnique({ where: { id: rawUserId }, select: { email: true } });
    await noteWeb(ws.ctx, "Changed a role", `${who?.email ?? "a member"} → ${ROLE_WORDS[role.data]}`);
  }
  if (result === "last owner") {
    return { ok: false, error: "That's the only owner. Make someone else an owner first." };
  }
  if (result === "not a member") return { ok: false, error: "They're no longer a member. Reload the page." };
  return { ok: true, message: `Now ${ROLE_WORDS[role.data]}.` };
}

/**
 * Takes the signed-in person out of the company (S64). The last owner can't —
 * they'd leave a company nobody can manage; they delete it, or make someone
 * else an owner first. Lands on whichever company they have left, or /welcome.
 */
export async function leaveCompany(workspaceId: string): Promise<Result> {
  const ws = await requireRenderedWorkspace(workspaceId, { allowViewer: true });
  if (!ws.ok) return ws;
  const result = await removeMember(workspaceId, ws.ctx.session.email);
  if (result === "removed") await noteWeb(ws.ctx, "Left the company", ws.ctx.session.email);
  if (result === "last owner") {
    return {
      ok: false,
      error: "You're the only owner. Make someone else an owner first, or delete the company in Settings.",
    };
  }
  (await cookies()).delete(WORKSPACE_COOKIE);
  revalidatePath("/", "layout");
  redirect("/");
}
