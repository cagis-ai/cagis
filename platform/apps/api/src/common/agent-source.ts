// The agent id ("source") an endpoint adapter reports: which AI coding agent / harness made the call.
//
// ATTRIBUTION ONLY. The id is self-asserted by the client and one agent token is shared by all of a
// person's agents, so it must NEVER authorize or relax anything: it labels audit rows, sessions,
// detections and webhook payloads, and nothing else. An unknown, missing or garbled value can only
// change the label, never a decision.
//
// Normalising to a closed vocabulary (rather than storing free text) means a client cannot invent ids,
// cannot forge text into audit rows or SIEM output, and the dashboard can filter on a fixed set.
//
// Keep AGENT_IDS in sync with the `source` enum in schema/v1/governance-request.json — schema.test.mjs
// reads both and fails on drift. Keep the array literal free of comments (that test parses it).

export const AGENT_IDS = [
  "claude-code",
  "codex",
  "cursor",
  "copilot",
  "gemini-cli",
  "antigravity",
  "devin",
  "windsurf",
  "droid",
  "junie",
  "auggie",
  "kiro",
  "cline",
  "mcp-gateway",
  "other",
] as const;

export type AgentId = (typeof AGENT_IDS)[number];

// Old plugins send no source at all; every one of them is Claude Code.
export const DEFAULT_AGENT: AgentId = "claude-code";

// Longest accepted raw value (after trimming). The longest id/alias is far shorter; anything longer is
// garbage and is never lower-cased or looked up.
const MAX_AGENT_LEN = 64;

const ID_SET: ReadonlySet<string> = new Set<string>(AGENT_IDS);

// Lower-case alias → canonical id. A Map (not an object literal) so keys like "constructor" or
// "__proto__" can never resolve through Object.prototype.
const ALIASES: ReadonlyMap<string, AgentId> = new Map<string, AgentId>([
  ["claude", "claude-code"],
  ["claude_code", "claude-code"],
  ["claudecode", "claude-code"],
  ["openai-codex", "codex"],
  ["grok", "cursor"],
  ["grok-build", "cursor"],
  ["cursor-agent", "cursor"],
  ["github-copilot", "copilot"],
  ["copilot-cli", "copilot"],
  ["vscode-copilot", "copilot"],
  ["gemini", "gemini-cli"],
  ["gemini_cli", "gemini-cli"],
  ["agy", "antigravity"],
  ["google-antigravity", "antigravity"],
  ["devin-cli", "devin"],
  ["devin-local", "devin"],
  ["cascade", "windsurf"],
  ["factory", "droid"],
  ["factory-droid", "droid"],
  ["junie-cli", "junie"],
  ["augment", "auggie"],
  ["kiro-cli", "kiro"],
]);

export function isAgentId(v: unknown): v is AgentId {
  return typeof v === "string" && ID_SET.has(v);
}

// Trimmed, bounded, case-folded lookup of a canonical id or alias. null = not recognised.
function lookup(trimmed: string): AgentId | null {
  if (trimmed.length > MAX_AGENT_LEN) return null;
  const key = trimmed.toLowerCase();
  if (ID_SET.has(key)) return key as AgentId;
  return ALIASES.get(key) ?? null;
}

// Map whatever the client sent to a canonical id. Never throws.
//   missing / empty / whitespace → "claude-code" (old plugins)
//   canonical id or alias (any case, surrounding whitespace ignored) → the canonical id
//   anything else, including non-strings and oversized values → "other"
export function normalizeAgent(raw: unknown): AgentId {
  if (raw === undefined || raw === null) return DEFAULT_AGENT;
  if (typeof raw !== "string") return "other";
  const s = raw.trim();
  if (!s) return DEFAULT_AGENT;
  return lookup(s) ?? "other";
}

// The agent id to RECORD for a request, from what its body reported. As normalizeAgent, except for the one
// server-side label: "mcp-gateway" is kept only when the request is gateway-attested (it presented the
// gateway service secret, which only the CAGIS MCP gateway holds); any other client claiming it is filed
// under "other", so the mcp-gateway bucket holds only real gateway decisions. Attestation grants nothing
// else: every other value normalises exactly as normalizeAgent does. Attribution only, never authorization.
export function attributedAgent(raw: unknown, gatewayAttested: boolean): AgentId {
  const agent = normalizeAgent(raw);
  return agent === "mcp-gateway" && gatewayAttested !== true ? "other" : agent;
}

// Strict parse of a dashboard FILTER value (e.g. GET /approvals?source=). Unlike normalizeAgent, an
// unrecognised value is an error (the caller answers 400) rather than being folded into "other": a typo
// must not silently show the "other" bucket, and must never widen the result to every row.
//   absent / empty → { ok: true, agent: null }  (no filter)
//   id or alias    → { ok: true, agent: <id> }  (the literal "other" is a valid filter)
//   anything else  → { ok: false }
export function agentFilter(raw: unknown): { ok: true; agent: AgentId | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, agent: null };
  if (typeof raw !== "string") return { ok: false };
  const s = raw.trim();
  if (!s) return { ok: true, agent: null };
  const agent = lookup(s);
  return agent ? { ok: true, agent } : { ok: false };
}
