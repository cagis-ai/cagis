import { test, expect, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AGENT_IDS as RECORDED_AGENT_IDS } from "../lib/agents";
import { SUPPORTED_AGENTS, listOf, namesAndMore, type SupportedAgent } from "../lib/supported-agents";

// e2e — which coding agents the public site says CAGIS governs, and how honestly it says it. The endpoint
// gate ships one adapter per agent (plugin/hooks/agent-<id>.mjs). Two are stable; the rest are beta: built
// from each vendor's hook documentation and not yet tested against the live agent, with capabilities that
// differ by agent (most cannot show an approval prompt, some have no prompt or tool-output DLP). These specs
// keep the site from overstating that: every beta agent carries a beta mark wherever it is named, a stable
// agent's capabilities that were never tested against the live agent are marked beta too, and the page that
// lists them says what each one enforces.

const PAGES = ["/", "/features", "/how-it-works", "/open-source", "/about", "/contact"];
const BETA_NOTE = /not yet tested against the live agent/i;

// The ids the API attributes decisions to but that are not endpoint adapters (lib/agents.ts mirrors the API).
const SERVER_ONLY = ["mcp-gateway", "other"];

// The word a page uses when it names each beta agent in running text. Keyed by id so a new beta agent fails
// the "covers every beta agent" test below until its name is added here.
const MENTION: Record<string, string> = {
  cursor: "Cursor",
  copilot: "Copilot",
  "gemini-cli": "Gemini CLI",
  antigravity: "Antigravity",
  devin: "Devin",
  windsurf: "Windsurf",
  droid: "Droid",
  junie: "Junie",
  auggie: "Auggie",
  kiro: "Kiro",
  cline: "Cline",
};

const beta = SUPPORTED_AGENTS.filter((a) => a.status === "beta");
const stable = SUPPORTED_AGENTS.filter((a) => a.status === "stable");
const byId = (id: string) => SUPPORTED_AGENTS.find((a) => a.id === id)!;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The plugin this site describes. By default that is THIS checkout's plugin/ — the code a deployment of this
// tree actually serves (the web build copies ../../../plugin/install.sh to /install.sh) — so the cross-checks
// below FAIL, never skip, while the site lists adapters that the tree does not ship. The site change must not
// reach main before the plugin's adapters do, and those reach installed endpoints only through a signed
// self-update release (CLAUDE.md §7). CAGIS_PLUGIN_DIR points the checks at another checkout (e.g. the unmerged
// plugin branch) for a pre-merge run; it does not make the default gate green.
const PLUGIN_DIR = process.env.CAGIS_PLUGIN_DIR || resolve(__dirname, "../../../../plugin");
const REGISTRY = join(PLUGIN_DIR, "hooks/agent-registry.mjs");
const INSTALLER = join(PLUGIN_DIR, "install.sh");
const CLI = join(PLUGIN_DIR, "hooks/cagis.mjs");
const FIXTURES = join(PLUGIN_DIR, "hooks/fixtures/agents");
const missing = (what: string) =>
  `${what} is missing from ${PLUGIN_DIR}: lib/supported-agents.ts lists ${SUPPORTED_AGENTS.length} agents that the plugin in this tree ` +
  "does not ship. Land the plugin's multi-agent adapters on main (and publish their signed release) before this site change, " +
  "or set CAGIS_PLUGIN_DIR to a plugin checkout for a pre-merge check.";

async function loadRegistry() {
  expect(existsSync(REGISTRY), missing("plugin/hooks/agent-registry.mjs")).toBe(true);
  return import(pathToFileURL(REGISTRY).href);
}

type Caps = { approval: { ask: boolean; readOnly?: string[] }; prompt: { block?: boolean } | null; output: { rewrite: boolean | string } | null };
const outputLevel = (caps: Caps): SupportedAgent["outputDlp"] => {
  if (!caps.output) return "none";
  if (caps.output.rewrite === true) return "redacted";
  if (caps.output.rewrite === "mcp-only") return "mcp-only";
  return "unconfirmed"; // sent, but the adapter does not claim the agent applies it
};

test.describe("the supported-agents list (lib/supported-agents.ts)", () => {
  test("covers every agent the API attributes decisions to, except server-only ids, in the API's order", () => {
    expect(SUPPORTED_AGENTS.map((a) => a.id)).toEqual(RECORDED_AGENT_IDS.filter((id) => !SERVER_ONLY.includes(id)));
  });

  test("exactly Claude Code and Codex are stable; every other agent is beta", () => {
    expect(stable.map((a) => a.id)).toEqual(["claude-code", "codex"]);
    expect(beta.length).toBe(SUPPORTED_AGENTS.length - 2);
    for (const a of SUPPORTED_AGENTS) expect(["stable", "beta"]).toContain(a.status);
  });

  test("every beta agent has the word pages use to name it", () => {
    expect(Object.keys(MENTION).sort()).toEqual(beta.map((a) => a.id).sort());
    for (const a of beta) expect(a.name).toContain(MENTION[a.id]);
  });

  test("says what CAGIS enforces on each agent, and why where it is limited", () => {
    for (const a of SUPPORTED_AGENTS) {
      expect(a.surface.trim().length, `${a.id} surface`).toBeGreaterThan(2);
      expect(a.gated.trim().length, `${a.id} gated`).toBeGreaterThan(10);
    }
    // Not one shape for all: the list must carry the differences the adapters declare.
    expect(SUPPORTED_AGENTS.some((a) => !a.ask)).toBe(true);
    expect(SUPPORTED_AGENTS.some((a) => !a.promptDlp)).toBe(true);
    expect(SUPPORTED_AGENTS.some((a) => a.outputDlp === "none")).toBe(true);
    // "most are deny-only", as every page puts it, has to stay true of the beta agents.
    expect(beta.filter((a) => !a.ask).length * 2).toBeGreaterThan(beta.length);
  });

  test("compact lists name each agent by the surface CAGIS governs", () => {
    for (const a of SUPPORTED_AGENTS) {
      expect(a.shortName.trim().length, `${a.id} shortName`).toBeGreaterThan(2);
      if (a.status === "beta") expect(a.shortName, a.id).toContain(MENTION[a.id]);
      // An adapter that governs only a CLI says so even in a chip: a bare "Copilot", "Junie" or "Kiro" reads as
      // the IDE product, which the adapter documents as NOT governed.
      if (/\bCLI\b/.test(a.surface) && !/\band\b/.test(a.surface)) expect(a.shortName, a.id).toMatch(/\bCLI\b/);
    }
    for (const id of ["copilot", "junie", "kiro", "auggie"]) expect(byId(id).shortName, id).toMatch(/\bCLI\b/);
  });

  test("a stable agent's capabilities that were never tested against the live agent are marked beta", () => {
    // Codex is stable for its shell gate; its apply_patch / MCP gating and its prompt and tool-output DLP are new,
    // written from the Codex source, and their hook payloads are synthetic (fixtures/agents/codex/README.md).
    const codex = byId("codex");
    expect(codex.gated).toMatch(/shell/i);
    expect(codex.gated).not.toMatch(/apply_patch|MCP/);
    expect(codex.betaParts?.gated).toMatch(/apply_patch/);
    expect(codex.betaParts?.gated).toMatch(/MCP/);
    expect(codex.betaParts?.prompt).toBe(true);
    expect(codex.betaParts?.output).toBe(true);
    expect(byId("claude-code").betaParts).toBeUndefined();
    // A beta agent is beta as a whole: no part of it is singled out.
    for (const a of beta) expect(a.betaParts, a.id).toBeUndefined();
  });

  test("a cell keeps the caveat its adapter documents", () => {
    expect(byId("cursor").promptNote).toMatch(/next turn/i);   // a blocked prompt may still reach the model
    expect(byId("cursor").promptNote).toMatch(/headless/i);    // cursor-agent -p runs no beforeSubmitPrompt
    expect(byId("copilot").outputNote).toMatch(/successful tool calls only/i); // postToolUse fires only on success
    // agent-devin.mjs: Devin Local is the harness bundled in Devin Desktop (formerly Windsurf); the CLI never was.
    expect(byId("devin").surface).toMatch(/Devin Desktop, formerly Windsurf/);
  });

  test("listOf and namesAndMore join names in plain English", () => {
    expect(listOf([])).toBe("");
    expect(listOf(["A"])).toBe("A");
    expect(listOf(["A", "B"])).toBe("A and B");
    expect(listOf(["A", "B", "C"])).toBe("A, B and C");
    expect(namesAndMore([], 3)).toBe("");
    expect(namesAndMore(["A", "B"], 3)).toBe("A and B");
    expect(namesAndMore(["A", "B", "C"], 3)).toBe("A, B and C"); // never "… and 0 more"
    expect(namesAndMore(["A", "B", "C", "D"], 3)).toBe("A, B, C and 1 more");
    expect(namesAndMore(["A", "B", "C", "D", "E"], 3)).toBe("A, B, C and 2 more");
  });
});

test.describe("the list restates the plugin this tree ships (fail closed, never skipped)", () => {
  test("the plugin's adapter registry is in this tree", () => {
    expect(existsSync(REGISTRY), missing("plugin/hooks/agent-registry.mjs")).toBe(true);
  });

  test("matches the adapter registry: names, status, approval, prompt and output DLP", async () => {
    const reg = await loadRegistry();
    const shipped = (reg.AGENT_IDS as string[]).filter((id) => reg.ADAPTERS[id].status !== "planned");
    expect(SUPPORTED_AGENTS.map((a) => a.id)).toEqual(shipped);
    for (const a of SUPPORTED_AGENTS) {
      const adapter = reg.ADAPTERS[a.id];
      expect(a.name, `${a.id} label`).toBe(adapter.label);
      expect(a.status, `${a.id} status`).toBe(adapter.status);
      expect(a.ask, `${a.id} ask`).toBe(adapter.caps.approval.ask === true);
      expect(a.promptDlp, `${a.id} prompt DLP`).toBe(adapter.caps.prompt?.block === true);
      expect(a.outputDlp, `${a.id} output DLP`).toBe(outputLevel(adapter.caps));
      // caps.approval.readOnly: native reads the gate allows without a policy call (as Claude Code never gates
      // reads). Such a row must not say reads are gated, and an "Every tool …" row says which reads skip it.
      if (adapter.caps.approval.readOnly?.length) {
        expect(a.gated, `${a.id} gated: native reads skip the policy`).not.toMatch(/reads?( and searches)? included/i);
        if (/^Every\b/.test(a.gated)) expect(a.gated, `${a.id} gated: say which reads skip the policy`).toMatch(/\bexcept\b|reads?[^.]*without a policy check/i);
      }
    }
  });

  test("each cell keeps the caveats its adapter documents", async () => {
    const reg = await loadRegistry();
    // [what an adapter's docs say, the note that must then carry it, what the note must say]
    const CAVEATS: [RegExp, "askNote" | "promptNote" | "outputNote" | "gated", RegExp][] = [
      [/fires only (on success|after a successful)/i, "outputNote", /successful tool calls only/i],
      [/may still reach the model on the next turn/i, "promptNote", /next turn/i],
      [/headless [^.;]*does not run beforeSubmitPrompt/i, "promptNote", /headless/i],
      [/prompt DLP only blocks in [^.;]*report-only/i, "promptNote", /report-only/i],
      [/ask is interactive only/i, "askNote", /deny/i],
      // Codex: typing into a shell that is already running is not gated, and the /hooks trust review comes back
      // whenever CAGIS changes the hooks (so it is not "one-time").
      [/not gated: write_stdin/i, "gated", /already running/i],
      [/again after CAGIS changes them/i, "gated", /again whenever CAGIS changes them/i],
      // Who can switch the hooks off, or which runs skip them, when the adapter documents it plainly.
      [/disableAllHooks/i, "gated", /disableAllHooks/],                                   // Copilot: any repository
      [/hooksDisabled: true in a repository/i, "gated", /repository/i],                   // Droid
      [/trusted project.s \.gemini\/settings\.json can turn hooks off/i, "gated", /trusted project/i],
      [/untrusted folders run no settings hooks/i, "gated", /untrusted folders/i],       // Gemini
      [/hooks do not run in Restricted Mode/i, "gated", /Restricted Mode/],              // Devin
      [/--workspace-trust=untrusted/i, "gated", /untrusted workspace/i],                  // Kiro
      [/headless `--no-interactive` run that names no harness/i, "gated", /headless/i],   // Kiro: V2 by default
      [/--config-default-locations false/i, "gated", /default config/i],                  // Junie
      [/Cline CLI runs none under --yolo/i, "gated", /yolo/i],
      [/Enable Hooks setting is off/i, "gated", /Enable Hooks/],
      // What the gate is not known to see, and where the agent may ignore it.
      [/inside a Task subagent.s session are not documented to reach/i, "gated", /Task sub-agent/i], // Droid
      [/web tools before Cursor 3\.35/i, "gated", /3\.35/],
      [/version floors are not checked/i, "gated", /1\.5\.30/],                           // Antigravity
      // Prompt and output DLP gaps.
      [/prompt is already in the conversation history/i, "promptNote", /history/i],      // Antigravity
      [/under ACP only[^.;]*no prompt or output DLP/i, "outputNote", /ACP/],             // Junie
    ];
    let applied = 0;
    for (const a of SUPPORTED_AGENTS) {
      const d = reg.ADAPTERS[a.id].docs;
      const docs = [d.coverage, ...d.limits].join("\n");
      for (const [said, field, note] of CAVEATS) {
        if (!said.test(docs)) continue;
        applied++;
        expect(a[field] ?? "", `${a.id} ${field}: its adapter documents ${said}`).toMatch(note);
      }
    }
    expect(applied).toBeGreaterThanOrEqual(CAVEATS.length); // every caveat is still documented somewhere
  });

  test("a stable agent whose hook payloads were synthesized from docs marks its new capabilities beta", async () => {
    const reg = await loadRegistry();
    let synthetic = 0;
    for (const a of stable) {
      const readme = join(FIXTURES, a.id, "README.md");
      if (!existsSync(readme) || !/synthetic-from-docs/i.test(readFileSync(readme, "utf8"))) continue;
      synthetic++;
      const caps = reg.ADAPTERS[a.id].caps;
      expect(a.betaParts?.prompt ?? false, `${a.id} prompt DLP`).toBe(!!caps.prompt);
      expect(a.betaParts?.output ?? false, `${a.id} tool-output DLP`).toBe(!!caps.output);
      expect(a.betaParts?.gated, `${a.id} tools gated beyond the shell`).toBeTruthy();
      // Only the CLI's payloads were checked (the README lists the IDE extension and desktop app as unverified),
      // so the surface the stable claim covers is the CLI, and the others are named as untested.
      if (/IDE extension and the desktop app/i.test(readFileSync(readme, "utf8"))) {
        expect(a.surface, `${a.id} surface`).toMatch(/\bCLI\b/);
        expect(a.surface, `${a.id} surface`).toMatch(/IDE extension and desktop app[^.]*not yet tested against the live agent/);
      }
    }
    expect(synthetic, "Codex's fixtures are synthetic; this guard must find them").toBeGreaterThanOrEqual(1);
  });

  test("the installer and the CLI accept every flag the site tells people to pass", async ({ page }) => {
    expect(existsSync(INSTALLER), missing("plugin/install.sh")).toBe(true);
    expect(existsSync(CLI), missing("plugin/hooks/cagis.mjs")).toBe(true);
    const installer = readFileSync(INSTALLER, "utf8");
    const cli = readFileSync(CLI, "utf8");
    const installerFlags = new Set<string>();
    const cliFlags = new Set<string>();
    for (const path of PAGES) {
      await page.goto(path);
      const found = await page.locator("main").evaluate((main) => {
        const text = (main as HTMLElement).innerText;
        const cli = new Set<string>();
        for (const m of text.matchAll(/cagis install((?:\s+--[a-z][a-z-]*(?:[= ]<[^>]+>)?)+)/g)) for (const f of m[1].match(/--[a-z][a-z-]*/g) ?? []) cli.add(f);
        // Flags in a sentence about the endpoint installer (install.sh) — `cagis install …` is the CLI, above.
        const inst = new Set<string>();
        for (const el of main.querySelectorAll("p, li, dd, td")) {
          const t = (el as HTMLElement).innerText;
          if (!/install\.sh|installer/i.test(t)) continue;
          for (const f of t.replace(/cagis install[^.;()]*/g, "").match(/(?<![\w-])--[a-z][a-z-]*/g) ?? []) inst.add(f);
        }
        return { cli: [...cli], installer: [...inst] };
      });
      found.cli.forEach((f) => cliFlags.add(f));
      found.installer.forEach((f) => installerFlags.add(f));
    }
    // The site does advertise these — otherwise this test checks nothing.
    expect([...installerFlags]).toContain("--all-agents");
    expect([...cliFlags]).toEqual(expect.arrayContaining(["--agent", "--all-agents"]));
    const rejected = [...installerFlags].filter((f) => !new RegExp(`^\\s*${escapeRe(f)}\\)`, "m").test(installer));
    expect(rejected, `${INSTALLER} rejects these flags ("unknown option")`).toEqual([]);
    const unparsed = [...cliFlags].filter((f) => !new RegExp(`["'\`]${escapeRe(f)}["'\`=]`).test(cli));
    expect(unparsed, `${CLI} does not parse these flags`).toEqual([]);
    // "The endpoint installer wires Claude Code, and Codex if it is installed" (main's installer wires Codex unless --no-codex).
    expect(/Codex if it is installed/.test(installer), `${INSTALLER} does not wire Codex only when it is installed`).toBe(true);
  });
});

test.describe("/features lists the supported agents and what differs between them", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/features#supported-agents");
  });

  const table = (page: Page) => page.locator("#supported-agents").getByRole("table", { name: /supported coding agents/i });

  test("one row per supported agent, in order, each with its status", async ({ page }) => {
    const rows = table(page).locator("tbody tr");
    await expect(rows).toHaveCount(SUPPORTED_AGENTS.length);
    for (const [i, a] of SUPPORTED_AGENTS.entries()) {
      const row = rows.nth(i);
      await expect(row.getByRole("rowheader")).toContainText(a.name);
      await expect(row.getByRole("cell").first()).toHaveText(a.status === "beta" ? "Beta" : "Stable");
    }
  });

  test("each row shows the agent's install flag, approval mode, prompt DLP and tool-output DLP", async ({ page }) => {
    const rows = table(page).locator("tbody tr");
    for (const [i, a] of SUPPORTED_AGENTS.entries()) {
      const row = rows.nth(i);
      await expect(row.getByRole("rowheader")).toContainText(`--agent ${a.id}`);
      const [approval, prompt, output] = [1, 2, 3].map((c) => row.getByRole("cell").nth(c));
      await expect(approval, `${a.id} approval`).toContainText(a.ask ? /allow, ask or deny/i : /deny-only/i);
      if (!a.ask) await expect(approval).toContainText(/ask is enforced as deny/i);
      await expect(prompt, `${a.id} prompt DLP`).toContainText(a.promptDlp ? /^blocks/i : /^none/i);
      const out = { redacted: /^redacted/i, "mcp-only": /^MCP results only/i, unconfirmed: /^sent, unconfirmed/i, none: /^none/i }[a.outputDlp];
      await expect(output, `${a.id} output DLP`).toContainText(out);
      if (a.promptNote) await expect(prompt).toContainText(a.promptNote);
      if (a.outputNote) await expect(output).toContainText(a.outputNote);
    }
  });

  test("a stable agent's untested capabilities carry a beta mark in its row; its tested ones don't", async ({ page }) => {
    const rows = table(page).locator("tbody tr");
    for (const [i, a] of stable.map((s) => [SUPPORTED_AGENTS.indexOf(s), s] as const)) {
      const [prompt, output, gated] = [2, 3, 4].map((c) => rows.nth(i).getByRole("cell").nth(c));
      for (const [cell, isBeta, what] of [[prompt, a.betaParts?.prompt, "prompt DLP"], [output, a.betaParts?.output, "tool-output DLP"], [gated, !!a.betaParts?.gated, "gated tools"]] as const) {
        if (isBeta) {
          await expect(cell, `${a.id} ${what}`).toContainText(/\bbeta\b/i);
          await expect(cell, `${a.id} ${what}`).toContainText(BETA_NOTE);
        } else {
          await expect(cell, `${a.id} ${what}`).not.toContainText(/\bbeta\b/i);
        }
      }
      if (a.betaParts?.gated) await expect(gated).toContainText(a.betaParts.gated);
    }
  });

  test("says what beta means, and how to wire each agent", async ({ page }) => {
    const section = page.locator("#supported-agents");
    await expect(section).toContainText(/built from each vendor's (published )?hook documentation/i);
    await expect(section).toContainText(BETA_NOTE);
    await expect(section).toContainText("cagis install --agent <id>");
    await expect(section).toContainText("cagis install --all-agents");
  });

  test("records the agent on every decision — as the endpoint reports it — and the audit trail filters by it", async ({ page }) => {
    // The agent id is self-asserted by the client (platform/apps/api/src/common/agent-source.ts: ATTRIBUTION ONLY).
    await expect(page.locator("main")).toContainText(/coding agent the endpoint reports \(self-reported/i);
    await expect(page.locator("main")).toContainText(/filter(s|ed)? (it )?by agent/i);
  });

  test("the Codex DLP sentence marks what is not yet tested against the live agent", async ({ page }) => {
    await expect(page.locator("main")).toContainText(/For Codex, a secret in shell or MCP output[^.]*redacted text[^.;]*in beta, not yet tested against the live agent/);
  });

  test("the policy-push card does not promise instant DLP rollouts", async ({ page }) => {
    // Gate decisions ask the server each time, but DLP settings are cached on the endpoint and refresh at
    // session start or on `cagis sync` — and Codex has no session-start hook (agent-codex.mjs docs.limits).
    const card = page.getByRole("heading", { name: "Central policy push" }).locator("xpath=..");
    await expect(card).not.toContainText(/instant|no per-machine drift/i);
    await expect(card).toContainText(/cagis sync/);
    await expect(card).toContainText(/Codex/);
  });

  test("the one-command card says which flag wires the beta agents", async ({ page }) => {
    const card = page.getByRole("heading", { name: "Deployed in one command" }).locator("xpath=ancestor::div[contains(@class,'rounded-2xl')][1]");
    const text = await card.innerText();
    // A bare `curl … | sh` wires Claude Code (+ Codex): a beta pill next to it must name the flag that wires the rest.
    expect(text).toMatch(/\bbeta\b/i);
    expect(text).toMatch(/in beta with --all-agents/i);
  });

  test("at phone width the table scrolls from the keyboard and keeps each row's agent in view", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/features#supported-agents");
    const region = page.getByRole("region", { name: "Supported agents" });
    await expect(region).toHaveAttribute("tabindex", "0"); // focusable even where scrollers aren't (Safari)
    await expect(region.getByRole("table")).toHaveCount(1);
    await region.focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
    await expect.poll(() => region.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    // Scrolled all the way to the DLP and "What is gated" columns, each row still shows which agent it is.
    await region.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    const box = (await region.boundingBox())!;
    for (const i of [0, SUPPORTED_AGENTS.length - 1]) {
      const head = (await region.locator("tbody tr").nth(i).getByRole("rowheader").boundingBox())!;
      expect(head.x, `row ${i} agent column scrolled away`).toBeGreaterThanOrEqual(box.x - 1);
      expect(head.x + head.width).toBeLessThanOrEqual(box.x + box.width + 1);
    }
  });

  test("at desktop width the agents card does not stretch its row past its neighbours", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/features");
    // The row is equal-height, so the card with the most text sets every card's height. Some slack is normal
    // across the site; the defect was the supported-agents card (the first) running ~200px past the rest.
    const content = await page.locator("#agents").evaluate((sec) => {
      const grid = sec.querySelector(".grid")!;
      return [...grid.children].map((card) => {
        const r = card.getBoundingClientRect();
        const last = card.lastElementChild!.getBoundingClientRect();
        return Math.round(last.bottom - r.top + parseFloat(getComputedStyle(card).paddingBottom));
      });
    });
    expect(content).toHaveLength(4);
    const [agents, ...rest] = content;
    expect(agents, `content heights: ${content.join(", ")}px`).toBeLessThanOrEqual(Math.max(...rest) + 24); // ≤ one line taller
  });
});

test.describe("beta agents are marked wherever they are named", () => {
  for (const path of PAGES) {
    test(`${path}: every mention of a beta agent sits next to a beta mark`, async ({ page }) => {
      await page.goto(path);
      const words = beta.map((a) => MENTION[a.id]);
      // For each text node in <main> that names a beta agent, the nearest paragraph / list item / table row /
      // heading around it must say "beta" — so a name can't be listed as supported without its status.
      const found = await page.locator("main").evaluate((main, words) => {
        const out: { word: string; text: string; ok: boolean }[] = [];
        const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode as Text;
          for (const word of words) {
            if (!new RegExp(`\\b${word}\\b`).test(node.data)) continue;
            const scope = (node.parentElement?.closest("p, li, tr, dd, h1, h2, h3, h4, figcaption") ?? node.parentElement) as HTMLElement | null;
            // innerText, not textContent: it separates table cells and blocks the way they are seen, so a
            // "Beta" cell doesn't fuse with the cell before it ("cursorBeta") and slip past \b.
            const text = (scope?.innerText ?? "").replace(/\s+/g, " ").trim();
            out.push({ word, text: text.slice(0, 160), ok: /\bbeta\b/i.test(text) });
          }
        }
        return out;
      }, words);
      expect(found.filter((f) => !f.ok), "beta agents named without a beta mark").toEqual([]);
      if (found.length) await expect(page.locator("main")).toContainText(BETA_NOTE);

      // …and the same holds for the tags a search result is built from.
      for (const tag of [await page.title(), (await page.locator('meta[name="description"]').getAttribute("content")) ?? ""]) {
        if (words.some((w) => new RegExp(`\\b${w}\\b`).test(tag))) expect(tag).toMatch(/\bbeta\b/i);
      }
      // The keywords tag is a list: each keyword that names a beta agent says beta itself.
      const keywords = ((await page.locator('meta[name="keywords"]').getAttribute("content")) ?? "").split(",").map((k) => k.trim());
      const unmarked = keywords.filter((k) => words.some((w) => new RegExp(`\\b${w}\\b`).test(k)) && !/\bbeta\b/i.test(k));
      expect(unmarked, "keywords naming a beta agent without a beta mark").toEqual([]);
    });

    test(`${path}: Codex's untested capabilities are never stated without a beta mark`, async ({ page }) => {
      await page.goto(path);
      const text = await page.locator("main").innerText();
      const sentences = text.split(/\n+/).flatMap((block) => block.split(/(?<=[.!?])\s+(?=[A-Z])/));
      const unmarked = sentences.filter((s) => /\bCodex\b/.test(s) && /apply_patch|applies a patch|\bMCP (tools?|calls?|results?|output)\b|redact|prompt DLP|output DLP/i.test(s) && !/\bbeta\b/i.test(s));
      expect(unmarked).toEqual([]);
    });

    test(`${path}: a page that says "beta" says what it means and links the table`, async ({ page }) => {
      await page.goto(path);
      const main = page.locator("main");
      const text = await main.innerText();
      if (!/\bbeta\b/i.test(text)) return; // nothing to explain on this page
      expect(text).toMatch(BETA_NOTE);
      if (path !== "/features") await expect(main.locator('a[href="/features#supported-agents"]').first()).toBeVisible();
    });
  }

  test("the home page names the stable agents and the beta ones, each beta one badged, and links to the full table", async ({ page }) => {
    await page.goto("/");
    const list = page.getByRole("list", { name: /agents in beta/i });
    await expect(list.getByRole("listitem")).toHaveCount(beta.length);
    for (const [i, a] of beta.entries()) await expect(list.getByRole("listitem").nth(i)).toHaveText(new RegExp(`^${escapeRe(a.shortName)}\\s*beta$`, "i"));
    const stableList = page.getByRole("list", { name: /stable agents/i });
    await expect(stableList.getByRole("listitem")).toHaveText(stable.map((a) => a.shortName));
    await expect(page.locator("main").getByRole("link", { name: /what each agent enforces/i })).toHaveAttribute("href", "/features#supported-agents");
  });

  test("the home hero names beta agents by the surface CAGIS governs, and scopes its absolute claims", async ({ page }) => {
    await page.goto("/");
    const lead = page.locator("main p", { hasText: "open-source control plane for AI coding agents" }).first();
    await expect(lead).toContainText(`in beta, ${namesAndMore(beta.map((a) => a.shortName), 3)}`);
  });

  // "every risky action is evaluated … secrets are tokenized" holds for Claude Code, not for every agent: Auggie
  // has no prompt or output DLP, Cursor does not gate file reads. Both heroes put it in the lead paragraph.
  for (const [path, lead] of [["/", "open-source control plane for AI coding agents"], ["/how-it-works", "sits on the endpoint"]]) {
    test(`${path}: the hero scopes its absolute claims to Claude Code`, async ({ page }) => {
      await page.goto(path);
      const text = (await page.locator("main p", { hasText: lead }).first().innerText()).replace(/\s+/g, " ");
      expect(text).toMatch(/On Claude Code, every risky action/);
      expect(text).toMatch(/differs by agent/);
      expect(text).not.toMatch(/(^|[.!?] )Every risky action/);
    });
  }

  // Claims that hold on Claude Code but not on every agent the page names. A sentence that makes one names
  // Claude Code (or says it depends on the agent's hooks), so it can't be read as covering all of them.
  const CLAUDE_CODE_ONLY = [
    /every risky action[^.]*\b(scanned|evaluated)\b/i,
    /secrets? typed into a prompt is blocked/i,
    /block(s|ing) secrets (in prompts|before they are sent)/i,
    /can't read a secret/i,
    /tokeniz\w* secrets? before (they|it) leaks?/i,
  ];
  for (const path of PAGES) {
    test(`${path}: a claim that holds only on Claude Code says so`, async ({ page }) => {
      await page.goto(path);
      const text = await page.locator("main").innerText();
      const sentences = text.split(/\n+/).flatMap((block) => block.split(/(?<=[.!?])\s+(?=[A-Z])/));
      const unscoped = sentences.filter((s) => CLAUDE_CODE_ONLY.some((re) => re.test(s)) && !/Claude Code|where the agent's hooks allow/.test(s));
      expect(unscoped, "Claude-Code-only claims stated for every agent").toEqual([]);
      expect(text).not.toMatch(/intercepts every agent action/i); // not even Claude Code gates its reads
    });

    test(`${path}: a page that says the installer wires Codex says Codex needs its hooks trusted in /hooks`, async ({ page }) => {
      await page.goto(path);
      // Codex runs new or changed user hooks only after the user trusts them in /hooks (agent-codex.mjs
      // docs.limits; the installer prints "until then it is NOT governed"), so install copy can't promise that
      // every wired agent is governed after a restart or "from first run".
      const text = await page.locator("main").innerText();
      expect(text).not.toMatch(/now governed|governing from first run|starts governing on first run/i);
      if (!/Codex if (it is )?installed/i.test(text)) return;
      // Outside the table: the Codex row says it too, but the install instructions are where people read it.
      const prose = await page.locator("main").evaluate((main) =>
        [...main.querySelectorAll("p, li, dd")].map((el) => (el as HTMLElement).innerText.replace(/\s+/g, " ")).join("\n"));
      expect(prose).toMatch(/trust[^.]*\/hooks/i);
    });

    test(`${path}: "ask defers to the agent's own prompt" always says what deny-only agents do`, async ({ page }) => {
      await page.goto(path);
      // Most agents cannot show an approval prompt from a hook (Codex and most beta agents are deny-only), so a
      // block promising the agent's own prompt also says that an ask becomes a deny there.
      const blocks = await page.locator("main").evaluate((main) =>
        [...main.querySelectorAll("p, li, dd")].map((el) => (el as HTMLElement).innerText.replace(/\s+/g, " ")));
      const bare = blocks.filter((b) => /defers? to the agent's own (native )?(permission )?prompt/i.test(b) && !/enforced as a deny|an ask as a deny|a deny where it has none/i.test(b));
      expect(bare).toEqual([]);
    });
  }
});

test.describe("status badges are readable (WCAG AA, 4.5:1)", () => {
  for (const path of ["/", "/features"]) {
    test(`${path}: every Stable / Beta badge has enough contrast against what it sits on`, async ({ page }) => {
      await page.goto(path);
      const badges = await page.locator("main").evaluate((main) => {
        const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
        // The canvas composites colours the way the page does (alpha backgrounds, oklab, color-mix…).
        const paint = (color: string) => {
          ctx.fillStyle = "#010203";
          ctx.fillStyle = color;
          if (ctx.fillStyle === "#010203") throw new Error(`the canvas cannot parse ${color}`);
          ctx.fillRect(0, 0, 1, 1);
        };
        const px = () => [...ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)];
        const lum = (rgb: number[]) => {
          const [r, g, b] = rgb.map((c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const out: { text: string; ratio: number }[] = [];
        for (const el of main.querySelectorAll("*")) {
          if (el.children.length || !/^(stable|beta)$/i.test((el.textContent ?? "").trim())) continue;
          const chain: string[] = [];
          for (let n: Element | null = el; n; n = n.parentElement) chain.push(getComputedStyle(n).backgroundColor);
          paint("#ffffff");
          for (const bg of chain.reverse()) paint(bg);
          const bg = px();
          paint(getComputedStyle(el).color);
          const fg = px();
          const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
          out.push({ text: (el.textContent ?? "").trim(), ratio: Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100 });
        }
        return out;
      });
      expect(badges.length).toBeGreaterThan(0);
      expect(badges.filter((b) => b.ratio < 4.5), "badges below 4.5:1").toEqual([]);
    });
  }
});

test.describe("command flags stay whole on a phone", () => {
  for (const path of PAGES) {
    test(`${path}: no --flag in running text or inline code breaks across lines at 390px, and no markdown backticks show`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(path);
      const broken = await page.locator("main").evaluate((main) => {
        const nodes: { n: Text; start: number }[] = [];
        // Terminal blocks (<pre>, CommandBlock) wrap anywhere on purpose — a long command must never widen the
        // page — and their Copy button copies the exact text; what is checked here is text people read inline.
        const w = document.createTreeWalker(main, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement?.closest("pre") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
        let total = 0;
        while (w.nextNode()) { const n = w.currentNode as Text; nodes.push({ n, start: total }); total += n.data.length; }
        const text = nodes.map((x) => x.n.data).join("");
        const startAt = (off: number) => { const x = nodes.find((x) => off >= x.start && off < x.start + x.n.data.length)!; return [x.n, off - x.start] as const; };
        const endAt = (off: number) => { const x = nodes.find((x) => off > x.start && off <= x.start + x.n.data.length)!; return [x.n, off - x.start] as const; };
        const out: string[] = [];
        for (const m of text.matchAll(/(?<![\w-])--[a-z][a-z-]*[a-z]/g)) {
          const r = document.createRange();
          r.setStart(...startAt(m.index!));
          r.setEnd(...endAt(m.index! + m[0].length));
          const rects = [...r.getClientRects()].filter((x) => x.width > 0);
          if (!rects.length) continue; // not rendered (e.g. inside a closed menu)
          const tops = rects.map((x) => x.top);
          if (Math.max(...tops) - Math.min(...tops) > Math.min(...rects.map((x) => x.height)) / 2) out.push(m[0]);
        }
        return out;
      });
      expect(broken, "flags split across lines").toEqual([]);
      expect(await page.locator("main").innerText()).not.toContain("`");
    });
  }
});
