import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import Link from "next/link";
import { CircleAlert } from "lucide-react";
import Brand, { ByEmptySpaces } from "@/components/Brand";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { systemDb } from "@/lib/db";
import { getSession, requireSession } from "@/lib/auth/session";
import { resolveUserId, WORKSPACE_COOKIE } from "@/lib/auth/workspace";
import { originFromHeaders } from "@/lib/auth/constants";
import { isKnownAppScheme, opensWithoutAsking, parseAuthorizeRequest } from "@/lib/oauth";
import { BRAND } from "@/lib/brand";
import { mayEdit, type Role } from "@/lib/roles";
import ConsentForm from "./ConsentForm";

export const dynamic = "force-dynamic";

export const metadata = { title: "Connect an app", robots: { index: false } };

type SP = Promise<Record<string, string | string[] | undefined>>;

// The OAuth consent page (lib/oauth.ts): an assistant sends the person here
// to be let into one company's books. Outside the (app) group, like /welcome —
// that layout would redirect someone with no company away before this page
// could say so.
export default async function AuthorizePage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  // A parameter given twice is a malformed request (RFC 6749 §3.1); with
  // nothing yet checked, there's nowhere safe to send the person back to.
  if (Object.values(sp).some(Array.isArray)) {
    return <Shell>{problem("The link from the app is malformed. Start connecting again from the app.")}</Shell>;
  }
  const query = new URLSearchParams(sp as Record<string, string>);
  const here = `/oauth/authorize?${query}`;

  // Middleware sends the cookieless to /login already; this catches a cookie
  // whose session has ended, and keeps the request for after sign-in.
  if (!(await getSession())) redirect(`/login?next=${encodeURIComponent(here)}`);
  const session = await requireSession();
  const userId = await resolveUserId(session);

  const parsed = await parseAuthorizeRequest(query, originFromHeaders(await headers()));
  if (!parsed.ok) {
    // Never sent back on its own: anyone can register an app with any address,
    // so an automatic redirect here made Frac's domain a hop to theirs
    // (sweep S22). The way back is a link the person chooses to follow — and
    // only to a site or a known app: another scheme starts a program, with
    // nothing here to warn about it (R-L17).
    return (
      <Shell email={session.email} returnTo={`/oauth/authorize?${query.toString()}`}>
        {problem(parsed.error)}
        {parsed.redirect !== null && opensWithoutAsking(parsed.redirect) && (
          <CardContent>
            <Button variant="outline" asChild>
              <a href={parsed.redirect} rel="noreferrer">
                Return to {describeDestination(parsed.redirect)}
              </a>
            </Button>
          </CardContent>
        )}
      </Shell>
    );
  }
  const { request } = parsed;

  const memberships = await systemDb.membership.findMany({
    where: { userId },
    select: { role: true, workspace: { select: { id: true, name: true } } },
    orderBy: { workspace: { name: "asc" } },
  });
  // The role, so a viewer isn't offered write access it won't get (R-L20).
  const companies = memberships.map((m) => ({ ...m.workspace, viewOnly: !mayEdit(m.role as Role) }));
  if (companies.length === 0) {
    return (
      <Shell email={session.email} returnTo={`/oauth/authorize?${query.toString()}`}>
        <CardHeader>
          <CardTitle className="text-lg">
            <h1>Set up your company first</h1>
          </CardTitle>
          <CardDescription>
            {request.client.name} wants to connect to your books, but you aren&rsquo;t in a company in{" "}
            {BRAND.name} yet. Set one up, then connect again from the app.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild>
            <Link href="/welcome">Set up your company</Link>
          </Button>
        </CardContent>
      </Shell>
    );
  }
  const current = (await cookies()).get(WORKSPACE_COOKIE)?.value;
  const defaultCompany = companies.find((c) => c.id === current)?.id ?? companies[0].id;

  return (
    <Shell email={session.email} returnTo={`/oauth/authorize?${query.toString()}`}>
      <CardHeader>
        <CardTitle className="text-lg">
          <h1>Connect {request.client.name}?</h1>
        </CardTitle>
        <CardDescription>
          An app calling itself &ldquo;{request.client.name}&rdquo; wants to use your books as you. If you didn&rsquo;t
          just start connecting it, deny. You can disconnect it any time on the MCP page.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {/* Where the code goes is the one fact the app can't fake, and anyone
            can register "Claude" (S72): said first, and flagged when it isn't
            an address a known assistant uses. */}
        <div className="mb-4 border p-3 text-sm">
          <div className="text-xs text-muted-foreground">Allowing sends access to</div>
          <div className="font-medium break-all">{describeDestination(request.redirectUri)}</div>
          {!knownDestination(request.redirectUri) && (
            <p className="mt-1.5 flex items-start gap-1.5 text-xs text-warning">
              <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              Not an address {BRAND.name} recognises for Claude, ChatGPT or Cursor. Only allow it if you set this app up
              yourself.
            </p>
          )}
        </div>
        <ConsentForm
          query={query.toString()}
          companies={companies}
          defaultCompany={defaultCompany}
          requestedAccess={request.requestedAccess}
          destination={describeDestination(request.redirectUri)}
        />
      </CardContent>
    </Shell>
  );
}

function Shell({ email, returnTo, children }: { email?: string; returnTo?: string; children: React.ReactNode }) {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-muted/50 p-4">
      <Card className="w-full max-w-md">
        <div className="px-6">
          <Brand />
        </div>
        {children}
        {email && (
          <CardFooter className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
            {/* Wrapped, not cut short: which account this is decides whether to allow. */}
            <span className="min-w-0 break-all">Signed in as {email}</span>
            {/* The wrong account, from the page itself: sign out and come back
                here to sign in as the right one (A2-18). */}
            {returnTo && (
              <form action="/api/auth/logout" method="post" className="shrink-0">
                <input type="hidden" name="next" value={returnTo} />
                <button type="submit" className="underline underline-offset-2 hover:text-foreground">
                  Not you? Sign out
                </button>
              </form>
            )}
          </CardFooter>
        )}
      </Card>
      <ByEmptySpaces />
    </main>
  );
}

function problem(message: string) {
  return (
    <>
      {/* A heading like the page's other states have, for someone moving by headings. */}
      <CardHeader>
        <CardTitle className="text-lg">
          <h1>This app can&rsquo;t connect</h1>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <Alert variant="destructive">
          <CircleAlert />
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      </CardContent>
    </>
  );
}

// Where the assistants this is built for send their codes. A loopback address
// (Claude Code, a desktop client) and an app's own scheme are on this computer.
const KNOWN_HOSTS = ["claude.ai", "claude.com", "chatgpt.com", "chat.openai.com", "cursor.com", "www.cursor.com"];

function knownDestination(uri: string): boolean {
  const u = new URL(uri);
  if (u.protocol === "http:") return true; // loopback only (redirectUriProblem)
  if (u.protocol !== "https:") return isKnownAppScheme(uri);
  return KNOWN_HOSTS.some((h) => u.host === h || u.host.endsWith(`.${h}`));
}

/** Where Allow sends the person, in words: the site, or an app on this computer. */
function describeDestination(uri: string): string {
  const u = new URL(uri);
  if (u.protocol === "https:") return u.host;
  if (u.protocol === "http:") return `an app on this computer (${u.host})`;
  return `the app that opened this page (${u.protocol}//)`;
}
