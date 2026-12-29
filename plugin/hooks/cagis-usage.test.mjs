import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assetOf, beacon, main } from "./cagis-usage.mjs";
import { ADAPTERS } from "./agent-registry.mjs";
import { plannedAdapter } from "./adapter-kit.mjs";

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
  const { calls, restore } = withStubs({ token: "t", env: { CAGIS_API_BASE: "https://cagis.example.com/api/" } });
  try {
    await beacon({ kind: "skill", name: "docx" }, { tool_name: "Skill" });
    assert.equal(calls[0].url, "https://cagis.example.com/api/v1/asset-usage");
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

// Best-effort on every network failure (in-process, so these branches count toward coverage): a POST that rejects,
// a fetch that throws synchronously, and one that hangs (bounded by the 4 s abort timer) all end the hook quietly.
const skillPayload = JSON.stringify({ tool_name: "Skill", tool_input: { skill: "pptx" }, session_id: "s9", cwd: "/w" });

test("main: a usage POST that REJECTS is swallowed — the hook still ends (exit 0)", async () => {
  const s = withStubs({ token: "t", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" }, stdin: skillPayload });
  let exited = null;
  process.exit = (c) => { exited = c; };
  globalThis.fetch = async (url, opts) => { s.calls.push({ url, opts }); throw new Error("ECONNREFUSED"); };
  try {
    await main();
    assert.equal(s.calls.length, 1);
    assert.equal(exited, 0);
  } finally { s.restore(); }
});

test("main: a fetch that THROWS synchronously is caught by main's best-effort guard (exit 0)", async () => {
  const s = withStubs({ token: "t", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" }, stdin: skillPayload });
  let exited = null;
  process.exit = (c) => { exited = c; };
  globalThis.fetch = () => { throw new TypeError("fetch is broken"); };
  try {
    await main();
    assert.equal(exited, 0);
  } finally { s.restore(); }
});

test("main: a HANGING usage POST is aborted by its 4 s timer — the hook never waits forever", async () => {
  const s = withStubs({ token: "t", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" }, stdin: skillPayload });
  let signal = null;
  globalThis.fetch = (_url, opts) => { signal = opts.signal; return new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(new Error("aborted")))); };
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let done = false;
    const p = main().finally(() => { done = true; });
    let elapsed = 0;
    while (!done && elapsed < 6000) { await new Promise((r) => setImmediate(r)); mock.timers.tick(100); elapsed += 100; }
    assert.equal(done, true, `still waiting after ${elapsed} ms of (mocked) time`); // before awaiting: fail, never hang
    await p;
    assert.equal(signal.aborted, true);
    assert.ok(elapsed >= 4000, `aborted only after the 4 s bound (at ${elapsed} ms)`);
  } finally {
    mock.timers.reset();
    s.restore();
  }
});

// The real registry ships no planned adapter today; the planned path is exercised with a synthetic stub.
test("main: a planned agent (injected stub) sends nothing", async () => {
  const planned = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent" });
  const adapters = { ...ADAPTERS, [planned.id]: planned };
  const s = withStubs({ token: "t", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" }, stdin: skillPayload });
  try { await main(["--agent", "zz-planned"], { adapters }); assert.equal(s.calls.length, 0); } finally { s.restore(); }
});

test("main: garbage stdin and an unknown agent send nothing", async () => {
  for (const [stdin, args] of [["{{nope", []], ["", []], [skillPayload, ["--agent", "bogus"]]]) {
    const s = withStubs({ token: "t", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" }, stdin });
    try { await main(args); assert.equal(s.calls.length, 0, JSON.stringify([stdin, args])); } finally { s.restore(); }
  }
});

// ---- the agent's no-op answer: adapter.render("usage", {}) on every exit once the agent is known -----------------
// Usage never has anything to say, so every exit is its no-op: empty for Claude Code (bytes unchanged), {} for
// Antigravity and {"cancel":false} for Cline, whose hooks read one JSON answer on every call.
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "agents");
const agentFixture = (agent, name) => readFileSync(join(FIXTURES, agent, `${name}.json`), "utf8");
function sinkIo() {
  const out = { stdout: "", stderr: "", exits: [] };
  const sink = (k) => ({ write: (t, cb) => { out[k] += t; if (cb) cb(); return true; } });
  out.io = { stdout: sink("stdout"), stderr: sink("stderr"), exit: (c) => out.exits.push(c) };
  return out;
}

test("main: every exit answers with the agent's no-op — Antigravity {}, Cline {\"cancel\":false}, Claude Code nothing", async () => {
  for (const [args, stdin, want] of [
    [["--agent", "antigravity"], agentFixture("antigravity", "post-tool-use-run-command"), "{}"],
    [["--agent", "antigravity"], "{{nope", "{}"],
    [["--agent", "cline"], agentFixture("cline", "post-tool-use"), '{"cancel":false}'],
    [["--agent", "cline"], "", '{"cancel":false}'],
    [[], skillPayload, ""],
    [[], "{{nope", ""],
  ]) {
    const s = withStubs({ token: "t", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" }, stdin });
    const o = sinkIo();
    try { await main(args, { io: o.io }); } finally { s.restore(); }
    assert.deepEqual([o.stdout, o.stderr, o.exits], [want, "", [0]], JSON.stringify([args, stdin.slice(0, 20)]));
  }
});

test("main: the no-op answer comes AFTER the usage beacon (an Antigravity MCP call is still recorded)", async () => {
  const mcp = { ...JSON.parse(agentFixture("antigravity", "pre-tool-use-call-mcp-tool")), hookEventName: "PostToolUse", result: "ok" };
  const s = withStubs({ token: "t", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" }, stdin: JSON.stringify(mcp) });
  const o = sinkIo();
  try { await main(["--agent", "antigravity"], { io: o.io }); } finally { s.restore(); }
  assert.equal(s.calls.length, 1);
  assert.equal(JSON.parse(s.calls[0].opts.body).source, "antigravity");
  assert.deepEqual([o.stdout, o.exits], ["{}", [0]]);
});

test("main: an unknown agent stays silent (no answer in any protocol)", async () => {
  const s = withStubs({ token: "t", env: { CAGIS_USAGE_URL: "http://127.0.0.1:9/usage" }, stdin: skillPayload });
  const o = sinkIo();
  let exited = null;
  const savedExit = process.exit;
  process.exit = (c) => { exited = c; };
  try { await main(["--agent", "bogus"], { io: o.io }); } finally { process.exit = savedExit; s.restore(); }
  assert.deepEqual([o.stdout, o.stderr, o.exits, exited], ["", "", [], 0]);
});
