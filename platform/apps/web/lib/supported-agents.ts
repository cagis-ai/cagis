// The coding agents the endpoint gate supports, as the public site states them. Each entry restates one
// adapter of the plugin (plugin/hooks/agent-<id>.mjs, listed by agent-registry.mjs): its label, status,
// caps (approval / prompt / output) and docs (coverage, limits). e2e/supported-agents.spec.ts checks the
// two agree, and FAILS while this tree's plugin/ has no registry: the site must not describe adapters the
// code it ships with does not have. Plain data only (no imports), so tests can load it directly.
//
// "beta" means: built from the vendor's hook documentation, not yet tested against the live agent. Every
// page that names a beta agent must say so next to the name (the supported-agents spec enforces it). A
// stable agent's capabilities that were never tested against the live agent are marked the same way
// (betaParts).

export type AgentStatus = "stable" | "beta";

// caps.output: rewrite true → "redacted"; "mcp-only" → "mcp-only"; a rewrite the adapter sends but does not
// claim the agent applies (rewrite false) → "unconfirmed"; no output hook (null) → "none".
export type OutputDlp = "redacted" | "mcp-only" | "unconfirmed" | "none";

export type SupportedAgent = {
  /** Adapter id — `cagis install --agent <id>`. */
  id: string;
  /** The adapter's label. */
  name: string;
  /**
   * The name compact lists use (the hero, the home chips, meta descriptions): the surface CAGIS governs, so
   * "Copilot CLI" rather than a bare "Copilot" that reads as the IDE agent the adapter does not govern.
   */
  shortName: string;
  /** Which product surface the adapter governs. */
  surface: string;
  status: AgentStatus;
  /** caps.approval.ask — false: deny-only, an ask is enforced as a deny. */
  ask: boolean;
  askNote?: string;
  /** caps.prompt.block — a secret typed into a prompt can be blocked. */
  promptDlp: boolean;
  promptNote?: string;
  outputDlp: OutputDlp;
  outputNote?: string;
  /** What the gate covers, and the limit that matters most (docs.coverage / docs.limits). */
  gated: string;
  /**
   * Stable agents only: capabilities that are new and, like a beta agent's, written from the vendor's source
   * or docs but not yet tested against the live agent (the plugin's payload fixtures for the agent are
   * synthetic). Each is shown with a beta mark; `gated` then lists only the tested part of the gate.
   */
  betaParts?: { gated?: string; prompt?: boolean; output?: boolean };
};

export const SUPPORTED_AGENTS: readonly SupportedAgent[] = [
  {
    id: "claude-code", name: "Claude Code", shortName: "Claude Code", surface: "CLI and desktop app", status: "stable",
    ask: true, askNote: "ask opens Claude Code's own permission prompt",
    promptDlp: true,
    outputDlp: "redacted", outputNote: "built-in tools on Claude Code 2.1.121 or later, and MCP tools",
    gated: "Shell commands, file writes and edits, web fetches, sub-agents and MCP tools.",
  },
  {
    // agent-codex.mjs is "stable"; fixtures/agents/codex/README.md: its payloads are synthetic-from-docs, so
    // what the adapter adds beyond the shell gate is marked beta. Only the CLI's payloads were checked
    // (adapters/codex/README.md), so the IDE extension and desktop app are named as untested.
    id: "codex", name: "Codex", shortName: "Codex", surface: "Codex CLI, through its hooks; the IDE extension and desktop app are in beta, not yet tested against the live agent", status: "stable",
    ask: false,
    promptDlp: true,
    outputDlp: "redacted", outputNote: "shell and MCP output: the model gets the redacted text instead of the result",
    gated: "Shell commands, but not input typed into a shell that is already running. Codex runs the hooks only after you trust them in /hooks, and again whenever CAGIS changes them.",
    betaParts: { gated: "apply_patch file edits and MCP tools", prompt: true, output: true },
  },
  {
    id: "cursor", name: "Cursor", shortName: "Cursor", surface: "Cursor agent", status: "beta",
    ask: false,
    promptDlp: true, promptNote: "a blocked prompt may still reach the model on the next turn; headless cursor-agent -p runs no prompt check",
    outputDlp: "mcp-only",
    gated: "Shell commands, file writes, edits and deletes, sub-agents, web fetches and MCP tools. File reads, search and hosted cloud agents are not gated.",
  },
  {
    id: "copilot", name: "GitHub Copilot", shortName: "Copilot CLI", surface: "Copilot CLI", status: "beta",
    ask: true, askNote: "ask prompts in interactive sessions; autopilot turns it into a deny",
    promptDlp: true, promptNote: "a blocked prompt is replaced by a notice",
    outputDlp: "redacted", outputNote: "successful tool calls only",
    gated: "Shell commands, file creates and edits, web fetches, sub-agents and MCP tools. The Copilot cloud agent on GitHub.com is not governed.",
  },
  {
    id: "gemini-cli", name: "Gemini CLI", shortName: "Gemini CLI", surface: "Gemini CLI", status: "beta",
    ask: false,
    promptDlp: true,
    outputDlp: "redacted", outputNote: "the redacted text replaces the whole result",
    gated: "Shell commands, file writes and edits, web fetches, sub-agents and MCP tools. IDE / ACP mode runs no hooks, so it is not governed.",
  },
  {
    id: "antigravity", name: "Google Antigravity", shortName: "Google Antigravity", surface: "Antigravity app and agy CLI", status: "beta",
    ask: true, askNote: "denied in headless agy -p runs",
    promptDlp: true,
    outputDlp: "redacted",
    gated: "Every tool call. Antigravity runs the tool if a hook times out; Antigravity Web and Remote Agents are not governed.",
  },
  {
    id: "devin", name: "Devin", shortName: "Devin Local & CLI", surface: "Devin Local and Devin CLI (formerly Windsurf)", status: "beta",
    ask: false,
    promptDlp: true,
    outputDlp: "unconfirmed", outputNote: "the redaction is sent; it is not yet confirmed that Devin applies it",
    gated: "Every tool call. Devin Cloud sessions are not governed.",
  },
  {
    id: "windsurf", name: "Windsurf (legacy Cascade hooks)", shortName: "Windsurf (legacy)", surface: "Windsurf 3.8 and earlier, and the JetBrains plugin", status: "beta",
    ask: false,
    promptDlp: true,
    outputDlp: "none",
    gated: "Terminal commands, file writes and edits, and MCP tools. File reads, web search and URL reads are not gated.",
  },
  {
    id: "droid", name: "Factory Droid", shortName: "Factory Droid", surface: "Droid, interactive and droid exec", status: "beta",
    ask: false,
    promptDlp: true,
    outputDlp: "none",
    gated: "Every tool except the read-only ones (Read, LS, Glob, Grep, WebSearch) and Droid's own UI tools.",
  },
  {
    id: "junie", name: "JetBrains Junie", shortName: "Junie CLI", surface: "Junie CLI", status: "beta",
    ask: false,
    promptDlp: true, promptNote: "interactive prompts only",
    outputDlp: "redacted", outputNote: "successful tool calls only",
    gated: "Every tool call of the Junie CLI. The Junie plugin inside JetBrains IDEs is not governed.",
  },
  {
    id: "auggie", name: "Augment Auggie", shortName: "Auggie CLI", surface: "Auggie CLI", status: "beta",
    ask: false,
    promptDlp: false,
    outputDlp: "none",
    gated: "Shell commands, file edits and writes, web fetches and MCP tools. Augment's IDE extensions are not governed.",
  },
  {
    id: "kiro", name: "Kiro", shortName: "Kiro CLI", surface: "Kiro CLI (V3 harness)", status: "beta",
    ask: false,
    promptDlp: true, promptNote: "some Kiro versions may only warn",
    outputDlp: "none",
    gated: "Every tool call in the Kiro CLI's V3 harness. V2-harness runs, the Kiro IDE and Kiro Web are not governed.",
  },
  {
    id: "cline", name: "Cline", shortName: "Cline", surface: "VS Code extension and CLI, on macOS and Linux", status: "beta",
    ask: false, askNote: "a deny cancels the whole task",
    promptDlp: true, promptNote: "blocks in the VS Code extension; report-only in the CLI",
    outputDlp: "none",
    gated: "Every Cline tool, reads and searches included.",
  },
];

export const STABLE_AGENTS = SUPPORTED_AGENTS.filter((a) => a.status === "stable");
export const BETA_AGENTS = SUPPORTED_AGENTS.filter((a) => a.status === "beta");

/** The words every page uses for anything not yet tested against the live agent. */
export const UNTESTED = "not yet tested against the live agent";
/** What "beta" means, in the words every page uses next to the beta agents. */
export const BETA_MEANING = `built from each vendor's hook documentation, ${UNTESTED}`;

/** "A", "A and B", "A, B and C". */
export function listOf(names: readonly string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The first `max` names and a count of the rest: "A, B, C and 8 more" — never "… and 0 more". */
export function namesAndMore(names: readonly string[], max: number): string {
  return names.length <= max ? listOf(names) : `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
}

/** A stable agent's beta parts in one phrase, e.g. "apply_patch file edits, MCP tools, prompt DLP and tool-output DLP". */
export function betaPartsPhrase(a: SupportedAgent): string {
  const p = a.betaParts;
  if (!p) return "";
  return listOf([...(p.gated ? [p.gated] : []), ...(p.prompt ? ["prompt DLP"] : []), ...(p.output ? ["tool-output DLP"] : [])]);
}
