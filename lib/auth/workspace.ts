import { cache } from "react";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { systemDb, workspaceDb, type WorkspaceDb } from "@/lib/db";
import { clientIp, addressBucket } from "@/lib/oauthHttp";
import { mayCloseBooks, mayEdit, type Role } from "@/lib/roles";
import { slidingWindow } from "@/lib/slidingWindow";
import { getSession, type SessionClaims } from "./session";
import { DEMO_COOKIE, devAuthBypassEnabled, DEV_BYPASS_CLAIMS } from "./constants";

// Which workspace this request is operating on. Not a security boundary on its
// own — membership is re-checked against the database on every request, so a
// forged or stale cookie just falls back to the user's first workspace.
export const WORKSPACE_COOKIE = "rbk_workspace";

type WorkspaceSummary = { id: string; name: string; slug: string };

export type WorkspaceContext = {
  session: SessionClaims;
  userId: string;
  workspace: WorkspaceSummary;
  // Enforced by requireRenderedOwner (team, company, banks) and requireRenderedCloser.
  role: Role;
  // Every workspace the user can switch to, oldest membership first.
  workspaces: WorkspaceSummary[];
  db: WorkspaceDb;
  /**
   * A visitor in the demo company with no account (/demo). They read it as a
   * viewer does and change nothing — not the books and not anything a signed-in
   * viewer still may (tokens, leaving, exports): every guard below refuses.
   */
  demo: boolean;
};

/** What a demo visitor is told when they try to change something. */
export const DEMO_ONLY = "This is the demo company: look around, nothing here can be changed. Create an account to keep your own books.";

/**
 * The demo company for a visitor who asked for it (the /demo cookie) and has no
 * session, or null. There is no session and no login behind it: getSession()
 * stays null, so everything that asks for a signed-in person (a new company,
 * an account, an invitation, an assistant's consent) still sends them to
 * /login. The company is the one flagged in the database, and the identity is
 * its own placeholder owner, who is disabled and can't sign in.
 */
async function demoVisit(): Promise<WorkspaceContext | null> {
  if ((await cookies()).get(DEMO_COOKIE)?.value !== "1") return null;
  // Anyone can send the cookie, and every page behind it runs scoped queries
  // on the pool the customers' pages use. Past the allowance the visit is not
  // a visit: the request goes where one without the cookie goes, /login.
  const ip = clientIp({ headers: await headers() });
  if (ip && !demoRequests.take(addressBucket(ip))) return null;
  const demo = await demoCompany();
  if (!demo?.createdByUserId) return null;
  const workspace = { id: demo.id, name: demo.name, slug: demo.slug };
  return {
    session: { userId: demo.createdByUserId, email: DEMO_VISITOR.email, name: DEMO_VISITOR.name },
    userId: demo.createdByUserId,
    workspace,
    role: "VIEWER",
    workspaces: [workspace],
    db: workspaceDb(demo.id),
    demo: true,
  };
}

// Requests a minute from one address as a demo visitor: a page, the pages its
// links prefetch, and the search box. Far above someone looking around, and a
// ceiling on a script. Counted when the load balancer says who asked.
const DEMO_REQUESTS_PER_MINUTE = 180;
const demoRequests = slidingWindow(DEMO_REQUESTS_PER_MINUTE, 60_000);

/** The company flagged as the demo, if this database has one (lib/demoCompany.ts builds it). */
export function demoCompany() {
  return systemDb.workspace.findFirst({
    where: { isDemo: true },
    select: { id: true, name: true, slug: true, createdByUserId: true },
  });
}

let demoSeen = false;

/**
 * Whether /login offers the demo company. /login is also the health check
 * (docs/deploying.md) and the page a crawler reaches, and it renders while a
 * sleeping database wakes: asked on every render, the database never paused
 * (lib/db.ts lets go of its connections so that it can) and the sign-in page
 * went down with it. So a yes is remembered for the life of the process, and
 * until there is one only a browser asks — its page load wakes the database
 * anyway (app/login/WarmUp.tsx) — and waits no longer than it does for the
 * session. A late answer still counts for the next render.
 */
export async function demoOffered(fromBrowser: boolean): Promise<boolean> {
  if (demoSeen || !fromBrowser) return demoSeen;
  return Promise.race([
    demoCompany().then(
      (demo) => (demoSeen = demo !== null),
      () => false
    ),
    new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
  ]);
}

/** How the demo visitor is shown in the sidebar. Not an address anyone has. */
const DEMO_VISITOR = { email: "demo@frac.invalid", name: "Demo visitor" };

/**
 * Call first in every server page and every exported server action that
 * touches the ledger — in place of requireSession(), which it includes.
 *
 * Redirects to /login without a valid session (or when the user has since been
 * disabled or deleted), and to /welcome when they belong to none.
 * Memoized per request, so the layout and the page share one lookup.
 */
export const requireWorkspace = cache(async (): Promise<WorkspaceContext> => {
  // getSession, not requireSession: the user lookup below re-reads isDisabled
  // itself, so requireSession's own check would be a second query per request.
  const session = await getSession();
  if (!session) {
    // A real session always wins: the demo is only for someone with none.
    const visit = await demoVisit();
    if (visit) return visit;
    redirect("/login");
  }
  const userId = await resolveUserId(session);

  const user = await systemDb.user.findUnique({
    where: { id: userId },
    select: {
      isDisabled: true,
      memberships: {
        select: {
          role: true,
          workspace: { select: { id: true, name: true, slug: true, createdByUserId: true } },
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!user || user.isDisabled) redirect("/login");
  if (user.memberships.length === 0) redirect("/welcome");

  // The cookie's workspace if it is one of theirs; else the oldest one they
  // created themselves; else the oldest membership. A company someone else
  // named must never be where a founder lands by default (M32).
  const wanted = (await cookies()).get(WORKSPACE_COOKIE)?.value;
  const active =
    user.memberships.find((m) => m.workspace.id === wanted) ??
    user.memberships.find((m) => m.workspace.createdByUserId === userId) ??
    user.memberships[0];

  const summary = ({ id, name, slug }: { id: string; name: string; slug: string }) => ({ id, name, slug });
  return {
    session,
    userId,
    workspace: summary(active.workspace),
    role: active.role as Role,
    workspaces: user.memberships.map((m) => summary(m.workspace)),
    db: workspaceDb(active.workspace.id),
    demo: false,
  };
});

/**
 * For server actions that act on "the current workspace" rather than on a row —
 * saving or dropping a bank token, a sync, a new account. The page
 * passes the workspace it was rendered for, and the action refuses if the
 * cookie has moved since (a switch in another tab) instead of writing to a
 * different company's books.
 *
 * Actions that take a row id don't need this: under another workspace's scope,
 * that row simply isn't found.
 */
export async function requireRenderedWorkspace(
  renderedWorkspaceId: unknown,
  opts: { allowViewer?: boolean } = {}
): Promise<{ ok: true; ctx: WorkspaceContext } | { ok: false; error: string }> {
  const ctx = await requireWorkspace();
  // Before allowViewer: what a viewer may still do, a demo visitor may not.
  if (ctx.demo) return { ok: false, error: DEMO_ONLY };
  if (renderedWorkspaceId !== ctx.workspace.id) {
    // Not a switch if the page's company is no longer one of theirs: an owner
    // removed them while it was open (A1-23).
    const stillMember = ctx.workspaces.some((w) => w.id === renderedWorkspaceId);
    return {
      ok: false,
      error: stillMember
        ? `You've switched to ${ctx.workspace.name} in another tab. Reload this page, then try again.`
        : `You no longer have access to the company this page shows. Reload to carry on in ${ctx.workspace.name}.`,
    };
  }
  if (!mayEdit(ctx.role) && !opts.allowViewer) return { ok: false, error: VIEW_ONLY };
  return { ok: true, ctx };
}

/** What a viewer is told when they try to change something (S88). */
export const VIEW_ONLY = "You can view these books but not change them. An owner can change your access on Team.";

/**
 * requireWorkspace for a server action that changes something: a viewer is
 * refused (S88). Every action that writes calls this or one of the
 * requireRendered* helpers first.
 */
export async function requireEditor(): Promise<{ ok: true; ctx: WorkspaceContext } | { ok: false; error: string }> {
  const ctx = await requireWorkspace();
  if (ctx.demo) return { ok: false, error: DEMO_ONLY };
  return mayEdit(ctx.role) ? { ok: true, ctx } : { ok: false, error: VIEW_ONLY };
}

/**
 * requireRenderedWorkspace plus the OWNER role. For what docs/workspaces.md says
 * only an owner does: the company and its team, and the bank connections (M31).
 * `message` is the refusal, in the action's own words.
 */
export async function requireRenderedOwner(
  renderedWorkspaceId: unknown,
  message = "Only an owner can do that."
): Promise<{ ok: true; ctx: WorkspaceContext } | { ok: false; error: string }> {
  const ws = await requireRenderedWorkspace(renderedWorkspaceId);
  if (!ws.ok) return ws;
  if (ws.ctx.role !== "OWNER") return { ok: false, error: message };
  return ws;
}

/**
 * requireRenderedWorkspace plus the right to close and reopen the books: an
 * owner's, and an accountant's (lib/roles.ts). It is the one action that stops
 * every other member changing something, and a reopen undoes a decision made
 * after filing.
 */
export async function requireRenderedCloser(
  renderedWorkspaceId: unknown
): Promise<{ ok: true; ctx: WorkspaceContext } | { ok: false; error: string }> {
  const ws = await requireRenderedWorkspace(renderedWorkspaceId);
  if (!ws.ok) return ws;
  if (!mayCloseBooks(ws.ctx.role)) return { ok: false, error: "Only an owner or an accountant can close or reopen the books." };
  return ws;
}

// The bypass makes its user an OWNER of every company in the database. An
// SSH tunnel to production is localhost too, and only one blank line in a
// tunnel's .env kept the bypass off there — so the server itself is asked:
// not Aurora, or nothing (D1-15).
let devDatabaseChecked: Promise<void> | null = null;
function assertDevDatabase(): Promise<void> {
  return (devDatabaseChecked ??= systemDb.$queryRaw<Array<{ aurora: boolean }>>`
    SELECT to_regproc('aurora_version') IS NOT NULL AS aurora
  `
    .then(([row]) => {
      if (row?.aurora !== false) {
        throw new Error("DEV_AUTH_BYPASS is on, but this database is Aurora (a tunnel to production?). Refusing to sign in as the dev user.");
      }
    })
    .catch((e) => {
      devDatabaseChecked = null;
      throw e;
    }));
}

/**
 * The User row id behind a session. That is `session.userId` — except under
 * DEV_AUTH_BYPASS, whose synthetic identity has no row. Locally that user is
 * given one and made a member of every workspace, so a restored production dump
 * is browsable (and the switcher testable) without signing in. Never reachable in
 * production: see devAuthBypassEnabled().
 */
export async function resolveUserId(session: SessionClaims): Promise<string> {
  if (!(devAuthBypassEnabled() && session.userId === DEV_BYPASS_CLAIMS.userId)) {
    return session.userId;
  }
  await assertDevDatabase();
  const userId = await (devUserId ??= systemDb.user
    .upsert({
      where: { email: DEV_BYPASS_CLAIMS.email },
      update: {},
      create: { email: DEV_BYPASS_CLAIMS.email, name: DEV_BYPASS_CLAIMS.name },
    })
    .then((u) => u.id)
    .catch((e) => {
      devUserId = null;
      throw e;
    }));
  // Every request, so a workspace created while the server runs shows up too.
  const workspaces = await systemDb.workspace.findMany({ select: { id: true } });
  await systemDb.membership
    .createMany({
      data: workspaces.map((w) => ({ userId, workspaceId: w.id, role: "OWNER" })),
      skipDuplicates: true,
    })
    .catch((e) => {
      // The cached row is gone — a local database restored under a running server.
      devUserId = null;
      throw e;
    });
  return userId;
}

// One in-flight upsert per process, so parallel first requests (a page plus its
// prefetches) can't race each other on User.email.
let devUserId: Promise<string> | null = null;

export function workspaceCookieOptions() {
  return {
    httpOnly: true as const,
    sameSite: "lax" as const,
    path: "/" as const,
    secure: process.env.NODE_ENV === "production",
    maxAge: 60 * 60 * 24 * 365,
  };
}
