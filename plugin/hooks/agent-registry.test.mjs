// agent-registry.mjs — which adapter handles a hook invocation, and how CAGIS writes/recognises its own
// hook commands. Resolution order (DESIGN §2.1): explicit --agent → CAGIS_SOURCE env → payload sniff →
// claude-code. An UNKNOWN explicit id resolves to no adapter so the gate can fail closed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTERS, AGENT_IDS, getAdapter, resolveAgent, resolveHookEvent, isCagisCommand, buildCommand } from "./agent-registry.mjs";

// ---- getAdapter ------------------------------------------------------------------------------------

test("getAdapter: known ids return their adapter; unknown / prototype keys return null", () => {
  assert.equal(getAdapter("claude-code").id, "claude-code");
  assert.equal(getAdapter("codex").id, "codex");
  assert.equal(getAdapter("cursor").status, "planned");
  for (const bad of ["bogus", "", undefined, null, "__proto__", "constructor", "toString", "hasOwnProperty", "Codex"]) {
    assert.equal(getAdapter(bad), null, `getAdapter(${JSON.stringify(bad)})`);
  }
});

test("ADAPTERS / AGENT_IDS: frozen, and every key maps to the adapter with that id", () => {
  assert.ok(Object.isFrozen(ADAPTERS));
  assert.ok(Object.isFrozen(AGENT_IDS));
  for (const id of AGENT_IDS) assert.equal(ADAPTERS[id].id, id);
});

// ---- resolveAgent ----------------------------------------------------------------------------------

const sniffer = (id, pred) => ({ id, label: id, status: "beta", caps: { approval: { ask: false, updatedInput: false } }, sniff: pred });

test("resolveAgent: default (no arg, no env, no sniff) is claude-code — today's behaviour for every existing wiring", () => {
  const r = resolveAgent({ args: [], env: {}, payload: { tool_name: "Bash" } });
  assert.equal(r.adapter, ADAPTERS["claude-code"]);
  assert.equal(r.id, "claude-code");
  assert.equal(r.via, "default");
  // No options at all = the real process.env: hermetic only with CAGIS_SOURCE scrubbed for the call.
  const ambient = process.env.CAGIS_SOURCE;
  delete process.env.CAGIS_SOURCE;
  try { assert.equal(resolveAgent().id, "claude-code", "no options at all"); } finally { if (ambient !== undefined) process.env.CAGIS_SOURCE = ambient; }
});

test("resolveAgent: an explicit --agent wins over CAGIS_SOURCE and over a sniff", () => {
  const adapters = { ...ADAPTERS, sniffy: sniffer("sniffy", () => true) };
  const r = resolveAgent({ args: ["--agent", "codex"], env: { CAGIS_SOURCE: "claude-code" }, payload: {}, adapters });
  assert.equal(r.id, "codex");
  assert.equal(r.via, "arg");
  assert.equal(resolveAgent({ args: { agent: "codex" }, env: {} }).id, "codex", "accepts parseArgs() output too");
  assert.equal(resolveAgent({ args: ["--agent=  Codex "], env: {} }).id, "codex", "trimmed + lower-cased");
});

test("resolveAgent: an UNKNOWN or EMPTY explicit --agent resolves to NO adapter (the gate must deny), never a fallback", () => {
  for (const args of [["--agent", "bogus"], ["--agent"], ["--agent="], ["--agent", "__proto__"]]) {
    const r = resolveAgent({ args, env: { CAGIS_SOURCE: "codex" }, payload: {} });
    assert.equal(r.adapter, null, JSON.stringify(args));
    assert.equal(r.via, "arg");
  }
  assert.equal(resolveAgent({ args: ["--agent", "bogus"] }).id, "bogus");
  const long = resolveAgent({ args: ["--agent", "x".repeat(500) + "\u0007"] });
  assert.ok(long.id.length <= 64, "a garbage id is bounded before it reaches a reason/log");
  assert.doesNotMatch(long.id, /[\u0000-\u001f]/);
});

test("resolveAgent: an explicit PLANNED agent resolves to its stub (the gate denies on caps.approval === null)", () => {
  const r = resolveAgent({ args: ["--agent", "cursor"], env: {} });
  assert.equal(r.id, "cursor");
  assert.equal(r.adapter.caps.approval, null);
});

test("resolveAgent: CAGIS_SOURCE back-compat — the existing `CAGIS_SOURCE=codex …` Codex wiring still resolves to codex", () => {
  const r = resolveAgent({ args: [], env: { CAGIS_SOURCE: "codex" }, payload: { tool_name: "Bash" } });
  assert.equal(r.id, "codex");
  assert.equal(r.via, "env");
  assert.equal(resolveAgent({ args: [], env: { CAGIS_SOURCE: " CODEX " } }).id, "codex");
});

test("resolveAgent: an unrecognised CAGIS_SOURCE is ignored (today it meant the Claude behaviour), falling through", () => {
  const r = resolveAgent({ args: [], env: { CAGIS_SOURCE: "my-wrapper" }, payload: {} });
  assert.equal(r.id, "claude-code");
  assert.equal(r.via, "default");
  assert.equal(resolveAgent({ args: [], env: { CAGIS_SOURCE: "" } }).via, "default");
});

test("resolveAgent: a PLANNED CAGIS_SOURCE falls through like an unknown one (README DIY recipe `CAGIS_SOURCE=<harness>` keeps working)", () => {
  // plugin/adapters/codex/README.md told users to wire other harnesses as `CAGIS_SOURCE=<harness>
  // CAGIS_DENY_ONLY=1 …`; those wirings must keep today's Claude-format output, not start denying everything.
  const r = resolveAgent({ args: [], env: { CAGIS_SOURCE: "cursor" }, payload: {} });
  assert.equal(r.id, "claude-code");
  assert.equal(r.via, "default");
});

// `source` is the audit label the gate sends (attribution only): the env label survives even when it names no
// adapter we can use — main sent CAGIS_SOURCE verbatim, and the README's DIY recipe relies on it.
test("resolveAgent: `source` is the attribution label — the adapter id, or the raw CAGIS_SOURCE when it names no usable adapter", () => {
  assert.equal(resolveAgent({ args: [], env: {} }).source, "claude-code");
  assert.equal(resolveAgent({ args: ["--agent", "codex"], env: { CAGIS_SOURCE: "cursor" } }).source, "codex");
  assert.equal(resolveAgent({ args: [], env: { CAGIS_SOURCE: "codex" } }).source, "codex");
  for (const [env, label] of [["cursor", "cursor"], ["My-Wrapper ", "my-wrapper"], ["foo", "foo"]]) {
    const r = resolveAgent({ args: [], env: { CAGIS_SOURCE: env } });
    assert.deepEqual([r.id, r.via, r.source], ["claude-code", "default", label], env);
  }
  const garbage = resolveAgent({ args: [], env: { CAGIS_SOURCE: "x".repeat(300) + "\u0007\n" } }).source;
  assert.ok(garbage.length <= 64 && !/[\u0000-\u001f]/.test(garbage), "bounded + printable before it reaches the server/log");
  const adapters = { ...ADAPTERS, sniffy: sniffer("sniffy", () => true) };
  assert.equal(resolveAgent({ args: [], env: {}, payload: {}, adapters }).source, "sniffy");
});

test("resolveAgent: useEnv:false ignores CAGIS_SOURCE entirely (adapter AND label)", () => {
  const r = resolveAgent({ args: [], env: { CAGIS_SOURCE: "codex" }, payload: { tool_name: "Bash" }, useEnv: false });
  assert.deepEqual([r.id, r.via, r.source], ["claude-code", "default", "claude-code"]);
});

test("resolveAgent: CAGIS_SOURCE wins over a sniff; a sniff wins over the default", () => {
  const adapters = { ...ADAPTERS, sniffy: sniffer("sniffy", (p) => p && p.hook_event_name === "beforeShellExecution") };
  const payload = { hook_event_name: "beforeShellExecution", command: "ls" };
  assert.equal(resolveAgent({ args: [], env: { CAGIS_SOURCE: "codex" }, payload, adapters }).id, "codex");
  const s = resolveAgent({ args: [], env: {}, payload, adapters });
  assert.equal(s.id, "sniffy");
  assert.equal(s.via, "sniff");
  assert.equal(resolveAgent({ args: [], env: {}, payload: { tool_name: "Bash" }, adapters }).id, "claude-code");
});

test("resolveAgent: a throwing sniff is ignored; a non-object payload is never sniffed", () => {
  let called = 0;
  const adapters = {
    "claude-code": ADAPTERS["claude-code"],
    boom: sniffer("boom", () => { throw new Error("bad sniff"); }),
    counter: sniffer("counter", () => { called++; return true; }),
  };
  assert.equal(resolveAgent({ args: [], env: {}, payload: {}, adapters }).id, "counter");
  called = 0;
  for (const payload of [null, undefined, "str", 42, []]) assert.equal(resolveAgent({ args: [], env: {}, payload, adapters }).id, "claude-code");
  assert.equal(called, 0);
});

// ---- resolveHookEvent (the best-effort hooks: prompt / output / usage / session-end / forensic) -------

test("resolveHookEvent: default wiring → claude-code with the event parsed by its adapter", () => {
  const h = resolveHookEvent({ hook: "prompt", cap: "prompt", args: [], env: {}, payload: { session_id: "s1", cwd: "/w", prompt: "hi" } });
  assert.equal(h.id, "claude-code");
  assert.equal(h.via, "default");
  assert.equal(h.adapter, ADAPTERS["claude-code"]);
  assert.equal(h.ev.hook, "prompt");
  assert.equal(h.ev.agent, "claude-code");
  assert.equal(h.ev.prompt, "hi");
  assert.equal(h.ev.sessionId, "s1");
});

test("resolveHookEvent: --agent codex, or a payload Codex sniffs as its own → the Codex adapter's canonical event", () => {
  const payload = { session_id: "c1", cwd: "/w", tool_name: "exec_command", tool_input: { cmd: ["ls", "-la"] }, tool_response: "ok" };
  const turn = { ...payload, turn_id: "t1", model: "gpt-5.5-codex", hook_event_name: "PostToolUse" };
  for (const how of [{ args: ["--agent", "codex"], env: {}, payload }, { args: [], env: {}, payload: turn }]) {
    const h = resolveHookEvent({ hook: "output", cap: "output", ...how });
    assert.equal(h.id, "codex");
    assert.equal(h.ev.toolName, "Bash", "native shell tool → canonical Bash");
    assert.deepEqual(h.ev.toolInput, { command: "ls -la" });
    assert.equal(h.ev.toolResponse, "ok");
  }
});

// Claude Code's own hook commands carry no --agent. A CAGIS_SOURCE that leaked into Claude Code's environment
// (shell export, launchctl setenv, a settings.json env block) must not switch Claude's output hook to Codex's
// decision:block — Claude Code does not hide output on block, so the raw secret would reach the model.
// The legacy `CAGIS_SOURCE=codex` wiring only ever wired the approval gate, which still honours it.
test("resolveHookEvent: CAGIS_SOURCE never selects the adapter of a best-effort hook (only the gate honours it)", () => {
  const claudePayload = { session_id: "s1", cwd: "/w", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "env" }, tool_response: { stdout: "x" } };
  for (const [hook, cap] of [["output", "output"], ["prompt", "prompt"], ["usage", undefined], ["session-end", undefined]]) {
    const h = resolveHookEvent({ hook, cap, args: [], env: { CAGIS_SOURCE: "codex" }, payload: claudePayload });
    assert.equal(h.id, "claude-code", hook);
  }
});

test("resolveHookEvent: an unknown, empty or PLANNED explicit agent → null (the hook exits 0 silently, sends nothing)", () => {
  for (const args of [["--agent", "bogus"], ["--agent"], ["--agent", ""], ["--agent", "cursor"], ["--agent", "cline"]]) {
    for (const cap of [undefined, "prompt", "output"]) {
      assert.equal(resolveHookEvent({ hook: "usage", cap, args, env: {}, payload: { tool_name: "Skill" } }), null, `${JSON.stringify(args)} cap=${cap}`);
    }
  }
});

test("resolveHookEvent: an adapter without the capability the hook needs → null; with no cap required it resolves", () => {
  const promptless = { ...ADAPTERS.codex, caps: { ...ADAPTERS.codex.caps, prompt: null } };
  const adapters = { "claude-code": ADAPTERS["claude-code"], codex: promptless };
  assert.equal(resolveHookEvent({ hook: "prompt", cap: "prompt", args: ["--agent", "codex"], env: {}, payload: {}, adapters }), null);
  assert.equal(resolveHookEvent({ hook: "session-end", args: ["--agent", "codex"], env: {}, payload: {}, adapters }).id, "codex");
});

test("resolveHookEvent: never throws — a throwing resolver, sniff or parse, or a non-object event → null", () => {
  const bad = (parse) => ({ "claude-code": { ...ADAPTERS["claude-code"], parse } });
  assert.equal(resolveHookEvent({ hook: "prompt", args: [], env: {}, payload: {}, adapters: bad(() => { throw new Error("boom"); }) }), null);
  for (const ev of [null, undefined, "x", 42, []]) assert.equal(resolveHookEvent({ hook: "prompt", args: [], env: {}, payload: {}, adapters: bad(() => ev) }), null);
  const hostileTable = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("table exploded"); }, ownKeys() { throw new Error("table exploded"); } });
  assert.equal(resolveHookEvent({ hook: "prompt", args: [], env: {}, payload: {}, adapters: hostileTable }), null);
  // The environment is never consulted by a best-effort hook (CAGIS_SOURCE is the gate's legacy wiring only).
  const hostileEnv = new Proxy({}, { get() { throw new Error("env exploded"); } });
  assert.equal(resolveHookEvent({ hook: "prompt", args: [], env: hostileEnv, payload: {} }).id, "claude-code");
});

test("resolveHookEvent: a non-object payload still resolves (no sniff) and parses to an empty event", () => {
  for (const payload of [null, undefined, [], "str", 7]) {
    const h = resolveHookEvent({ hook: "session-end", args: [], env: {}, payload });
    assert.equal(h.id, "claude-code");
    assert.match(h.ev.sessionId, /^anon-[0-9a-f]{24}$/);
  }
});

// ---- isCagisCommand --------------------------------------------------------------------------------

test("isCagisCommand: recognises every command form CAGIS has ever written", () => {
  for (const cmd of [
    'node "/Users/u/.cagis/cli/cagis-bin.mjs" hook approval',                         // Claude, node mode (today)
    'CAGIS_SOURCE=codex node "/Users/u/.cagis/cli/cagis-bin.mjs" hook approval',      // Codex (today)
    'CAGIS_SOURCE=codex "/usr/local/bin/cagis" hook approval',                       // Codex, binary mode
    '"/usr/local/bin/cagis" hook approval',                                          // Claude, binary mode
    "node /x/plugin/hooks/claude-approval-hook-v2.mjs",                              // pre-cagis-bin wiring
    "'/opt/node/bin/node' '/Users/a b/.cagis/cli/cagis-bin.mjs' hook approval --agent codex", // new node form
    "'/usr/local/bin/cagis' hook approval --agent codex",                            // new binary form
    "cagis hook approval",
    "$HOME/.cagis/cli/cagis hook approval --agent devin",
    "C:\\Users\\u\\bin\\cagis.exe hook approval --agent codex",
    '"C:\\Program Files\\cagis\\cagis.exe" hook output --agent copilot',
    "/opt/tools/cagis-linux-x64 hook approval --agent codex",                        // binary left at its download name
    "'C:\\tools\\cagis-windows-x64.exe' hook prompt --agent codex",
    "'/Users/u/.cagis/cli/anything-staged' hook approval",                           // run from the staged CLI dir
  ]) assert.equal(isCagisCommand(cmd), true, cmd);
});

// A foreign tool that merely shares the `<tool> hook <verb> --agent <x>` shape is the USER's hook: wiring,
// self-update re-wiring and `cagis unwire` must never delete it.
test("isCagisCommand: leaves foreign hooks alone — including `<tool> hook <verb> --agent <x>` look-alikes", () => {
  for (const cmd of ["node /x/my-hook.js", "mycagis hook approval", "echo cagis-hook", "/opt/notcagis hook x", "python3 guard.py --agent codex",
    "acme-guard hook pretool --agent claude-code", "/opt/bin/sec hook check --agent=main", "python3 audit.py hook log --agent x",
    "/opt/renamed-binary hook approval --agent codex", "", null, undefined, 42, {}]) {
    assert.equal(isCagisCommand(cmd), false, String(cmd));
  }
});

// ---- buildCommand ----------------------------------------------------------------------------------

test("buildCommand (node mode): absolute runtime + staged cagis-bin + `hook <name> --agent <id>`, POSIX-quoted", () => {
  const cmd = buildCommand({ hook: "approval", agentId: "codex", cliDir: "/Users/u/.cagis/cli", nodePath: "/opt/homebrew/bin/node", platform: "darwin" });
  assert.equal(cmd, "'/opt/homebrew/bin/node' '/Users/u/.cagis/cli/cagis-bin.mjs' hook approval --agent codex");
  assert.equal(isCagisCommand(cmd), true);
});

test("buildCommand (binary mode): `<binary> hook <name> --agent <id>`, no node", () => {
  const cmd = buildCommand({ hook: "approval", agentId: "claude-code", binaryPath: "/usr/local/bin/cagis", cliDir: "/ignored", platform: "linux" });
  assert.equal(cmd, "'/usr/local/bin/cagis' hook approval --agent claude-code");
  assert.equal(isCagisCommand(cmd), true);
});

test("buildCommand (Windows): double-quoted, backslash-joined, no env prefix", () => {
  const cmd = buildCommand({ hook: "approval", agentId: "codex", cliDir: "C:\\Users\\u\\.cagis\\cli", nodePath: "C:\\Program Files\\nodejs\\node.exe", platform: "win32" });
  assert.equal(cmd, '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\u\\.cagis\\cli\\cagis-bin.mjs" hook approval --agent codex');
  assert.equal(isCagisCommand(cmd), true);
});

test("buildCommand: defaults to process.execPath and the running platform", () => {
  const cmd = buildCommand({ hook: "prompt", agentId: "codex", cliDir: "/c" });
  assert.ok(cmd.includes(process.execPath));
  assert.ok(cmd.endsWith(" hook prompt --agent codex"));
});

test("buildCommand: the command really runs through /bin/sh with hostile path characters (spaces, quotes, $, backticks)", () => {
  const root = mkdtempSync(join(tmpdir(), "cagis-cmd-"));
  try {
    const cliDir = join(root, "a b", "it's $HOME `x`", "cli");
    mkdirSync(cliDir, { recursive: true });
    // A stand-in cagis-bin that just reports the argv it received.
    writeFileSync(join(cliDir, "cagis-bin.mjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
    const cmd = buildCommand({ hook: "approval", agentId: "codex", cliDir, platform: process.platform });
    const r = spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), ["hook", "approval", "--agent", "codex"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildCommand: refuses an unknown agent, a malformed hook name, or a missing cliDir/binary (never writes a broken gate)", () => {
  assert.throws(() => buildCommand({ hook: "approval", agentId: "bogus", cliDir: "/c" }), /unknown agent/);
  assert.throws(() => buildCommand({ hook: "approval; rm -rf ~", agentId: "codex", cliDir: "/c" }), /hook name/);
  assert.throws(() => buildCommand({ hook: "", agentId: "codex", cliDir: "/c" }), /hook name/);
  assert.throws(() => buildCommand({ hook: "approval", agentId: "codex" }), /cliDir/);
  assert.throws(() => buildCommand(), /hook name/);
});
