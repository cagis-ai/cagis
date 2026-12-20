// Unit tests for common/agent-source — the ONE normaliser for the self-reported agent id (`source`) that
// endpoint adapters send. The id is ATTRIBUTION ONLY (self-asserted, shared across one user's token):
// it must never authorize anything, and an unknown / missing / garbled value must collapse to a fixed
// allow-listed label so it can neither forge another agent's id nor inject text into audit rows / SIEM.
// Runs against the COMPILED module (dist/) — build first (npx tsc).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { AGENT_IDS, DEFAULT_AGENT, normalizeAgent, agentFilter, isAgentId, attributedAgent } = require("../dist/common/agent-source.js");

const EXPECTED_IDS = [
  "claude-code", "codex", "cursor", "copilot", "gemini-cli", "antigravity", "devin", "windsurf",
  "droid", "junie", "auggie", "kiro", "cline", "mcp-gateway", "other",
];

test("AGENT_IDS is exactly the closed vocabulary from the design (13 agents + mcp-gateway + other)", () => {
  assert.deepEqual([...AGENT_IDS], EXPECTED_IDS);
  assert.equal(new Set(AGENT_IDS).size, AGENT_IDS.length, "no duplicate ids");
  assert.equal(DEFAULT_AGENT, "claude-code");
});

test("normalizeAgent: every canonical id maps to itself (idempotent)", () => {
  for (const id of AGENT_IDS) {
    assert.equal(normalizeAgent(id), id);
    assert.equal(normalizeAgent(normalizeAgent(id)), id, `${id} is a fixed point`);
  }
});

test("normalizeAgent: every documented alias maps to its canonical id", () => {
  const aliases = {
    claude: "claude-code", claude_code: "claude-code", claudecode: "claude-code",
    "openai-codex": "codex",
    grok: "cursor", "grok-build": "cursor", "cursor-agent": "cursor",
    "github-copilot": "copilot", "copilot-cli": "copilot", "vscode-copilot": "copilot",
    gemini: "gemini-cli", gemini_cli: "gemini-cli",
    agy: "antigravity", "google-antigravity": "antigravity",
    "devin-cli": "devin", "devin-local": "devin",
    cascade: "windsurf",
    factory: "droid", "factory-droid": "droid",
    "junie-cli": "junie",
    augment: "auggie",
    "kiro-cli": "kiro",
  };
  for (const [alias, id] of Object.entries(aliases)) assert.equal(normalizeAgent(alias), id, `alias ${alias}`);
});

test("normalizeAgent: case-insensitive and trimmed", () => {
  assert.equal(normalizeAgent("  Codex "), "codex");
  assert.equal(normalizeAgent("CURSOR"), "cursor");
  assert.equal(normalizeAgent("\tGemini\n"), "gemini-cli");
  assert.equal(normalizeAgent("Claude_Code"), "claude-code");
  assert.equal(normalizeAgent("OTHER"), "other");
});

test("normalizeAgent: missing / empty / whitespace-only → claude-code (old plugins send no source)", () => {
  assert.equal(normalizeAgent(undefined), "claude-code");
  assert.equal(normalizeAgent(null), "claude-code");
  assert.equal(normalizeAgent(""), "claude-code");
  assert.equal(normalizeAgent("   \t\n"), "claude-code");
});

test("normalizeAgent: anything unrecognised → other", () => {
  for (const v of ["opencode", "codex2", "claude code", "cursor;rm -rf /", "x", "-", "claude-code-", "<script>"]) {
    assert.equal(normalizeAgent(v), "other", JSON.stringify(v));
  }
});

test("normalizeAgent: non-string inputs are garbled → other (never coerced into a real id)", () => {
  assert.equal(normalizeAgent(["codex"]), "other", "an array whose String() is 'codex' must NOT become codex");
  assert.equal(normalizeAgent({ toString: () => "codex" }), "other");
  assert.equal(normalizeAgent(42), "other");
  assert.equal(normalizeAgent(true), "other");
  assert.equal(normalizeAgent(false), "other");
  assert.equal(normalizeAgent(0), "other");
});

test("normalizeAgent: Object.prototype keys never resolve (no prototype lookups)", () => {
  for (const v of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", "prototype"]) {
    assert.equal(normalizeAgent(v), "other", v);
  }
});

test("normalizeAgent: length is bounded — an oversized value is other, even if it starts with a real id", () => {
  assert.equal(normalizeAgent("codex" + "x".repeat(100)), "other");
  assert.equal(normalizeAgent("c".repeat(1_000_000)), "other");
  // a real id padded with lots of whitespace is still recognised (trim happens before the bound)
  assert.equal(normalizeAgent(" ".repeat(200) + "codex" + " ".repeat(200)), "codex");
});

test("normalizeAgent: unicode look-alikes and control characters do not match a real id", () => {
  assert.equal(normalizeAgent("cоdex"), "other", "Cyrillic о");
  assert.equal(normalizeAgent("codex\u0000"), "other", "embedded NUL");
  assert.equal(normalizeAgent("co\u200Bdex"), "other", "zero-width space");
  assert.equal(normalizeAgent("ｃｏｄｅｘ"), "other", "full-width");
});

test("isAgentId: true only for a canonical id (not aliases, not mixed case)", () => {
  assert.equal(isAgentId("codex"), true);
  assert.equal(isAgentId("other"), true);
  assert.equal(isAgentId("gemini"), false);
  assert.equal(isAgentId("Codex"), false);
  assert.equal(isAgentId(undefined), false);
  assert.equal(isAgentId("constructor"), false);
});

test("agentFilter: no value / empty → null (no filter)", () => {
  assert.deepEqual(agentFilter(undefined), { ok: true, agent: null });
  assert.deepEqual(agentFilter(null), { ok: true, agent: null });
  assert.deepEqual(agentFilter(""), { ok: true, agent: null });
  assert.deepEqual(agentFilter("   "), { ok: true, agent: null });
});

test("agentFilter: a canonical id or alias resolves to the canonical id", () => {
  assert.deepEqual(agentFilter("cursor"), { ok: true, agent: "cursor" });
  assert.deepEqual(agentFilter(" Gemini "), { ok: true, agent: "gemini-cli" });
  assert.deepEqual(agentFilter("claude"), { ok: true, agent: "claude-code" });
  assert.deepEqual(agentFilter("Other"), { ok: true, agent: "other" }, "the literal 'other' bucket is a valid filter");
});

test("agentFilter: an unknown value is rejected (never silently widened to 'other' or to all rows)", () => {
  assert.deepEqual(agentFilter("bogus"), { ok: false });
  assert.deepEqual(agentFilter("x".repeat(500)), { ok: false });
  assert.deepEqual(agentFilter(["cursor", "codex"]), { ok: false }, "a repeated query param (array) is rejected");
  assert.deepEqual(agentFilter({}), { ok: false });
  assert.deepEqual(agentFilter("__proto__"), { ok: false });
});

test("attributedAgent: 'mcp-gateway' is a server-side label: kept only for a gateway-attested request, else 'other'", () => {
  // The CAGIS MCP gateway proves itself with the gateway service secret; any other client claiming its
  // label is filed under "other", so ?source=mcp-gateway shows only real gateway decisions.
  assert.equal(attributedAgent("mcp-gateway", true), "mcp-gateway");
  for (const spoof of ["mcp-gateway", " MCP-Gateway "]) assert.equal(attributedAgent(spoof, false), "other", spoof);
  // Every other value normalises exactly as normalizeAgent, attested or not (attestation grants nothing else).
  for (const raw of [undefined, null, "", "codex", " Cursor-Agent ", "gemini", "other", "opencode", { x: 1 }, "x".repeat(100)]) {
    assert.equal(attributedAgent(raw, false), normalizeAgent(raw), JSON.stringify(raw)?.slice(0, 20));
    assert.equal(attributedAgent(raw, true), normalizeAgent(raw), JSON.stringify(raw)?.slice(0, 20));
  }
  assert.equal(attributedAgent("mcp-gateway", "yes"), "other", "only a literal true attests");
});
