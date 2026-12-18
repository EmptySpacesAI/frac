import type { MetadataRoute } from "next";

// Allow crawlers to see noindex on login and other public app routes.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/", disallow: "/api/" },
  };
}
