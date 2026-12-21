import { test, expect, type Page } from "@playwright/test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AGENT_IDS as RECORDED_AGENT_IDS } from "../lib/agents";
import { SUPPORTED_AGENTS, type SupportedAgent } from "../lib/supported-agents";

// e2e — which coding agents the public site says CAGIS governs, and how honestly it says it. The endpoint
// gate ships one adapter per agent (plugin/hooks/agent-<id>.mjs). Two are stable; the rest are beta: built
// from each vendor's hook documentation and not yet tested against the live agent, with capabilities that
// differ by agent (most cannot show an approval prompt, some have no prompt or tool-output DLP). These specs
// keep the site from overstating that: every beta agent carries a beta mark wherever it is named, and the
// page that lists them says what each one enforces.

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
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The plugin's adapter registry: the source of truth for what the endpoint ships. It arrives with the
// plugin's multi-agent release; until then this tree has no registry and the cross-check is skipped (with a
// reason in the report). CAGIS_AGENT_REGISTRY points it at another checkout, e.g. an unmerged plugin branch.
const REGISTRY = process.env.CAGIS_AGENT_REGISTRY || resolve(__dirname, "../../../../plugin/hooks/agent-registry.mjs");

type Caps = { approval: { ask: boolean }; prompt: { block?: boolean } | null; output: { rewrite: boolean | string } | null };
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
      expect(a.gated.trim().length, `${a.id} gated`).toBeGreaterThan(20);
    }
    // Not one shape for all: the list must carry the differences the adapters declare.
    expect(SUPPORTED_AGENTS.some((a) => !a.ask)).toBe(true);
    expect(SUPPORTED_AGENTS.some((a) => !a.promptDlp)).toBe(true);
    expect(SUPPORTED_AGENTS.some((a) => a.outputDlp === "none")).toBe(true);
  });

  test("matches the plugin's adapter registry: names, status, approval, prompt and output DLP", async () => {
    test.skip(!existsSync(REGISTRY), `no agent registry at ${REGISTRY} (set CAGIS_AGENT_REGISTRY to check another checkout)`);
    const reg = await import(pathToFileURL(REGISTRY).href);
    const shipped = (reg.AGENT_IDS as string[]).filter((id) => reg.ADAPTERS[id].status !== "planned");
    expect(SUPPORTED_AGENTS.map((a) => a.id)).toEqual(shipped);
    for (const a of SUPPORTED_AGENTS) {
      const adapter = reg.ADAPTERS[a.id];
      expect(a.name, `${a.id} label`).toBe(adapter.label);
      expect(a.status, `${a.id} status`).toBe(adapter.status);
      expect(a.ask, `${a.id} ask`).toBe(adapter.caps.approval.ask === true);
      expect(a.promptDlp, `${a.id} prompt DLP`).toBe(adapter.caps.prompt?.block === true);
      expect(a.outputDlp, `${a.id} output DLP`).toBe(outputLevel(adapter.caps));
    }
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
    }
  });

  test("says what beta means, and how to wire each agent", async ({ page }) => {
    const section = page.locator("#supported-agents");
    await expect(section).toContainText(/built from each vendor's (published )?hook documentation/i);
    await expect(section).toContainText(BETA_NOTE);
    await expect(section).toContainText("cagis install --agent <id>");
    await expect(section).toContainText("cagis install --all-agents");
  });

  test("records the agent on every decision: the audit trail is filterable by agent", async ({ page }) => {
    await expect(page.locator("main")).toContainText(/coding agent that made the call/i);
    await expect(page.locator("main")).toContainText(/filter(s|ed)? (it )?by agent/i);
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
    });
  }

  test("the home page names the stable agents and the beta ones, each beta one badged, and links to the full table", async ({ page }) => {
    await page.goto("/");
    const list = page.getByRole("list", { name: /agents in beta/i });
    await expect(list.getByRole("listitem")).toHaveCount(beta.length);
    for (const [i, a] of beta.entries()) await expect(list.getByRole("listitem").nth(i)).toHaveText(new RegExp(`^${escapeRe(a.name)}\\s*beta$`, "i"));
    const stableList = page.getByRole("list", { name: /stable agents/i });
    await expect(stableList.getByRole("listitem")).toHaveText(stable.map((a) => a.name));
    await expect(page.locator("main").getByRole("link", { name: /what each agent enforces/i })).toHaveAttribute("href", "/features#supported-agents");
  });
});
