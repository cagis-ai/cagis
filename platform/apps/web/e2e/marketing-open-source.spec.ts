import { test, expect, type Page } from "@playwright/test";
import { BETA_AGENTS } from "../lib/supported-agents";

// e2e — the public site reads as FULLY open source. CAGIS has no pricing page, no paid tiers, no managed
// offering, and no sales funnel: one AGPL-3.0 edition that people self-host. These specs are the regression
// guard against commercial framing creeping back in (a "Pricing" link, a "Request a demo" CTA, a tier table).

const REPO = "https://github.com/cagis-ai/cagis";
const PAGES = ["/", "/features", "/how-it-works", "/open-source", "/about", "/contact"];

// Phrases that only make sense for a paid product. Deliberately specific, so product language that is
// NOT commercial ("cost control", "budgets", "ROI", "Claude Enterprise plan") stays allowed.
const COMMERCIAL =
  /\bpricing\b|\bpriced\b|per[- ]seat|per governed agent|request (a )?demo|book a demo|talk to sales|contact sales|get a quote|get pricing|start a trial|free trial|paid (plan|plans|support|tier)|managed (hosting|service)|we host|20-minute walkthrough|already a customer/i;

// These pages are server-rendered, so their markup is on screen BEFORE React attaches handlers. Driving a
// control in that window does nothing (or, for a form, triggers a native submit). Wait until React has
// claimed the element — it tags hydrated DOM nodes with a __reactProps$… key — before interacting.
async function hydrated(page: Page, selector: string) {
  await page
    .waitForFunction((sel) => {
      const el = document.querySelector(sel);
      return !!el && Object.keys(el).some((k) => k.startsWith("__reactProps$"));
    }, selector, { timeout: 10_000 })
    .catch(() => {
      // Fail fast and say why, instead of a bare 30 s timeout: the marker is a React internal.
      throw new Error(`hydrated(${selector}): React never attached to it. If React was upgraded, the __reactProps$ marker may have been renamed.`);
    });
}

// Statements the site must not make, because the code does not back them (each was once on the site):
//  • the endpoint gate is dependency-free Node — NOT a "single binary" / "Node-free" / "no runtime" install;
//  • the installer is served by the operator's OWN server — get.cagis.ai does not exist;
//  • only some tool calls are gated, and telemetry does leave the machine (to the operator's own server);
//  • tool output is rewritten only where the client applies it, so it is never "not rewritten" and never
//    unconditionally gone. Plugin ≤ 2.1.4 sent a string, which Claude Code drops, so the model read the raw
//    result. 2.1.5 sends the tool's own shape (DLP.md, "Output rewrite limits"): Claude Code 2.1.121+ applies it
//    to built-in tools, and MCP tools take `updatedMCPToolOutput`; older clients still pass the output through.
//    "before the model", "model's context" and "reversible tokenization" were banned while no installed client
//    got the rewrite. They are allowed again deliberately, because the signed 2.1.5 release was published and
//    verified live (a secret echoed through Bash came back as a CGS_ token). OUTPUT_DLP below now makes every
//    page that states the rewrite also state its limits, and the absolute forms stay banned;
//  • prompt/response text is sent to the operator's server by default (forensic capture);
//  • the gate fails closed on ERRORS only — a removed or broken hook falls back to the agent's own permissions;
//  • online, the SERVER policy is authoritative; on-device checks tighten it, not the other way round;
//  • spend and budgets need the optional LLM gateway, and are scoped per org / team / user, not per agent —
//    recording WHICH agent made each decision (the Audit page's Agent column) does not make cost per agent;
//  • the agents are not equal: Codex and most beta agents are deny-only, some have no prompt or tool-output
//    DLP, so no page may promise one level of coverage for all of them;
//  • Codex is no longer "shell commands only" with "only its approval hook" wired: its adapter gates shell,
//    apply_patch and MCP calls and wires prompt and tool-output DLP (plugin/hooks/agent-codex.mjs).
const UNBACKED = new RegExp([
  "node-free", "no runtime to install", "single binary", "zero-dep binary", "compiled binary", "get\\.cagis\\.ai",
  "every tool call, on-device", "ever leaves the machine", "sent anywhere",
  "secrets to the model", "no transcript content", "leaves the machine",
  // Output DLP, both ways: it is applied on current clients (so not "not rewritten"), and not on older Claude
  // Code clients, on beta agents without an output hook, or where an agent may ignore the rewrite (so never
  // "never reaches the model").
  "not rewritten", "not removed", "never (reach|reaches|enter|enters) the model", "model never sees",
  "never means allow", "treated as deny", "open door", "never loosen", "can't remove them", "verdict is the floor",
  "every capability enforces", "per team or agent", "metered per agent", "per-agent", "carry only",
  "report-only by default", "same allow ?/ ?ask ?/ ?deny (policy|rules)", "read a file",
  "PreToolUse binary",
  "(spend|cost|budgets?) (per|by) agent", "same governance", "(same|equal|identical) (coverage|capabilities|protection)",
  "shell commands only", "wires only its approval hook",
].join("|"), "i");

// Where a page says secrets in tool output become a CGS_ token, the same sentence names where that holds
// (Claude Code 2.1.121+, MCP tools) and the next says what older clients do. Pages that don't explain DLP
// must not make the claim at all, so its limits can't be dropped by moving it to a page without them.
const OUTPUT_DLP_PAGES = ["/", "/features", "/how-it-works", "/open-source"];
const OUTPUT_DLP_CLAIM = /CGS_[^.]*Claude Code 2\.1\.121 or later[^.]*MCP tools/;
const OUTPUT_DLP_OLDER = /older clients[^.]*reaches the model unchanged[^.]*not to repeat/i;
const INSTALL_COMMAND = "curl -fsSL https://<your-cagis-host>/install.sh | sh";

test.describe("no commercial framing", () => {
  for (const path of PAGES) {
    test(`${path} carries no pricing or sales copy`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator("h1")).toBeVisible();
      const visible = await page.locator("body").innerText();
      expect(visible).not.toMatch(COMMERCIAL);
      // …and none in the tags a search result is built from.
      expect(await page.title()).not.toMatch(COMMERCIAL);
      expect(await page.locator('meta[name="description"]').getAttribute("content")).not.toMatch(COMMERCIAL);
    });
  }

  test("the pricing page is gone: /pricing permanently redirects to /open-source", async ({ request, page }) => {
    const res = await request.get("/pricing", { maxRedirects: 0 });
    expect(res.status()).toBe(308); // permanent — search engines transfer the old URL's standing
    expect(res.headers()["location"]).toBe("/open-source");

    await page.goto("/pricing");
    await expect(page).toHaveURL(/\/open-source$/);
  });
});

test.describe("claims match what the code does", () => {
  for (const path of PAGES) {
    test(`${path} makes no claim the code does not back`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator("h1")).toBeVisible();
      expect(await page.locator("body").innerText()).not.toMatch(UNBACKED);
      expect(await page.locator('meta[name="description"]').getAttribute("content")).not.toMatch(UNBACKED);
    });
  }

  for (const path of OUTPUT_DLP_PAGES) {
    test(`${path} says secrets in tool output become a CGS_ token, and where that does not hold`, async ({ page }) => {
      await page.goto(path);
      const text = await page.locator("main").innerText();
      expect(text).toMatch(OUTPUT_DLP_CLAIM);
      expect(text).toMatch(OUTPUT_DLP_OLDER);
    });
  }

  for (const path of PAGES.filter((p) => !OUTPUT_DLP_PAGES.includes(p))) {
    test(`${path} makes no tool-output tokenization claim without its limits`, async ({ page }) => {
      await page.goto(path);
      expect(await page.locator("main").innerText()).not.toMatch(/CGS_/);
    });
  }

  for (const path of ["/", "/features", "/about", "/open-source"]) {
    test(`${path} shows the endpoint install command served by the operator's own server`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator("main")).toContainText(INSTALL_COMMAND);
    });
  }
});

test.describe("navigation", () => {
  test("the current page is marked for assistive tech, on desktop and in the mobile menu", async ({ page }) => {
    await page.goto("/open-source");
    const desktop = page.locator("header nav").getByRole("link", { name: "Open source", exact: true });
    await expect(desktop).toHaveAttribute("aria-current", "page");
    await expect(page.locator("header nav").getByRole("link", { name: "Features", exact: true })).not.toHaveAttribute("aria-current", "page");

    await page.setViewportSize({ width: 390, height: 844 });
    await hydrated(page, 'button[aria-label="Toggle menu"]');
    await page.getByRole("button", { name: "Toggle menu" }).click();
    const mobile = page.locator("#site-mobile-menu");
    await expect(mobile.getByRole("link", { name: "Open source", exact: true })).toHaveAttribute("aria-current", "page");
    await expect(mobile.getByRole("link", { name: "Features", exact: true })).not.toHaveAttribute("aria-current", "page");
  });

  test("the nav offers Open source and a self-host CTA — not Pricing or a demo request", async ({ page }) => {
    await page.goto("/");
    const nav = page.locator("header nav");
    await expect(nav.getByRole("link", { name: "Open source", exact: true })).toHaveAttribute("href", "/open-source");
    await expect(nav.getByRole("link", { name: "Pricing" })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: /demo/i })).toHaveCount(0);
    await expect(nav.getByRole("link", { name: "Get started" })).toHaveAttribute("href", "/open-source#self-host");
    await expect(nav.getByRole("link", { name: "CAGIS on GitHub" })).toHaveAttribute("href", REPO);
  });

  test("the footer links the open-source page and the project's community files", async ({ page }) => {
    await page.goto("/");
    const footer = page.locator("footer");
    await expect(footer.getByRole("link", { name: "Pricing" })).toHaveCount(0);
    await expect(footer.getByRole("link", { name: /demo/i })).toHaveCount(0);
    await expect(footer.getByRole("link", { name: "Open source", exact: true })).toHaveAttribute("href", "/open-source");
    await expect(footer.getByRole("link", { name: "License (AGPL-3.0)" })).toHaveAttribute("href", `${REPO}/blob/main/LICENSE`);
    await expect(footer.getByRole("link", { name: "Contributing" })).toHaveAttribute("href", `${REPO}/blob/main/CONTRIBUTING.md`);
    await expect(footer.getByRole("link", { name: "Discussions" })).toHaveAttribute("href", `${REPO}/discussions`);
  });

  // A phone-width visitor must never get a sideways scrollbar. The usual culprit is a long, unbreakable
  // shell command in a grid/flex child that refuses to shrink below its content.
  for (const path of PAGES) {
    test(`${path} fits a phone screen without horizontal scrolling`, async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto(path);
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(scrollWidth, `${path} is ${scrollWidth - clientWidth}px wider than the screen`).toBeLessThanOrEqual(clientWidth);
    });
  }

  test("the mobile menu matches: Open source in, Pricing and demo out", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    const toggle = page.getByRole("button", { name: "Toggle menu" });
    await hydrated(page, 'button[aria-label="Toggle menu"]');
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true"); // state is announced, not just painted
    const header = page.locator("header");
    await expect(header.getByRole("link", { name: "Open source", exact: true })).toBeVisible();
    await expect(header.getByRole("link", { name: "Get started" })).toBeVisible();
    await expect(header.getByRole("link", { name: "Pricing" })).toHaveCount(0);
    await expect(header.getByRole("link", { name: /demo/i })).toHaveCount(0);
  });
});

test.describe("home page", () => {
  test("leads with open source and sends people to self-host or to the code", async ({ page }) => {
    await page.goto("/");
    const hero = page.locator("section").first();
    await expect(hero).toContainText(/open[- ]source/i);
    await expect(hero.getByRole("link", { name: /Self-host for free/ })).toHaveAttribute("href", "/open-source#self-host");
    await expect(hero.getByRole("link", { name: /View on GitHub/ })).toHaveAttribute("href", REPO);
  });

  test("the self-host command matches the documented one (no sudo on setup.sh)", async ({ page }) => {
    await page.goto("/");
    const body = await page.locator("body").innerText();
    expect(body).toContain("git clone https://github.com/cagis-ai/cagis");
    expect(body).toContain("./setup.sh");
    expect(body).not.toContain("sudo ./setup.sh"); // setup.sh runs as your user; only provision.sh needs root
    // setup.sh only installs and builds — nothing listens until start.sh runs, and a bare `./start.sh`
    // is the dev server. The command we show must end with a running production build.
    expect(body).toContain("./setup.sh && ./start.sh --prod");
  });
});

test.describe("open-source page", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/open-source");
  });

  test("states the license and that nothing is held back", async ({ page }) => {
    await expect(page.locator("h1")).toContainText(/open[- ]source/i);
    const main = page.locator("main");
    await expect(main).toContainText("AGPL-3.0");
    await expect(main).toContainText(/no license fee/i);
    await expect(main).toContainText(/no seat cap/i);
    await expect(main.getByRole("link", { name: /View on GitHub/ }).first()).toHaveAttribute("href", REPO);
    await expect(main.getByRole("link", { name: /Read the license/ })).toHaveAttribute("href", `${REPO}/blob/main/LICENSE`);
  });

  test("documents all three self-host modes with their real commands", async ({ page }) => {
    const selfHost = page.locator("#self-host");
    await expect(selfHost.getByRole("heading", { name: "Single host" })).toBeVisible();
    await expect(selfHost.getByRole("heading", { name: "Docker Compose" })).toBeVisible();
    await expect(selfHost.getByRole("heading", { name: "Kubernetes" })).toBeVisible();
    await expect(selfHost).toContainText("./setup.sh");
    await expect(selfHost).toContainText("docker compose -f docker-compose.stack.yml up --build");
    await expect(selfHost).toContainText("platform/deploy/k8s");
    await expect(selfHost.getByRole("link", { name: /deployment guide/i })).toHaveAttribute("href", `${REPO}/blob/main/platform/DEPLOY.md`);
  });

  test("single host: runs a production build and names the systemd installer", async ({ page }) => {
    const selfHost = page.locator("#self-host");
    await expect(selfHost).toContainText("./start.sh --prod"); // a bare ./start.sh is the Next dev server
    await expect(selfHost).toContainText("sudo platform/deploy/systemd/install-systemd.sh");
  });

  test("single host: clones where the systemd user can reach it, and puts TLS in front", async ({ page }) => {
    const text = await page.locator("#self-host").innerText();
    // install-systemd.sh runs the services as an unprivileged 'cagis' user from the clone. A clone in a
    // home directory (mode 700) makes the unit fail with CHDIR, so the steps clone into /srv/CAGIS.
    expect(text).toContain("/srv/CAGIS");
    expect(text).not.toMatch(/git clone \S+ && cd cagis/);
    // A production single host needs the nginx + Let's Encrypt step, then updates go through deploy.sh.
    expect(text).toContain("sudo ./setup-nginx.sh <your-domain>");
    expect(text).toContain("sudo ./deploy.sh");
  });

  test("Docker Compose: secrets are created once and kept, never regenerated on each `up`", async ({ page }) => {
    const text = await page.locator("#self-host").innerText();
    // Regenerating SESSION_SECRET on a second run makes stored secrets undecryptable and breaks the audit chain.
    expect(text).not.toMatch(/SESSION_SECRET=\$\(openssl rand -hex 32\)\s+CAGIS_GATEWAY_SECRET=/);
    expect(text).toContain("grep -q '^SESSION_SECRET=' .env");
    expect(text).toContain("CAGIS_CHAIN_KEY");
  });

  test("Kubernetes: the steps apply the Secret and create the first admin, not just `apply -k`", async ({ page }) => {
    const selfHost = page.locator("#self-host");
    for (const step of ["kubectl apply -f 00-namespace.yaml", "kubectl apply -f secret.yaml", "kubectl apply -k ."]) {
      await expect(selfHost).toContainText(step);
    }
  });

  test("Kubernetes: the seed Job runs the image you pushed, not the unresolvable placeholder", async ({ page }) => {
    // jobs.yaml is applied outside kustomize, so kustomization.yaml's image rewrite never reaches it: a
    // plain `kubectl apply -f jobs.yaml` creates a Job pinned to `cagis:stack`, which no registry serves.
    const text = await page.locator("#self-host").innerText();
    expect(text).not.toMatch(/kubectl apply -f jobs\.yaml/);
    expect(text).toContain("sed 's|image: cagis:stack|image: <registry>/cagis:<tag>|' jobs.yaml | kubectl apply -f -");
  });

  test("the audit claim matches the code: the server log is hash-chained (tamper-evident), not 'tamper-resistant'", async ({ page }) => {
    // The JSON-LD on every page says "tamper-evident audit trail"; the visible copy must say the same thing.
    await page.goto("/features");
    const text = await page.locator("main").innerText();
    expect(text).not.toMatch(/tamper-resistant/i);
    expect(text).toMatch(/tamper-evident/i);
  });

  test("the privacy answer says plainly what reaches the operator's server, and how to turn it off", async ({ page }) => {
    const answer = page.locator("#faq").getByText(/no vendor cloud/i);
    await expect(answer).toContainText(/prompt and response text/i);   // forensic capture is on by default
    await expect(answer).toContainText(/30 days/);                       // the default retention
    await expect(answer).toContainText("Forensics");                     // the real off switch (capability)
    await expect(answer).toContainText(/CAGIS_NO_OTEL=1[^.]*only/);     // …and what the OTEL opt-out does NOT stop
    // Tool output: replaced where the client applies the rewrite (2.1.5 + Claude Code 2.1.121, or MCP tools),
    // passed through on older clients — and never before the tool runs or telemetry sees it. Codex's adapter
    // now wires tool-output DLP too (agent-codex.mjs caps.output: the model gets the redacted text instead of
    // the result, for shell and MCP output) — in beta, as its payloads were never captured from a live Codex
    // (fixtures/agents/codex/README.md) — and the beta agents differ, so the answer says all of it.
    await expect(answer).toContainText(OUTPUT_DLP_CLAIM);
    await expect(answer).toContainText(OUTPUT_DLP_OLDER);
    await expect(answer).toContainText(/For Codex, a secret in shell or MCP output[^.]*redacted text[^.;]*in beta, not yet tested against the live agent/);
    await expect(answer).toContainText(/beta agents[^.]*differs by agent/i);
    await expect(answer).toContainText(/tool has already run/i);
    await expect(answer).toContainText(/telemetry[^.]*original output/i);
  });

  test("states the real requirements and the real limits", async ({ page }) => {
    const faq = page.locator("#faq");
    await expect(faq).toContainText("Node.js 22.12");           // the API cannot boot on 22.6–22.11
    await expect(faq).toContainText(/Codex[^.]*deny-only/i);     // Codex hooks cannot prompt: ask is enforced as deny
    // Data egress, said plainly: endpoints talk only to the operator's own server, but bodies do go there.
    await expect(faq).toContainText(/your own CAGIS server/i);
    await expect(faq).toContainText("CAGIS_NO_OTEL=1");
    await expect(page.locator("main")).toContainText(/Node\.js 22\.6/);  // the endpoint gate's own floor
  });

  test("the agents answer separates stable from beta, says what differs, and how to wire each one", async ({ page }) => {
    const answer = page.locator("#faq").getByText(/^Two agents are stable/);
    await expect(answer).toContainText(/Claude Code[^.]*Codex/);
    // Codex is stable for its CLI's shell gate; what its adapter adds is beta (agent-codex.mjs; synthetic fixtures),
    // and so are its IDE extension and desktop app (only the CLI's payloads were checked, adapters/codex/README.md).
    await expect(answer).toContainText(/the Codex CLI \(shell commands, deny-only[^)]*in beta, not yet tested against the live agent: apply_patch file edits, MCP tool calls, prompt DLP, tool-output DLP, and the Codex IDE extension and desktop app\)/);
    await expect(answer.getByRole("link", { name: "the features page" })).toHaveAttribute("href", "/features#supported-agents");
    await expect(answer.locator("code")).toHaveText(["cagis install --agent <id>", "cagis install --all-agents"]);
    await expect(answer).toContainText(/in beta[^.]*not yet tested against the live agent/i);
    await expect(answer).toContainText(`${BETA_AGENTS.length} more are in beta`);
    for (const a of BETA_AGENTS) await expect(answer).toContainText(a.name);
    await expect(answer).toContainText(/differs by agent/i);
    await expect(answer).toContainText(/deny-only/i);
    await expect(answer).toContainText(/no prompt or tool-output DLP/i);
    await expect(answer).toContainText("cagis install --agent <id>");
    await expect(answer).toContainText("cagis install --all-agents");
  });

  test("answers the questions a self-hoster asks — including that there is no paid edition", async ({ page }) => {
    const faq = page.locator("#faq");
    await expect(faq.getByRole("heading", { name: "Is CAGIS really free?" })).toBeVisible();
    await expect(faq.getByRole("heading", { name: "Is there a paid or enterprise edition?" })).toBeVisible();
    await expect(faq.getByRole("heading", { name: "Is there a hosted version?" })).toBeVisible();
    await expect(faq).toContainText(/one edition/i);
  });

  test("points to the community: issues, discussions, contributing, security", async ({ page }) => {
    const community = page.locator("#community");
    await expect(community.getByRole("link", { name: /Discussions/ })).toHaveAttribute("href", `${REPO}/discussions`);
    await expect(community.getByRole("link", { name: /Issues/ })).toHaveAttribute("href", `${REPO}/issues`);
    await expect(community.getByRole("link", { name: /Contributing/ })).toHaveAttribute("href", `${REPO}/blob/main/CONTRIBUTING.md`);
    await expect(community.getByRole("link", { name: /Security policy/ })).toHaveAttribute("href", `${REPO}/blob/main/SECURITY.md`);
  });
});

test.describe("contact page", () => {
  test("offers only channels that reach the maintainers — community, issues and email", async ({ page }) => {
    await page.goto("/contact");
    const main = page.locator("main");
    await expect(main.getByRole("link", { name: /GitHub Discussions/ })).toHaveAttribute("href", `${REPO}/discussions`);
    await expect(main.getByRole("link", { name: /Open an issue/ })).toHaveAttribute("href", `${REPO}/issues`);
    await expect(main.getByRole("link", { name: "admin@cagis.ai" })).toHaveAttribute("href", "mailto:admin@cagis.ai");
    // The dashboard lives on the operator's own server — the public site must not imply a cagis.ai account.
    await expect(main.getByRole("link", { name: "Log in to this server" })).toHaveAttribute("href", "/login");
    await expect(main).not.toContainText(/your workspace/i);
  });

  test("has no message form: this site runs on every self-hosted server, where a form's messages would go unread", async ({ page }) => {
    // A form here posted to the HOSTING server's own API and was stored in a table nothing displays — on a
    // self-hosted copy the message never reached the CAGIS maintainers. The channels above do.
    let posted = false;
    await page.route("**/v1/contact", (route) => { posted = true; return route.abort(); });
    await page.goto("/contact");
    await expect(page.locator("main form")).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText(/send (the team )?a message|message received/i);
    expect(await page.locator('meta[name="description"]').getAttribute("content")).not.toMatch(/send the team a message/i);
    expect(posted).toBe(false);
  });
});
