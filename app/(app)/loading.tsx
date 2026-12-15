import { Skeleton } from "@/components/ui/skeleton";
import { LiveStatus } from "@/components/Announcer";

// Shown inside the shell while a page's data loads — the shell stays put, the
// content area shows the shape of a page (M3). A status, not aria-busy: a
// busy region's changes are held back until it isn't, so "Loading…" was
// never said (R-L82). And one that's filled after it mounts, not with the
// words already in, which is often not read either (R-M61).
export default function AppLoading() {
  return (
    <div>
      <div className="mb-6 flex items-start justify-between gap-4">
        <div className="space-y-2">
          <Skeleton className="h-7 w-48" />
          <Skeleton className="h-4 w-72" />
        </div>
        <Skeleton className="h-8 w-40" />
      </div>
      <div className="mb-6 grid gap-4 sm:grid-cols-3">
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
      </div>
      <Skeleton className="h-80" />
      <LiveStatus text="Loading…" className="sr-only" />
    </div>
  );
}
