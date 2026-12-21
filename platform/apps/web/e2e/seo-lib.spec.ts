import { test, expect } from "@playwright/test";
import { MARKETING_ROUTES, SITE_DESCRIPTION, SITE_URL, absoluteUrl } from "../lib/site";
import { pageMetadata, verificationMeta } from "../lib/seo";
import { serializeJsonLd, breadcrumbLd, faqLd, siteGraphLd, demoVideoLd } from "../lib/structured-data";
import { BETA_AGENTS } from "../lib/supported-agents";

// Pure-function specs for the SEO helpers (no browser, no server). They run in the Playwright suite
// because that is the web app's only test runner; nothing here touches a page.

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
    // false), and the beta agents are listed only as beta, with the note that their coverage differs.
    expect(app.featureList.some((f: string) => /Codex[^|]*deny-only/.test(f))).toBe(true);
    const betaEntry = app.featureList.filter((f: string) => /\bCursor\b/.test(f));
    expect(betaEntry.length).toBe(1);
    expect(betaEntry[0]).toMatch(/\bbeta\b/i);
    expect(betaEntry[0]).toMatch(/not yet tested against the live agent/i);
    expect(betaEntry[0]).toMatch(/differs by agent/i);
    for (const a of BETA_AGENTS) expect(betaEntry[0]).toContain(a.name);
    // Any other string in the graph that names a beta agent must say beta in the same breath.
    const strings = JSON.stringify(siteGraphLd()).match(/"(?:[^"\\]|\\.)*"/g) ?? [];
    for (const s of strings.filter((x) => /\b(Cursor|Copilot|Gemini CLI|Antigravity|Devin|Windsurf|Droid|Junie|Auggie|Kiro|Cline)\b/.test(x))) {
      expect(s).toMatch(/\bbeta\b/i);
    }
    // Every decision records the agent that made it (approvals.service.ts logAuto → normalizeAgent).
    expect(app.featureList.some((f: string) => /records which coding agent/i.test(f))).toBe(true);
  });

  test("the site description names the stable agents, stays short, and marks any beta agent it names", () => {
    expect(SITE_DESCRIPTION.length).toBeLessThanOrEqual(160);
    expect(SITE_DESCRIPTION.length).toBeGreaterThanOrEqual(110);
    expect(SITE_DESCRIPTION).toContain("Claude Code");
    expect(SITE_DESCRIPTION).toContain("Codex");
    expect(SITE_DESCRIPTION).toMatch(/\bCursor\b/); // the beta agents are part of the pitch now…
    expect(SITE_DESCRIPTION).toMatch(/\bbeta\b/i);  // …and never without their status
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
