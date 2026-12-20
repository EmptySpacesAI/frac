import PageHeader from "@/components/PageHeader";
import { requireWorkspace } from "@/lib/auth/workspace";
import { INVITATION_DAYS, listTeam } from "@/lib/workspaces";
import { emailsInvitations } from "@/lib/auth/email";
import TeamCard from "./Team";

export const dynamic = "force-dynamic";

export const metadata = { title: "Team" };

export default async function TeamPage() {
  const { workspace, session, role } = await requireWorkspace();
  const team = await listTeam(workspace.id);
  const members = [
    ...team.members.map((m) => ({
      userId: m.userId,
      email: m.email,
      name: m.name,
      role: m.role,
      since: m.since,
      pending: false,
      expired: false,
    })),
    ...team.invitations.map((i) => ({
      userId: null,
      email: i.email,
      name: "",
      role: i.role,
      since: i.since,
      pending: true,
      expired: i.expired,
    })),
  ];
  const people = team.members.length;
  const live = team.invitations.filter((i) => !i.expired).length;

  return (
    <div>
      <PageHeader
        title="Team"
        subtitle={`${people} ${people === 1 ? "person" : "people"} in ${workspace.name}${
          live ? ` · ${live} invited` : ""
        }`}
      />
      <TeamCard
        workspaceId={workspace.id}
        members={members}
        workspaceName={workspace.name}
        currentEmail={session.email}
        isOwner={role === "OWNER"}
        invitationDays={INVITATION_DAYS}
        emailed={emailsInvitations()}
      />
      <dl className="mt-6 grid max-w-4xl gap-x-8 gap-y-4 text-sm sm:grid-cols-2">
        <div>
          <dt className="font-medium">View only</dt>
          <dd className="mt-1 text-muted-foreground">
            Sees every report, transaction and receipt and can download them; changes nothing. For an advisor
            or a board member — and their AI assistant, which can only read.
          </dd>
        </div>
        <div>
          <dt className="font-medium">Member</dt>
          <dd className="mt-1 text-muted-foreground">
            Sees all of the company&rsquo;s books, works in them and syncs the banks.
          </dd>
        </div>
        <div>
          <dt className="font-medium">Accountant</dt>
          <dd className="mt-1 text-muted-foreground">
            Everything a member can, plus closing the books once a period is filed and reopening them. For your
            CPA or bookkeeper: they can&rsquo;t change the team, the company or its bank connections.
          </dd>
        </div>
        <div>
          <dt className="font-medium">Owner</dt>
          <dd className="mt-1 text-muted-foreground">
            Everything an accountant can, plus renaming the company, managing the team and connecting banks.
          </dd>
        </div>
      </dl>
    </div>
  );
}
