import { redirect } from "next/navigation";
import Brand, { ByEmptySpaces } from "@/components/Brand";
import CreateCompanyForm from "@/components/CreateCompanyForm";
import InvitationList from "@/components/InvitationList";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { systemDb } from "@/lib/db";
import { requireSession } from "@/lib/auth/session";
import { resolveUserId } from "@/lib/auth/workspace";
import { single } from "@/lib/searchParams";
import { pendingInvitations } from "@/lib/workspaces";
import DeleteAccount from "./DeleteAccount";

export const dynamic = "force-dynamic";

export const metadata = { title: "Welcome" };

type SP = Promise<{ invitation?: string | string[] }>;

const INVITATION_NOTE: Record<string, string> = {
  gone: "That invitation is no longer open — it was withdrawn, or it lapsed. Ask whoever sent it to invite you again.",
  declined: "Invitation declined.",
};

// First stop after a sign-in that belongs to no company yet: accept an
// invitation, or name a company and go. Outside the (app) group on purpose —
// that layout calls requireWorkspace(), which would redirect straight back here.
export default async function WelcomePage({ searchParams }: { searchParams: SP }) {
  const session = await requireSession();
  const userId = await resolveUserId(session);
  if ((await systemDb.membership.count({ where: { userId }, take: 1 })) > 0) redirect("/");
  const [invitations, sp] = await Promise.all([pendingInvitations(session.email), searchParams.then(single)]);
  // Own keys only: ?invitation=__proto__ must not reach Object.prototype.
  const note = sp.invitation && Object.hasOwn(INVITATION_NOTE, sp.invitation) ? INVITATION_NOTE[sp.invitation] : undefined;

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-muted/50 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-4">
            <Brand />
          </div>
          <CardTitle className="text-lg">
            <h1>{invitations.length > 0 ? "You've been invited" : "Set up your company"}</h1>
          </CardTitle>
          <CardDescription>
            {invitations.length > 0
              ? "Join a company below, or set up your own."
              : "Your books live under it. Connect your bank next, then invite your team or your accountant from Team."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {note && (
            <p className="text-sm text-muted-foreground" role="status">
              {note}
            </p>
          )}
          <InvitationList invitations={invitations} />
          {invitations.length > 0 && (
            <div className="text-xs font-medium text-muted-foreground">Or start your own</div>
          )}
          <CreateCompanyForm />
        </CardContent>
        <CardFooter className="justify-between gap-3 text-xs text-muted-foreground">
          <span className="truncate">{session.email}</span>
          <div className="flex shrink-0 items-center gap-3">
            <DeleteAccount email={session.email} />
            {/* A plain form POST: sign-out works without any client JS. */}
            <form action="/api/auth/logout" method="post">
              <Button type="submit" variant="link" size="sm" className="h-auto p-0 text-xs">
                Sign out
              </Button>
            </form>
          </div>
        </CardFooter>
      </Card>
      <ByEmptySpaces />
    </main>
  );
}
