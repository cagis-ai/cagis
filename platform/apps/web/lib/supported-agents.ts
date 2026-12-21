// The coding agents the endpoint gate supports, as the public site states them. Each entry restates one
// adapter of the plugin (plugin/hooks/agent-<id>.mjs, listed by agent-registry.mjs): its label, status,
// caps (approval / prompt / output) and docs (coverage, limits). e2e/supported-agents.spec.ts checks the
// two agree whenever the registry is in the tree, so a capability can't be claimed here that the adapter
// doesn't declare. Plain data only (no imports), so tests can load it directly.
//
// "beta" means: built from the vendor's hook documentation, not yet tested against the live agent. Every
// page that names a beta agent must say so next to the name (the supported-agents spec enforces it).

export type AgentStatus = "stable" | "beta";

// caps.output: rewrite true → "redacted"; "mcp-only" → "mcp-only"; a rewrite the adapter sends but does not
// claim the agent applies (rewrite false) → "unconfirmed"; no output hook (null) → "none".
export type OutputDlp = "redacted" | "mcp-only" | "unconfirmed" | "none";

export type SupportedAgent = {
  /** Adapter id — `cagis install --agent <id>`. */
  id: string;
  /** The adapter's label. */
  name: string;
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
};

export const SUPPORTED_AGENTS: readonly SupportedAgent[] = [
  {
    id: "claude-code", name: "Claude Code", surface: "CLI and desktop app", status: "stable",
    ask: true, askNote: "ask opens Claude Code's own permission prompt",
    promptDlp: true,
    outputDlp: "redacted", outputNote: "built-in tools on Claude Code 2.1.121 or later, and MCP tools",
    gated: "Shell commands, file writes and edits, web fetches, sub-agents and MCP tools.",
  },
  {
    id: "codex", name: "Codex", surface: "OpenAI Codex, through its hooks", status: "stable",
    ask: false,
    promptDlp: true,
    outputDlp: "redacted", outputNote: "shell and MCP output: the model gets the redacted text instead of the result",
    gated: "Shell commands, apply_patch file edits and MCP tools. Codex runs the hooks after a one-time trust review (/hooks).",
  },
  {
    id: "cursor", name: "Cursor", surface: "Cursor agent", status: "beta",
    ask: false,
    promptDlp: true,
    outputDlp: "mcp-only",
    gated: "Shell commands, file writes, edits and deletes, sub-agents, web fetches and MCP tools. File reads, search and hosted cloud agents are not gated.",
  },
  {
    id: "copilot", name: "GitHub Copilot", surface: "Copilot CLI", status: "beta",
    ask: true, askNote: "ask prompts in interactive sessions; autopilot turns it into a deny",
    promptDlp: true, promptNote: "a blocked prompt is replaced by a notice",
    outputDlp: "redacted",
    gated: "Shell commands, file creates and edits, web fetches, sub-agents and MCP tools. The Copilot cloud agent on GitHub.com is not governed.",
  },
  {
    id: "gemini-cli", name: "Gemini CLI", surface: "Gemini CLI", status: "beta",
    ask: false,
    promptDlp: true,
    outputDlp: "redacted", outputNote: "the redacted text replaces the whole result",
    gated: "Shell commands, file writes and edits, web fetches, sub-agents and MCP tools. IDE / ACP mode runs no hooks, so it is not governed.",
  },
  {
    id: "antigravity", name: "Google Antigravity", surface: "Antigravity app and agy CLI", status: "beta",
    ask: true, askNote: "denied in headless agy -p runs",
    promptDlp: true,
    outputDlp: "redacted",
    gated: "Every tool call. Antigravity runs the tool if a hook times out; Antigravity Web and Remote Agents are not governed.",
  },
  {
    id: "devin", name: "Devin", surface: "Devin Local and Devin CLI (formerly Windsurf)", status: "beta",
    ask: false,
    promptDlp: true,
    outputDlp: "unconfirmed", outputNote: "the redaction is sent; it is not yet confirmed that Devin applies it",
    gated: "Every tool call. Devin Cloud sessions are not governed.",
  },
  {
    id: "windsurf", name: "Windsurf (legacy Cascade hooks)", surface: "Windsurf 3.8 and earlier, and the JetBrains plugin", status: "beta",
    ask: false,
    promptDlp: true,
    outputDlp: "none",
    gated: "Terminal commands, file writes and edits, and MCP tools. File reads, web search and URL reads are not gated.",
  },
  {
    id: "droid", name: "Factory Droid", surface: "Droid, interactive and droid exec", status: "beta",
    ask: false,
    promptDlp: true,
    outputDlp: "none",
    gated: "Every tool except the read-only ones (Read, LS, Glob, Grep, WebSearch) and Droid's own UI tools.",
  },
  {
    id: "junie", name: "JetBrains Junie", surface: "Junie CLI", status: "beta",
    ask: false,
    promptDlp: true, promptNote: "interactive prompts only",
    outputDlp: "redacted", outputNote: "successful tool calls only",
    gated: "Every tool call of the Junie CLI. The Junie plugin inside JetBrains IDEs is not governed.",
  },
  {
    id: "auggie", name: "Augment Auggie", surface: "Auggie CLI", status: "beta",
    ask: false,
    promptDlp: false,
    outputDlp: "none",
    gated: "Shell commands, file edits and writes, web fetches and MCP tools. Augment's IDE extensions are not governed.",
  },
  {
    id: "kiro", name: "Kiro", surface: "Kiro CLI (V3 harness)", status: "beta",
    ask: false,
    promptDlp: true, promptNote: "some Kiro versions may only warn",
    outputDlp: "none",
    gated: "Every tool call in the Kiro CLI's V3 harness. V2-harness runs, the Kiro IDE and Kiro Web are not governed.",
  },
  {
    id: "cline", name: "Cline", surface: "VS Code extension and CLI, on macOS and Linux", status: "beta",
    ask: false, askNote: "a deny cancels the whole task",
    promptDlp: true, promptNote: "blocks in the VS Code extension; report-only in the CLI",
    outputDlp: "none",
    gated: "Every Cline tool, reads and searches included.",
  },
];

export const STABLE_AGENTS = SUPPORTED_AGENTS.filter((a) => a.status === "stable");
export const BETA_AGENTS = SUPPORTED_AGENTS.filter((a) => a.status === "beta");

/** What "beta" means, in the words every page uses next to the beta agents. */
export const BETA_MEANING = "built from each vendor's hook documentation, not yet tested against the live agent";
