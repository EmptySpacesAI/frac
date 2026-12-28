import { BRAND } from "@/lib/brand";
import { emailsInvitations, sendInvitationEmail } from "@/lib/auth/email";
import type { Role } from "@/lib/roles";
import { addMember, INVITATION_DAYS } from "@/lib/workspaces";

/**
 * Invites someone to a company and emails them about it: the Team page's
 * form. The invitation stands whether or not the email goes; the message says
 * which, so the owner knows when telling them is up to them. One message
 * whether or not the address has an account, since the difference would tell
 * an inviter who uses Frac (M32).
 */
export async function inviteByEmail(input: {
  workspace: { id: string; name: string };
  email: string;
  role: Role;
  inviter: { userId: string; email: string };
  /** This app's public origin. */
  origin: string;
}): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const { workspace, email, role, inviter, origin } = input;
  // A member's address typed again changes nothing: it logged a role change
  // that hadn't happened, or quietly demoted them. Their row has the role picker.
  const grant = await addMember(workspace.id, email, role, inviter.userId, "leave");
  if (grant === "not an owner") return { ok: false, error: "Only an owner can invite someone. Reload the page." };
  if (grant !== "invited") {
    return { ok: false, error: `${email} is already a member. Change their role on their row above.` };
  }
  if (emailsInvitations()) {
    const sent = await sendInvitationEmail({ to: email, inviter, url: `${origin}/login`, days: INVITATION_DAYS });
    if (sent) return { ok: true, message: `Invited ${email}. We've emailed them how to join ${workspace.name}.` };
  }
  const where = origin.replace(/^https?:\/\//, "");
  const why = emailsInvitations() ? "The email didn't go out" : `${BRAND.name} doesn't email them`;
  return {
    ok: true,
    message: `Invited ${email}. ${why} — tell them to sign in at ${where} with that address within ${INVITATION_DAYS} days to join ${workspace.name}.`,
  };
}
