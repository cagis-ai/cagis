import { test, expect, type Page } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AGENT_IDS as RECORDED_AGENT_IDS } from "../lib/agents";
import { SUPPORTED_AGENTS, betaPartsPhrase, listOf, namesAndMore, type SupportedAgent } from "../lib/supported-agents";
import { MENTION, mentionsOf } from "./beta-mentions";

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

const beta = SUPPORTED_AGENTS.filter((a) => a.status === "beta");
const stable = SUPPORTED_AGENTS.filter((a) => a.status === "stable");
const byId = (id: string) => SUPPORTED_AGENTS.find((a) => a.id === id)!;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A cell's sentences ("1.5.30" and "(policy.d)." stay whole: a sentence ends at a period followed by a space). */
const sentences = (text: string) => text.split(/(?<=\.)\s+/).filter(Boolean);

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

// The tool families the "What is gated" column names: [family, how a row names it, how an adapter's
// docs.coverage gate clause names it]. A row may name a family only if its adapter's gate covers it, and must
// name every family the gate covers (unless it says "Every tool …").
const FAMILIES: [string, RegExp, RegExp][] = [
  ["every tool", /^Every\b/, /\bon every (?:\w+ )?tool\b/i],
  ["shell commands", /\b(?:shell|terminal) commands\b/i, /shell|\bBash\b|terminal/i],
  ["file writes and edits", /\bfile (?:writes|edits|creates)\b/i, /\bwrit|\bedit|\bcreate/i],
  ["file deletes", /\bdeletes\b/i, /\bdelete/i],
  ["web fetches", /\bweb fetch/i, /web.?fetch|FetchUrl|read_url_content/i],
  ["sub-agents", /\bsub-agent/i, /[Ss]ub-?agent|\bTask\b/],
  ["MCP tools", /\bMCP\b/, /\bMCP\b/],
];
/** Where docs.coverage's gate clause ends: at "; prompt DLP …", "; no prompt DLP …" or "; prompt and output DLP …". */
const GATE_CLAUSE_END = /;\s*(?:no )?(?:prompt|tool-output|output)\b[^;]*\bDLP/i;

// The notes and the limits a row states, each tied to the phrase in its adapter's docs (coverage, limits,
// minVersion) that it restates: [the adapters whose docs say it, what the docs say, the field that must then
// carry it, what that field must say]. Every askNote / promptNote / outputNote, and every sentence of `gated`
// after the first (the limits; the first sentence is checked against docs.coverage by FAMILIES), must be tied
// here — so a note written without a source fails, and so does one whose source the plugin rewords or drops.
type Field = "askNote" | "promptNote" | "outputNote" | "gated" | "surface";
const CAVEATS: [string[], RegExp, Field, RegExp][] = [
  // Approval, prompt DLP and tool-output DLP notes.
  [["claude-code"], /gate \([^)]*\) with ask/, "askNote", /own permission prompt/],
  [["claude-code"], /2\.1\.121 \(tool-output rewrite\)/, "outputNote", /Claude Code 2\.1\.121 or later/],
  [["codex"], /the model receives the redacted text instead of the result/i, "outputNote", /redacted text instead of the result/],
  [["cursor"], /may still reach the model on the next turn/i, "promptNote", /next turn/i],
  [["cursor"], /headless [^.;]*does not run beforeSubmitPrompt/i, "promptNote", /headless/i],
  [["copilot"], /ask is interactive only/i, "askNote", /autopilot turns it into a deny/],
  [["copilot"], /a blocked prompt is replaced by a notice/i, "promptNote", /replaced by a notice/],
  [["copilot", "junie"], /fires only (on success|after a successful)/i, "outputNote", /successful tool calls only/i],
  [["gemini-cli"], /tool-output DLP replaces the whole result/i, "outputNote", /replaces the whole result/],
  [["antigravity"], /headless `agy -p`: force_ask cannot prompt and is denied/, "askNote", /denied in headless agy -p runs/],
  [["antigravity"], /prompt is already in the conversation history/i, "promptNote", /history/i],
  [["devin"], /tool-output redaction is best-effort and unverified/i, "outputNote", /not yet confirmed that Devin applies it/],
  [["junie"], /UserPromptSubmit fires only in the interactive TUI/, "promptNote", /interactive prompts only/],
  [["junie"], /under ACP only[^.;]*no prompt or output DLP/i, "outputNote", /none under ACP/],
  [["kiro"], /a blocked prompt may only show a warning/i, "promptNote", /may only warn/],
  [["cline"], /cancels the whole task/i, "askNote", /cancels the whole task/],
  [["cline"], /prompt DLP only blocks in [^.]*report-only/i, "promptNote", /report-only in the CLI/], // a ";" sits in between
  // What is not gated, who can switch the hooks off, and which runs skip them.
  [["codex"], /not gated: write_stdin/i, "gated", /not input typed into a shell that is already running/],
  [["codex"], /again after CAGIS changes them/i, "gated", /again whenever CAGIS changes them/],
  [["cursor"], /web tools before Cursor 3\.35/, "gated", /web fetches \(from Cursor 3\.35\)/],
  [["cursor"], /Not gated: file reads \(beforeReadFile is not wired\)/, "gated", /File reads[^.]*not gated/],
  [["cursor"], /hosted cloud agents/, "gated", /hosted cloud agents are not gated/],
  [["copilot"], /disableAllHooks/, "gated", /disableAllHooks/],
  [["copilot"], /cloud agent \(GitHub\.com\)/, "gated", /cloud agent on GitHub\.com is not governed/],
  [["gemini-cli"], /ACP \/ IDE mode \(gemini --acp\) fires no BeforeTool/, "gated", /ACP mode/],
  [["gemini-cli"], /untrusted folders run no settings hooks/i, "gated", /untrusted folders run no hooks/],
  [["gemini-cli"], /trusted project.s \.gemini\/settings\.json can turn hooks off/i, "gated", /trusted project's settings can switch the CAGIS hook off/],
  // A version a cell quotes is pinned with the version itself (in the docs phrase and the note), so a raised
  // floor fails here instead of leaving the old one on the site (see "every version a row quotes" below).
  [["antigravity"], /version floors are not checked: before CLI 1\.5\.30 \/ App 2\.41\.1 Antigravity has fail-open hook bugs/, "gated", /older than agy CLI 1\.5\.30 \/ App 2\.41\.1 have fail-open hook bugs/],
  [["antigravity"], /^agy CLI 1\.5\.30 \/ Antigravity App 2\.41\.1\b/m, "gated", /older than agy CLI 1\.5\.30 \/ App 2\.41\.1/], // docs.minVersion
  [["antigravity"], /not governed: Antigravity Web \/ Remote Agents/, "gated", /Antigravity Web and Remote Agents are not governed/],
  [["devin"], /hooks do not run in Restricted Mode/i, "gated", /\(Restricted Mode\) run no hooks/],
  [["devin"], /Devin Cloud sessions[^;]*not governed/, "gated", /Devin Cloud sessions are not governed/],
  [["windsurf"], /file reads \(pre_read_code\) are not gated/, "gated", /File reads[^.]*not gated/],
  [["windsurf"], /no hook exists for Cascade web search, URL reads/, "gated", /web search and URL reads are not gated/],
  [["droid"], /not gated: Read, LS, Glob, Grep, WebSearch/, "gated", /except the read-only ones \(Read, LS, Glob, Grep, WebSearch\)/],
  [["droid"], /inside a Task subagent.s session are not documented to reach/i, "gated", /Task sub-agent are not known to reach the gate/],
  [["droid"], /hooksDisabled: true in a repository/i, "gated", /a repository's settings can switch user hooks off/],
  [["junie"], /--config-default-locations false/, "gated", /skip the default config locations runs no CAGIS hook/],
  [["junie"], /JetBrains Junie IDE plugin is not governed/, "gated", /Junie plugin inside JetBrains IDEs is not governed/],
  [["auggie"], /IntelliJ extensions are not documented to run hooks/, "gated", /IDE extensions are not governed/],
  [["kiro"], /--workspace-trust=untrusted/, "gated", /untrusted workspace/],
  [["kiro"], /headless `--no-interactive` run that names no harness/, "gated", /headless run that does not pick V3/],
  [["kiro"], /V2-harness runs and the Kiro IDE \/ Web are not governed/, "gated", /V2-harness runs[^.]*the Kiro IDE and Kiro Web are not governed/],
  [["cline"], /Cline CLI runs none under --yolo/, "gated", /yolo mode/],
  [["cline"], /Enable Hooks setting is off/, "gated", /Enable Hooks setting is off/],
  // The product surface, where the docs name the one the adapter governs.
  [["copilot"], /CAGIS targets the Copilot CLI/, "surface", /^Copilot CLI$/],
  [["junie"], /only the Junie CLI \(TUI, -p, ACP\) runs hooks/, "surface", /^Junie CLI$/],
  [["auggie"], /only the Auggie CLI is governed/, "surface", /^Auggie CLI$/],
  [["kiro"], /Kiro CLI V3 harness only/, "surface", /^Kiro CLI \(V3 harness\)$/],
  [["cline"], /Windows is not wired/, "surface", /on macOS and Linux/],
  [["windsurf"], /a Devin Desktop pinned at 3\.8 or earlier/, "surface", /^Windsurf 3\.8 and earlier\b/],
];

test.describe("the supported-agents list (lib/supported-agents.ts)", () => {
  test("covers every agent the API attributes decisions to, except server-only ids, in the API's order", () => {
    expect(SUPPORTED_AGENTS.map((a) => a.id)).toEqual(RECORDED_AGENT_IDS.filter((id) => !SERVER_ONLY.includes(id)));
  });

  test("exactly Claude Code and Codex are stable; every other agent is beta", () => {
    expect(stable.map((a) => a.id)).toEqual(["claude-code", "codex"]);
    expect(beta.length).toBe(SUPPORTED_AGENTS.length - 2);
    for (const a of SUPPORTED_AGENTS) expect(["stable", "beta"]).toContain(a.status);
  });

  test("every beta agent has the word pages use to name it (e2e/beta-mentions.ts, shared by every spec that looks for one)", () => {
    expect(Object.keys(MENTION).sort()).toEqual(beta.map((a) => a.id).sort());
    for (const a of beta) expect(a.name).toContain(MENTION[a.id]);
    expect(mentionsOf(beta)).toEqual(beta.map((a) => MENTION[a.id]));
    expect(() => mentionsOf([{ id: "not-an-agent" }]), "a missing word must fail the spec that asks, not drop the agent").toThrow(/not-an-agent/);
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
    // Codex: the stable claim covers the Codex CLI only (its IDE extension and desktop app are beta parts), so
    // the Stable chip says "Codex CLI".
    for (const id of ["copilot", "junie", "kiro", "auggie", "codex"]) expect(byId(id).shortName, id).toMatch(/\bCLI\b/);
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
    // Only the CLI's payloads were checked (adapters/codex/README.md), so the other Codex surfaces are beta parts too.
    expect(codex.betaParts?.surfaces).toMatch(/IDE extension and desktop app/);
    expect(betaPartsPhrase(codex)).toMatch(/, and the Codex IDE extension and desktop app$/);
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

  test("matches the adapter registry: names, status, approval, prompt and output DLP, and the reads that skip the policy", async () => {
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
      // reads). Such a row must not say reads are gated: every sentence that mentions reads says they skip the
      // policy (or are not gated), and an "Every tool …" row says which reads skip it.
      if (adapter.caps.approval.readOnly?.length) {
        for (const s of sentences(a.gated).filter((s) => /\breads?\b|read-only/i.test(s))) {
          expect(s, `${a.id} gated: native reads skip the policy`).toMatch(/not gated|without a policy check|\bexcept\b/i);
        }
        if (/^Every\b/.test(a.gated)) expect(a.gated, `${a.id} gated: say which reads skip the policy`).toMatch(/\bexcept\b|reads?[^.]*without a policy check/i);
      }
    }
  });

  test("the 'What is gated' column names the tool families its adapter's docs.coverage gates, no more and no fewer", async () => {
    const reg = await loadRegistry();
    for (const a of SUPPORTED_AGENTS) {
      // docs.coverage opens with the gate, then the prompt / output DLP clauses: only the gate clause counts.
      const [gate, ...rest] = reg.ADAPTERS[a.id].docs.coverage.split(GATE_CLAUSE_END);
      expect(rest.length, `${a.id}: docs.coverage no longer has "; prompt DLP …" after its gate clause — update GATE_CLAUSE_END`).toBeGreaterThan(0);
      // What the row says is gated: the first sentence of `gated` (the rest states limits) and a stable agent's
      // beta-marked part.
      const said = [sentences(a.gated)[0], a.betaParts?.gated ?? ""].join(" ");
      for (const [family, site, docs] of FAMILIES) {
        if (site.test(said)) expect(gate, `${a.id}: the site says ${family} are gated; its docs.coverage gate clause does not`).toMatch(docs);
        // "Every tool …" covers every family; otherwise each family the gate covers is named.
        else if (!/^Every\b/.test(said)) expect(gate, `${a.id}: docs.coverage gates ${family}; the "What is gated" column does not say so`).not.toMatch(docs);
      }
    }
  });

  test("each listed caveat still matches the docs of the adapter it was written for, and its cell says it", async () => {
    const reg = await loadRegistry();
    const docsOf = (id: string) => { const d = reg.ADAPTERS[id].docs; return [d.coverage, ...d.limits, d.minVersion ?? ""].join("\n"); };
    for (const [ids, said, field, note] of CAVEATS) {
      // Each caveat keeps matching the adapter(s) it was written for: a reworded or dropped limit fails here, so
      // the cell is re-read against the new docs instead of the check silently going idle.
      const documenting = SUPPORTED_AGENTS.filter((a) => said.test(docsOf(a.id))).map((a) => a.id);
      expect(documenting, `${said} no longer matches the docs of ${ids.join(", ")}: re-read the adapter's docs, then update its row and this caveat`).toEqual(expect.arrayContaining(ids));
      // Any adapter whose docs say it, listed or not, carries it in its cell.
      for (const id of documenting) expect(byId(id)[field] ?? "", `${id} ${field}: its adapter documents ${said}`).toMatch(note);
    }
  });

  test("every note, and every limit the 'What is gated' column states, is tied to its adapter's docs by a caveat", () => {
    const untied: string[] = [];
    for (const a of SUPPORTED_AGENTS) {
      const mine = CAVEATS.filter(([ids]) => ids.includes(a.id));
      const tied = (field: Field, text: string) => mine.some(([, , f, note]) => f === field && note.test(text));
      for (const field of ["askNote", "promptNote", "outputNote"] as const) {
        const text = a[field];
        if (text && !tied(field, text)) untied.push(`${a.id} ${field}: ${text}`);
      }
      for (const limit of sentences(a.gated).slice(1)) if (!tied("gated", limit)) untied.push(`${a.id} gated: ${limit}`);
    }
    expect(untied, "claims with no CAVEATS entry tying them to the adapter's docs: add one").toEqual([]);
  });

  test("every version a row quotes is pinned, with that same version, to its adapter's docs by a caveat", () => {
    // A caveat that pins only words ("version floors are not checked") stays green when the plugin raises the
    // floor and the site keeps the old number. So each version in a row needs a caveat for that agent and field
    // whose docs phrase AND note both carry the version; the caveat test above then fails when the docs change it.
    const unpinned: string[] = [];
    const carries = (re: RegExp, v: string) => new RegExp(`${escapeRe(escapeRe(v))}(?![\\d.])`).test(re.source);
    for (const a of SUPPORTED_AGENTS) {
      const mine = CAVEATS.filter(([ids]) => ids.includes(a.id));
      for (const field of ["surface", "gated", "askNote", "promptNote", "outputNote"] as const) {
        const text = a[field] ?? "";
        for (const [v] of text.matchAll(/\d+(?:\.\d+)+/g)) {
          if (!mine.some(([, said, f, note]) => f === field && carries(said, v) && carries(note, v) && note.test(text))) unpinned.push(`${a.id} ${field}: ${v}`);
        }
      }
    }
    expect(unpinned, "versions with no caveat that pins the same version in the adapter's docs: add one").toEqual([]);
    // It finds the versions the rows do quote (otherwise it checks nothing).
    expect(SUPPORTED_AGENTS.some((a) => /\d+\.\d+/.test(a.gated))).toBe(true);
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
      // The shell gate is what the adapter's "stable" status rests on (the fixtures README marks every payload
      // synthetic, the shell's included, so it cannot say more). Every other family its gate covers is new:
      // named in the beta-marked part, and not in the tested part.
      const gate = reg.ADAPTERS[a.id].docs.coverage.split(GATE_CLAUSE_END)[0];
      const beyondShell = FAMILIES.filter(([family, , docs]) => !["every tool", "shell commands"].includes(family) && docs.test(gate));
      expect(beyondShell.length, `${a.id}: its gate covers nothing beyond the shell, so betaParts.gated should go`).toBeGreaterThan(0);
      for (const [family, site] of beyondShell) {
        expect(a.betaParts?.gated ?? "", `${a.id}: ${family} are gated beyond the shell, so they are marked beta`).toMatch(site);
        expect(a.gated, `${a.id}: ${family} were never tested against the live agent, so not in the stable part`).not.toMatch(site);
      }
      // Only the CLI's payloads were checked (the README lists the IDE extension and desktop app as unverified),
      // so the surface the stable claim covers is the CLI, and the others are beta parts: named, with a beta
      // mark, wherever its beta parts are (the table row, the home and /features sentences, the JSON-LD).
      if (/IDE extension and the desktop app/i.test(readFileSync(readme, "utf8"))) {
        expect(a.surface, `${a.id} surface: the stable claim covers the CLI`).toMatch(/\bCLI\b/);
        expect(a.surface, `${a.id} surface: the untested surfaces are beta parts, not part of the stable surface`).not.toMatch(/IDE extension|desktop app/);
        expect(a.shortName, `${a.id} shortName: the Stable chip names the CLI`).toMatch(/\bCLI\b/);
        expect(a.betaParts?.surfaces ?? "", `${a.id}: the IDE extension and desktop app are beta parts`).toMatch(/IDE extension and desktop app/);
      }
    }
    expect(synthetic, "Codex's fixtures are synthetic; this guard must find them").toBeGreaterThanOrEqual(1);
  });

  test("Codex's hook matchers: the row names each tool they send to CAGIS, the shell as stable and the rest as beta", async () => {
    const WIRE = join(PLUGIN_DIR, "hooks/codex-wire.mjs");
    expect(existsSync(WIRE), missing("plugin/hooks/codex-wire.mjs")).toBe(true);
    const { CODEX_MATCHERS } = await import(pathToFileURL(WIRE).href);
    // The matchers `cagis install` writes into Codex's hooks.json, e.g. "^(Bash|apply_patch|mcp__.*)$".
    const tools = (matcher: unknown) => String(matcher ?? "").replace(/^\^\(|\)\$$/g, "").split("|");
    const codex = byId("codex");
    // How the row names each tool. A tool missing here is one the matcher now sends that the site does not mention.
    const GATED: Record<string, RegExp> = { Bash: /\bShell commands\b/, apply_patch: /\bapply_patch file edits\b/, "mcp__.*": /\bMCP tools\b/ };
    const approval = tools(CODEX_MATCHERS?.approval);
    expect(approval, "the shell gate is the stable part of the Codex row").toContain("Bash");
    for (const t of approval) {
      expect(GATED[t], `Codex's PreToolUse matcher sends ${t} to the gate: say so in the Codex row (marked beta), then add it here`).toBeDefined();
      if (t === "Bash") expect(codex.gated).toMatch(GATED[t]);
      else {
        expect(codex.betaParts?.gated ?? "", `${t}: gated beyond the shell, so marked beta`).toMatch(GATED[t]);
        expect(codex.gated, `${t}: not in the stable part`).not.toMatch(GATED[t]);
      }
    }
    // PostToolUse: the tool output that is redacted.
    const OUTPUT: Record<string, RegExp> = { Bash: /\bshell\b/, "mcp__.*": /\bMCP\b/ };
    for (const t of tools(CODEX_MATCHERS?.output)) {
      expect(OUTPUT[t], `Codex's PostToolUse matcher sends ${t} output to CAGIS: say so in the Codex output note, then add it here`).toBeDefined();
      expect(codex.outputNote ?? "", `${t} output is redacted`).toMatch(OUTPUT[t]);
    }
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
    // "The endpoint installer wires Claude Code, and Codex if it is installed": install.sh asks the CLI for Codex by
    // default (WANT_CODEX=1, off with --no-codex, forwarded as --codex). That the CLI then wires Codex only if
    // it is installed is pinned by the plugin's own suite (cagis-main-cov.test.mjs, "install --codex: Codex not
    // installed → a one-line skip").
    expect(/^WANT_CODEX=1$/m.test(installer), `${INSTALLER} no longer asks for Codex by default`).toBe(true);
    expect(/^\s*--no-codex\)\s*WANT_CODEX=0;/m.test(installer), `${INSTALLER} no longer accepts --no-codex`).toBe(true);
    expect(/\[ "\$WANT_CODEX" = "1" \] && set -- "\$@" --codex/.test(installer), `${INSTALLER} no longer passes --codex to the CLI`).toBe(true);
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

  test("each row shows the agent's surface, install flag, approval mode, prompt DLP, tool-output DLP and what is gated", async ({ page }) => {
    const rows = table(page).locator("tbody tr");
    for (const [i, a] of SUPPORTED_AGENTS.entries()) {
      const row = rows.nth(i);
      await expect(row.getByRole("rowheader"), `${a.id} surface`).toContainText(a.surface);
      await expect(row.getByRole("rowheader")).toContainText(`--agent ${a.id}`);
      const [approval, prompt, output, gated] = [1, 2, 3, 4].map((c) => row.getByRole("cell").nth(c));
      await expect(approval, `${a.id} approval`).toContainText(a.ask ? /allow, ask or deny/i : /deny-only/i);
      if (!a.ask) await expect(approval).toContainText(/ask is enforced as deny/i);
      if (a.askNote) await expect(approval, `${a.id} ask note`).toContainText(a.askNote);
      await expect(gated, `${a.id} what is gated`).toContainText(a.gated);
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
      // The agent column: a surface the stable claim does not cover is named there with a beta mark.
      const head = rows.nth(i).getByRole("rowheader");
      if (a.betaParts?.surfaces) {
        await expect(head, `${a.id} surfaces`).toContainText(a.betaParts.surfaces);
        await expect(head, `${a.id} surfaces`).toContainText(/\bbeta\b/i);
        await expect(head, `${a.id} surfaces`).toContainText(BETA_NOTE);
      } else {
        await expect(head, `${a.id} surfaces`).not.toContainText(/\bbeta\b/i);
      }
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
      const words = mentionsOf(beta);
      // A "beta" that a sentence states about a stable agent's own beta parts ("on Codex it is in beta") is not a
      // mark for the beta agent named after it in the same sentence.
      const stableWithBetaParts = stable.filter((a) => a.betaParts).map((a) => a.name);
      // For each text node in <main> that names a beta agent, the sentence that names it (in a table, its row)
      // must say "beta" — so a name can't be listed as supported without its status. The sentence, not the
      // paragraph: a long paragraph (an FAQ answer, published alone as FAQPage JSON-LD too) can't name a beta
      // agent in one sentence and lean on a "beta" said about something else.
      const found = await page.locator("main").evaluate((main, [words, owners]) => {
        const out: { word: string; text: string; ok: boolean }[] = [];
        const ownBeta = owners.length ? new RegExp(`\\b(?:${owners.join("|")})\\b[^.;()]*?\\b(?:is|are)\\s+(?:in\\s+)?beta\\b`, "gi") : null;
        const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode as Text;
          for (const word of words) {
            const named = new RegExp(`\\b${word}\\b`);
            if (!named.test(node.data)) continue;
            const scope = (node.parentElement?.closest("p, li, tr, dd, h1, h2, h3, h4, figcaption") ?? node.parentElement) as HTMLElement | null;
            // innerText, not textContent: it separates table cells and blocks the way they are seen, so a
            // "Beta" cell doesn't fuse with the cell before it ("cursorBeta") and slip past \b.
            const text = (scope?.innerText ?? "").replace(/\s+/g, " ").trim();
            // A table row carries the status in its own cell; anywhere else, check each sentence that names it.
            const said = scope?.tagName === "TR" ? [text] : text.split(/(?<=[.!?])\s+(?=[A-Z])/).filter((s) => named.test(s));
            for (const s of said) {
              const marks = ownBeta ? s.replace(ownBeta, "") : s;
              out.push({ word, text: s.slice(0, 200), ok: /\bbeta\b/i.test(marks) });
            }
          }
        }
        return out;
      }, [words, stableWithBetaParts] as const);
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
      const unmarked = sentences.filter((s) => /\bCodex\b/.test(s) && /apply_patch|applies a patch|\bMCP (tools?|calls?|results?|output)\b|redact|prompt DLP|output DLP|IDE extension|desktop app/i.test(s) && !/\bbeta\b/i.test(s));
      expect(unmarked).toEqual([]);
    });

    test(`${path}: a sentence that calls Codex stable scopes the claim to the Codex CLI`, async ({ page }) => {
      await page.goto(path);
      // Only the Codex CLI's hook payloads were checked (plugin/adapters/codex/README.md): a buyer on the Codex IDE
      // extension or desktop app must not read "stable" as covering them. The sentence names the CLI, or names
      // the other surfaces as beta.
      const text = await page.locator("main").innerText();
      const sentences = text.split(/\n+/).flatMap((block) => block.split(/(?<=[.!?])\s+(?=[A-Z])/));
      const unscoped = sentences.filter((s) => /\bstable\b/i.test(s) && /\bCodex\b/.test(s) && !/\bCodex CLI\b|\bCodex IDE extension and desktop app\b/.test(s));
      expect(unscoped).toEqual([]);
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
    // …and a stable agent's beta parts, its untested surfaces included, are named right under the chips.
    for (const a of stable.filter((s) => s.betaParts)) await expect(page.locator("main")).toContainText(`On ${a.name}, ${betaPartsPhrase(a)} are in beta too.`);
    await expect(page.locator("main")).toContainText(/Codex IDE extension and desktop app are in beta too/);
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
    // On most agents an ask is enforced as a deny: nothing is routed to a human for approval.
    /\b(approved by|routed to|routes [^,.;]* to) a human\b/i,
    // Claude Code's PreToolUse families (plugin.json matcher); each other agent gates its own set (the table).
    /shell command, file write, web fetch, sub-agent and MCP call/i,
    /\bmeet a decision\b/i,
  ];
  for (const path of PAGES) {
    test(`${path}: a claim that holds only on Claude Code says so`, async ({ page }) => {
      await page.goto(path);
      const text = await page.locator("main").innerText();
      const sentences = text.split(/\n+/).flatMap((block) => block.split(/(?<=[.!?])\s+(?=[A-Z])/));
      const unscoped = sentences.filter((s) => CLAUDE_CODE_ONLY.some((re) => re.test(s)) && !/Claude Code|where the agent's hooks allow/.test(s));
      expect(unscoped, "Claude-Code-only claims stated for every agent").toEqual([]);
      expect(text).not.toMatch(/intercepts every agent action/i); // not even Claude Code gates its reads
      expect(text).not.toMatch(/read a secret[^.]*meet a decision/i); // its native Read is scanned after, not gated
    });

    test(`${path}: a sentence about agents with neither prompt nor tool-output DLP names exactly those agents`, async ({ page }) => {
      await page.goto(path);
      // From the data: only the agents whose row has no prompt DLP AND no tool-output DLP. "Some have neither" was
      // written when one agent (Augment Auggie) had neither; the others with no tool-output DLP still block prompts.
      const neither = SUPPORTED_AGENTS.filter((a) => !a.promptDlp && a.outputDlp === "none");
      const text = await page.locator("main").innerText();
      const sentences = text.split(/\n+/).flatMap((block) => block.split(/(?<=[.!?])\s+(?=[A-Z])/));
      for (const s of sentences.filter((s) => /\bneither\b/i.test(s) && /\bDLP\b/.test(s))) {
        for (const a of neither) expect(s, `${a.name} has neither prompt nor tool-output DLP`).toContain(a.name);
        for (const a of SUPPORTED_AGENTS.filter((x) => !neither.includes(x))) expect(s, `${a.name} has prompt or tool-output DLP`).not.toMatch(new RegExp(`\\b${escapeRe(a.name)}\\b`));
        if (neither.length === 1) expect(s).not.toMatch(/\bsome (?:of them )?(?:have|has) neither\b/i);
      }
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
