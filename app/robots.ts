import type { MetadataRoute } from "next";
import { BRAND } from "@/lib/brand";

// Crawlers may read the public face — /login, where every other page
// redirects a visitor without a session — and nothing under /api. The app
// itself is behind sign-in either way; this just keeps crawlers off endpoints.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/", disallow: "/api/" },
    sitemap: `${BRAND.url}/sitemap.xml`,
  };
}
