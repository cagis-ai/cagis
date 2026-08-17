import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHooksConfig } from "./aireins.mjs";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));

// Run a hooks script (by filename) with argv + stdin under an isolated HOME, so hooks read a clean
// (unconfigured) environment and behave deterministically offline. Returns { code, stdout }.
function runScript(file, argv, stdin, extraEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), "reins-bin-"));
  try {
    const r = spawnSync(process.execPath, [join(HOOKS_DIR, file), ...argv], {
      input: stdin ?? "",
      env: { ...process.env, HOME: home, ...extraEnv },
      encoding: "utf8",
    });
    return { code: r.status, stdout: r.stdout };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// ---- buildHooksConfig (pure) ----------------------------------------------

test("buildHooksConfig node mode → `node <aireins-bin> hook <name>` commands, no MCP, no Notification", () => {
  const { hooks, mcpServers } = buildHooksConfig({ cliDir: "/c" });
  assert.equal(hooks.PreToolUse[0].hooks[0].command, 'node "/c/aireins-bin.mjs" hook approval');
  assert.equal(hooks.SessionStart[0].hooks[0].command, 'node "/c/aireins-bin.mjs" hook inventory');
  assert.equal(hooks.UserPromptSubmit[0].hooks[0].command, 'node "/c/aireins-bin.mjs" hook prompt');
  assert.equal(hooks.PostToolUse[0].hooks[0].command, 'node "/c/aireins-bin.mjs" hook output');
  assert.equal(hooks.SessionEnd[0].hooks[0].command, 'node "/c/aireins-bin.mjs" hook session-end');
  assert.equal(mcpServers, undefined, "ask_human MCP removed");
  assert.equal(hooks.Notification, undefined, "Slack notify hook removed");
});

test("buildHooksConfig binary mode → `<binary> hook <name>` (no node), no MCP", () => {
  const { hooks, mcpServers } = buildHooksConfig({ cliDir: "/c", binaryPath: "/b/aireins" });
  assert.equal(hooks.PreToolUse[0].hooks[0].command, '"/b/aireins" hook approval');
  assert.equal(hooks.PostToolUse[0].hooks[0].command, '"/b/aireins" hook output');
  assert.equal(hooks.SessionEnd[0].hooks[0].command, '"/b/aireins" hook session-end');
  for (const ev of Object.values(hooks)) assert.doesNotMatch(ev[0].hooks[0].command, /\bnode\b/);
  assert.equal(mcpServers, undefined);
});

// ---- dispatch routing -----------------------------------------------------

test("dispatch: unknown hook exits 2 with a helpful message", () => {
  const r = runScript("aireins-bin.mjs", ["hook", "nope"], "");
  assert.equal(r.code, 2);
});

test("dispatch: `agents` routes to the CLI (lists agents, read-only)", () => {
  const r = runScript("aireins-bin.mjs", ["agents"], "");
  assert.equal(r.code, 0);
  assert.match(r.stdout, /AI coding agents on this machine/);
});

// ---- `aireins hook <name>` outcomes ---------------------------------------
// The individual hook modules no longer self-execute (aireins-bin is the sole entrypoint), so we
// assert the OUTCOME of dispatching each hook through the binary directly.

const OFFLINE = { AIREINS_POLICY_URL: "http://127.0.0.1:1/v1/policy/evaluate", AIREINS_APPROVALS_URL: "http://127.0.0.1:1/v1/approvals" };

test("hook prompt: clean prompt → exit 0, no stdout", () => {
  const stdin = JSON.stringify({ prompt: "hello world, nothing secret here" });
  const viaBin = runScript("aireins-bin.mjs", ["hook", "prompt"], stdin);
  assert.equal(viaBin.code, 0);
  assert.equal(viaBin.stdout, "");
});

test("hook output: clean output → exit 0, no stdout", () => {
  const stdin = JSON.stringify({ tool_name: "Bash", tool_output: "just some normal output" });
  const viaBin = runScript("aireins-bin.mjs", ["hook", "output"], stdin);
  assert.equal(viaBin.code, 0);
  assert.equal(viaBin.stdout, "");
});

test("hook session-end: clears vault → exit 0, no stdout", () => {
  const stdin = JSON.stringify({ session_id: "sess-xyz" });
  const viaBin = runScript("aireins-bin.mjs", ["hook", "session-end"], stdin);
  assert.equal(viaBin.code, 0);
  assert.equal(viaBin.stdout, "");
});

test("hook approval: offline auto-allow policy → a PreToolUse allow decision", () => {
  const home = mkdtempSync(join(tmpdir(), "reins-pol-"));
  try {
    const policy = join(home, "policy.json");
    writeFileSync(policy, JSON.stringify({ autoAllowTools: ["Bash"] }));
    const env = { ...OFFLINE, AIREINS_POLICY_FILE: policy, AIREINS_LOCAL_PROMPT: "off" };
    const stdin = JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo hi" } });
    const viaBin = runScript("aireins-bin.mjs", ["hook", "approval"], stdin, env);
    assert.equal(viaBin.code, 0);
    const out = JSON.parse(viaBin.stdout).hookSpecificOutput;
    assert.equal(out.hookEventName, "PreToolUse");
    assert.equal(out.permissionDecision, "allow");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
