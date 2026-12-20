// agent-claude.mjs — today's Claude Code behaviour behind the adapter interface. These pin the gate's
// output byte-for-byte and keep the adapter's hook plan in lock-step with buildHooksConfig (cagis.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import claude, { CLAUDE_HOOK_PLAN } from "./agent-claude.mjs";
import { buildHooksConfig } from "./cagis.mjs";

test("claude-code: stable, supports ask + updatedInput (Claude Code's native permission prompt + input rewrite)", () => {
  assert.equal(claude.id, "claude-code");
  assert.equal(claude.status, "stable");
  assert.deepEqual(claude.caps.approval, { ask: true, updatedInput: true });
  assert.deepEqual(claude.caps.prompt, { block: true });
  assert.ok(claude.caps.output);
});

test("claude-code: parse keeps Claude's own tool names and input (they ARE the canonical form)", () => {
  const raw = { session_id: "abc", transcript_path: "/t.jsonl", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status", description: "d" } };
  const ev = claude.parse("approval", raw);
  assert.equal(ev.agent, "claude-code");
  assert.equal(ev.sessionId, "abc");
  assert.equal(ev.cwd, "/w");
  assert.equal(ev.toolName, "Bash");
  assert.deepEqual(ev.toolInput, { command: "git status", description: "d" });
  assert.equal(ev.raw, raw);
  for (const name of ["Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "Task", "mcp__github__create_issue", "SomeNewTool"]) {
    assert.deepEqual(claude.toCanonical(name, { x: 1 }), { toolName: name, toolInput: { x: 1 } });
  }
});

test("claude-code: a missing tool_name / tool_input is today's 'unknown' / {}", () => {
  const ev = claude.parse("approval", {});
  assert.equal(ev.toolName, "unknown");
  assert.deepEqual(ev.toolInput, {});
});

test("claude-code: render(approval) is byte-for-byte today's PreToolUse JSON, exit 0, no stderr", () => {
  const exp = (d, r, extra = "") => `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"${d}","permissionDecisionReason":"${r}"${extra}}}`;
  assert.deepEqual(claude.render("approval", { decision: "allow", reason: "Auto-approved by policy." }), { stdout: exp("allow", "Auto-approved by policy."), stderr: "", exitCode: 0 });
  assert.deepEqual(claude.render("approval", { decision: "deny", reason: "Auto-denied by policy." }), { stdout: exp("deny", "Auto-denied by policy."), stderr: "", exitCode: 0 });
  assert.deepEqual(claude.render("approval", { decision: "ask", reason: "x" }), { stdout: exp("ask", "x"), stderr: "", exitCode: 0 });
  assert.equal(claude.render("approval", { decision: "allow", reason: "ok", updatedInput: { command: "v" } }).stdout, exp("allow", "ok", ',"updatedInput":{"command":"v"}'));
});

test("claude-code: hooks this slice has not migrated render as a no-op pass-through", () => {
  for (const hook of ["prompt", "output", "usage", "inventory", "session-end", "forensic"]) {
    assert.deepEqual(claude.render(hook, { block: true, reason: "x" }), { stdout: "", stderr: "", exitCode: 0 });
  }
});

test("claude-code: wirePlan is EXACTLY buildHooksConfig (events, matchers, timeouts, hook names) — no drift", () => {
  const command = (h) => `node ${JSON.stringify("/c/cagis-bin.mjs")} hook ${h}`;
  const plan = claude.wirePlan({ command });
  assert.deepEqual(plan.hooks, buildHooksConfig({ cliDir: "/c" }).hooks);
  assert.deepEqual(plan.files, [{ path: "~/.claude/settings.json", kind: "json" }]);
  assert.ok(Object.isFrozen(CLAUDE_HOOK_PLAN));
});

test("claude-code: wire/unwire are not routed through the adapter yet — they say what to run instead", () => {
  assert.throws(() => claude.wire({ home: "/h" }), /cagis install/);
  assert.throws(() => claude.unwire({ home: "/h" }), /not yet supported/);
});

// detect — today's `cagis agents` semantics, against an injected fs.
function fs(files) {
  return { readText: (p) => (p in files ? files[p] : ""), exists: (p) => p in files || Object.keys(files).some((f) => f.startsWith(p + "/")) };
}
const H = "/home/u";
const SETTINGS = join(H, ".claude", "settings.json");
const PLUGINS = join(H, ".claude", "plugins", "installed_plugins.json");

test("claude-code detect: not installed without ~/.claude", () => {
  assert.deepEqual(claude.detect({ home: H, ...fs({}) }), { installed: false, governed: false, via: null, problems: [] });
});

test("claude-code detect: governed via settings.json hooks that reference CAGIS", () => {
  const files = { [SETTINGS]: JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: 'node "/x/.cagis/cli/cagis-bin.mjs" hook approval' }] }] } }) };
  assert.deepEqual(claude.detect({ home: H, ...fs(files) }), { installed: true, governed: true, via: "settings.json hooks", problems: [] });
});

test("claude-code detect: governed via the enabled cagis plugin; a disabled plugin and no hooks is NOT governed", () => {
  const plugin = { [PLUGINS]: JSON.stringify({ plugins: { "cagis@cagis": [{ version: "2" }] } }) };
  const on = claude.detect({ home: H, ...fs({ ...plugin, [SETTINGS]: "{}" }) });
  assert.equal(on.governed, true);
  assert.equal(on.via, "plugin");
  const off = claude.detect({ home: H, ...fs({ ...plugin, [SETTINGS]: JSON.stringify({ enabledPlugins: { "cagis@cagis": false } }) }) });
  assert.equal(off.installed, true);
  assert.equal(off.governed, false);
  assert.equal(off.via, null);
});

test("claude-code detect: an unreadable / corrupt settings.json is 'installed, not governed', never a throw", () => {
  const d = claude.detect({ home: H, ...fs({ [SETTINGS]: "{corrupt" }) });
  assert.equal(d.installed, true);
  assert.equal(d.governed, false);
});
