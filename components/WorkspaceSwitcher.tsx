"use client";

import { runAction } from "@/lib/runAction";
import Link from "next/link";
import { ProductIcon } from "@/components/Brand";
import { BRAND } from "@/lib/brand";
import { useTransition } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { switchWorkspace } from "@/app/(app)/workspaceActions";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";

type Workspace = { id: string; name: string };

export default function WorkspaceSwitcher({
  current,
  workspaces,
}: {
  current: Workspace;
  workspaces: Workspace[];
}) {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const { isMobile, setOpenMobile } = useSidebar();
  const [pending, start] = useTransition();

  function switchTo(id: string) {
    if (id === current.id || pending) return;
    // On a phone this sits in the navigation sheet, which closes itself when
    // the path changes; a switch comes back to the same path, so close it here.
    setOpenMobile(false);
    const form = new FormData();
    form.set("workspaceId", id);
    // Back to the same page, filters included (L12).
    form.set("next", search ? `${pathname}?${search}` : pathname);
    // The action sets the workspace cookie and redirects back here; runAction
    // lets the redirect through and turns a dropped request into a toast
    // rather than the error page (A1-22).
    start(async () => {
      await runAction(() => switchWorkspace(form));
    });
  }

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            {/* Not disabled while it switches: the menu hands focus back here
                as it closes, and a disabled button can't take it (R-M60). */}
            <SidebarMenuButton
              size="lg"
              aria-disabled={pending}
              className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
            >
              <ProductIcon className="size-8" />
              <div className="grid flex-1 text-left text-sm leading-tight">
                <span className="truncate font-medium" title={current.name}>
                  {current.name}
                </span>
                <span className="truncate text-xs text-muted-foreground">{BRAND.name}</span>
              </div>
              <ChevronsUpDown className="ml-auto" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="min-w-56 rounded-lg"
            align="start"
            side={isMobile ? "bottom" : "right"}
            sideOffset={4}
          >
            <DropdownMenuLabel className="text-xs text-muted-foreground">Companies</DropdownMenuLabel>
            {workspaces.map((w) => (
              <DropdownMenuItem
                key={w.id}
                onSelect={() => switchTo(w.id)}
                className="gap-2"
                aria-current={w.id === current.id ? "true" : undefined}
              >
                <div className="flex size-6 items-center justify-center rounded-md border text-xs font-medium">
                  {/* By code point: an emoji is two UTF-16 units (A1-25). */}
                  {(Array.from(w.name)[0] ?? "").toUpperCase()}
                </div>
                <span className="truncate">{w.name}</span>
                {w.id === current.id && <Check className="ml-auto" aria-hidden />}
                {w.id === current.id && <span className="sr-only">(current)</span>}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild className="gap-2">
              <Link href="/companies/new">
                <div className="flex size-6 items-center justify-center rounded-md border bg-transparent">
                  <Plus className="size-4" />
                </div>
                <span className="text-muted-foreground">New company</span>
              </Link>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
