import type { MetadataRoute } from "next";
import { MARKETING_ROUTES, absoluteUrl } from "@/lib/site";

// The public, indexable pages. lastModified is each route's content date from lib/site — never "now",
// which would tell crawlers every page changed on every fetch.
export default function sitemap(): MetadataRoute.Sitemap {
  return MARKETING_ROUTES.map((r) => ({
    url: absoluteUrl(r.path),
    lastModified: r.lastModified,
    changeFrequency: r.changeFrequency,
    priority: r.priority,
  }));
}
