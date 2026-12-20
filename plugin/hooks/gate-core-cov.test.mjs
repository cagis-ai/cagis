// In-process tests of the approval gate's adapter plumbing, through main(args, { stdin, io, adapters }).
// Covers the fail-closed paths no shipped adapter can reach: a render that throws or returns garbage, a
// parse that throws, a registry lookup that throws — each must still end in ONE enforced deny — and a
// sniff-resolved adapter driving the output format.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate BEFORE importing the gate: vault/log/trail paths and the policy URL are fixed at module load.
process.env.HOME = mkdtempSync(join(tmpdir(), "cagis-gate-core-"));
process.env.USERPROFILE = process.env.HOME;
process.env.CAGIS_POLICY_URL = "http://127.0.0.1:9/v1/policy/evaluate"; // offline
process.env.CAGIS_EVAL_TIMEOUT_MS = "800";
for (const k of ["CAGIS_SOURCE", "CAGIS_DENY_ONLY", "CAGIS_FAIL_MODE", "CAGIS_TOKEN", "CAGIS_POLICY_FILE"]) delete process.env[k];
const { main } = await import("./claude-approval-hook-v2.mjs");
const { ADAPTERS } = await import("./agent-registry.mjs");
const { claudeStyleApproval } = await import("./adapter-kit.mjs");

// Run the gate in-process; capture what it would print and the exit code it would use.
async function gate({ args = [], payload = { session_id: "s", tool_name: "Bash", tool_input: { command: "echo hi" } }, adapters, raw } = {}) {
  const out = { stdout: "", stderr: "", exit: null };
  const sink = (k) => ({ write: (c, cb) => { out[k] += c; cb(); return true; } });
  await main(args, {
    stdin: Readable.from([raw ?? JSON.stringify(payload)]),
    io: { stdout: sink("stdout"), stderr: sink("stderr"), exit: (c) => { out.exit = c; } },
    adapters,
  });
  return out;
}
const isDualDeny = (o) => o.exit === 2 && o.stderr.trim() && JSON.parse(o.stdout).hookSpecificOutput.permissionDecision === "deny";

const fake = (over = {}) => ({
  id: "fake", label: "Fake", status: "beta",
  caps: { approval: { ask: false, updatedInput: false }, prompt: null, output: null },
  toCanonical: (n, i) => ({ toolName: n || "unknown", toolInput: i || {} }),
  parse: (hook, p) => ({ ...ADAPTERS["claude-code"].parse(hook, p), agent: "fake" }),
  render: (hook, r) => claudeStyleApproval(r),
  ...over,
});

test("default: the real registry is used when no adapters are injected (Claude Code, offline → ask)", async () => {
  const o = await gate();
  assert.equal(o.exit, 0);
  assert.equal(JSON.parse(o.stdout).hookSpecificOutput.permissionDecision, "ask");
});

test("a render that THROWS is replaced by the dual-form deny (never a silent, allow-equivalent exit)", async () => {
  const adapters = { fake: fake({ render: () => { throw new Error("render bug"); } }) };
  const o = await gate({ args: ["--agent", "fake"], adapters });
  assert.ok(isDualDeny(o), JSON.stringify(o));
  assert.match(o.stderr, /could not render the decision for the 'fake' agent/);
});

test("a render that returns garbage (undefined / wrong types) is replaced by the dual-form deny", async () => {
  for (const bad of [undefined, null, "allow", { stdout: 1, stderr: "", exitCode: 0 }, { stdout: "", stderr: "", exitCode: "0" }]) {
    const adapters = { fake: fake({ render: () => bad }) };
    const o = await gate({ args: ["--agent", "fake"], adapters });
    assert.ok(isDualDeny(o), `render → ${JSON.stringify(bad)}`);
  }
});

test("a parse that throws fails closed (CAGIS_FAIL_MODE default deny), rendered through the adapter", async () => {
  const adapters = { fake: fake({ parse: () => { throw new Error("parse bug"); } }) };
  const o = await gate({ args: ["--agent", "fake"], adapters });
  assert.equal(o.exit, 0);
  const d = JSON.parse(o.stdout).hookSpecificOutput;
  assert.equal(d.permissionDecision, "deny");
  assert.match(d.permissionDecisionReason, /hook error \(parse bug\)/);
});

test("a registry lookup that throws still ends in the dual-form deny", async () => {
  const adapters = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("registry exploded"); }, ownKeys() { throw new Error("registry exploded"); } });
  const o = await gate({ adapters });
  assert.ok(isDualDeny(o));
  assert.match(o.stderr, /unknown agent 'unresolved'/);
});

test("a registry without the claude-code default denies (no silent fallback to some other format)", async () => {
  const o = await gate({ adapters: { fake: fake() } });
  assert.ok(isDualDeny(o));
});

test("a SNIFFED adapter drives the output: its caps (deny-only) apply to a payload it recognises", async () => {
  const adapters = { "claude-code": ADAPTERS["claude-code"], fake: fake({ sniff: (p) => p.hook_event_name === "beforeShellExecution" }) };
  const sniffed = await gate({ adapters, payload: { hook_event_name: "beforeShellExecution", session_id: "s", tool_name: "Bash", tool_input: { command: "echo hi" } } });
  const d = JSON.parse(sniffed.stdout).hookSpecificOutput;
  assert.equal(d.permissionDecision, "deny", "offline ask degraded by the sniffed adapter's caps");
  assert.match(d.permissionDecisionReason, /cannot prompt for approval/);
  const plain = await gate({ adapters });
  assert.equal(JSON.parse(plain.stdout).hookSpecificOutput.permissionDecision, "ask", "a Claude payload is not sniffed");
});
