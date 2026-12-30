import { test, expect, type APIRequestContext } from "@playwright/test";
import { MARKETING_ROUTES } from "../lib/site";
import { BETA_AGENTS, SUPPORTED_AGENTS, listOf } from "../lib/supported-agents";
import { mentionsOf } from "./beta-mentions";

// e2e — the search-engine surface of the public site: what a crawler reads to index, rank, and render a
// result for cagis.ai. Two audiences are covered on purpose:
//   • a JS-rendering crawler (Googlebot)  → asserted through a real browser (`page`)
//   • an HTML-only crawler (Bingbot, link unfurlers, most AI search fetchers) → asserted on the RAW server
//     HTML via `request`, with no JavaScript run. Structured data that only exists after hydration is
//     invisible to that second group, which is the bug these specs were written against.

const SITE = "https://cagis.ai";
const REPO = "https://github.com/cagis-ai/cagis";
const PAGES = ["/", "/features", "/how-it-works", "/open-source", "/about", "/contact"];
const BINGBOT = "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)";

const canonicalOf = (path: string) => (path === "/" ? SITE : `${SITE}${path}`);
const noSlash = (u: string | null) => (u ?? "").replace(/\/$/, "");

/** Fetch a page the way an HTML-only crawler does and return the raw markup. */
async function rawHtml(request: APIRequestContext, path: string) {
  const res = await request.get(path, { headers: { "user-agent": BINGBOT } });
  expect(res.status(), `${path} should be 200 for a crawler`).toBe(200);
  return res.text();
}

/** Every JSON-LD block in raw HTML, parsed. A block that isn't valid JSON fails the test loudly. */
function jsonLdBlocks(html: string): any[] {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  return blocks.map((b) => JSON.parse(b));
}

/** Flatten @graph containers so a test can look a node up by @type. */
function nodes(blocks: any[]): any[] {
  return blocks.flatMap((b) => (Array.isArray(b["@graph"]) ? b["@graph"] : [b]));
}
const ofType = (all: any[], type: string) => all.filter((n) => n["@type"] === type);

test.describe("per-page head tags", () => {
  for (const path of PAGES) {
    test(`${path} has a complete, page-specific head`, async ({ page }) => {
      await page.goto(path);
      const attr = (sel: string) => page.locator(sel).first().getAttribute("content");

      const title = await page.title();
      expect(title).toContain("CAGIS");
      expect(title.length, `title too long for a result line: "${title}"`).toBeLessThanOrEqual(62);

      const description = (await attr('meta[name="description"]')) ?? "";
      expect(description.length, `description length ${description.length}: "${description}"`).toBeGreaterThanOrEqual(110);
      expect(description.length, `description length ${description.length}: "${description}"`).toBeLessThanOrEqual(160);

      // Canonical, and the Open Graph URL agreeing with it — an og:url that points every page at the
      // homepage makes scrapers collapse the whole site into one URL.
      expect(noSlash(await page.locator('link[rel="canonical"]').getAttribute("href"))).toBe(canonicalOf(path));
      expect(noSlash(await attr('meta[property="og:url"]'))).toBe(canonicalOf(path));

      expect(await attr('meta[property="og:type"]')).toBe("website");
      expect(await attr('meta[property="og:site_name"]')).toBe("CAGIS.ai");
      expect(await attr('meta[property="og:description"]')).toBe(description);
      // A generated share image for THIS route, as an absolute URL. (Its origin is cagis.ai in a production
      // build; `next dev` deliberately points generated images at the local server, so the origin isn't pinned.)
      const ogImagePath = `${path === "/" ? "" : path}/opengraph-image`;
      expect(new URL((await attr('meta[property="og:image"]')) ?? "").pathname).toContain(ogImagePath);
      expect(await attr('meta[property="og:image:alt"]')).toContain("CAGIS");
      expect(await attr('meta[property="og:image:width"]')).toBe("1200");
      expect(await attr('meta[property="og:image:height"]')).toBe("630");
      expect(await attr('meta[name="twitter:card"]')).toBe("summary_large_image");
      expect(new URL((await attr('meta[name="twitter:image"]')) ?? "").pathname).toContain(ogImagePath);

      const robots = (await attr('meta[name="robots"]')) ?? "";
      expect(robots).toContain("index");
      expect(robots).not.toContain("noindex");
      expect((await attr('meta[name="keywords"]')) ?? "").toMatch(/open[- ]source/i);

      await expect(page.locator("h1")).toHaveCount(1); // one topic per page
      await expect(page.locator("html")).toHaveAttribute("lang", "en");

      // Page-specific social title — not the homepage's repeated on every URL.
      const ogTitle = (await attr('meta[property="og:title"]')) ?? "";
      expect(ogTitle).toBe(title);
    });
  }

  test("titles and descriptions are unique across the site", async ({ page }) => {
    const seenTitles = new Set<string>();
    const seenDescriptions = new Set<string>();
    for (const path of PAGES) {
      await page.goto(path);
      seenTitles.add(await page.title());
      seenDescriptions.add((await page.locator('meta[name="description"]').first().getAttribute("content")) ?? "");
    }
    expect(seenTitles.size).toBe(PAGES.length);
    expect(seenDescriptions.size).toBe(PAGES.length);
  });

  test("the home title and description lead with what CAGIS is: open-source AI agent security", async ({ page }) => {
    await page.goto("/");
    expect(await page.title()).toMatch(/open[- ]source/i);
    const description = (await page.locator('meta[name="description"]').first().getAttribute("content")) ?? "";
    expect(description).toMatch(/open[- ]source/i);
    expect(description).toMatch(/AI (coding )?agents/i);
    expect(description).toMatch(/self-host/i);
    // People search for the agents by name — the result snippet should say which ones are governed.
    expect(description).toContain("Claude Code");
    expect(description).toContain("Codex");
  });

  test("the how-it-works title names the agents it explains", async ({ page }) => {
    await page.goto("/how-it-works");
    expect(await page.title()).toMatch(/Claude Code/);
  });

  test("the login page is kept out of the index but stays crawlable so the directive is seen", async ({ page }) => {
    await page.goto("/login");
    const robots = (await page.locator('meta[name="robots"]').first().getAttribute("content")) ?? "";
    expect(robots).toContain("noindex");
    expect(await page.title()).toBe("Log in · CAGIS.ai");
    // A shared /login link must not present itself as the homepage in a chat or social preview.
    expect(await page.locator('meta[property="og:url"]').getAttribute("content")).toMatch(/\/login$/);
    expect(await page.locator('meta[property="og:title"]').getAttribute("content")).toBe("Log in · CAGIS.ai");
    expect(await page.locator('meta[name="twitter:title"]').getAttribute("content")).toBe("Log in · CAGIS.ai");
    await expect(page.locator("h1")).toHaveCount(1);
  });

  test("the signed-in app is kept out of search results by a response header that crawlers can reach", async ({ request }) => {
    // The dashboard shell is a client component and cannot export metadata, so the noindex is a header.
    // A crawler only sees it if robots.txt lets it fetch the URL — so /dashboard must NOT be disallowed there
    // (see the robots.txt test), exactly like /login.
    for (const path of ["/dashboard", "/dashboard/policy"]) {
      const res = await request.get(path);
      expect(res.headers()["x-robots-tag"], `${path} X-Robots-Tag`).toMatch(/noindex/);
    }
    // …and it must not leak onto the public pages.
    for (const path of ["/", "/open-source"]) {
      expect((await request.get(path)).headers()["x-robots-tag"] ?? "").not.toMatch(/noindex/);
    }
  });
});

test.describe("what an HTML-only crawler receives (no JavaScript)", () => {
  for (const path of PAGES) {
    test(`${path} ships title, description, canonical and structured data in the raw HTML`, async ({ request }) => {
      const html = await rawHtml(request, path);
      const head = html.slice(0, html.indexOf("</head>"));
      expect(head).toMatch(/<title>[^<]*CAGIS[^<]*<\/title>/);
      expect(head).toMatch(/<meta name="description" content="[^"]{110,160}"/);
      expect(head).toContain(`<link rel="canonical" href="${canonicalOf(path)}`);

      const all = nodes(jsonLdBlocks(html));
      expect(ofType(all, "Organization")).toHaveLength(1);
      expect(ofType(all, "WebSite")).toHaveLength(1);
      expect(ofType(all, "SoftwareApplication")).toHaveLength(1);
      expect(ofType(all, "SoftwareSourceCode")).toHaveLength(1);
      expect(JSON.stringify(all)).not.toMatch(/pricing/i);
    });
  }

  test("the software is described as free, open source, and AGPL-licensed", async ({ request }) => {
    const all = nodes(jsonLdBlocks(await rawHtml(request, "/")));

    const app = ofType(all, "SoftwareApplication")[0];
    expect(app.name).toBe("CAGIS");
    expect(app.applicationCategory).toBe("SecurityApplication");
    expect(app.isAccessibleForFree).toBe(true);
    expect(app.offers).toMatchObject({ "@type": "Offer", price: "0", priceCurrency: "USD" });
    expect(app.license).toMatch(/agpl/i);
    expect(app.url).toBe(SITE);
    expect(Array.isArray(app.featureList) && app.featureList.length).toBeGreaterThanOrEqual(5);

    const source = ofType(all, "SoftwareSourceCode")[0];
    expect(source.codeRepository).toBe(REPO);
    expect(source.license).toMatch(/AGPL-3\.0/);

    const org = ofType(all, "Organization")[0];
    expect(org.url).toBe(SITE);
    // sameAs identifies the ORGANIZATION (its GitHub profile); the repository is the SoftwareSourceCode node.
    expect(org.sameAs).toContain("https://github.com/cagis-ai");
    expect(org.sameAs).not.toContain(REPO);
    expect(org.logo).toMatch(/^https:\/\/cagis\.ai\//);

    const site = ofType(all, "WebSite")[0];
    expect(site.publisher).toEqual({ "@id": org["@id"] });
    expect(site.alternateName).toBe("CAGIS"); // the short name Google can show as the site name
  });

  test("both pages that embed the explainer video describe it", async ({ request }) => {
    for (const path of ["/", "/how-it-works"]) {
      const video = ofType(nodes(jsonLdBlocks(await rawHtml(request, path))), "VideoObject")[0];
      expect(video, `${path} VideoObject`).toBeTruthy();
      expect(video.name).toBeTruthy();
      expect(video.description.length).toBeGreaterThan(40);
      expect(video.contentUrl).toBe(`${SITE}/cagis-how-it-works.mp4`);
      expect(video.thumbnailUrl).toBe(`${SITE}/cagis-how-it-works-poster.jpg`);
      // A full timestamp with an offset — a bare date is read as midnight UTC and draws a validator warning.
      expect(video.uploadDate).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
      expect(video.duration).toMatch(/^PT\d+S$/);
    }
  });

  test("inner pages carry a breadcrumb trail back to the home page", async ({ request }) => {
    for (const path of PAGES.filter((p) => p !== "/")) {
      const crumbs = ofType(nodes(jsonLdBlocks(await rawHtml(request, path))), "BreadcrumbList")[0];
      expect(crumbs, `${path} breadcrumb`).toBeTruthy();
      const items = crumbs.itemListElement;
      expect(items).toHaveLength(2);
      expect(items[0]).toMatchObject({ "@type": "ListItem", position: 1, name: "Home", item: SITE });
      expect(items[1]).toMatchObject({ "@type": "ListItem", position: 2, item: canonicalOf(path) });
    }
  });

  test("the open-source FAQ is marked up, and every marked-up question is actually on the page", async ({ request, page }) => {
    const faq = ofType(nodes(jsonLdBlocks(await rawHtml(request, "/open-source"))), "FAQPage")[0];
    expect(faq).toBeTruthy();
    expect(faq.mainEntity.length).toBeGreaterThanOrEqual(6);

    await page.goto("/open-source");
    for (const q of faq.mainEntity) {
      expect(q["@type"]).toBe("Question");
      expect(q.acceptedAnswer["@type"]).toBe("Answer");
      expect(q.acceptedAnswer.text.length).toBeGreaterThan(20);
      // Search engines require FAQ markup to mirror visible content — hidden Q&A is a policy violation.
      await expect(page.locator("#faq").getByRole("heading", { name: q.name, exact: true })).toBeVisible();
      await expect(page.locator("#faq")).toContainText(q.acceptedAnswer.text);
    }
  });

  test("only /features marks up the supported agents, one item per agent, each with its status", async ({ request }) => {
    for (const path of PAGES) {
      const lists = ofType(nodes(jsonLdBlocks(await rawHtml(request, path))), "ItemList");
      if (path !== "/features") { expect(lists, `${path} ItemList`).toHaveLength(0); continue; }
      expect(lists).toHaveLength(1);
      expect(lists[0].itemListElement.map((x: any) => x.name)).toEqual(SUPPORTED_AGENTS.map((a) => `${a.name} (${a.status})`));
      for (const x of lists[0].itemListElement.filter((x: any) => /\(beta\)$/.test(x.name))) {
        expect(x.description).toMatch(/not yet tested against the live agent/);
      }
    }
  });

  test("the core pitch is in the server HTML, not painted in later by script", async ({ request }) => {
    const html = await rawHtml(request, "/");
    expect(html).toMatch(/<h1[^>]*>[\s\S]*?AI (coding )?agents[\s\S]*?<\/h1>/);
    expect(html).toMatch(/open-source control plane for AI coding agents/i);
    expect(html).toContain("AGPL-3.0");
  });
});

test.describe("crawl directives", () => {
  test("sitemap.xml lists exactly the public pages, with stable last-modified dates", async ({ request }) => {
    const first = await request.get("/sitemap.xml");
    expect(first.status()).toBe(200);
    expect(first.headers()["content-type"]).toContain("xml");
    const xml = await first.text();

    const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => noSlash(m[1])).sort();
    expect(locs).toEqual(PAGES.map(canonicalOf).sort());
    expect(xml).not.toMatch(/pricing|login|dashboard/);

    const lastmods = [...xml.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
    expect(lastmods).toHaveLength(PAGES.length);
    // A lastmod that is "now" on every fetch is noise crawlers learn to ignore. It must be the date the
    // content last changed — i.e. exactly what lib/site.ts records, not anything derived from the clock.
    for (const d of lastmods) expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect([...lastmods].sort()).toEqual(MARKETING_ROUTES.map((r) => r.lastModified).sort());
  });

  test("robots.txt welcomes crawlers, fences off the API, and advertises the sitemap", async ({ request }) => {
    const res = await request.get("/robots.txt");
    expect(res.status()).toBe(200);
    const txt = await res.text();
    expect(txt).toMatch(/User-Agent: \*/i);
    expect(txt).toMatch(/^Allow: \/$/m);
    expect(txt).toMatch(/^Disallow: \/api\/$/m);
    expect(txt).toMatch(/^Sitemap: https:\/\/cagis\.ai\/sitemap\.xml$/m);
    expect(txt).not.toMatch(/^Host:/m); // not part of the robots standard; Google and Bing ignore it
    // /login and /dashboard must stay crawlable: they are excluded by a noindex (tag / X-Robots-Tag header),
    // which a crawler can only obey if it is allowed to fetch the URL. A Disallow here would hide the
    // directive and leave the bare URL indexable from links that point at it.
    expect(txt).not.toMatch(/Disallow: \/login/);
    expect(txt).not.toMatch(/Disallow: \/dashboard/);
    // Nothing public is fenced off by accident.
    for (const path of PAGES.filter((p) => p !== "/")) expect(txt).not.toContain(`Disallow: ${path}`);
  });

  test("llms.txt gives AI search a factual summary with canonical links", async ({ request }) => {
    const res = await request.get("/llms.txt");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("text/plain");
    const txt = await res.text();
    expect(txt).toMatch(/^# CAGIS/);
    expect(txt).toContain("AGPL-3.0");
    expect(txt).toContain(REPO);
    for (const path of PAGES.filter((p) => p !== "/")) expect(txt).toContain(`${SITE}${path}`);
    expect(txt).not.toMatch(/pricing|request a demo|managed hosting/i);
    // Facts an assistant will repeat verbatim — they have to be the true ones.
    expect(txt).toContain("Node.js 22.12+");                       // server floor (the API cannot boot below it)
    expect(txt).not.toMatch(/single binary|get\.cagis\.ai/i);
    // Same facts as the site (see UNBACKED and OUTPUT_DLP in marketing-open-source.spec.ts): the server policy
    // is authoritative online, and errors — not a missing hook — fail closed.
    expect(txt).not.toMatch(/never loosen|only tighten the on-device|leaves the machine/i);
    // Tool output: since the signed 2.1.5 release, a secret becomes a CGS_ token in what Claude reads on
    // Claude Code 2.1.121+ and for MCP tools, so "before the model" / "reversible tokenization" are no longer
    // banned here. What is required instead is the claim WITH its limits, and none of the old "not removed".
    expect(txt).toMatch(/CGS_[^.\n]*Claude Code 2\.1\.121 or later[^.\n]*MCP tools/);
    expect(txt).toMatch(/older clients[^.\n]*reaches the model unchanged/i);
    expect(txt).not.toMatch(/not removed|not rewritten|never (reach|reaches|enter|enters) the model/i);
    expect(txt).toMatch(/Forensics/);
    expect(txt).toMatch(/prompt-injection/i);
    // Codex: its adapter gates shell, apply_patch and MCP, deny-only, and wires prompt and tool-output DLP
    // (plugin/hooks/agent-codex.mjs) — so the old "shell commands only" / "only its approval hook" are gone.
    // Everything beyond the shell gate is beta: its payloads are synthetic, never captured from a live Codex
    // (plugin/hooks/fixtures/agents/codex/README.md).
    expect(txt).toMatch(/Codex[^.\n]*deny-only/i);
    // Only the Codex CLI's payloads were checked (plugin/adapters/codex/README.md): the stable claim names the CLI,
    // and the IDE extension and desktop app are listed with the beta parts.
    expect(txt).toMatch(/the Codex CLI \(shell commands, deny-only[^)\n]*in beta, not yet tested against the live agent: apply_patch file edits, MCP tool calls, prompt DLP, tool-output DLP, and the Codex IDE extension and desktop app\)/);
    const stableCodex = txt.split("\n").flatMap((l) => l.split(/(?<=[.!?])\s+(?=[A-Z])/)).filter((s) => /\bstable\b/i.test(s) && /\bCodex\b/.test(s));
    expect(stableCodex.length).toBeGreaterThan(0);
    for (const s of stableCodex) expect(s, "a sentence that calls Codex stable names the Codex CLI").toMatch(/\bCodex CLI\b/);
    expect(txt).toMatch(/For Codex, a secret in shell or MCP output[^.\n]*redacted text[^.;\n]*in beta, not yet tested against the live agent/);
    expect(txt).not.toMatch(/shell commands only|wires only its approval hook/i);
    // The agent on each decision is what the endpoint reports: attribution, never authorization (agent-source.ts).
    expect(txt).toMatch(/coding agent the endpoint reports \(self-reported\)/);
  });

  test("llms.txt states each capability difference exactly as lib/supported-agents.ts records it", async ({ request }) => {
    const txt = await (await request.get("/llms.txt")).text();
    // llms.txt is static: these sentences are computed from the data, so flipping e.g. an agent's tool-output
    // DLP in lib/supported-agents.ts fails here until llms.txt says the same.
    const names = (xs: readonly { name: string }[]) => listOf(xs.map((a) => a.name));
    const facts: [string, readonly { name: string }[]][] = [
      ["Approval prompts (ask) in beta: ", BETA_AGENTS.filter((a) => a.ask)],
      ["No prompt DLP: ", SUPPORTED_AGENTS.filter((a) => !a.promptDlp)],
      ["No tool-output DLP: ", SUPPORTED_AGENTS.filter((a) => a.outputDlp === "none")],
      ["Tool-output DLP on MCP results only: ", SUPPORTED_AGENTS.filter((a) => a.outputDlp === "mcp-only")],
      ["Tool-output redaction sent but not yet confirmed: ", SUPPORTED_AGENTS.filter((a) => a.outputDlp === "unconfirmed")],
    ];
    for (const [lead, agents] of facts) {
      if (!agents.length) { expect(txt).not.toContain(lead); continue; }
      const end = lead.startsWith("Approval") ? "; every other beta agent is deny-only." : ".";
      expect(txt).toContain(`${lead}${names(agents)}${end}`);
    }
  });

  test("llms.txt scopes prompt blocking to Claude Code and keeps each beta agent's prompt-DLP caveat", async ({ request }) => {
    const txt = await (await request.get("/llms.txt")).text();
    // Assistants repeat these lines verbatim: "a secret typed into a prompt is blocked" holds on Claude Code, not on
    // every agent (Auggie has no prompt DLP, the Cline CLI only reports, a blocked Cursor prompt may still reach
    // the model on the next turn). Every sentence that says it names Claude Code.
    const sentences = txt.split("\n").flatMap((l) => l.split(/(?<=[.!?])\s+(?=[A-Z])/));
    expect(sentences.filter((s) => /secrets? typed into (a )?prompts?/i.test(s) && !/Claude Code/.test(s))).toEqual([]);
    // …and each prompt-DLP caveat lib/supported-agents.ts records is stated with the agent, word for word.
    const noted = BETA_AGENTS.filter((a) => a.promptDlp && a.promptNote);
    expect(noted.length).toBeGreaterThan(0);
    for (const a of noted) expect(txt).toContain(`${a.name} (${a.promptNote})`);
  });

  test("llms.txt's decisions line keeps Codex stable and does not hard-code which beta agents can ask", async ({ request }) => {
    const txt = await (await request.get("/llms.txt")).text();
    const decisions = txt.split("\n").find((l) => l.startsWith("- Decisions:")) ?? "";
    expect(decisions).toMatch(/\bCodex\b[^.]*deny/);
    expect(decisions).not.toMatch(/Codex and the other beta agents/i); // Codex is stable
    // Which beta agents can show an ask prompt is stated once, in the line the facts test above pins to the data,
    // so this line can't keep an old list when an adapter's caps.approval.ask changes.
    for (const a of BETA_AGENTS) for (const n of [a.name, a.shortName]) expect(decisions).not.toContain(n);
  });

  test("llms.txt says which Devin product was formerly Windsurf", async ({ request }) => {
    const txt = await (await request.get("/llms.txt")).text();
    // agent-devin.mjs: Devin Local is bundled in Devin Desktop (formerly Windsurf); the Devin CLI never was.
    expect(txt).toMatch(/Devin Desktop, formerly Windsurf/);
    expect(txt).not.toMatch(/Devin CLI, formerly Windsurf/);
  });

  test("llms.txt names the beta agents only as beta, and says capabilities differ by agent", async ({ request }) => {
    const txt = await (await request.get("/llms.txt")).text();
    const betaNames = mentionsOf(BETA_AGENTS); // one word per beta agent (e2e/beta-mentions.ts)
    const lines = txt.split("\n").filter((l) => betaNames.some((n) => new RegExp(`\\b${n}\\b`).test(l)));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l, l).toMatch(/\bbeta\b/i);
    // llms.txt is a static file: these tie it to lib/supported-agents.ts, so a new beta agent can't be
    // left out of it, or counted wrong.
    for (const a of BETA_AGENTS) expect(txt).toContain(a.name);
    expect(txt).toContain(`${BETA_AGENTS.length} more agents in beta`);
    expect(txt).toMatch(/not yet tested against the live agent/i);
    expect(txt).toMatch(/differs by agent/i);
    expect(txt).toContain("cagis install --agent <id>");
    expect(txt).toMatch(/Agent column/);
    expect(txt).not.toMatch(/(spend|cost|budgets?) (per|by) agent|per-agent/i);
  });
});
