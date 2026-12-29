// Workspace admin from the command line, for support — the UI does the same
// (/welcome, the sidebar switcher, Team) plus a member can only be
// invited from there, not disabled. Runs with APP_DATABASE_URL, like the app.
// In production, as a one-off task of the migrate image (docs/deploying.md,
// docs/workspaces.md → "Managing workspaces").
//
//   pnpm workspace list
//   pnpm workspace create <slug> "<name>" <owner-email>
//   pnpm workspace add-member <slug> <email> [--owner | --accountant | --viewer]
//   pnpm workspace remove-member <slug> <email>
//   pnpm workspace disable <email>      # locks them out of every workspace
//   pnpm workspace enable <email>
//
// `list` prints every member's email beside their company: it is for a
// terminal, not for a job whose output is kept or public. A command that
// changed nothing (the only owner, someone who wasn't a member) exits 1.
import { systemDb } from "../lib/db";
import type { Role } from "../lib/roles";
import { addMember, createWorkspace, removeMember, setUserDisabled, soleOwnerOf } from "../lib/workspaces";

async function workspaceId(slug: string): Promise<string> {
  const w = await systemDb.workspace.findUnique({ where: { slug }, select: { id: true } });
  if (!w) throw new Error(`No workspace with slug "${slug}".`);
  return w.id;
}

const ROLE_FLAGS: Record<string, Role> = { "--owner": "OWNER", "--accountant": "ACCOUNTANT", "--viewer": "VIEWER" };

const USAGE = `usage:
  pnpm workspace list
  pnpm workspace create <slug> "<name>" <owner-email>
  pnpm workspace add-member <slug> <email> [--owner | --accountant | --viewer]
  pnpm workspace remove-member <slug> <email>
  pnpm workspace disable <email>
  pnpm workspace enable <email>`;

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  if (cmd === "list") {
    const rows = await systemDb.workspace.findMany({
      orderBy: { createdAt: "asc" },
      include: {
        memberships: { include: { user: { select: { email: true } } } },
        invitations: true,
      },
    });
    for (const w of rows) {
      const members = [
        ...w.memberships.map((m) => `${m.user.email} (${m.role})`),
        ...w.invitations.map((i) => `${i.email} (${i.role}, invited)`),
      ].join(", ");
      console.log(`${w.slug}\t${w.name}\t${members || "(no members)"}`);
    }
    return;
  }
  if (cmd === "create" && rest.length === 3) {
    const [slug, name, ownerEmail] = rest;
    const w = await createWorkspace({ slug, name, ownerEmail });
    console.log(`Created ${w.slug} (${w.id}). ${ownerEmail} is invited as OWNER and joins when they accept — on /welcome, or from the banner in the app.`);
    return;
  }
  if (cmd === "add-member" && (rest.length === 2 || (rest.length === 3 && Object.hasOwn(ROLE_FLAGS, rest[2])))) {
    const [slug, email] = rest;
    const role = rest[2] ? ROLE_FLAGS[rest[2]] : "MEMBER";
    const grant = await addMember(await workspaceId(slug), email, role);
    if (grant === "last owner") process.exitCode = 1;
    console.log(
      grant === "role-updated"
        ? `${email} is now ${role} of ${slug}.`
        : grant === "last owner"
          ? `${email} is the only owner of ${slug}; make someone else an owner first.`
          : `${email} is invited as ${role} of ${slug} — they join when they accept it, on /welcome or from the banner in the app.`
    );
    return;
  }
  if (cmd === "remove-member" && rest.length === 2) {
    const [slug, email] = rest;
    const result = await removeMember(await workspaceId(slug), email);
    if (result !== "removed" && result !== "uninvited") process.exitCode = 1;
    console.log(
      result === "removed"
        ? `${email} is no longer a member of ${slug}.`
        : result === "uninvited"
          ? `${email}'s invitation to ${slug} is withdrawn.`
          : result === "last owner"
            ? `${email} is the only owner of ${slug}; make someone else an owner first.`
            : `${email} was not a member of ${slug}.`
    );
    return;
  }
  if ((cmd === "disable" || cmd === "enable") && rest.length === 1) {
    const [email] = rest;
    const leftWithoutOwner = cmd === "disable" ? await soleOwnerOf(email) : [];
    if (!(await setUserDisabled(email, cmd === "disable"))) {
      throw new Error(`No user with email ${email}.`);
    }
    console.log(
      cmd === "disable"
        ? `${email} is disabled and signed out everywhere.`
        : `${email} can sign in again.`
    );
    if (leftWithoutOwner.length > 0) {
      console.warn(
        `Warning: they were the only active owner of ${leftWithoutOwner.join(", ")} — nobody can manage the team or the banks there until they're re-enabled or another owner is added.`
      );
    }
    return;
  }
  console.error(USAGE);
  process.exitCode = 2;
}

main(process.argv.slice(2))
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => systemDb.$disconnect());
