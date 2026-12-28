import { Suspense } from "react";
import { cookies } from "next/headers";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import AppSidebar from "@/components/AppSidebar";
import AppHeader from "@/components/AppHeader";
import { CommandPaletteProvider } from "@/components/CommandPalette";
import { SettingsDialogProvider } from "@/components/SettingsDialog";
import InvitationList from "@/components/InvitationList";
import { requireWorkspace } from "@/lib/auth/workspace";
import { pendingInvitations, profileOf } from "@/lib/workspaces";
import { companyBasics, companyTimeZone, fiscalStartMonth } from "@/lib/settings";
import { aiConfigured } from "@/lib/ai/config";
import OpeningBooks from "@/components/OpeningBooks";
import Announcer from "@/components/Announcer";

// The shell waits on the database (who you are, which company), and a page's
// loading.tsx sits inside it — so on a full load nothing at all reached the
// browser until the database answered, 15–30 s after it had paused (sweep
// S17). The boundary here streams OpeningBooks at once instead. A redirect
// from requireWorkspace after that still works: Next sends it to the client.
export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={<OpeningBooks />}>
      <AppShell>{children}</AppShell>
    </Suspense>
  );
}

async function AppShell({ children }: { children: React.ReactNode }) {
  // Redirects to /login or /welcome itself when there's nothing to show.
  const { session, workspace, workspaces, role, db, demo } = await requireWorkspace();
  // The sidebar remembers collapsed/expanded in this cookie (components/ui/sidebar.tsx).
  const [cookieStore, invitations, settings, timeZone, fiscalStart] = await Promise.all([
    cookies(),
    // Not for a demo visitor: the address they are shown under is nobody's.
    demo ? [] : pendingInvitations(session.email),
    // What the shell shows of the company's settings, in the one read of
    // the row the page below shares (lib/settings.ts). None of its secrets:
    // this goes to the browser.
    companyBasics(db),
    companyTimeZone(db),
    fiscalStartMonth(db),
  ]);
  // Null where the server has no key: nothing then mentions AI.
  const ai = aiConfigured() ? (settings?.aiEnabled ?? false) : null;
  // A demo visitor can't ask: every question is paid for.
  const asks = ai === true && !demo;
  const sidebarOpen = cookieStore.get("sidebar_state")?.value !== "false";

  return (
    <SidebarProvider defaultOpen={sidebarOpen}>
      {/* Settings → General and the ⌘K palette: dialogs the sidebar and the
          header both open, mounted above them (the palette can open General). */}
      <SettingsDialogProvider workspace={workspace} isOwner={role === "OWNER"} timeZone={timeZone} fiscalStart={fiscalStart} profile={profileOf(settings)} ai={ai}>
        <CommandPaletteProvider workspace={workspace} workspaces={workspaces} asks={asks}>
          {/* First in the tab order, before the sidebar's ~18 stops it skips
              (D2-3); fixed, so it shows over the sidebar when focused. */}
          <a
            href="#main"
            className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:ring-2 focus:ring-ring"
          >
            Skip to content
          </a>
          <AppSidebar
            user={{ email: session.email, name: session.name }}
            workspace={workspace}
            workspaces={workspaces}
            asks={asks}
          />
          {/* min-w-0: a wide table scrolls in its own box instead of widening the page. */}
          <SidebarInset className="min-w-0">
            <Announcer />
            <AppHeader />
            {/* SidebarInset is the page's <main>; this is the content column. */}
            <div id="main" tabIndex={-1} className="mx-auto w-full max-w-6xl px-4 py-8 md:px-8 lg:px-10 outline-none">
              {demo && (
                <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-md border bg-muted/40 px-4 py-3 text-sm" role="note">
                  <span>
                    <span className="font-medium">This is a demo company.</span> The numbers are made up, and nothing here can be
                    changed.
                  </span>
                  {/* A plain link: it clears the demo cookie on the way to sign-up. */}
                  <a href="/demo?exit" className="font-medium underline underline-offset-4">
                    Start your own books, free
                  </a>
                </div>
              )}
              {role === "VIEWER" && !demo && (
                <p className="mb-4 text-xs text-muted-foreground" role="note">
                  You have view-only access to {workspace.name}: read and download anything, change nothing.
                </p>
              )}
              {invitations.length > 0 && (
                <section aria-label="Invitations" className="mb-6">
                  <InvitationList invitations={invitations} from="app" />
                </section>
              )}
              {children}
            </div>
          </SidebarInset>
        </CommandPaletteProvider>
      </SettingsDialogProvider>
    </SidebarProvider>
  );
}
