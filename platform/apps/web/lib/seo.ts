import type { Metadata } from "next";
import { SITE_KEYWORDS, SITE_NAME } from "./site";

/**
 * Metadata for one public page. Next merges metadata SHALLOWLY, so a page that sets only `title` inherits
 * the root layout's whole `openGraph` object — including its url and title — and every page then announces
 * itself to social scrapers as the homepage. Building the full set here gives each page its own canonical,
 * og:url, and social title/description. The og:image comes from the route's `opengraph-image.tsx`.
 *
 * `title` is the page part only; the root layout's template appends " · CAGIS.ai".
 */
export function pageMetadata({
  title, description, path, keywords = [],
}: {
  title: string; description: string; path: string; keywords?: readonly string[];
}): Metadata {
  const socialTitle = `${title} · ${SITE_NAME}`; // mirror the rendered <title>
  return {
    title,
    description,
    keywords: mergeKeywords(keywords, SITE_KEYWORDS),
    alternates: { canonical: path },
    openGraph: { type: "website", siteName: SITE_NAME, locale: "en_US", url: path, title: socialTitle, description },
    twitter: { card: "summary_large_image", title: socialTitle, description },
  };
}

/** Page terms first (most specific), then site-wide ones, de-duplicated case-insensitively. */
function mergeKeywords(...lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of lists.flat()) {
    const key = k.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(k.trim());
  }
  return out;
}

// A search-console verification token is an opaque id (Google: base64url, Bing: hex). It is rendered into
// every page's <head>, so it is bounded and allow-listed rather than trusted.
const VERIFICATION_TOKEN = /^[A-Za-z0-9_=-]{1,128}$/;

/**
 * Optional site-ownership tags for Google Search Console and Bing Webmaster Tools, from build-time env.
 * Returns undefined when nothing valid is configured, so no tag is emitted by default. A value that is set
 * but malformed is dropped with a warning naming the variable (never the value).
 */
export function verificationMeta(
  env: Record<string, string | undefined>,
  warn: (msg: string, fields: Record<string, unknown>) => void = (msg, fields) => console.warn(msg, fields),
): Metadata["verification"] | undefined {
  const pick = (name: string): string | undefined => {
    const value = (env[name] ?? "").trim();
    if (!value) return undefined;
    if (!VERIFICATION_TOKEN.test(value)) {
      warn("seo.verification.invalid_token", { variable: name, hint: "expected the bare token (letters, digits, - _ =; max 128), not the whole <meta> tag" });
      return undefined;
    }
    return value;
  };
  const google = pick("NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION");
  const bing = pick("NEXT_PUBLIC_BING_SITE_VERIFICATION");
  if (!google && !bing) return undefined;
  return { ...(google ? { google } : {}), ...(bing ? { other: { "msvalidate.01": bing } } : {}) };
}
