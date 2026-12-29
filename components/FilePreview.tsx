"use client";

import { useSyncExternalStore } from "react";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const never = () => () => {};

/** Whether this browser shows a whole PDF in a frame. */
function framesPdf() {
  // An iPhone or iPad (which calls itself a Mac) draws a framed PDF's first
  // page and can't scroll to the rest, whatever pdfViewerEnabled says.
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  // Older browsers don't say; only a plain no counts.
  return !ios && navigator.pdfViewerEnabled !== false;
}

/**
 * A stored PDF or image, shown where it is asked for. `src` is one of the
 * routes next.config.ts lets this origin frame. A browser with no PDF viewer
 * of its own (Chrome on Android, or one set to download PDFs) would save the
 * file or show an empty frame, and an iPhone only its first page, so there it
 * is a link: an iPhone reads the whole of it in a tab, the others save it.
 */
export default function FilePreview({ src, filename, contentType, className }: { src: string; filename: string; contentType: string; className?: string }) {
  // Null until the browser can be asked: a frame in the server's HTML would
  // load, and save the file, before this could take it away.
  const showsPdf = useSyncExternalStore<boolean | null>(never, framesPdf, () => null);

  if (contentType !== "application/pdf") {
    return (
      <div className={cn("flex items-center justify-center overflow-auto bg-muted/40", className)}>
        {/* Its own bytes behind a session: nothing for Next's image optimizer. */}
        <img src={src} alt={filename} className="max-h-full max-w-full object-contain" />
      </div>
    );
  }
  if (showsPdf === null) return <div className={cn("bg-muted/40", className)} />;
  if (!showsPdf) {
    return (
      <div className="flex flex-col items-center gap-3 bg-muted/40 px-4 py-10 text-center text-sm text-muted-foreground">
        This browser can&rsquo;t show a PDF here.
        <Button variant="outline" asChild>
          <a href={src} target="_blank" rel="noopener noreferrer">
            <ExternalLink />
            Open it
            <span className="sr-only">(opens in a new tab)</span>
          </a>
        </Button>
      </div>
    );
  }
  return <iframe src={`${src}#view=FitH`} title={filename} className={cn("block w-full border-0 bg-muted/40", className)} />;
}
