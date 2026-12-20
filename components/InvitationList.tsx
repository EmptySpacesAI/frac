import { Button } from "@/components/ui/button";
import type { PendingInvitation } from "@/lib/workspaces";

const ROLE: Record<string, string> = { OWNER: "an owner", ACCOUNTANT: "the accountant", MEMBER: "a member", VIEWER: "a viewer (read-only)" };

/**
 * The invitations waiting for the signed-in person, each saying who sent it,
 * with Join and Decline. Plain form POSTs to /api/invitations/accept and
 * /decline — no client JS, and nothing is joined without this click (M32).
 * `from` is where Decline lands: back in the app, or on /welcome.
 */
export default function InvitationList({
  invitations,
  from = "welcome",
}: {
  invitations: PendingInvitation[];
  from?: "app" | "welcome";
}) {
  if (invitations.length === 0) return null;
  return (
    <ul className="divide-y rounded-lg border">
      {invitations.map((i) => (
        <li key={i.workspaceId} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm">
          <span className="min-w-0">
            {i.invitedBy ? (
              <>
                <span className="font-medium">{i.invitedBy.name || i.invitedBy.email}</span>
                {i.invitedBy.name && <span className="text-muted-foreground"> ({i.invitedBy.email})</span>}
                <span className="text-muted-foreground"> invited you to </span>
              </>
            ) : (
              <span className="text-muted-foreground">You&rsquo;re invited to </span>
            )}
            <span className="font-medium">{i.workspaceName}</span>
            <span className="text-muted-foreground"> as {ROLE[i.role] ?? "a member"}</span>
          </span>
          <span className="flex gap-2">
            <form action="/api/invitations/decline" method="post">
              <input type="hidden" name="workspaceId" value={i.workspaceId} />
              <input type="hidden" name="from" value={from} />
              <Button type="submit" size="sm" variant="ghost" aria-label={`Decline ${i.workspaceName}`}>
                Decline
              </Button>
            </form>
            <form action="/api/invitations/accept" method="post">
              <input type="hidden" name="workspaceId" value={i.workspaceId} />
              <Button type="submit" size="sm" aria-label={`Join ${i.workspaceName}`}>
                Join
              </Button>
            </form>
          </span>
        </li>
      ))}
    </ul>
  );
}
