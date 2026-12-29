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
import { plannedAdapter } from "./adapter-kit.mjs";

// The real registry ships no planned adapter today, but the planned paths stay for future agents: they are
// exercised through a synthetic stub injected via the `adapters` parameter, never through a real agent id.
const PLANNED = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent" });
const WITH_PLANNED = { ...ADAPTERS, [PLANNED.id]: PLANNED };

// ---- getAdapter ------------------------------------------------------------------------------------

test("getAdapter: known ids return their adapter; unknown / prototype keys return null", () => {
  assert.equal(getAdapter("claude-code").id, "claude-code");
  assert.equal(getAdapter("codex").id, "codex");
  assert.equal(getAdapter("cursor").id, "cursor");
  assert.equal(getAdapter("cursor").status, "beta", "Cursor is a supported (beta) adapter, no longer a planned stub");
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
  const r = resolveAgent({ args: ["--agent", "zz-planned"], env: {}, adapters: WITH_PLANNED });
  assert.deepEqual([r.id, r.via, r.source], ["zz-planned", "arg", "zz-planned"]);
  assert.equal(r.adapter, PLANNED);
  assert.equal(r.adapter.caps.approval, null);
});

test("resolveAgent: an explicit BETA agent resolves to its real adapter (with an approval capability)", () => {
  const r = resolveAgent({ args: ["--agent", "cursor"], env: {} });
  assert.deepEqual([r.id, r.via, r.source], ["cursor", "arg", "cursor"]);
  assert.equal(r.adapter, ADAPTERS.cursor);
  assert.equal(typeof r.adapter.caps.approval, "object");
  assert.notEqual(r.adapter.caps.approval, null);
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

// Decision (changed on purpose): a CAGIS_SOURCE naming a SUPPORTED adapter selects it only for main's Codex wiring
// (`CAGIS_SOURCE=codex`, whose payload is Claude-shaped) or when that adapter's sniff claims the payload. Was: any
// supported value selected its adapter — which switched main's DIY Claude-shaped shims (`CAGIS_SOURCE=<harness>
// CAGIS_DENY_ONLY=1`, reading hookSpecificOutput.permissionDecision) to another protocol, so a shim found no
// decision and ran the tool (gemini-cli's {"decision":"deny"}, cline's {"cancel":true}). A value that does not
// select its adapter falls through like an unknown one and stays the audit label.
test("resolveAgent: CAGIS_SOURCE selects a supported adapter only for codex, or when that adapter claims the payload", () => {
  const supported = AGENT_IDS.filter((id) => ADAPTERS[id].status !== "planned" && id !== "claude-code");
  assert.ok(supported.includes("cursor") && supported.includes("cline"), "the beta adapters are supported");
  const claudeShaped = { session_id: "s", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } };
  for (const id of supported) {
    const shim = resolveAgent({ args: [], env: { CAGIS_SOURCE: id }, payload: claudeShaped });
    if (id === "codex") assert.deepEqual([shim.id, shim.via, shim.source], ["codex", "env", "codex"], "main's Codex wiring");
    else assert.deepEqual([shim.adapter, shim.id, shim.via, shim.source], [ADAPTERS["claude-code"], "claude-code", "default", id], id);
  }
  // The agent's own payload: its sniff claims it, so the env value selects it.
  const adapters = { ...ADAPTERS, zz: sniffer("zz", (p) => p && p.zz === true) };
  const own = resolveAgent({ args: [], env: { CAGIS_SOURCE: " ZZ " }, payload: { zz: true }, adapters });
  assert.deepEqual([own.adapter, own.id, own.via, own.source], [adapters.zz, "zz", "env", "zz"], "trimmed + lower-cased like --agent");
  const cursorNative = { hook_event_name: "beforeShellExecution", command: "ls", cwd: "/w", conversation_id: "c", generation_id: "g", cursor_version: "1.7.0", workspace_roots: ["/w"] };
  assert.equal(ADAPTERS.cursor.sniff(cursorNative), true, "precondition: Cursor's sniff claims its own payload");
  const cur = resolveAgent({ args: [], env: { CAGIS_SOURCE: "cursor" }, payload: cursorNative });
  assert.deepEqual([cur.id, cur.via], ["cursor", "env"]);
  // No payload (unparseable stdin) and an adapter with no sniff: Claude Code, labelled with the env value.
  for (const [id, payload] of [["cursor", null], ["cline", claudeShaped], ["kiro", undefined]]) {
    const r = resolveAgent({ args: [], env: { CAGIS_SOURCE: id }, payload });
    assert.deepEqual([r.id, r.via, r.source], ["claude-code", "default", id], id);
  }
  // A sniff that throws counts as "not mine".
  const boom = { ...ADAPTERS, zz: sniffer("zz", () => { throw new Error("bad sniff"); }) };
  assert.equal(resolveAgent({ args: [], env: { CAGIS_SOURCE: "zz" }, payload: claudeShaped, adapters: boom }).id, "claude-code");
  const legacy = resolveAgent({ args: [], env: { CAGIS_SOURCE: "codex" } });
  assert.deepEqual([legacy.id, legacy.via], ["codex", "env"], "codex needs no payload");
});

test("resolveAgent: a PLANNED CAGIS_SOURCE falls through like an unknown one (the DIY recipe for harnesses without an adapter)", () => {
  // `CAGIS_SOURCE=<harness> CAGIS_DENY_ONLY=1 …` is the documented wiring for a harness CAGIS has no adapter
  // for; a value that names only a planned stub must keep Claude-format output, not start denying everything.
  const r = resolveAgent({ args: [], env: { CAGIS_SOURCE: "zz-planned" }, payload: {}, adapters: WITH_PLANNED });
  assert.equal(r.id, "claude-code");
  assert.equal(r.via, "default");
  assert.equal(r.adapter, ADAPTERS["claude-code"]);
});

// `source` is the audit label the gate sends (attribution only): the env label survives even when it names no
// adapter we can use — main sent CAGIS_SOURCE verbatim, and the README's DIY recipe relies on it.
test("resolveAgent: `source` is the attribution label — the adapter id, or the raw CAGIS_SOURCE when it names no usable adapter", () => {
  assert.equal(resolveAgent({ args: [], env: {} }).source, "claude-code");
  assert.equal(resolveAgent({ args: ["--agent", "codex"], env: { CAGIS_SOURCE: "cursor" } }).source, "codex");
  assert.equal(resolveAgent({ args: [], env: { CAGIS_SOURCE: "codex" } }).source, "codex");
  assert.equal(resolveAgent({ args: [], env: { CAGIS_SOURCE: "cursor" } }).source, "cursor");
  for (const [env, label] of [["zz-planned", "zz-planned"], ["My-Wrapper ", "my-wrapper"], ["foo", "foo"]]) {
    const r = resolveAgent({ args: [], env: { CAGIS_SOURCE: env }, adapters: WITH_PLANNED });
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
  // A neutral event name no real adapter claims (a Cursor-only event such as beforeShellExecution would be
  // sniffed by the real Cursor adapter first, which sits before the injected one in registry order).
  const adapters = { ...ADAPTERS, sniffy: sniffer("sniffy", (p) => p && p.hook_event_name === "zz-sniffy-event") };
  const payload = { hook_event_name: "zz-sniffy-event", command: "ls" };
  assert.equal(resolveAgent({ args: [], env: {}, payload }).id, "claude-code", "no real adapter claims the neutral payload");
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
  for (const args of [["--agent", "bogus"], ["--agent"], ["--agent", ""], ["--agent", "zz-planned"]]) {
    for (const cap of [undefined, "prompt", "output"]) {
      assert.equal(resolveHookEvent({ hook: "usage", cap, args, env: {}, payload: { tool_name: "Skill" }, adapters: WITH_PLANNED }), null, `${JSON.stringify(args)} cap=${cap}`);
    }
  }
});

test("resolveHookEvent: an explicit BETA agent resolves to its own adapter and event (it is not a planned stub)", () => {
  for (const id of ["cursor", "cline"]) {
    const h = resolveHookEvent({ hook: "usage", args: ["--agent", id], env: {}, payload: { tool_name: "Skill" } });
    assert.equal(h.adapter, ADAPTERS[id], id);
    assert.equal(h.ev.agent, id);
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
