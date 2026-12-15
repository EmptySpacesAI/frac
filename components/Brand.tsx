import icon from "@/app/icon.svg";
import { Logo as EmptySpacesLogo } from "@/components/EmptySpacesLogo";
import { BRAND } from "@/lib/brand";
import { cn } from "@/lib/utils";

// Frac's logo: the mark — two slanted strokes, a fraction's bar split in two —
// in Flame beside the wordmark "frac". From the founders' logo files of
// 2026-10-12: the mark redrawn as exact arcs and tangents (the files' edges
// were stair-stepped), the wordmark traced. The kit, every colourway as SVG
// and PNG, is public/brand/frac-*; the paths below are frac-logo.svg's. The
// icon is the mark on Empty Spaces' dark tile (app/icon.svg). The Empty Spaces
// lockup appears only in the "by Empty Spaces" credit below the cards.
const MARK = "M9.67 30.22L61.25 2.27A18.76 18.76 0 0 1 70.19 0L86.28 0A16.21 16.21 0 0 1 93.33 30.81L26.51 63.1A18.48 18.48 0 0 1 9.67 30.22ZM93.49 76.07L56.24 96.25A31.02 31.02 0 0 1 41.46 100L24.23 100A13.52 13.52 0 0 1 18.35 74.3L77.86 45.56A17.15 17.15 0 0 1 93.49 76.07Z";
const WORDMARK = "M164.09 0.2C153.59 1.2 144.79 7.7 141.69 16.7C140.59 20 140.39 21.6 140.29 26.8C140.19 30.7 140.19 31.1 139.99 31.2C139.79 31.4 139.49 31.4 135.39 31.5C130.59 31.5 130.59 31.5 129.99 32.2C129.49 32.7 129.49 32.8 129.49 39.1C129.49 45.7 129.49 45.5 130.29 46.1L130.69 46.4L135.29 46.5L139.89 46.5L140.09 46.8C140.29 47 140.29 47.6 140.29 72.6C140.29 100.9 140.19 98.5 140.99 99.2C141.49 99.7 141.59 99.7 148.39 99.7C155.99 99.7 155.69 99.7 156.29 98.4C156.39 98.3 156.39 87.6 156.49 72.6C156.49 48.1 156.49 46.9 156.69 46.7C156.89 46.5 157.49 46.5 167.79 46.5L178.69 46.4L179.09 46.2C179.99 45.6 179.99 45.7 179.99 39C179.99 32.4 180.09 32.6 179.29 32C178.69 31.5 178.69 31.5 167.59 31.5L156.99 31.5L156.69 31.2L156.49 30.9L156.49 28.2C156.49 22 157.49 19.4 160.89 17.2C163.59 15.4 165.09 15.1 171.09 15C176.19 14.9 176.09 14.9 176.69 13.9L176.89 13.5L176.89 7.6C176.89 0.6 176.89 0.7 175.59 0.2C175.09-0.1 166.29-0.1 164.09 0.2ZM344.49 26.8C333.49 27.6 323.29 33.2 316.89 42C315.39 44.2 314.99 44.7 314.29 46C306.29 61.2 309.49 79 322.09 89.9C325.89 93.1 328.79 94.9 333.39 96.7C339.79 99.2 347.19 99.7 354.49 98.2C361.99 96.7 368.49 93.1 374.39 87.2C375.59 85.9 375.89 85.4 375.89 84.5C375.89 83.5 375.69 83.3 373.49 81.4C372.39 80.5 370.59 78.9 369.49 77.9C366.49 75.3 366.29 75.2 365.69 75.1C364.49 74.8 364.09 75.1 362.19 76.9C357.69 81.4 352.79 83.4 346.69 83.4C336.49 83.4 327.59 75.6 326.39 65.6C324.59 51.9 336.99 40.2 350.69 42.7C355.29 43.6 358.79 45.4 362.29 48.7C364.99 51.4 365.19 51.3 370.29 46.6C370.99 46 371.99 45.1 372.59 44.6C375.59 42.1 375.89 41.8 375.89 40.7C375.89 39.7 375.59 39.2 373.99 37.7C366.19 30.1 355.49 26.1 344.49 26.8ZM265.09 27.6C258.79 28.1 254.79 29.1 250.39 31.3C240.29 36.5 233.79 44.7 230.99 55.8C228.99 63.9 230.29 74 234.29 81.2C240.29 92.1 250.99 98.9 263.49 99.9C271.89 100.5 279.09 98.5 285.89 93.7C287.49 92.6 287.49 92.6 287.59 95.2C287.69 96.9 287.69 97.3 288.09 97.7C288.69 98.3 288.49 98.3 295.59 98.3C303.09 98.2 302.89 98.3 303.39 97.4L303.69 97L303.69 63.4L303.69 29.8L303.39 29.3C302.79 28.4 303.09 28.4 295.89 28.4C292.39 28.4 289.29 28.5 289.09 28.5C287.99 28.8 287.69 29.4 287.59 31.7C287.49 33.3 287.39 33.7 287.09 33.7C287.09 33.7 286.39 33.3 285.49 32.8C281.99 30.6 278.29 29.2 274.59 28.5C271.09 27.8 267.19 27.4 265.09 27.6ZM270.69 43.6C280.49 45.3 287.59 53.8 287.69 63.6C287.69 71.4 283.69 78 276.69 81.9C271.09 85 263.59 85.1 257.69 82.2C248.09 77.6 243.69 66.1 247.69 56.3C250.29 50.1 254.89 45.9 261.19 44C262.19 43.8 262.99 43.6 265.09 43.3C265.99 43.2 269.49 43.4 270.69 43.6ZM219.29 29.1C213.49 29.2 210.19 30 204.89 32.7C198.89 35.6 194.49 39.6 190.79 45.6C189.29 48.1 187.59 52.1 186.99 54.9C185.89 59.5 185.89 58.7 185.89 79.4C185.79 98.7 185.79 98.3 186.39 98.9C186.99 99.7 186.69 99.6 193.79 99.6L200.29 99.6L200.89 99.4C201.99 98.8 201.89 100.9 201.89 79.8L201.99 61.4L202.29 60C203.89 52.7 208.59 47.5 215.29 45.2C218.09 44.3 218.39 44.2 223.09 44.1C229.29 44 228.79 44.7 228.79 36.5C228.79 30.3 228.79 30.3 228.19 29.6C227.49 28.9 226.89 28.9 219.29 29.1Z";

/**
 * The lockup, inline so the wordmark takes currentColor (Ink in light, Paper in
 * dark) while the mark stays Flame in both. Size it by height; it is 3.76 times
 * as wide as it is tall.
 */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 375.92 100" role="img" aria-label={BRAND.name} className={cn("w-auto text-foreground", className)}>
      <path className="fill-brand" d={MARK} />
      <path fill="currentColor" d={WORDMARK} />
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
  // A token for the tile's edge, not white: white/10 vanished on Paper and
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
