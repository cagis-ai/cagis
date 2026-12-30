import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHooksConfig } from "./cagis.mjs";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));

// The child sees this process's env minus every CAGIS_* variable: an ambient CAGIS_SOURCE / CAGIS_FAIL_MODE /
// CAGIS_TOKEN from the developer's shell must not change what the hooks under test decide.
const NO_CAGIS_ENV = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CAGIS_")));

// Run a hooks script (by filename) with argv + stdin under an isolated HOME, so hooks read a clean
// (unconfigured) environment and behave deterministically offline. Returns { code, stdout }.
function runScript(file, argv, stdin, extraEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), "cagis-bin-"));
  try {
    const r = spawnSync(process.execPath, [join(HOOKS_DIR, file), ...argv], {
      input: stdin ?? "",
      env: { ...NO_CAGIS_ENV(), HOME: home, ...extraEnv },
      encoding: "utf8",
    });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// ---- buildHooksConfig (pure) ----------------------------------------------

test("buildHooksConfig node mode → `node <cagis-bin> hook <name>` commands, no MCP, no Notification", () => {
  const { hooks, mcpServers } = buildHooksConfig({ cliDir: "/c" });
  assert.equal(hooks.PreToolUse[0].hooks[0].command, 'node "/c/cagis-bin.mjs" hook approval');
  assert.equal(hooks.SessionStart[0].hooks[0].command, 'node "/c/cagis-bin.mjs" hook inventory');
  assert.equal(hooks.UserPromptSubmit[0].hooks[0].command, 'node "/c/cagis-bin.mjs" hook prompt');
  assert.equal(hooks.PostToolUse[0].hooks[0].command, 'node "/c/cagis-bin.mjs" hook output');
  assert.equal(hooks.PostToolUse[1].hooks[0].command, 'node "/c/cagis-bin.mjs" hook usage');
  assert.equal(hooks.PostToolUse[1].matcher, "Task|Skill|mcp__.*");
  assert.equal(hooks.SessionEnd[0].hooks[0].command, 'node "/c/cagis-bin.mjs" hook session-end');
  assert.equal(hooks.Stop[0].hooks[0].command, 'node "/c/cagis-bin.mjs" hook forensic');
  assert.equal(mcpServers, undefined, "ask_human MCP removed");
  assert.equal(hooks.Notification, undefined, "Slack notify hook removed");
});

test("buildHooksConfig binary mode → `<binary> hook <name>` (no node), no MCP", () => {
  const { hooks, mcpServers } = buildHooksConfig({ cliDir: "/c", binaryPath: "/b/cagis" });
  assert.equal(hooks.PreToolUse[0].hooks[0].command, '"/b/cagis" hook approval');
  assert.equal(hooks.PostToolUse[0].hooks[0].command, '"/b/cagis" hook output');
  assert.equal(hooks.SessionEnd[0].hooks[0].command, '"/b/cagis" hook session-end');
  assert.equal(hooks.Stop[0].hooks[0].command, '"/b/cagis" hook forensic');
  for (const ev of Object.values(hooks)) assert.doesNotMatch(ev[0].hooks[0].command, /\bnode\b/);
  assert.equal(mcpServers, undefined);
});

// ---- dispatch routing -----------------------------------------------------

test("dispatch: unknown hook exits 2 with a helpful message", () => {
  const r = runScript("cagis-bin.mjs", ["hook", "nope"], "");
  assert.equal(r.code, 2);
  assert.match(r.stderr, /cagis: unknown hook 'nope'\n  known: approval, prompt, output, inventory, session-end, usage, forensic, capture/);
  // `cagis hook` with no name at all: the same message, naming an empty hook (never "undefined").
  const bare = runScript("cagis-bin.mjs", ["hook"], "");
  assert.equal(bare.code, 2);
  assert.match(bare.stderr, /cagis: unknown hook ''\n  known: approval,/);
});

test("dispatch: `agents` routes to the CLI (lists agents, read-only)", () => {
  const r = runScript("cagis-bin.mjs", ["agents"], "");
  assert.equal(r.code, 0);
  assert.match(r.stdout, /AI coding agents on this machine/);
});

test("dispatch: `sync` re-runs the CLI's SessionStart sync; `reveal` delegates to its script", () => {
  const sync = runScript("cagis-bin.mjs", ["sync"], "");
  assert.equal(sync.code, 0, sync.stderr);
  assert.match(JSON.parse(sync.stdout).hookSpecificOutput.additionalContext, /NOT configured/, "unconfigured: the not-configured guidance");
  const reveal = runScript("cagis-bin.mjs", ["reveal"], "");
  assert.equal(reveal.code, 0, reveal.stderr);
  assert.match(reveal.stdout, /^CAGIS reveal — resolve DLP tokens/);
});

// ---- `cagis hook <name>` outcomes ---------------------------------------
// The individual hook modules no longer self-execute (cagis-bin is the sole entrypoint), so we
// assert the OUTCOME of dispatching each hook through the binary directly.

const OFFLINE = { CAGIS_POLICY_URL: "http://127.0.0.1:1/v1/policy/evaluate", CAGIS_APPROVALS_URL: "http://127.0.0.1:1/v1/approvals" };

test("hook prompt: clean prompt → exit 0, no stdout", () => {
  const stdin = JSON.stringify({ prompt: "hello world, nothing secret here" });
  const viaBin = runScript("cagis-bin.mjs", ["hook", "prompt"], stdin);
  assert.equal(viaBin.code, 0);
  assert.equal(viaBin.stdout, "");
});

test("hook output: clean output → exit 0, no stdout", () => {
  const stdin = JSON.stringify({ tool_name: "Bash", tool_output: "just some normal output" });
  const viaBin = runScript("cagis-bin.mjs", ["hook", "output"], stdin);
  assert.equal(viaBin.code, 0);
  assert.equal(viaBin.stdout, "");
});

test("hook session-end: clears vault → exit 0, no stdout", () => {
  const stdin = JSON.stringify({ session_id: "sess-xyz" });
  const viaBin = runScript("cagis-bin.mjs", ["hook", "session-end"], stdin);
  assert.equal(viaBin.code, 0);
  assert.equal(viaBin.stdout, "");
});

test("hook forensic: unreadable transcript / no token → exit 0, no stdout (fail-open, never blocks Stop)", () => {
  const stdin = JSON.stringify({ session_id: "s1", transcript_path: "/nonexistent/transcript.jsonl" });
  const viaBin = runScript("cagis-bin.mjs", ["hook", "forensic"], stdin, { CAGIS_TOKEN: "" });
  assert.equal(viaBin.code, 0);
  assert.equal(viaBin.stdout, "");
});

test("hook approval: offline auto-allow policy → a PreToolUse allow decision", () => {
  const home = mkdtempSync(join(tmpdir(), "cagis-pol-"));
  try {
    const policy = join(home, "policy.json");
    writeFileSync(policy, JSON.stringify({ autoAllowTools: ["Bash"] }));
    const env = { ...OFFLINE, CAGIS_POLICY_FILE: policy, CAGIS_LOCAL_PROMPT: "off" };
    const stdin = JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo hi" } });
    const viaBin = runScript("cagis-bin.mjs", ["hook", "approval"], stdin, env);
    assert.equal(viaBin.code, 0);
    const out = JSON.parse(viaBin.stdout).hookSpecificOutput;
    assert.equal(out.hookEventName, "PreToolUse");
    assert.equal(out.permissionDecision, "allow");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
