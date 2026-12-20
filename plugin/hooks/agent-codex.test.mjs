// agent-codex.mjs — TODAY's Codex behaviour behind the adapter interface (slice 1). Codex honours only a
// deny from this gate, so ask degrades to deny and updatedInput is never sent. The output bytes are the
// same PreToolUse JSON the gate printed before the adapter layer existed. (Slice 2 upgrades Codex: empty
// allow, wider matcher, hooks-on-by-default detection, absolute-runtime wiring.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import codex from "./agent-codex.mjs";
import { degradeApproval } from "./adapter-kit.mjs";
import { codexHookCommand } from "./codex-wire.mjs";

test("codex: stable, deny-only (no ask, no updatedInput), approval is the only wired hook today", () => {
  assert.equal(codex.id, "codex");
  assert.equal(codex.status, "stable");
  assert.deepEqual(codex.caps.approval, { ask: false, updatedInput: false });
  assert.equal(codex.caps.prompt, null);
  assert.equal(codex.caps.output, null);
});

test("codex: parse a Codex PreToolUse payload (Claude-shaped fields; Bash input is {command})", () => {
  const raw = { session_id: "019a-sess", turn_id: "t1", transcript_path: null, cwd: "/repo", hook_event_name: "PreToolUse", model: "gpt-5", permission_mode: "default", tool_name: "Bash", tool_use_id: "u1", tool_input: { command: "ls -la" } };
  const ev = codex.parse("approval", raw);
  assert.equal(ev.agent, "codex");
  assert.equal(ev.sessionId, "019a-sess");
  assert.equal(ev.cwd, "/repo");
  assert.equal(ev.toolName, "Bash");
  assert.deepEqual(ev.toolInput, { command: "ls -la" });
  assert.equal(ev.transcriptPath, null);
  assert.equal(codex.parse("approval", { workspace_roots: ["/r1"] }).cwd, "/r1");
});

test("codex: render(approval) after degrade reproduces today's bytes (ask → deny + suffix; JSON on stdout; exit 0)", () => {
  const caps = codex.caps.approval;
  const exp = (d, r) => `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"${d}","permissionDecisionReason":"${r}"}}`;
  assert.deepEqual(codex.render("approval", degradeApproval({ decision: "ask", reason: "CAGIS: x" }, caps)),
    { stdout: exp("deny", "CAGIS: x (blocked — this agent cannot prompt for approval)"), stderr: "", exitCode: 0 });
  assert.deepEqual(codex.render("approval", degradeApproval({ decision: "deny", reason: "nope" }, caps)), { stdout: exp("deny", "nope"), stderr: "", exitCode: 0 });
  assert.deepEqual(codex.render("approval", degradeApproval({ decision: "allow", reason: "ok", updatedInput: { command: "v" } }, caps)), { stdout: exp("allow", "ok"), stderr: "", exitCode: 0 });
  assert.deepEqual(codex.render("prompt", { block: true, reason: "x" }), { stdout: "", stderr: "", exitCode: 0 });
});

test("codex: wirePlan mirrors today's mergeCodexHooks entry (matcher ^Bash$, timeout 30)", () => {
  const plan = codex.wirePlan({ command: (h) => `cagis hook ${h} --agent codex` });
  assert.deepEqual(plan.files, [{ path: "~/.codex/config.toml", kind: "toml" }, { path: "~/.codex/hooks.json", kind: "json" }]);
  assert.deepEqual(plan.hooks, { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: "cagis hook approval --agent codex", timeout: 30 }] }] });
});

test("codex: wire delegates to today's wireCodex (temp home) and is idempotent; detect then reports governed", () => {
  const home = mkdtempSync(join(tmpdir(), "cagis-codex-"));
  try {
    const cliDir = join(home, ".cagis", "cli");
    const first = codex.wire({ home, cliDir });
    assert.equal(first.changed, true);
    assert.deepEqual(first.files, [join(home, ".codex", "config.toml"), join(home, ".codex", "hooks.json")]);
    const hooks = JSON.parse(readFileSync(join(home, ".codex", "hooks.json"), "utf8"));
    assert.equal(hooks.hooks.PreToolUse[0].hooks[0].command, codexHookCommand(cliDir));
    assert.equal(codex.wire({ home, cliDir }).changed, false, "second run changes nothing");
    const d = codex.detect({ home });
    assert.deepEqual(d, { installed: true, governed: true, via: "hooks.json", problems: [] });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("codex: wire in binary mode routes through the binary", () => {
  const home = mkdtempSync(join(tmpdir(), "cagis-codex-"));
  try {
    codex.wire({ home, binaryPath: "/usr/local/bin/cagis" });
    const hooks = JSON.parse(readFileSync(join(home, ".codex", "hooks.json"), "utf8"));
    assert.equal(hooks.hooks.PreToolUse[0].hooks[0].command, codexHookCommand(null, "/usr/local/bin/cagis"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("codex detect: today's semantics — installed = ~/.codex exists; governed needs codex_hooks=true AND a CAGIS entry", () => {
  const home = mkdtempSync(join(tmpdir(), "cagis-codex-"));
  try {
    assert.deepEqual(codex.detect({ home }), { installed: false, governed: false, via: null, problems: [] });
    mkdirSync(join(home, ".codex"));
    assert.deepEqual(codex.detect({ home }), { installed: true, governed: false, via: null, problems: [] });
    writeFileSync(join(home, ".codex", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: "CAGIS_SOURCE=codex node x hook approval" }] }] } }));
    assert.equal(codex.detect({ home }).governed, false, "hooks feature not enabled in config.toml");
    writeFileSync(join(home, ".codex", "config.toml"), "[features]\ncodex_hooks = true\n");
    assert.equal(codex.detect({ home }).governed, true);
    assert.ok(!existsSync(join(home, ".codex", "hooks.json.pre-cagis.bak")), "detect is read-only");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("codex: unwire is not supported yet (slice 2) and says so", () => {
  assert.throws(() => codex.unwire({ home: "/h" }), /not yet supported/);
});
