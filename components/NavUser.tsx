"use client";

import { useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useTheme } from "next-themes";
import { ChevronsUpDown, FileText, LifeBuoy, LogOut, Monitor, Moon, Sun, UserX } from "lucide-react";
import DeleteAccountDialog from "@/components/DeleteAccountDialog";
import { useFocusReturn } from "@/hooks/use-focus-return";
import { initials } from "@/lib/utils";
import { BRAND, supportMailto } from "@/lib/brand";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";

export default function NavUser({ user, workspaceName }: { user: { email: string; name?: string }; workspaceName: string }) {
  const { isMobile } = useSidebar();
  const pathname = usePathname();
  const [deleting, setDeleting] = useState(false);
  const { theme, setTheme } = useTheme();
  // Sign-out is a plain form POST to /api/auth/logout (it redirects to /login).
  const signOutForm = useRef<HTMLFormElement>(null);
  // The delete dialog opens from a menu item that's gone by the time it
  // closes: focus goes back to the menu's button, not <body> (R-M60).
  const trigger = useRef<HTMLButtonElement>(null);
  const focus = useFocusReturn();
  const display = user.name ?? user.email;

  const who = (
    <>
      <Avatar className="size-8 rounded-lg">
        <AvatarFallback className="rounded-lg text-xs" aria-hidden>{initials(display)}</AvatarFallback>
      </Avatar>
      <div className="grid flex-1 text-left text-sm leading-tight">
        {/* A long name or address is cut short; the title has it whole (R-L92). */}
        <span className="truncate font-medium" title={display}>{display}</span>
        {user.name && <span className="truncate text-xs text-muted-foreground" title={user.email}>{user.email}</span>}
      </div>
    </>
  );

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        {/* modal={false}: "Delete my account…" hands off to a dialog, and a modal
            menu can leave the page unclickable once that dialog closes. */}
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              ref={trigger}
              size="lg"
              className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
            >
              {who}
              <ChevronsUpDown className="ml-auto" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="min-w-56 rounded-lg"
            side={isMobile ? "bottom" : "right"}
            align="end"
            sideOffset={4}
          >
            <DropdownMenuLabel className="p-0 font-normal">
              <div className="flex items-center gap-2 px-1 py-1.5 text-left text-sm">{who}</div>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Sun className="dark:hidden" />
                <Moon className="hidden dark:block" />
                Theme
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={theme} onValueChange={setTheme}>
                  <DropdownMenuRadioItem value="light">
                    <Sun /> Light
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="dark">
                    <Moon /> Dark
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="system">
                    <Monitor /> System
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            {/* Somewhere to go from inside the app (S89). */}
            <DropdownMenuItem asChild>
              <a href={supportMailto({ lines: [`Company: ${workspaceName}`, `Page: ${pathname}`] })}>
                <LifeBuoy />
                Help &amp; feedback
              </a>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <a href={BRAND.site.terms} target="_blank" rel="noreferrer">
                <FileText />
                Terms &amp; privacy
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => signOutForm.current?.requestSubmit()}>
              <LogOut />
              Sign out
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                focus.remember(trigger.current);
                setDeleting(true);
              }}
              className="text-muted-foreground"
            >
              <UserX />
              Delete my account…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <DeleteAccountDialog
          email={user.email}
          open={deleting}
          onOpenChange={setDeleting}
          onCloseAutoFocus={focus.restore}
        />
        <form ref={signOutForm} action="/api/auth/logout" method="post" hidden />
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
