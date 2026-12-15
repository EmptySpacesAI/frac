import { Logo } from "@/components/Brand";

// What a full page load shows while the app's shell waits on the database.
// Production's Aurora cluster pauses after five quiet minutes and takes ~15 s
// to resume (30 s+ after a night), so the first open of a working session
// waited on a blank tab (sweep S17). This streams at once; after a few
// seconds it reassures that it's still coming. The copy deliberately doesn't
// mention the pause. Plain CSS, so it works before any script.
// No aria-busy on <main>: a screen reader may hold back a busy region's
// content, the status inside included. The status has its words from the
// start, not filled in later as loading.tsx's is: this is a full page load,
// before any script, and its text is read with the page.
export default function OpeningBooks() {
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-6 bg-background px-6 text-center">
      <Logo className="h-8" />
      <div role="status" className="space-y-2">
        <p className="text-sm">Opening your books…</p>
        <p className="reveal-later max-w-sm text-xs text-muted-foreground">
          Getting everything ready. This can take a few more seconds.
        </p>
      </div>
    </main>
  );
}
