import Link from "next/link";
import { Button } from "@/components/ui/button";

/**
 * Newer / Older links under a paged list; renders nothing on a single page.
 * At either end the link that leads nowhere stays, dimmed and aria-disabled:
 * following Older onto the last page used to remove the very link in focus,
 * dropping focus to the top of the page. It stays a Link to this page, the
 * same element as before, so React keeps the node and focus stays on it.
 */
export default function Pager({ page, hasMore, href }: { page: number; hasMore: boolean; href: (p: number) => string }) {
  if (page === 1 && !hasMore) return null;
  return (
    <nav aria-label="Pages" className="mt-4 flex items-center justify-between text-sm text-muted-foreground">
      <span>Page {page}</span>
      <div className="flex gap-2">
        <PageLink href={href(page > 1 ? page - 1 : page)} off={page === 1}>
          Newer
        </PageLink>
        <PageLink href={href(hasMore ? page + 1 : page)} off={!hasMore}>
          Older
        </PageLink>
      </div>
    </nav>
  );
}

function PageLink({ href, off, children }: { href: string; off: boolean; children: React.ReactNode }) {
  return (
    <Button variant="outline" size="sm" asChild>
      {/* Off: out of the tab order and unclickable (the button's aria-disabled
          styles), but it keeps focus it already has; Enter there reloads this
          page where it is. */}
      <Link
        href={href}
        aria-disabled={off || undefined}
        tabIndex={off ? -1 : undefined}
        prefetch={off ? false : undefined}
        scroll={off ? false : undefined}
      >
        {children}
      </Link>
    </Button>
  );
}
