import type { MetadataRoute } from "next";
import { BRAND } from "@/lib/brand";

// "Add to home screen" / "Install app": the name, the tile and the colours.
// The PNGs are Frac's icon, the mark on the dark tile (public/brand/,
// rendered from frac-icon.svg there).
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: BRAND.name,
    short_name: BRAND.shortName,
    description: BRAND.description,
    start_url: "/",
    display: "standalone",
    background_color: BRAND.colors.tile,
    theme_color: BRAND.colors.tile,
    icons: [
      { src: "/brand/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png" },
      // The same tile: full-bleed, the mark well inside the safe circle, so
      // Android can crop it to its own shape instead of shrinking it onto
      // white (R-L87).
      { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
