import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assetOf, beacon, main } from "./cagis-usage.mjs";

// Swap globals/env for a test, always restoring them (each test file is its own process, but keep the
// suite hermetic so ordering never matters). `fetch` is captured so we assert the beacon WITHOUT a network.
// CRITICAL for determinism: beacon() reads ~/.cagis/config.json for a fallback token, so we point HOME at a
// FRESH temp dir per test — otherwise the real config on a machine where `cagis install` has run would leak a
// token into the "no token" cases and flake the suite (CLAUDE.md §1: stub I/O). Pass `configToken` to write a
// config.json under that temp HOME and exercise the file-based token path deterministically on ANY machine.
function withStubs({ token = "", env = {}, stdin = null, configToken = null, configApiBase = null } = {}) {
  const home = mkdtempSync(join(tmpdir(), "cagis-usage-test-"));
  const saved = {
    fetch: globalThis.fetch, exit: process.exit, stdin: Object.getOwnPropertyDescriptor(process, "stdin"),
    env: {
      CAGIS_TOKEN: process.env.CAGIS_TOKEN, CAGIS_API_BASE: process.env.CAGIS_API_BASE,
      CAGIS_USAGE_URL: process.env.CAGIS_USAGE_URL, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    },
  };
  const calls = [];
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: true }; };
  process.exit = () => {}; // main() calls process.exit(0) — must not kill the test runner
  delete process.env.CAGIS_TOKEN; delete process.env.CAGIS_API_BASE; delete process.env.CAGIS_USAGE_URL;
  process.env.HOME = home; process.env.USERPROFILE = home; // os.homedir() → this empty temp dir (no config by default)
  if (configToken || configApiBase) {
    mkdirSync(join(home, ".cagis"), { recursive: true });
    writeFileSync(join(home, ".cagis", "config.json"), JSON.stringify({ token: configToken || undefined, apiBase: configApiBase || undefined }));
  }
  if (token) process.env.CAGIS_TOKEN = token;
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  if (stdin != null) Object.defineProperty(process, "stdin", { value: Readable.from([Buffer.from(stdin)]), configurable: true });
  const restore = () => {
    globalThis.fetch = saved.fetch; process.exit = saved.exit;
    if (saved.stdin) Object.defineProperty(process, "stdin", saved.stdin);
    for (const [k, v] of Object.entries(saved.env)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
    try { rmSync(home, { recursive: true, force: true }); } catch { /* temp cleanup best-effort */ }
  };
  return { calls, restore, home };
}

test("assetOf: Skill → skill name from input.skill", () => {
  assert.deepEqual(assetOf("Skill", { skill: "pptx", args: "make a deck" }), { kind: "skill", name: "pptx" });
  assert.deepEqual(assetOf("Skill", { name: "docx" }), { kind: "skill", name: "docx" });
  assert.equal(assetOf("Skill", {}), null, "no skill name → null (don't record a blank)");
});

test("assetOf: Task → subagent_type", () => {
  assert.deepEqual(assetOf("Task", { subagent_type: "Explore", description: "search" }), { kind: "subagent", name: "Explore" });
  assert.equal(assetOf("Task", { description: "no type" }), null);
});

test("assetOf: mcp__<server>__<tool> → server (plugin/MCP), underscores in tool preserved", () => {
  assert.deepEqual(assetOf("mcp__github__create_pr", {}), { kind: "mcp", name: "github" });
  assert.deepEqual(assetOf("mcp__slack-mcp__send_message", {}), { kind: "mcp", name: "slack-mcp" });
  assert.deepEqual(assetOf("mcp__473b4a39-8061__get_context", {}), { kind: "mcp", name: "473b4a39-8061" });
});

test("assetOf: ordinary tools → null (never recorded)", () => {
  for (const t of ["Bash", "Read", "Edit", "Write", "WebFetch", "Grep", "Glob", "", null, undefined]) {
    assert.equal(assetOf(t, { command: "ls" }), null, `${t} should not be a usage signal`);
  }
});

test("assetOf: names are clamped to 200 chars (metadata bound)", () => {
  const long = "x".repeat(500);
  assert.equal(assetOf("Skill", { skill: long }).name.length, 200);
});

test("beacon: no agent token → no network call (silent no-op)", async () => {
  const { calls, restore } = withStubs({ token: "", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" } });
  try {
    const r = beacon({ kind: "skill", name: "pptx" }, { tool_name: "Skill" });
    assert.equal(r, undefined, "returns before fetch when there's no token");
    assert.equal(calls.length, 0);
  } finally { restore(); }
});

test("beacon: with a token → fire-and-forget POST carrying only metadata (no args/content)", async () => {
  const { calls, restore } = withStubs({ token: "cgs_tkn", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" } });
  try {
    await beacon({ kind: "mcp", name: "github" }, { tool_name: "mcp__github__create_pr", session_id: "s1", cwd: "/repo" });
    assert.equal(calls.length, 1);
    const { url, opts } = calls[0];
    assert.equal(url, "http://127.0.0.1:9/usage");
    assert.equal(opts.method, "POST");
    assert.equal(opts.headers.authorization, "Bearer cgs_tkn");
    const body = JSON.parse(opts.body);
    assert.deepEqual(body, { kind: "mcp", name: "github", toolName: "mcp__github__create_pr", sessionId: "s1", cwd: "/repo" });
    assert.ok(!("tool_input" in body) && !("input" in body), "tool args/content never leave the machine");
  } finally { restore(); }
});

test("beacon: URL derives from CAGIS_API_BASE when CAGIS_USAGE_URL is unset (trailing slash trimmed)", async () => {
  const { calls, restore } = withStubs({ token: "t", env: { CAGIS_API_BASE: "https://cagisai.aiatscale.dev/api/" } });
  try {
    await beacon({ kind: "skill", name: "docx" }, { tool_name: "Skill" });
    assert.equal(calls[0].url, "https://cagisai.aiatscale.dev/api/v1/asset-usage");
  } finally { restore(); }
});

test("beacon: falls back to token + apiBase from ~/.cagis/config.json when env is unset", async () => {
  // No CAGIS_TOKEN/CAGIS_API_BASE/CAGIS_USAGE_URL in env — everything comes from the config file under the
  // isolated temp HOME, so this deterministically covers the JSON.parse-success + cfg.token/cfg.apiBase paths.
  const { calls, restore } = withStubs({ token: "", configToken: "cgs_fromfile", configApiBase: "https://cfg.example/api" });
  try {
    await beacon({ kind: "subagent", name: "Explore" }, { tool_name: "Task" });
    assert.equal(calls.length, 1, "the file token authorizes the beacon");
    assert.equal(calls[0].opts.headers.authorization, "Bearer cgs_fromfile");
    assert.equal(calls[0].url, "https://cfg.example/api/v1/asset-usage");
  } finally { restore(); }
});

test("beacon: an unparseable ~/.cagis/config.json is swallowed (no token, no crash, no call)", async () => {
  const { calls, restore, home } = withStubs({ token: "" });
  try {
    mkdirSync(join(home, ".cagis"), { recursive: true });
    writeFileSync(join(home, ".cagis", "config.json"), "{ this is not json");
    assert.doesNotThrow(() => beacon({ kind: "skill", name: "x" }, { tool_name: "Skill" }));
    assert.equal(calls.length, 0, "a broken config never yields a token, so no beacon fires");
  } finally { restore(); }
});

test("main: reads stdin, classifies, and beacons a usage signal", async () => {
  const payload = JSON.stringify({ tool_name: "Skill", tool_input: { skill: "pptx" }, session_id: "s9", cwd: "/w" });
  const { calls, restore } = withStubs({ token: "t", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" }, stdin: payload });
  try {
    await main();
    assert.equal(calls.length, 1, "a Skill invocation beacons exactly once");
    assert.equal(JSON.parse(calls[0].opts.body).name, "pptx");
  } finally { restore(); }
});

test("main: ordinary tool → no beacon; malformed stdin → no throw", async () => {
  let s = withStubs({ token: "t", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" }, stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }) });
  try { await main(); assert.equal(s.calls.length, 0, "Bash is not a usage signal"); } finally { s.restore(); }
  s = withStubs({ token: "t", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" }, stdin: "not json{" });
  try { await main(); assert.equal(s.calls.length, 0, "malformed payload is swallowed, never crashes the session"); } finally { s.restore(); }
});
