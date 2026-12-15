"use client";

import { usePathname } from "next/navigation";
import { Separator } from "@/components/ui/separator";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { SearchButton } from "./CommandPalette";
import { currentNavItem } from "./nav";

export default function AppHeader() {
  const item = currentNavItem(usePathname());
  return (
    // Three columns, the outer two equal, so the search sits in the middle of
    // the bar whatever the page label's length. On a phone, the trigger and
    // the search take the bar between them.
    <header className="sticky top-0 z-10 grid h-12 shrink-0 grid-cols-[auto_1fr] items-center gap-2 border-b bg-background/80 px-4 backdrop-blur supports-[backdrop-filter]:bg-background/60 sm:grid-cols-[1fr_minmax(0,28rem)_1fr]">
      <div className="flex min-w-0 items-center gap-2">
        <SidebarTrigger className="-ml-1" />
        {item && (
          // On a phone the page's own heading says it, and the search needs the room.
          <div className="hidden min-w-0 items-center gap-2 sm:flex">
            <Separator orientation="vertical" className="mr-1 data-[orientation=vertical]:h-4 data-[orientation=vertical]:self-center" />
            <span className="truncate text-sm text-muted-foreground">{item.label}</span>
          </div>
        )}
      </div>
      {/* The header sits inside the shell's <main>, so it isn't a banner: the
          search gets its own landmark (D2-21). */}
      <div role="search" className="min-w-0">
        <SearchButton />
      </div>
    </header>
  );
}
