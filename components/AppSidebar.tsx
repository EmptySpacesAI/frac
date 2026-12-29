"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { BRAND } from "@/lib/brand";
import { GENERAL, NAV_FOOTER, currentNavItem, navFor, type NavItem } from "./nav";
import WorkspaceSwitcher from "./WorkspaceSwitcher";
import NavUser from "./NavUser";
import { useSettingsDialog } from "./SettingsDialog";

type Workspace = { id: string; name: string };

export default function AppSidebar({
  user,
  workspace,
  workspaces,
  asks,
}: {
  user: { email: string; name?: string };
  workspace: Workspace;
  workspaces: Workspace[];
  /** Whether there is a chat to ask: AI is on here (components/nav.ts → navFor). */
  asks: boolean;
}) {
  // Looked up once, not per link.
  const pathname = usePathname();
  const current = currentNavItem(pathname)?.href;
  const { setOpenMobile, isMobile, triggerRef } = useSidebar();
  const settings = useSettingsDialog();
  // On a phone the sidebar is a sheet over the page, and its open state lives
  // in the layout, which navigation keeps: a page picked from it — or "New
  // company" in the switcher — changed behind a sheet that stayed open, so the
  // tap looked like it did nothing (R-H11).
  useEffect(() => {
    setOpenMobile(false);
  }, [pathname, setOpenMobile]);

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <WorkspaceSwitcher current={workspace} workspaces={workspaces} />
      </SidebarHeader>
      {/* The one <nav> landmark; the current page is marked for assistive tech,
          not just by colour (M45). It fills the column so the last group can
          sit at the bottom, above the user. */}
      <SidebarContent>
        <nav aria-label="Main" className="flex flex-1 flex-col">
          {navFor({ asks, clients: workspaces.length > 1 }).map((group, i) => (
            <SidebarGroup key={group.label ?? i}>
              {group.label && <SidebarGroupLabel>{group.label}</SidebarGroupLabel>}
              <SidebarGroupContent>
                <SidebarMenu>
                  {group.items.map((item) => (
                    <NavLink key={item.href} item={item} active={item.href === current} />
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ))}
          <SidebarGroup className="mt-auto">
            <SidebarGroupLabel>Settings</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {NAV_FOOTER.map((item) => (
                  <NavLink key={item.href} item={item} active={item.href === current} />
                ))}
                <SidebarMenuItem>
                  <SidebarMenuButton
                    tooltip={GENERAL.label}
                    aria-haspopup="dialog"
                    onClick={() => {
                      // On a phone the sidebar is a sheet; close it so the
                      // dialog isn't opened behind it. This button goes with
                      // the sheet, so General hands focus back to the
                      // header's button instead when it closes.
                      setOpenMobile(false);
                      settings.open(isMobile ? triggerRef.current : undefined);
                    }}
                  >
                    <GENERAL.icon />
                    <span>{GENERAL.label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </nav>
      </SidebarContent>
      <SidebarFooter>
        <div className="space-y-2 px-1 text-xs group-data-[collapsible=icon]:hidden">
          {/* Both leave the app for the maker's site, and say so: the arrow
              is for the eye, the words for a screen reader. */}
          <a className="block rounded-md border p-2 hover:bg-sidebar-accent"
            href={`${BRAND.maker.url}/product/invoice-verification?utm_source=frac&utm_medium=app&utm_campaign=bill_checks`}
            target="_blank" rel="noopener noreferrer">
            {BRAND.maker.name} checks every bill <span aria-hidden="true">↗</span>
            <span className="sr-only">(opens in a new tab)</span>
          </a>
          <a className="block px-1 text-muted-foreground hover:underline"
            href={`${BRAND.maker.url}/?utm_source=frac&utm_medium=app&utm_campaign=footer`}
            target="_blank" rel="noopener noreferrer">
            Made by {BRAND.maker.name}
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </div>
        <NavUser user={user} workspaceName={workspace.name} />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}

function NavLink({ item, active }: { item: NavItem; active: boolean }) {
  // The current page's own link changes no path; it closes the sheet itself.
  const { setOpenMobile } = useSidebar();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={active} tooltip={item.label}>
        <Link href={item.href} aria-current={active ? "page" : undefined} onClick={() => setOpenMobile(false)}>
          <item.icon />
          <span>{item.label}</span>
        </Link>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
