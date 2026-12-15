"use client";

import "./globals.css";
import { BRAND, supportMailto } from "@/lib/brand";

// When the root layout itself throws, Next renders this instead of the whole
// document — its own <html> and <body>, none of the app shell — or, without
// it, its own unstyled page with no way out (A1-27).
export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  return (
    <html lang="en">
      {/* No metadata reaches this page; the tab said nothing but the URL (R-L80). */}
      <head>
        <title>{`${BRAND.name} couldn’t load`}</title>
      </head>
      <body className="flex min-h-screen items-center justify-center bg-background p-4 font-sans text-foreground antialiased">
        <main className="w-full max-w-sm space-y-3 border bg-card p-6 text-sm">
          <h1 className="text-lg font-medium">{BRAND.name} couldn&rsquo;t load</h1>
          <p className="text-muted-foreground">
            Something failed before the page could be drawn{error.digest ? ` (ref ${error.digest})` : ""}. Try
            again in a moment — if it keeps happening, email us and include the reference.
          </p>
          <div className="flex gap-2 pt-1">
            {/* A reload, not reset(): reset re-renders the root layout's payload
                that already failed, so "Try again" never did (R-L80). */}
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="h-8 border bg-primary px-3 text-primary-foreground hover:bg-primary/90"
            >
              Try again
            </button>
            <a
              href={supportMailto({ subject: `${BRAND.name} — couldn't load`, lines: error.digest ? [`Reference: ${error.digest}`] : [] })}
              className="inline-flex h-8 items-center border px-3 hover:bg-muted"
            >
              Email us
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
