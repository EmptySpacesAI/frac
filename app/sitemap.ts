import type { MetadataRoute } from "next";
import { BRAND } from "@/lib/brand";

// One public page: everything else needs a session.
export default function sitemap(): MetadataRoute.Sitemap {
  return [{ url: `${BRAND.url}/login`, changeFrequency: "monthly", priority: 1 }];
}
