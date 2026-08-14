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

test("buildHooksConfig node mode → `node <path>` commands + node MCP", () => {
  const { hooks, mcpServers } = buildHooksConfig({ cliDir: "/c" });
  assert.equal(hooks.PreToolUse[0].hooks[0].command, 'node "/c/claude-approval-hook-v2.mjs"');
  assert.equal(hooks.SessionStart[0].hooks[0].command, 'node "/c/aireins-inventory.mjs"');
  assert.equal(mcpServers.aireins.command, "node");
  assert.deepEqual(mcpServers.aireins.args, ["/c/aireins-ask-mcp.mjs"]);
});

test("buildHooksConfig binary mode → `<binary> hook <name>` (no node)", () => {
  const { hooks, mcpServers } = buildHooksConfig({ cliDir: "/c", binaryPath: "/b/aireins" });
  assert.equal(hooks.PreToolUse[0].hooks[0].command, '"/b/aireins" hook approval');
  assert.equal(hooks.PostToolUse[0].hooks[0].command, '"/b/aireins" hook output');
  assert.equal(hooks.SessionEnd[0].hooks[0].command, '"/b/aireins" hook session-end');
  for (const ev of Object.values(hooks)) assert.doesNotMatch(ev[0].hooks[0].command, /\bnode\b/);
  assert.equal(mcpServers.aireins.command, "/b/aireins");
  assert.deepEqual(mcpServers.aireins.args, ["mcp"]);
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

// ---- equivalence: `aireins hook <name>` == running the hook directly ------
// (proves the guarded-main conversion preserved behavior and the dispatcher wires it correctly)

const OFFLINE = { AIREINS_POLICY_URL: "http://127.0.0.1:1/v1/policy/evaluate", AIREINS_APPROVALS_URL: "http://127.0.0.1:1/v1/approvals" };

test("equivalence: hook prompt (clean prompt → silent allow)", () => {
  const stdin = JSON.stringify({ prompt: "hello world, nothing secret here" });
  const direct = runScript("aireins-prompt-hook.mjs", [], stdin);
  const viaBin = runScript("aireins-bin.mjs", ["hook", "prompt"], stdin);
  assert.deepEqual(viaBin, direct);
});

test("equivalence: hook output (clean output → silent)", () => {
  const stdin = JSON.stringify({ tool_name: "Bash", tool_output: "just some normal output" });
  const direct = runScript("aireins-output-hook.mjs", [], stdin);
  const viaBin = runScript("aireins-bin.mjs", ["hook", "output"], stdin);
  assert.deepEqual(viaBin, direct);
});

test("equivalence: hook session-end (clears vault → exit 0, no stdout)", () => {
  const stdin = JSON.stringify({ session_id: "sess-xyz" });
  const direct = runScript("aireins-session-end.mjs", [], stdin);
  const viaBin = runScript("aireins-bin.mjs", ["hook", "session-end"], stdin);
  assert.deepEqual(viaBin, direct);
  assert.equal(viaBin.code, 0);
});

test("equivalence: hook approval (offline auto-allow policy → identical decision)", () => {
  const home = mkdtempSync(join(tmpdir(), "reins-pol-"));
  try {
    const policy = join(home, "policy.json");
    writeFileSync(policy, JSON.stringify({ autoAllowTools: ["Bash"] }));
    const env = { ...OFFLINE, AIREINS_POLICY_FILE: policy, AIREINS_LOCAL_PROMPT: "off" };
    const stdin = JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo hi" } });
    const direct = runScript("claude-approval-hook-v2.mjs", [], stdin, env);
    const viaBin = runScript("aireins-bin.mjs", ["hook", "approval"], stdin, env);
    assert.deepEqual(viaBin, direct);
    assert.match(viaBin.stdout, /"permissionDecision":"allow"/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
