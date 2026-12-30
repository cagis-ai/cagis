// Single source of truth for the public site's identity. Every GENERATED search-engine surface — <head>
// metadata, sitemap.xml, robots.txt, JSON-LD — reads from here, so a renamed route or repo is changed in
// one place and can't drift between them. Plain data only (no imports), so tests can load it directly.
// The one exception is public/llms.txt: it is a static file, so edit it by hand when a route, the repo URL
// or the contact address changes (e2e/seo.spec.ts checks it still lists every public page and the repo).

export const SITE_URL = "https://cagis.ai";
export const SITE_NAME = "CAGIS.ai";
export const PRODUCT_NAME = "CAGIS";
export const TAGLINE = "Guardrails for AI agents.";
// The one-sentence answer to "what is this?" — the default meta description and the home page's.
// Keep it within 160 characters so search results show it whole, and lead with the brand. It names the
// stable agents, and any beta agent it names carries "in beta" in the same breath, by the surface CAGIS
// governs (its shortName in lib/supported-agents.ts; e2e/seo-lib.spec.ts).
export const SITE_DESCRIPTION =
  "CAGIS: open-source control plane for AI coding agents (Claude Code, Codex; Cursor and more in beta). On-device threat detection, secret DLP. Free to self-host.";
export const CONTACT_EMAIL = "admin@cagis.ai";

export const REPO_URL = "https://github.com/cagis-ai/cagis";
export const REPO = {
  issues: `${REPO_URL}/issues`,
  discussions: `${REPO_URL}/discussions`,
  license: `${REPO_URL}/blob/main/LICENSE`,
  deploy: `${REPO_URL}/blob/main/platform/DEPLOY.md`,
  k8s: `${REPO_URL}/blob/main/platform/deploy/k8s/README.md`,
  contributing: `${REPO_URL}/blob/main/CONTRIBUTING.md`,
  security: `${REPO_URL}/blob/main/SECURITY.md`,
  conduct: `${REPO_URL}/blob/main/CODE_OF_CONDUCT.md`,
} as const;

export const LICENSE_SPDX = "AGPL-3.0-only";
export const LICENSE_NAME = "AGPL-3.0";

/** Absolute URL for a site path. The root has no trailing slash, matching the canonical tag Next emits. */
export function absoluteUrl(path: string): string {
  return path === "/" ? SITE_URL : `${SITE_URL}${path}`;
}

// When the public pages' CONTENT last changed (not when the server last answered). Bump the date on a
// route when its copy changes — crawlers use <lastmod> to decide what to re-fetch, and learn to ignore a
// site whose every page claims to have changed "just now".
const CONTENT_UPDATED = "2026-12-15";
// The supported-agents copy (stable + beta agents) changed these routes.
const AGENTS_UPDATED = "2026-12-29";

type ChangeFrequency = "weekly" | "monthly";
export const MARKETING_ROUTES: readonly { path: string; label: string; priority: number; changeFrequency: ChangeFrequency; lastModified: string }[] = [
  { path: "/", label: "Home", priority: 1.0, changeFrequency: "weekly", lastModified: AGENTS_UPDATED },
  { path: "/features", label: "Features", priority: 0.9, changeFrequency: "monthly", lastModified: AGENTS_UPDATED },
  { path: "/how-it-works", label: "How it works", priority: 0.9, changeFrequency: "monthly", lastModified: AGENTS_UPDATED },
  { path: "/open-source", label: "Open source", priority: 0.9, changeFrequency: "monthly", lastModified: AGENTS_UPDATED },
  { path: "/about", label: "About", priority: 0.7, changeFrequency: "monthly", lastModified: AGENTS_UPDATED },
  { path: "/contact", label: "Contact", priority: 0.6, changeFrequency: "monthly", lastModified: CONTENT_UPDATED },
];

// Site-wide search terms, appended to each page's own. The phrases people actually type when they are
// looking for this: the category ("AI agent governance"), the agents by name, and the open-source angle.
export const SITE_KEYWORDS: readonly string[] = [
  "open source AI governance", "open source AI agent security", "self-hosted AI governance",
  "AI agent governance", "AI coding agent security", "AI guardrails",
  "Claude Code security", "Claude Code governance", "Codex security",
  "DLP for AI", "secret detection for AI agents", "prompt injection protection",
  "AI agent audit trail", "AI cost control", "shadow AI", "MCP gateway", "AGPL", "CAGIS",
];

// The explainer video in /public — facts for its VideoObject markup. uploadDate is the time the file was
// first published to the repository (with its UTC offset — a bare date is read as midnight UTC);
// duration is the file's real length (57.85s).
export const DEMO_VIDEO = {
  name: "How CAGIS.ai works",
  description:
    "A one-minute walkthrough of the CAGIS gate on Claude Code: an AI agent action is intercepted, evaluated on-device, routed to a human for approval, and audited across the fleet — with secrets tokenized before they leak.",
  file: "/cagis-how-it-works.mp4",
  poster: "/cagis-how-it-works-poster.jpg",
  uploadDate: "2026-08-18T14:06:27+05:30",
  duration: "PT58S",
} as const;
