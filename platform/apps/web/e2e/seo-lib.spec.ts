import { test, expect } from "@playwright/test";
import { MARKETING_ROUTES, SITE_DESCRIPTION, SITE_URL, absoluteUrl } from "../lib/site";
import { pageMetadata, verificationMeta } from "../lib/seo";
import { serializeJsonLd, breadcrumbLd, faqLd, siteGraphLd, demoVideoLd, supportedAgentsLd } from "../lib/structured-data";
import { BETA_AGENTS, SUPPORTED_AGENTS } from "../lib/supported-agents";
import { mentionsRe } from "./beta-mentions";

// The words pages use for the beta agents, one per agent in BETA_AGENTS (e2e/beta-mentions.ts; a beta agent
// with no word there fails here and in e2e/supported-agents.spec.ts).
const BETA_WORDS = mentionsRe(BETA_AGENTS);

// Pure-function specs for the SEO helpers (no browser, no server). They run in the Playwright suite
// because that is the web app's only test runner; nothing here touches a page.

// Claims that hold on Claude Code but not on every agent (Auggie has no prompt DLP, the Cline CLI only reports,
// some Kiro versions only warn; on most agents an ask becomes a deny, so no human approves anything). The pages
// are checked for them in e2e/supported-agents.spec.ts (CLAUDE_CODE_ONLY), which reads only <main>; JSON-LD is
// read by crawlers and assistants on its own, so it is checked here.
const CLAUDE_CODE_ONLY = [
  /\bprompts? (?:are|is) blocked/i,
  /secrets? typed into (?:a )?prompts? (?:is|are) blocked/i,
  /\bblock(?:s|ing) secrets/i,
  /every risky action/i,
  /tokeni[sz]\w* secrets? before/i,
  /secrets? (?:are )?tokeni[sz]ed before/i,
  /\b(?:approved by|routed to|routes [^,.;]* to) a human\b/i,
];
/**
 * The Claude-Code-only claims in `text` that are not scoped to it. A scope covers a claim when "Claude Code"
 * comes before it in its sentence ("… on Claude Code: an action is …, routed to a human …") or in the claim's
 * own clause ("secrets in prompts are blocked on Claude Code (…), and …"), not when it only qualifies a later
 * clause ("secrets in prompts are blocked, and secrets in tool output are tokenized … on Claude Code 2.1.121").
 */
function unscopedClaims(text: string): string[] {
  const out: string[] = [];
  for (const sentence of text.split(/(?<=[.!?])\s+(?=[A-Z])/)) {
    for (const re of CLAUDE_CODE_ONLY) {
      const m = sentence.match(re);
      if (!m || m.index === undefined) continue;
      const after = m.index + m[0].length;
      const rest = sentence.slice(after).search(/[,;]/);
      if (!/Claude Code/.test(sentence.slice(0, rest < 0 ? undefined : after + rest))) out.push(sentence);
    }
  }
  return out;
}
/** Every string in a JSON-LD object. */
const stringsOf = (v: unknown): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(stringsOf) : v && typeof v === "object" ? Object.values(v).flatMap(stringsOf) : [];

test.describe("serializeJsonLd", () => {
  test("round-trips data unchanged", () => {
    const data = { "@type": "Thing", name: 'A "quoted" name & more', n: 1, nested: { ok: true, list: [1, "two"] } };
    expect(JSON.parse(serializeJsonLd(data))).toEqual(data);
  });

  test("cannot be broken out of: a closing script tag in the data never appears literally", () => {
    const hostile = { name: '</script><script>alert(1)</script>', note: "<!-- <script" };
    const out = serializeJsonLd(hostile);
    expect(out).not.toContain("<"); // every '<' is emitted as the JSON escape \u003c
    expect(out).not.toMatch(/<\/script/i);
    expect(JSON.parse(out)).toEqual(hostile); // …and it still decodes to the original value
  });

  test("handles empty and unicode input", () => {
    expect(serializeJsonLd({})).toBe("{}");
    expect(JSON.parse(serializeJsonLd({ name: "Sécurité — 安全 🛡️" }))).toEqual({ name: "Sécurité — 安全 🛡️" });
  });
});

test.describe("structured-data builders", () => {
  test("breadcrumbLd numbers the trail from 1 and resolves absolute URLs", () => {
    const ld = breadcrumbLd([{ name: "Home", path: "/" }, { name: "Features", path: "/features" }]);
    expect(ld["@type"]).toBe("BreadcrumbList");
    expect(ld.itemListElement).toEqual([
      { "@type": "ListItem", position: 1, name: "Home", item: SITE_URL },
      { "@type": "ListItem", position: 2, name: "Features", item: `${SITE_URL}/features` },
    ]);
  });

  test("faqLd maps each entry to a Question with an accepted Answer", () => {
    const ld = faqLd([{ q: "Is it free?", a: "Yes." }]);
    expect(ld).toEqual({
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: [{ "@type": "Question", name: "Is it free?", acceptedAnswer: { "@type": "Answer", text: "Yes." } }],
    });
    expect(faqLd([]).mainEntity).toEqual([]);
  });

  test("siteGraphLd describes a community project, not a vendor with customers", () => {
    const graph = siteGraphLd()["@graph"] as any[];
    const org = graph.find((n) => n["@type"] === "Organization");
    expect(org.contactPoint.contactType).toBe("technical support");
    const app = graph.find((n) => n["@type"] === "SoftwareApplication");
    // Features people search for by name must be listed — and only the ones the product ships.
    expect(app.featureList.some((f: string) => /prompt-injection/i.test(f))).toBe(true);
    // Markup must not claim more than the page: spend needs the gateway. Tool output tokenization shipped in
    // the signed 2.1.5 release, so "reversible tokenization" is no longer banned — but an entry that says
    // tool-output secrets are tokenized must carry the same client limit the pages state.
    const claims = [app.description, ...app.featureList].join(" | ");
    expect(claims).not.toMatch(/per-agent/i);
    const outputDlp = app.featureList.filter((f: string) => /tool output[^|]*tokeniz/i.test(f));
    expect(outputDlp.length).toBe(1);
    expect(outputDlp[0]).toMatch(/Claude Code 2\.1\.121 or later[^|]*MCP tools/);
    // The markup must not imply parity between agents: Codex is deny-only (agent-codex.mjs caps.approval.ask
    // false), and what its adapter adds beyond the shell gate — apply_patch and MCP gating, prompt and
    // tool-output DLP — is beta: its hook payloads are synthetic, never captured from a live Codex
    // (plugin/hooks/fixtures/agents/codex/README.md).
    const codex = app.featureList.filter((f: string) => /\bCodex\b/.test(f));
    expect(codex.length).toBe(1);
    // …and the stable claim covers the Codex CLI only: the IDE extension and desktop app are beta parts too
    // (only the CLI's payloads were checked, plugin/adapters/codex/README.md).
    expect(codex[0]).toMatch(/the Codex CLI \(shell commands, deny-only; in beta, not yet tested against the live agent: apply_patch[^|]*, and the Codex IDE extension and desktop app\)/);
    // The graph is on EVERY page, and only /features lists the beta agents: here they are counted, never named.
    const json = JSON.stringify(siteGraphLd());
    expect(json).not.toMatch(BETA_WORDS);
    const betaEntry = app.featureList.filter((f: string) => /more coding agents[^|]*\bbeta\b/i.test(f));
    expect(betaEntry.length).toBe(1);
    expect(betaEntry[0]).toContain(`${BETA_AGENTS.length} more coding agents`);
    expect(betaEntry[0]).toMatch(/not yet tested against the live agent/i);
    expect(betaEntry[0]).toMatch(/differs by agent/i);
    // Every decision records the agent the endpoint reports (approvals.service.ts logAuto → normalizeAgent) —
    // self-asserted by the client, so it is attribution, never evidence of which agent ran (agent-source.ts).
    expect(app.featureList.some((f: string) => /records which coding agent the endpoint reports[^|]*self-reported[^|]*attribution only/i.test(f))).toBe(true);
    expect(app.featureList.some((f: string) => /coding agent (that )?made the call/i.test(f))).toBe(false);
  });

  test("supportedAgentsLd (the /features markup) lists every supported agent with its status", () => {
    const ld = supportedAgentsLd();
    expect(ld["@context"]).toBe("https://schema.org");
    expect(ld["@type"]).toBe("ItemList");
    expect(ld.numberOfItems).toBe(SUPPORTED_AGENTS.length);
    expect(ld.itemListElement).toHaveLength(SUPPORTED_AGENTS.length);
    for (const [i, a] of SUPPORTED_AGENTS.entries()) {
      const item = ld.itemListElement[i];
      expect(item).toMatchObject({ "@type": "ListItem", position: i + 1, name: `${a.name} (${a.status})` });
      expect(item.description).toContain(a.surface);
      expect(item.description).toMatch(a.ask ? /allow, ask or deny/ : /deny-only/);
      if (a.status === "beta" || a.betaParts) expect(item.description).toMatch(/not yet tested against the live agent/);
      else expect(item.description).not.toMatch(/\bbeta\b/i);
    }
    // Codex: stable for its CLI; what it adds beyond the shell gate, and its other surfaces, are beta.
    expect(ld.itemListElement[1].description).toMatch(/^Codex CLI\b/);
    expect(ld.itemListElement[1].description).toMatch(/in beta, not yet tested against the live agent: apply_patch[^.]*, and the Codex IDE extension and desktop app\.$/);
  });

  test("faqLd drops the backticks a page renders as <code>, so the markup matches the visible text", () => {
    const ld = faqLd([{ q: "How?", a: "Run `cagis install --agent <id>`, or `cagis install --all-agents`." }]);
    expect(ld.mainEntity[0].acceptedAnswer.text).toBe("Run cagis install --agent <id>, or cagis install --all-agents.");
    expect(faqLd([{ q: "Plain?", a: "No code here." }]).mainEntity[0].acceptedAnswer.text).toBe("No code here.");
  });

  test("the site description leads with the brand, names the stable agents, stays short, and marks any beta agent it names", () => {
    expect(SITE_DESCRIPTION.length).toBeLessThanOrEqual(160);
    expect(SITE_DESCRIPTION.length).toBeGreaterThanOrEqual(110);
    expect(SITE_DESCRIPTION).toMatch(/^CAGIS\b/);
    expect(SITE_DESCRIPTION).toMatch(/on-device/i);
    expect(SITE_DESCRIPTION).toMatch(/secret/i);
    expect(SITE_DESCRIPTION).toContain("Claude Code");
    expect(SITE_DESCRIPTION).toContain("Codex");
    expect(SITE_DESCRIPTION).toMatch(/\bCursor\b/); // the beta agents are part of the pitch now…
    expect(SITE_DESCRIPTION).toMatch(/\bbeta\b/i);  // …and never without their status
    // …and named by the surface CAGIS governs: "Copilot CLI", never a bare "Copilot" (the IDE agent is not governed).
    for (const a of BETA_AGENTS) {
      const word = a.shortName.split(" ")[0];
      if (new RegExp(`\\b${word}\\b`).test(SITE_DESCRIPTION)) expect(SITE_DESCRIPTION, a.id).toContain(a.shortName);
    }
  });

  test("unscopedClaims finds a Claude-Code-only claim whose scope qualifies only a later clause", () => {
    expect(unscopedClaims("Secrets in prompts are blocked, and secrets in tool output are tokenized on Claude Code 2.1.121 or later.")).toHaveLength(1);
    expect(unscopedClaims("Secrets in prompts are blocked on Claude Code (it differs elsewhere), and output is tokenized.")).toEqual([]);
    expect(unscopedClaims("A walkthrough on Claude Code: an action is intercepted, routed to a human, and audited.")).toEqual([]);
    expect(unscopedClaims("A walkthrough: an action is intercepted, routed to a human, and audited.")).toHaveLength(1);
    expect(unscopedClaims("")).toEqual([]);
  });

  test("no JSON-LD the site emits states a Claude-Code-only claim for every agent", () => {
    // The site-wide graph is on every page; the video markup is on the home and how-it-works pages.
    const unscoped = [siteGraphLd(), demoVideoLd(), supportedAgentsLd()].flatMap(stringsOf).flatMap(unscopedClaims);
    expect(unscoped, "Claude-Code-only claims in JSON-LD with no Claude Code scope").toEqual([]);
    // The checks above find the claims they look for (otherwise they check nothing).
    const strings = [siteGraphLd(), demoVideoLd()].flatMap(stringsOf);
    expect(strings.some((s) => /prompts? (?:are|is) blocked/i.test(s))).toBe(true);
    expect(strings.some((s) => /to a human/i.test(s))).toBe(true);
  });

  test("demoVideoLd carries an upload time with a UTC offset", () => {
    expect(demoVideoLd().uploadDate).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    expect(Number.isNaN(Date.parse(demoVideoLd().uploadDate))).toBe(false);
  });
});

test.describe("site routes", () => {
  test("absoluteUrl joins paths onto the site origin without a trailing slash on the root", () => {
    expect(absoluteUrl("/")).toBe(SITE_URL);
    expect(absoluteUrl("/open-source")).toBe(`${SITE_URL}/open-source`);
    expect(absoluteUrl("/features#security")).toBe(`${SITE_URL}/features#security`);
  });

  test("the public route list is unique, home-first, and has no pricing or app routes", () => {
    const paths = MARKETING_ROUTES.map((r) => r.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths[0]).toBe("/");
    expect(paths).toContain("/open-source");
    for (const p of paths) expect(p).not.toMatch(/pricing|login|dashboard/);
    for (const r of MARKETING_ROUTES) {
      expect(r.priority).toBeGreaterThan(0);
      expect(r.priority).toBeLessThanOrEqual(1);
      expect(Number.isNaN(Date.parse(r.lastModified))).toBe(false);
    }
  });
});

test.describe("pageMetadata", () => {
  const meta = pageMetadata({
    title: "Features",
    description: "What it does.",
    path: "/features",
    keywords: ["AI agent security features", "open source AI governance"],
  });

  test("sets the canonical and an Open Graph URL for THIS page", () => {
    expect(meta.title).toBe("Features");
    expect(meta.alternates).toEqual({ canonical: "/features" });
    expect(meta.openGraph).toMatchObject({ type: "website", siteName: "CAGIS.ai", url: "/features", description: "What it does." });
    expect(meta.twitter).toMatchObject({ card: "summary_large_image", description: "What it does." });
  });

  test("social titles carry the brand, matching the rendered <title>", () => {
    expect((meta.openGraph as any).title).toBe("Features · CAGIS.ai");
    expect((meta.twitter as any).title).toBe("Features · CAGIS.ai");
  });

  test("merges page keywords ahead of the site-wide ones, without duplicates", () => {
    const kw = meta.keywords as string[];
    expect(kw[0]).toBe("AI agent security features");
    expect(kw.filter((k) => k === "open source AI governance")).toHaveLength(1);
    expect(kw.length).toBeGreaterThan(2); // site-wide terms were appended
    expect(new Set(kw.map((k) => k.toLowerCase())).size).toBe(kw.length);
  });
});

test.describe("verificationMeta", () => {
  test("emits nothing when no token is configured (the default)", () => {
    expect(verificationMeta({})).toBeUndefined();
    expect(verificationMeta({ NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION: "", NEXT_PUBLIC_BING_SITE_VERIFICATION: "   " })).toBeUndefined();
  });

  test("maps the Google and Bing tokens to their meta tags", () => {
    expect(verificationMeta({ NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION: " g-token ", NEXT_PUBLIC_BING_SITE_VERIFICATION: "b-token" }))
      .toEqual({ google: "g-token", other: { "msvalidate.01": "b-token" } });
    expect(verificationMeta({ NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION: "g-token" })).toEqual({ google: "g-token" });
    expect(verificationMeta({ NEXT_PUBLIC_BING_SITE_VERIFICATION: "b-token" })).toEqual({ other: { "msvalidate.01": "b-token" } });
  });

  test("rejects a token that is not a plain verification string, and says which variable — never the value", () => {
    // Bounded + allow-listed: this value is rendered into every page's <head>.
    const warnings: { msg: string; fields: Record<string, unknown> }[] = [];
    const warn = (msg: string, fields: Record<string, unknown>) => { warnings.push({ msg, fields }); };
    const hostile = '"><script>alert(1)</script>';

    expect(verificationMeta({ NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION: hostile }, warn)).toBeUndefined();
    expect(verificationMeta({ NEXT_PUBLIC_BING_SITE_VERIFICATION: "x".repeat(300) }, warn)).toBeUndefined();

    expect(warnings.map((w) => w.fields.variable)).toEqual(["NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION", "NEXT_PUBLIC_BING_SITE_VERIFICATION"]);
    expect(warnings[0].msg).toBe("seo.verification.invalid_token");
    expect(JSON.stringify(warnings)).not.toContain("alert(1)"); // the rejected value is not echoed into logs
  });

  test("one bad token does not discard a good one, and a valid config warns about nothing", () => {
    const warnings: string[] = [];
    const warn = (msg: string) => { warnings.push(msg); };
    expect(verificationMeta({ NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION: "not a token!", NEXT_PUBLIC_BING_SITE_VERIFICATION: "ABC123" }, warn))
      .toEqual({ other: { "msvalidate.01": "ABC123" } });
    expect(warnings).toHaveLength(1);

    warnings.length = 0;
    verificationMeta({ NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION: "g-token_1=", NEXT_PUBLIC_BING_SITE_VERIFICATION: "" }, warn);
    expect(warnings).toHaveLength(0);
  });
});
