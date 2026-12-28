import icon from "@/app/icon.svg";
import { Logo as EmptySpacesLogo } from "@/components/EmptySpacesLogo";
import { BRAND } from "@/lib/brand";
import { cn } from "@/lib/utils";

// Frac's logo: the lowercase wordmark "frac", the Frac website's
// (rebase-website src/frac/shell.html, the header's .fracType), in
// currentColor — Ink in light, white in dark. It replaced the 2026-10-12
// lockup of a Flame mark beside a rounder "frac"; that mark still draws the
// icon (app/icon.svg) and the logo kit in public/brand/frac-*. The Empty
// Spaces lockup appears only in the "by Empty Spaces" credit below the cards.

/** The wordmark. Size it by height; it is 3.15 times as wide as it is tall. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 85 27" role="img" aria-label={BRAND.name} fill="currentColor" className={cn("w-auto text-foreground", className)}>
      <path d="M1 8h5C6 2 9 0 15 0h5v3.3h-5c-3.8 0-5.1 1.6-5.1 4.7h9v3.4h-9v11.7h6.2v3.4H1v-3.4h5V11.4H1Z" />
      <path d="M21 8h8v4c1.6-3 4.2-4.2 8.1-4.2h2.7v3.9h-3c-4.9 0-7.5 2.2-7.5 7.1v4.3h6.1v3.4H21v-3.4h4.5V11.4H21Z" />
      <path
        fillRule="evenodd"
        d="M49.4 7.5c3.1 0 5.1 1.2 6.6 3.3V8h6.2v3.4h-2.6v11.7h2.8v3.4H56v-2.9c-1.4 2.1-3.7 3.4-6.6 3.4-5.1 0-8.9-4-8.9-9.7s3.8-9.8 8.9-9.8Zm.8 3.4c-3.5 0-5.8 2.7-5.8 6.4s2.3 6.2 5.8 6.2 5.8-2.6 5.8-6.2-2.3-6.4-5.8-6.4Z"
      />
      <path d="M83.2 8v7.2h-3.4c-.9-2.7-2.8-4.3-5.6-4.3-3.6 0-5.8 2.7-5.8 6.3s2.2 6.3 5.8 6.3c2.9 0 4.8-1.5 5.6-4.1h3.9c-.9 4.7-4.8 7.6-9.6 7.6-5.6 0-9.7-4.1-9.7-9.8s4.1-9.7 9.6-9.7c2.6 0 4.5.9 6 2.7V8Z" />
    </svg>
  );
}

/**
 * The product's icon: app/icon.svg itself, the favicon, so the sidebar and the
 * browser tab show one drawing. Imported, not linked as /icon.svg: the
 * import's URL is content-hashed, and Next serves the plain /icon.svg as
 * immutable for a year, so a changed icon would go stale.
 */
export function ProductIcon({ className }: { className?: string }) {
  // A token for the tile's edge, not white: white/10 vanished on a light page and
  // wasn't the theme's to change (R-L87).
  return <img src={icon.src} alt="" className={cn("shrink-0 rounded-[22%] outline outline-foreground/10 -outline-offset-1", className)} />;
}

// The logo on /login, /welcome and the OAuth consent page.
export default function Brand() {
  return <Logo className="h-8" />;
}

// "by Empty Spaces" under the sign-in and welcome cards, linking to the
// company's site. The lockup carries the accessible name, so a screen reader
// hears "by Empty Spaces". Set larger than the word beside it, so it reads as
// the company's mark rather than a footnote: its capitals are about two-thirds
// of its height, about 13px at h-5.
export function ByEmptySpaces() {
  return (
    <a
      href={BRAND.maker.url}
      target="_blank"
      rel="noopener noreferrer"
      className="flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
    >
      by
      <EmptySpacesLogo label={BRAND.maker.name} className="h-5 w-auto" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}
