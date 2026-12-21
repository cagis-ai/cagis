// Display labels for the agent ids the API records on audit rows, sessions and detections ("which AI
// coding agent made this call"). The ids are a closed vocabulary owned by the API
// (platform/apps/api/src/common/agent-source.ts, AGENT_IDS) — keep this list in the same order and in
// sync with it. The id is ATTRIBUTION ONLY: self-asserted by the client, never an authorization input,
// so the dashboard only ever labels and filters by it.

export const AGENT_LABELS = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  copilot: "GitHub Copilot",
  "gemini-cli": "Gemini CLI",
  antigravity: "Antigravity",
  devin: "Devin",
  windsurf: "Windsurf (Cascade)",
  droid: "Factory Droid",
  junie: "Junie",
  auggie: "Auggie",
  kiro: "Kiro",
  cline: "Cline",
  "mcp-gateway": "MCP gateway",
  other: "Other",
} as const;

export type AgentId = keyof typeof AGENT_LABELS;

// Every id, in the API's order — the options of an agent filter.
export const AGENT_IDS = Object.keys(AGENT_LABELS) as AgentId[];

// What the API files a row with no recorded agent under: old plugins sent no source, and every one of
// them was Claude Code (GET /approvals?source=claude-code matches those rows too).
export const DEFAULT_AGENT: AgentId = "claude-code";

// Longest raw value shown as-is. Real ids are far shorter; this only stops a garbled value from a
// newer/foreign server flooding a cell or the detail dialog.
const MAX_RAW = 64;

// Own-property lookup, so "constructor" / "__proto__" can never resolve through Object.prototype.
export function isAgentId(v: unknown): v is AgentId {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(AGENT_LABELS, v);
}

// Human label for an agent id. An id this build doesn't know (e.g. the API added one) falls back to the
// raw string, bounded. Callers render it as a plain React text child, which React escapes — never inject
// it as HTML. Anything that isn't a non-empty string → "" so the caller can show its own placeholder.
export function agentLabel(id: unknown): string {
  if (isAgentId(id)) return AGENT_LABELS[id];
  if (typeof id !== "string") return "";
  const raw = id.trim();
  return raw.length > MAX_RAW ? `${raw.slice(0, MAX_RAW)}…` : raw;
}
