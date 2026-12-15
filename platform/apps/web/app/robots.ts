import type { MetadataRoute } from "next";
import { absoluteUrl } from "@/lib/site";

// Crawl the public site; stay out of the API (nothing there is a page). /login and /dashboard are
// intentionally NOT listed: they are excluded from the index by a noindex — the tag in app/login/layout.tsx
// and the X-Robots-Tag header next.config.mjs sets on /dashboard — and a crawler can only obey a noindex if
// it is allowed to fetch the URL. A Disallow here would hide the directive and leave the bare URL indexable
// from the links that point at it.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: ["/api/"] }],
    sitemap: absoluteUrl("/sitemap.xml"),
  };
}
