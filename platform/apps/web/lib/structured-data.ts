import {
  CONTACT_EMAIL, DEMO_VIDEO, LICENSE_SPDX, PRODUCT_NAME, REPO, REPO_URL, SITE_NAME, SITE_URL, TAGLINE, absoluteUrl,
} from "./site";
import { BETA_AGENTS, BETA_MEANING, SUPPORTED_AGENTS, UNTESTED, betaPartsPhrase } from "./supported-agents";

// schema.org structured data (JSON-LD) for the public site. Builders are pure and return plain objects;
// <JsonLd> renders them. Everything here must be TRUE of the product and visible on the page it sits on —
// search engines treat markup that the page doesn't back up as spam. The site-wide graph (on every page)
// counts the beta agents but never names them; only /features, which lists them, names them
// (supportedAgentsLd) — each with its status in the same string (e2e/seo-lib.spec.ts).

// Codex is stable for its CLI (shortName "Codex CLI"); what its adapter adds beyond the shell gate, and its
// other surfaces, are still in beta (lib/supported-agents.ts betaParts).
const CODEX = SUPPORTED_AGENTS.find((a) => a.id === "codex")!;
const CODEX_BETA = betaPartsPhrase(CODEX);

/**
 * Serialize for an inline <script type="application/ld+json">. Inside a script element the HTML parser
 * decodes no entities and ends the element at the first "</script", so the one character that matters is
 * "<": emitting it as the JSON escape \u003c makes it impossible for a string value to close the tag or
 * open a comment, while JSON.parse still decodes it to the original text.
 */
export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

const ORG_ID = `${SITE_URL}/#org`;
const WEBSITE_ID = `${SITE_URL}/#website`;
const SOFTWARE_ID = `${SITE_URL}/#software`;

const SOFTWARE_DESCRIPTION =
  "The open-source control plane for AI coding agents such as Claude Code and Codex, with more agents in beta: on-device behavioral threat detection, PII and secret detection (DLP), native allow / ask / deny approval policy, a tamper-evident audit trail, fleet inventory, and AI cost control. Self-hosted, AGPL-3.0.";

/** Site-wide graph: who publishes the site, the site itself, the software, and where its source lives. */
export function siteGraphLd() {
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": ORG_ID,
        name: SITE_NAME,
        url: SITE_URL,
        logo: absoluteUrl("/icon.svg"),
        slogan: TAGLINE,
        description: "Makers of CAGIS, the open-source security, governance, and cost control plane for AI coding agents.",
        // sameAs identifies the ORGANIZATION (its GitHub profile); the repository is the SoftwareSourceCode node.
        sameAs: [REPO_URL.split("/").slice(0, 4).join("/")],
        contactPoint: { "@type": "ContactPoint", contactType: "technical support", email: CONTACT_EMAIL, url: absoluteUrl("/contact") },
      },
      {
        "@type": "WebSite",
        "@id": WEBSITE_ID,
        url: SITE_URL,
        name: SITE_NAME,
        alternateName: PRODUCT_NAME,
        description: SOFTWARE_DESCRIPTION,
        inLanguage: "en",
        publisher: { "@id": ORG_ID },
      },
      // Entity markup that tells search engines what the software is. It is deliberately NOT a "Software
      // App" rich-result candidate: Google requires an aggregateRating or review for that, and CAGIS has
      // none. If Search Console flags it, do not "fix" it by adding a rating.
      {
        "@type": "SoftwareApplication",
        "@id": SOFTWARE_ID,
        name: PRODUCT_NAME,
        alternateName: SITE_NAME,
        url: SITE_URL,
        applicationCategory: "SecurityApplication",
        applicationSubCategory: "AI agent governance",
        operatingSystem: "macOS, Linux",
        description: SOFTWARE_DESCRIPTION,
        isAccessibleForFree: true,
        license: "https://www.gnu.org/licenses/agpl-3.0.html",
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
        downloadUrl: REPO_URL,
        softwareHelp: { "@type": "CreativeWork", name: "Self-hosting guide", url: REPO.deploy },
        featureList: [
          "On-device behavioral threat detection (60-rule catalog)",
          "Multi-step attack chain detection",
          "Shell-AST de-obfuscation",
          "Prompt-injection and jailbreak detection on prompts and tool output",
          "Secret and PII detection (DLP) for prompts and tool output; secrets in prompts are blocked on Claude Code (prompt DLP differs on the other agents), and secrets in tool output are tokenized for built-in tools on Claude Code 2.1.121 or later and for MCP tools",
          "Native allow / ask / deny approval policy; errors in the gate fail closed",
          "Tamper-evident audit trail",
          "Fleet inventory of AI agents, plugins, and MCP servers",
          "Token usage metering; spend and budgets through the optional LLM gateway",
          "Session-quality scoring and ROI view",
          `Governs Claude Code (allow, ask or deny) and the ${CODEX.shortName} (shell commands, deny-only${CODEX_BETA ? `; in beta, ${UNTESTED}: ${CODEX_BETA}` : ""})`,
          `${BETA_AGENTS.length} more coding agents supported in beta (${BETA_MEANING}); what CAGIS enforces differs by agent: most are deny-only, and some have no prompt or tool-output DLP`,
          "Governs MCP tool calls from hosted surfaces via an optional MCP gateway",
          "Every decision records which coding agent the endpoint reports (self-reported; attribution only)",
        ],
        publisher: { "@id": ORG_ID },
      },
      {
        "@type": "SoftwareSourceCode",
        "@id": `${SITE_URL}/#source`,
        name: `${PRODUCT_NAME} source code`,
        codeRepository: REPO_URL,
        programmingLanguage: ["TypeScript", "JavaScript"],
        license: `https://spdx.org/licenses/${LICENSE_SPDX}.html`,
        targetProduct: { "@id": SOFTWARE_ID },
        publisher: { "@id": ORG_ID },
      },
    ],
  };
}

/** Breadcrumb trail, e.g. Home → Features. Shown by search engines in place of the raw URL. */
export function breadcrumbLd(trail: readonly { name: string; path: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: trail.map((t, i) => ({ "@type": "ListItem", position: i + 1, name: t.name, item: absoluteUrl(t.path) })),
  };
}

/**
 * FAQ markup. The same entries MUST be rendered visibly on the page — pass the array the page maps over. An
 * answer may mark inline code with backticks, which the page renders as <code>: the markup drops them, so its
 * text matches what is on screen.
 */
export function faqLd(faqs: readonly { q: string; a: string }[]) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a.replace(/`/g, "") } })),
  };
}

/**
 * The supported coding agents, for /features — the one page that lists them all (in its table). Each item's
 * name carries its status; a beta agent's description, and a stable agent's beta parts, say they are not yet
 * tested against the live agent.
 */
export function supportedAgentsLd() {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "Coding agents CAGIS supports",
    numberOfItems: SUPPORTED_AGENTS.length,
    itemListElement: SUPPORTED_AGENTS.map((a, i) => {
      const approval = a.ask ? "allow, ask or deny" : "deny-only";
      const parts = betaPartsPhrase(a);
      const status = a.status === "beta" ? `beta, ${BETA_MEANING}` : `stable${parts ? `; in beta, ${UNTESTED}: ${parts}` : ""}`;
      return { "@type": "ListItem", position: i + 1, name: `${a.name} (${a.status})`, description: `${a.surface}; ${approval}; ${status}.` };
    }),
  };
}

/** The explainer video, embedded on the home and how-it-works pages. */
export function demoVideoLd() {
  return {
    "@context": "https://schema.org",
    "@type": "VideoObject",
    name: DEMO_VIDEO.name,
    description: DEMO_VIDEO.description,
    contentUrl: absoluteUrl(DEMO_VIDEO.file),
    thumbnailUrl: absoluteUrl(DEMO_VIDEO.poster),
    uploadDate: DEMO_VIDEO.uploadDate,
    duration: DEMO_VIDEO.duration,
    publisher: { "@id": ORG_ID },
  };
}
