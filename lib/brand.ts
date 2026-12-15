// What Frac says about itself — in the page titles, the search snippet, the
// social card, the install manifest and on /login — kept in one place so they
// can't drift. Changing the tagline here? Re-render the social card too:
// `pnpm render:og` (scripts/renderOg.tsx).

export const BRAND = {
  name: "Frac",
  /** The product's own name: the install label. The logo sets it lowercase, "frac". */
  shortName: "Frac",
  /** The company that makes it, credited under the sign-in card and on the social card. */
  maker: { name: "Empty Spaces", url: "https://emptyspaces.ai" },
  /** The marketing site (the frac-website repo), with the privacy policy and
   *  terms /login links to. */
  site: { url: "https://usefrac.app", privacy: "https://usefrac.app/privacy", terms: "https://usefrac.app/terms" },
  /** Where "Help & feedback" and the error pages send someone (S89). */
  support: "m@emptyspaces.ai",
  tagline: "AI-ready accounting, free for startups",
  /** The search-result snippet and og:description: under 160 characters. */
  description:
    "Free, AI-ready accounting for startups. Bank feeds categorized automatically, P&L, balance sheet and runway — and books your AI assistant can keep.",
  /** The social card's three lines (scripts/renderOg.tsx): above, the headline, below. */
  cardEyebrow: "Free for startups",
  cardHeadline: "AI-ready accounting.",
  cardBody: "Bank feeds categorized automatically. P&L, balance sheet and runway. Books your own AI assistant can keep, over MCP.",
  /** Search keywords: the positioning above, and every bank Frac has a feed for (R-L86). */
  keywords: [
    "AI-ready accounting",
    "accounting software for startups",
    "free accounting software",
    "startup accounting",
    "accounting MCP server",
    "Delaware C-corp",
    "burn and runway",
    "Brex",
    "Ramp",
    "Mercury",
    "Meow",
    "Wise",
  ],
  // The production origin, for absolute URLs in metadata (og:image, robots.txt,
  // the sitemap). APP_BASE_URL is that origin at runtime, but robots.txt and the
  // sitemap are prerendered at build time, where it is unset: they say this
  // fallback in production. Change it together with production's APP_BASE_URL.
  url: (process.env.APP_BASE_URL || "https://my.usefrac.app").replace(/\/+$/, ""),
  // The Empty Spaces website's tokens: the icon tile is Empty Spaces' own
  // (its public/brand/icon.svg), dark is its dark theme's background, flame the
  // palette's Flame, the logo's mark. flame and tile are also --color-brand
  // and --color-brand-tile in app/globals.css (CSS can't import this) and are
  // written into app/icon.svg and public/brand/frac-*; change them together.
  colors: { tile: "#151515", dark: "#0e0e0d", flame: "#fa520f" },
} as const;

/** A mailto for help, with what a reply needs to start from already in it. */
export function supportMailto(context: { subject?: string; lines?: string[] } = {}): string {
  const subject = context.subject ?? `${BRAND.name} — help`;
  const body = (context.lines ?? []).filter(Boolean).join("\n");
  return `mailto:${BRAND.support}?subject=${encodeURIComponent(subject)}${body ? `&body=${encodeURIComponent(`${body}\n\n`)}` : ""}`;
}
