// Renders the social card — the image Slack, LinkedIn, X and iMessage show
// when someone shares a link to Frac — into app/ as static files:
//
//   app/opengraph-image.png (+ .alt.txt)   og:image
//   app/twitter-image.png   (+ .alt.txt)   twitter:image
//
//   pnpm render:og
//
// Run it after changing the copy in lib/brand.ts and commit the output. It is
// rendered once here, not per request, so the server needs no font at runtime
// (the standalone build only ships files the code visibly imports) and a
// crawler fetches a plain file that middleware never stands in front of.
//
// The look is the Empty Spaces website's social card: the dark
// theme's background with a halo in the mark's Flame, the logo for dark
// backgrounds (public/brand/frac-logo-on-dark.svg) and the headline in ALT
// Mistral, the website's display face. That font is third-party and not ours
// to redistribute, so it is gitignored: put alt-mistral-regular.otf in
// scripts/assets/ to render. The PNGs are committed, so nobody else needs it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createElement as h } from "react";
import { ImageResponse } from "next/og";
import { BRAND } from "../lib/brand";

const assets = join(process.cwd(), "scripts/assets");
const fontFile = join(assets, "alt-mistral-regular.otf");
if (!existsSync(fontFile)) {
  console.error(`render:og needs the ALT Mistral font at ${fontFile} (not in the repo: it isn't redistributable).`);
  process.exit(1);
}
const display = readFileSync(fontFile);

// The logo as an image: Satori draws an SVG <img> through resvg, paths and all.
const logoSvg = readFileSync(join(process.cwd(), "public/brand/frac-logo-on-dark.svg"));
const logo = `data:image/svg+xml;base64,${logoSvg.toString("base64")}`;
// The logo's height on the card (the f's top to the baseline), its aspect from
// the file's own viewBox, and the credit's size beside it.
const LOGO = 56;
const [, , vbW, vbH] = /viewBox="([^"]+)"/.exec(logoSvg.toString())![1].split(" ").map(Number);
const CREDIT = 24;

// The halo is the mark's Flame, from BRAND.colors.
const flame = (alpha: number) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(BRAND.colors.flame.slice(i, i + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
};

const colors = { background: BRAND.colors.dark, foreground: "#eef1f2", muted: "#9aa5ae" };

const card = h(
  "div",
  {
    style: {
      width: "100%",
      height: "100%",
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
      padding: 80,
      color: colors.foreground,
      backgroundColor: colors.background,
      backgroundImage:
        `radial-gradient(ellipse 720px 560px at 92% 0%, ${flame(0.26)}, ${flame(0.05)} 55%, rgba(14, 14, 13, 0) 78%)`,
    },
  },
  h(
    "div",
    { style: { display: "flex", alignItems: "flex-end", gap: 22 } },
    h("img", { src: logo, width: (LOGO * vbW) / vbH, height: LOGO, alt: "" }),
    // Sat on the logo's baseline: a 1em line box puts the text's baseline
    // about 0.15em above its bottom.
    h("div", { style: { fontSize: CREDIT, lineHeight: 1, marginBottom: -0.15 * CREDIT, color: colors.muted } }, `by ${BRAND.maker.name}`)
  ),
  h(
    "div",
    { style: { display: "flex", flexDirection: "column", gap: 24 } },
    h(
      "div",
      { style: { display: "flex", fontSize: 26, color: colors.muted, letterSpacing: 4 } },
      // From BRAND, like the body line, so the card can't drift from the site (R-L86).
      BRAND.cardEyebrow.toUpperCase()
    ),
    h(
      "div",
      { style: { display: "flex", fontFamily: "ALT Mistral", fontSize: 84, lineHeight: 1.04, letterSpacing: -1, maxWidth: 1000 } },
      BRAND.cardHeadline
    ),
    h("div", { style: { fontSize: 30, lineHeight: 1.4, color: colors.muted, maxWidth: 940 } }, BRAND.cardBody)
  )
);

async function main() {
  const res = new ImageResponse(card, {
    width: 1200,
    height: 630,
    fonts: [{ name: "ALT Mistral", data: display, weight: 400 }],
  });
  const png = Buffer.from(await res.arrayBuffer());
  const alt = `${BRAND.name} — ${BRAND.tagline}`;
  for (const name of ["opengraph-image", "twitter-image"]) {
    writeFileSync(join(process.cwd(), "app", `${name}.png`), png);
    writeFileSync(join(process.cwd(), "app", `${name}.alt.txt`), alt);
  }
  console.log(`rendered app/opengraph-image.png and app/twitter-image.png (${png.length} bytes)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
