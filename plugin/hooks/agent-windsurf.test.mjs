// agent-windsurf.mjs — the legacy Windsurf Cascade hooks adapter (Windsurf editor ≤ 3.8, Windsurf JetBrains plugin).
// Contract (verified research + fixtures/agents/windsurf/README.md): per-event hooks in ~/.codeium/windsurf/hooks.json
// (editor) and ~/.codeium/hooks.json (JetBrains) — {"hooks":{"pre_run_command":[{command, powershell?, show_output}]}};
// stdin {agent_action_name, trajectory_id, execution_id, timestamp, model_name, tool_info}; EXIT CODES ONLY: 2 blocks
// (stderr reaches the agent), anything else proceeds, stdout is never read.
//   • canonical tools: pre_run_command → Bash{command}; pre_write_code → MultiEdit{file_path, edits};
//     pre_mcp_tool_use → mcp__<server>__<tool> (args object); pre_read_code → Read; others keep their raw name;
//   • render: allow = exit 0 + nothing; anything else = exit 2 + the reason on stderr (deny-only: ask → deny);
//     prompt block = exit 2 + reason; no output hook (Cascade post-hooks cannot redact);
//   • wire/unwire/detect on throwaway homes only — never the real ~/.codeium.
// Every spawned hook gets HOME=<fresh tmp dir> and an env with NO CAGIS_* variable from this machine.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, statSync, symlinkSync, chmodSync, lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import windsurf, { WINDSURF_EVENTS, windsurfCommand, windsurfHookPlan, windsurfPaths, windsurfHooksFileProblems } from "./agent-windsurf.mjs";
import { degradeApproval, DENY_ONLY_SUFFIX, isCagisCommand } from "./adapter-kit.mjs";
import { hookCommandLine } from "./hook-io.mjs";
import { ADAPTERS, resolveAgent } from "./agent-registry.mjs";
import { CASES as CLAUDE_CASES } from "./fixtures/claude-hooks/cases.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "cagis-bin.mjs");
const FIX = join(HERE, "fixtures", "agents", "windsurf");
const fixture = (name) => JSON.parse(readFileSync(join(FIX, `${name}.json`), "utf8"));
const FIXTURES = readdirSync(FIX).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
const NO_PATH = { PATH: "" };
const TRAJ = "5f0c2a7e-3b9d-4c61-9e8a-2d7f4b1c6a03";

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "cagis-agent-windsurf-"));
  try { return fn(home, join(home, "system-windsurf")); } finally { rmSync(home, { recursive: true, force: true }); }
}
const editorHooks = (home) => join(home, ".codeium", "windsurf", "hooks.json");
const jetbrainsHooks = (home) => join(home, ".codeium", "hooks.json");
const installEditor = (home) => mkdirSync(join(home, ".codeium", "windsurf"), { recursive: true });
// The JetBrains plugin: a JetBrains IDE config dir plus the shared ~/.codeium folder.
function installJetBrains(home, platform = "darwin") {
  mkdirSync(join(home, ".codeium"), { recursive: true });
  const rel = { darwin: ["Library", "Application Support", "JetBrains"], linux: [".config", "JetBrains"], win32: ["AppData", "Roaming", "JetBrains"] }[platform];
  mkdirSync(join(home, ...rel), { recursive: true });
}
// The real hooks dir as the staged CLI: detect() checks the wired runtime and entry point exist.
const CLI = HERE;
const ctx = (home, extra = {}) => ({ home, env: NO_PATH, platform: "linux", cliDir: CLI, nodePath: process.execPath, ...extra });
const det = (home, systemDir, extra = {}) => windsurf.detect({ home, env: NO_PATH, platform: "linux", systemDir, ...extra });
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const cmd = (hook) => windsurfCommand(hook, { cliDir: CLI, nodePath: process.execPath, platform: "linux" });
const PLAN = windsurfHookPlan(cmd, "linux");

// ---- identity, caps, docs ------------------------------------------------------------------------------

test("windsurf: beta, deny-only exit-code gate, prompt blocking, NO output hook (post-hooks cannot redact)", () => {
  assert.equal(windsurf.id, "windsurf");
  assert.equal(windsurf.status, "beta");
  assert.match(windsurf.label, /Windsurf/);
  assert.deepEqual(windsurf.caps.approval, { ask: false, updatedInput: false });
  assert.deepEqual(windsurf.caps.prompt, { block: true });
  assert.equal(windsurf.caps.output, null);
  assert.equal(ADAPTERS.windsurf, windsurf, "registered under its id");
});

test("docs: one honest coverage line, the documented bypasses, a min version and a capture snippet that is a valid hooks.json", () => {
  const d = windsurf.docs;
  assert.match(d.coverage, /deny-only/);
  for (const w of ["pre_run_command", "pre_write_code", "pre_mcp_tool_use", "pre_user_prompt"]) assert.match(d.coverage, new RegExp(w));
  assert.match(d.coverage, /no tool-output DLP/i);
  const limits = d.limits.join("\n");
  for (const re of [/ask is enforced as deny/, /fail(s)? open/i, /pre_read_code/, /web search/i, /Devin Desktop/, /powershell/i, /SessionStart|session/i, /workspace/i]) assert.match(limits, re);
  assert.match(d.minVersion, /^1\.12\.\d+$/);
  const snippet = JSON.parse(d.capture.slice(d.capture.indexOf("{")));
  assert.deepEqual(windsurfHooksFileProblems(snippet), [], "the snippet is a hooks.json Cascade accepts");
  for (const [event, entries] of Object.entries(snippet.hooks)) {
    assert.ok(WINDSURF_EVENTS.includes(event), event);
    assert.equal(entries[0].command, `cagis hook capture --agent windsurf --event ${event}`);
  }
});

// ---- toCanonical: the security-critical mapping --------------------------------------------------------

test("toCanonical: pre/post_run_command → Bash {command: command_line} (cwd is NOT part of the input)", () => {
  for (const action of ["pre_run_command", "post_run_command"]) {
    assert.deepEqual(windsurf.toCanonical(action, { command_line: "rm -rf build", cwd: "/w" }), { toolName: "Bash", toolInput: { command: "rm -rf build" } });
  }
  assert.deepEqual(windsurf.toCanonical("pre_run_command", { command_line: "" , cwd: "/w" }), { toolName: "Bash", toolInput: { command: "" } }, "an empty command is still a command");
});

test("toCanonical: pre/post_write_code → MultiEdit {file_path, edits:[{old_string,new_string}]} (every edit kept for DLP)", () => {
  const info = fixture("pre-write-code").tool_info;
  for (const action of ["pre_write_code", "post_write_code"]) {
    const c = windsurf.toCanonical(action, info);
    assert.deepEqual(c, { toolName: "MultiEdit", toolInput: { file_path: info.file_path, edits: info.edits } });
  }
  const created = windsurf.toCanonical("pre_write_code", fixture("pre-write-code-new-file").tool_info);
  assert.equal(created.toolName, "MultiEdit");
  assert.equal(created.toolInput.edits[0].old_string, "");
  assert.match(created.toolInput.edits[0].new_string, /rsync -a dist/);
  assert.equal("problem" in created, false);
  // Unknown keys on an edit are not part of the canonical shape; a missing old_string is an insertion ("").
  assert.deepEqual(windsurf.toCanonical("pre_write_code", { file_path: "/w/a", edits: [{ new_string: "x", extra: 1 }] }).toolInput.edits, [{ old_string: "", new_string: "x" }]);
  assert.deepEqual(windsurf.toCanonical("pre_write_code", { file_path: "/w/a", edits: [] }), { toolName: "MultiEdit", toolInput: { file_path: "/w/a", edits: [] } });
});

test("toCanonical: pre/post_mcp_tool_use → mcp__<server>__<tool> with the arguments object (JSON strings parsed)", () => {
  assert.deepEqual(windsurf.toCanonical("pre_mcp_tool_use", fixture("pre-mcp-tool-use").tool_info), {
    toolName: "mcp__github__create_issue", toolInput: { owner: "acme", repo: "web", title: "Flaky login test", labels: ["bug", "ci"] },
  });
  assert.deepEqual(windsurf.toCanonical("pre_mcp_tool_use", fixture("pre-mcp-tool-use-string-args").tool_info), {
    toolName: "mcp__filesystem__write_file", toolInput: { path: "/Users/dev/project/notes.md", content: "hello" },
  });
  assert.equal(windsurf.toCanonical("post_mcp_tool_use", fixture("post-mcp-tool-use").tool_info).toolName, "mcp__github__create_issue");
  const t = (args) => windsurf.toCanonical("pre_mcp_tool_use", { mcp_server_name: "s", mcp_tool_name: "t", mcp_tool_arguments: args }).toolInput;
  assert.deepEqual(t(undefined), {});
  assert.deepEqual(t(null), {});
  assert.deepEqual(t("not json"), { input: "not json" }, "a non-JSON string stays visible to the rules and DLP");
  assert.deepEqual(t("[1,2]"), { input: "[1,2]" });
  assert.deepEqual(t([1, 2]), { input: [1, 2] });
});

test("toCanonical: MCP names are normalised the way Claude Code names them (so mcp__ rules written for Claude apply)", () => {
  const c = windsurf.toCanonical("pre_mcp_tool_use", fixture("edge-mcp-odd-names").tool_info);
  assert.equal(c.toolName, "mcp__my_server_v2__list_files");
  assert.deepEqual(c.toolInput, {});
  assert.equal("problem" in c, false);
});

test("toCanonical: an MCP name CAGIS cannot split back unambiguously, or a missing server/tool, is flagged (problem)", () => {
  const amb = windsurf.toCanonical("pre_mcp_tool_use", fixture("edge-mcp-ambiguous-name").tool_info);
  assert.equal(amb.toolName, "mcp__corp__internal__drop_table");
  assert.match(amb.problem, /ambiguous/);
  assert.match(windsurf.toCanonical("pre_mcp_tool_use", { mcp_server_name: "trail_", mcp_tool_name: "x" }).problem, /ambiguous/);
  const noServer = windsurf.toCanonical("pre_mcp_tool_use", { mcp_tool_name: "delete_repo" });
  assert.equal(noServer.toolName, "mcp__unknown__delete_repo", "a rule on the tool name still matches");
  assert.match(noServer.problem, /server/);
  assert.match(windsurf.toCanonical("pre_mcp_tool_use", { mcp_server_name: "s", mcp_tool_name: "  " }).problem, /tool/);
});

test("toCanonical: pre/post_read_code → Read {file_path}; anything else keeps its RAW name and input", () => {
  assert.deepEqual(windsurf.toCanonical("pre_read_code", { file_path: "/w/.env" }), { toolName: "Read", toolInput: { file_path: "/w/.env" } });
  assert.deepEqual(windsurf.toCanonical("post_read_code", { file_path: "/w/a" }), { toolName: "Read", toolInput: { file_path: "/w/a" } });
  assert.deepEqual(windsurf.toCanonical("pre_user_prompt", { user_prompt: "hi" }), { toolName: "pre_user_prompt", toolInput: { user_prompt: "hi" } });
  assert.deepEqual(windsurf.toCanonical("pre_future_event", { x: 1 }), { toolName: "pre_future_event", toolInput: { x: 1 } });
  assert.deepEqual(windsurf.toCanonical("Bash", { command: "ls" }), { toolName: "Bash", toolInput: { command: "ls" } });
  assert.deepEqual(windsurf.toCanonical(undefined, undefined), { toolName: "unknown", toolInput: {} });
  assert.deepEqual(windsurf.toCanonical(7, "x"), { toolName: "7", toolInput: "x" });
});

test("toCanonical: a gated call CAGIS cannot fully read carries a problem (the gate then never auto-allows it)", () => {
  const cases = [
    ["pre_run_command", { cwd: "/w" }, "Bash", /no command_line/],
    ["pre_run_command", { command_line: ["rm", "-rf", "/"] }, "Bash", /not a string/],
    ["pre_run_command", null, "Bash", /tool_info/],
    ["pre_run_command", "rm -rf /", "Bash", /tool_info/],
    ["pre_write_code", { edits: [{ old_string: "a", new_string: "b" }] }, "MultiEdit", /file_path/],
    ["pre_write_code", { file_path: "/w/a" }, "MultiEdit", /no edits/],
    ["pre_write_code", { file_path: "/w/a", edits: { old_string: "a" } }, "MultiEdit", /not a list/],
    ["pre_write_code", { file_path: "/w/a", edits: ["raw text"] }, "MultiEdit", /edit 0 is not an object/],
    ["pre_write_code", { file_path: "/w/a", edits: [{ new_string: 5 }] }, "MultiEdit", /non-string/],
    ["pre_write_code", { file_path: "/w/a", edits: [{ other: "x" }] }, "MultiEdit", /neither/],
    ["pre_mcp_tool_use", [], "mcp__unknown__unknown", /tool_info/],
    ["pre_read_code", {}, "Read", /file_path/],
  ];
  for (const [action, info, toolName, re] of cases) {
    const c = windsurf.toCanonical(action, info);
    assert.equal(c.toolName, toolName, `${action} ${JSON.stringify(info)}`);
    assert.match(c.problem, re, `${action} ${JSON.stringify(info)}`);
    assert.match(c.problem, new RegExp(`^could not fully read this ${action}`));
  }
  // Odd values are still VISIBLE to the rules and DLP (never silently dropped).
  const odd = windsurf.toCanonical("pre_write_code", fixture("edge-odd-types").tool_info);
  assert.deepEqual(odd.toolInput, { file_path: "42", edits: [{ old_string: "", new_string: '{"nested":"value"}' }, { old_string: "", new_string: "not-an-edit" }] });
  assert.equal(windsurf.toCanonical("pre_run_command", { command_line: { a: 1 } }).toolInput.command, '{"a":1}');
  assert.equal(windsurf.toCanonical("pre_write_code", { file_path: "/w/a", edits: "+secret" }).toolInput.edits[0].new_string, "+secret");
});

test("toCanonical never throws on garbage", () => {
  const cyclic = {}; cyclic.self = cyclic;
  const values = [undefined, null, 0, 1n, "", "x", [], {}, cyclic, { command_line: cyclic }, { edits: [cyclic] }, { mcp_tool_arguments: cyclic, mcp_server_name: "s", mcp_tool_name: "t" }, Symbol("s")];
  for (const action of [...WINDSURF_EVENTS, "x", undefined, null, 5, {}]) for (const v of values) {
    const c = windsurf.toCanonical(action, v);
    assert.equal(typeof c.toolName, "string");
    assert.ok(c.toolName.length > 0);
    assert.ok(c.toolInput !== undefined);
  }
});

// ---- sniff ---------------------------------------------------------------------------------------------

test("sniff: every Windsurf fixture (pre, post and edge) is recognised; the registry routes it without --agent", () => {
  for (const name of FIXTURES) {
    assert.equal(windsurf.sniff(fixture(name)), true, name);
    const r = resolveAgent({ args: [], env: {}, payload: fixture(name) });
    assert.deepEqual([r.id, r.via], ["windsurf", "sniff"], name);
  }
});

test("sniff: false for every Claude Code and Codex payload, look-alikes and junk", () => {
  const codexDir = join(HERE, "fixtures", "agents", "codex");
  const codex = readdirSync(codexDir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(codexDir, f), "utf8")));
  assert.ok(codex.length >= 5);
  const claude = CLAUDE_CASES.map((c) => c.stdin).filter((s) => s && typeof s === "object");
  assert.ok(claude.length >= 10);
  for (const p of [...codex, ...claude]) assert.equal(windsurf.sniff(p), false, JSON.stringify(p).slice(0, 120));
  for (const p of [undefined, null, "pre_run_command", [], {}, { agent_action_name: "pre_run_command" }, { agent_action_name: "pre_run_command", tool_info: [] },
    { agent_action_name: "PreToolUse", tool_info: {} }, { agent_action_name: "pre_run_commands", tool_info: {} }, { tool_info: { command_line: "ls" } },
    { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } }]) {
    assert.equal(windsurf.sniff(p), false, JSON.stringify(p));
  }
});

// ---- parse ---------------------------------------------------------------------------------------------

test("parse: pre_run_command fixture → canonical Bash, trajectory_id is the session, tool_info.cwd the cwd", () => {
  const p = fixture("pre-run-command");
  const ev = windsurf.parse("approval", p);
  assert.deepEqual({ ...ev, raw: undefined }, {
    agent: "windsurf", hook: "approval", sessionId: TRAJ, cwd: "/Users/dev/project",
    toolName: "Bash", toolInput: { command: "npm install && npm test" },
    rawToolName: "pre_run_command", rawToolInput: p.tool_info, prompt: null,
    toolResponse: null, toolResponseText: null, isError: false, transcriptPath: null, raw: undefined,
  });
  assert.equal(ev.raw, p);
});

test("parse: write / MCP / read / prompt / post-MCP / transcript / worktree fixtures", () => {
  const w = windsurf.parse("approval", fixture("pre-write-code"));
  assert.deepEqual([w.toolName, w.toolInput.file_path, w.toolInput.edits.length, w.cwd], ["MultiEdit", "/Users/dev/project/src/config.ts", 2, null]);
  const m = windsurf.parse("approval", fixture("pre-mcp-tool-use"));
  assert.deepEqual([m.toolName, m.toolInput.repo], ["mcp__github__create_issue", "web"]);
  assert.equal(windsurf.parse("approval", fixture("pre-read-code")).toolName, "Read");
  const pr = windsurf.parse("prompt", fixture("pre-user-prompt"));
  assert.equal(pr.prompt, "Refactor the retry logic in src/config.ts and add a unit test.");
  assert.equal(pr.toolName, "pre_user_prompt");
  assert.equal(pr.sessionId, TRAJ);
  const post = windsurf.parse("usage", fixture("post-mcp-tool-use"));
  assert.equal(post.toolName, "mcp__github__create_issue");
  assert.equal(post.toolResponse, fixture("post-mcp-tool-use").tool_info.mcp_result);
  assert.equal(post.toolResponseText, post.toolResponse);
  assert.equal(windsurf.parse("usage", { ...fixture("post-mcp-tool-use"), tool_info: { ...fixture("post-mcp-tool-use").tool_info, mcp_result: { ok: 1 } } }).toolResponseText, '{"ok":1}');
  const tr = windsurf.parse("forensic", fixture("post-cascade-response-with-transcript"));
  assert.equal(tr.transcriptPath, `/Users/dev/.windsurf/transcripts/${TRAJ}.jsonl`);
  const wt = windsurf.parse("inventory", fixture("post-setup-worktree"));
  assert.equal(wt.cwd, "/Users/dev/.windsurf/worktrees/project/feature-x");
  assert.equal(windsurf.parse("inventory", { agent_action_name: "post_setup_worktree", tool_info: { root_workspace_path: "/r" } }).cwd, "/r");
  for (const name of FIXTURES.filter((n) => !n.startsWith("edge-"))) assert.equal("parseProblem" in windsurf.parse("approval", fixture(name)), false, name);
});

test("parse: unicode survives untouched", () => {
  const ev = windsurf.parse("approval", fixture("edge-unicode"));
  assert.equal(ev.toolInput.command, "echo 'héllo wörld — 日本語 ✓' > \"/Users/dev/projekt ü/naïve file.txt\"");
  assert.equal(ev.cwd, "/Users/dev/projekt ü");
});

test("parse: missing ids never collapse into a shared 'default' session; odd ids are tolerated", () => {
  const miss = windsurf.parse("approval", fixture("edge-missing-fields"));
  assert.match(miss.sessionId, /^anon-[0-9a-f]{24}$/);
  assert.equal(miss.cwd, "/Users/dev/project");
  assert.match(miss.parseProblem, /no command_line/);
  const other = windsurf.parse("approval", { ...fixture("edge-missing-fields"), tool_info: { cwd: "/elsewhere" } });
  assert.notEqual(other.sessionId, miss.sessionId, "a different workspace is a different anon session");
  const odd = windsurf.parse("approval", fixture("edge-odd-types"));
  assert.equal(odd.sessionId, "12345");
  assert.match(odd.parseProblem, /could not fully read this pre_write_code/);
});

test("parse: a payload that is not a Cascade hook (no agent_action_name) is flagged, never silently evaluated", () => {
  for (const p of [{}, { tool_name: "Bash", tool_input: { command: "ls" } }, { agent_action_name: "", tool_info: {} }, { agent_action_name: 3, tool_info: {} }]) {
    const ev = windsurf.parse("approval", p);
    assert.equal(ev.toolName, "unknown", JSON.stringify(p));
    assert.match(ev.parseProblem, /agent_action_name/);
  }
});

test("parse never throws, for every fixture under every hook and for garbage", () => {
  const hooks = ["approval", "prompt", "output", "usage", "inventory", "session-end", "forensic", "capture"];
  const garbage = [undefined, null, 1, "x", [], { agent_action_name: "pre_run_command", tool_info: "x" }, { agent_action_name: "pre_write_code", tool_info: { edits: [null, 1, []] } }];
  for (const hook of hooks) for (const p of [...FIXTURES.map(fixture), ...garbage]) {
    const ev = windsurf.parse(hook, p);
    assert.equal(ev.agent, "windsurf");
    assert.equal(ev.hook, hook);
    assert.ok(ev.toolName);
    assert.ok(ev.sessionId && ev.sessionId !== "default");
  }
});

// ---- render --------------------------------------------------------------------------------------------

const DENY = (reason) => ({ stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }), stderr: reason + "\n", exitCode: 2 });

test("render(approval): allow → exit 0 with nothing (Cascade proceeds); updatedInput is never printed", () => {
  const allow = degradeApproval({ decision: "allow", reason: "ok", updatedInput: { command: "real-value" } }, windsurf.caps.approval);
  assert.deepEqual(windsurf.render("approval", allow), { stdout: "", stderr: "", exitCode: 0 });
});

test("render(approval): deny → exit 2 with the reason on stderr (what Cascade shows the agent); JSON kept for other readers", () => {
  assert.deepEqual(windsurf.render("approval", degradeApproval({ decision: "deny", reason: "CAGIS: blocked by policy." }, windsurf.caps.approval)), DENY("CAGIS: blocked by policy."));
  const ask = windsurf.render("approval", degradeApproval({ decision: "ask", reason: "CAGIS: approve?" }, windsurf.caps.approval));
  assert.deepEqual(ask, DENY("CAGIS: approve?" + DENY_ONLY_SUFFIX), "ask is enforced as deny");
});

test("render(approval): fail closed — an un-degraded ask, an empty reason, garbage → exit 2 with a non-empty reason", () => {
  for (const r of [{ decision: "ask", reason: "x" }, { decision: "deny", reason: "   " }, { decision: "maybe" }, {}, null, undefined, "allow", { decision: "ALLOW" }]) {
    const out = windsurf.render("approval", r);
    assert.equal(out.exitCode, 2, JSON.stringify(r));
    assert.ok(out.stderr.trim(), JSON.stringify(r));
  }
});

test("render(prompt): block → exit 2 + the reason on stderr; otherwise exit 0 and nothing", () => {
  assert.deepEqual(windsurf.render("prompt", { block: true, reason: "CAGIS DLP blocked this prompt." }), { stdout: "", stderr: "CAGIS DLP blocked this prompt.\n", exitCode: 2 });
  assert.deepEqual(windsurf.render("prompt", { block: true, reason: "" }), { stdout: "", stderr: "CAGIS blocked this prompt.\n", exitCode: 2 });
  for (const r of [{ block: false, reason: "x" }, { block: "yes" }, {}, null]) assert.deepEqual(windsurf.render("prompt", r), { stdout: "", stderr: "", exitCode: 0 });
});

test("render: hooks Windsurf cannot enforce (output) and best-effort ones pass through (exit 0 = proceed)", () => {
  for (const hook of ["output", "usage", "inventory", "session-end", "forensic", "capture", "nope"]) {
    assert.deepEqual(windsurf.render(hook, { redactedText: "x", notice: "n", decision: "deny", block: true }), { stdout: "", stderr: "", exitCode: 0 }, hook);
  }
});

// ---- commands + plan -----------------------------------------------------------------------------------

test("windsurfCommand: POSIX is exactly hookCommandLine (absolute runtime, quoted, --agent windsurf)", () => {
  const opts = { cliDir: "/Users/o'neil/.cagis/cli", nodePath: "/opt/homebrew/bin/node", platform: "darwin" };
  assert.equal(windsurfCommand("approval", opts), hookCommandLine({ hook: "approval", agentId: "windsurf", ...opts }));
  assert.equal(windsurfCommand("prompt", { binaryPath: "/usr/local/bin/cagis", platform: "linux" }), "'/usr/local/bin/cagis' hook prompt --agent windsurf");
  assert.ok(isCagisCommand(windsurfCommand("approval", opts)));
});

test("windsurfCommand: Windows runs through `powershell -Command` → call operator, literal quotes, and exit $LASTEXITCODE (else exit 2 becomes 1 = proceed)", () => {
  const c = windsurfCommand("approval", { cliDir: "C:\\Users\\dev\\.cagis\\cli", nodePath: "C:\\Program Files\\nodejs\\node.exe", platform: "win32" });
  assert.equal(c, "& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\dev\\.cagis\\cli\\cagis-bin.mjs' hook approval --agent windsurf; exit $LASTEXITCODE");
  assert.ok(isCagisCommand(c));
  const q = windsurfCommand("approval", { binaryPath: "C:\\Users\\o'brien\\cagis$x\\cagis.exe", platform: "win32" });
  assert.equal(q, "& 'C:\\Users\\o''brien\\cagis$x\\cagis.exe' hook approval --agent windsurf; exit $LASTEXITCODE", "' doubled; $ stays literal inside single quotes");
  assert.equal(windsurfCommand("usage", { binaryPath: "C:\\x\u2019y\\cagis.exe", platform: "win32" }), "& 'C:\\x\u2019\u2019y\\cagis.exe' hook usage --agent windsurf; exit $LASTEXITCODE", "PowerShell also closes strings on smart quotes");
  assert.throws(() => windsurfCommand("approval", { binaryPath: "C:\\a\nb", platform: "win32" }), /control character/);
  assert.throws(() => windsurfCommand("Bad Hook", { binaryPath: "/x", platform: "linux" }), /invalid hook/);
  assert.throws(() => windsurfCommand("approval", { platform: "win32" }), /cliDir/);
});

test("wirePlan: both user files; gate on run/write/MCP, prompt DLP, MCP usage — every entry has show_output:false", () => {
  const command = (h) => `cagis hook ${h} --agent windsurf`;
  const plan = windsurf.wirePlan({ command });
  assert.deepEqual(plan.files, [{ path: "~/.codeium/windsurf/hooks.json", kind: "json" }, { path: "~/.codeium/hooks.json", kind: "json" }]);
  assert.deepEqual(plan.hooks, {
    pre_run_command: [{ command: "cagis hook approval --agent windsurf", show_output: false }],
    pre_write_code: [{ command: "cagis hook approval --agent windsurf", show_output: false }],
    pre_mcp_tool_use: [{ command: "cagis hook approval --agent windsurf", show_output: false }],
    pre_user_prompt: [{ command: "cagis hook prompt --agent windsurf", show_output: false }],
    post_mcp_tool_use: [{ command: "cagis hook usage --agent windsurf", show_output: false }],
  });
  assert.equal("pre_read_code" in plan.hooks, false, "reads are not gated (parity with Claude Code's PreToolUse matcher)");
  const win = windsurfHookPlan((h) => `& 'C:\\cagis.exe' hook ${h} --agent windsurf; exit $LASTEXITCODE`, "win32");
  assert.deepEqual(win.pre_run_command, [{ command: "& 'C:\\cagis.exe' hook approval --agent windsurf; exit $LASTEXITCODE", powershell: "& 'C:\\cagis.exe' hook approval --agent windsurf; exit $LASTEXITCODE", show_output: false }]);
  assert.deepEqual(windsurfHooksFileProblems({ hooks: plan.hooks }), []);
});

test("windsurfPaths: the editor and JetBrains user files; the system file per platform (override wins when absolute)", () => {
  const p = windsurfPaths({ home: "/h", platform: "darwin", env: {} });
  assert.equal(p.editorHooks, join("/h", ".codeium", "windsurf", "hooks.json"));
  assert.equal(p.jetbrainsHooks, join("/h", ".codeium", "hooks.json"));
  assert.equal(p.systemHooks, "/Library/Application Support/Windsurf/hooks.json");
  assert.equal(windsurfPaths({ home: "/h", platform: "linux", env: {} }).systemHooks, "/etc/windsurf/hooks.json");
  assert.equal(windsurfPaths({ home: "C:\\h", platform: "win32", env: { ProgramData: "D:\\PD" } }).systemHooks, "D:\\PD\\Windsurf\\hooks.json");
  assert.equal(windsurfPaths({ home: "C:\\h", platform: "win32", env: {} }).systemHooks, "C:\\ProgramData\\Windsurf\\hooks.json");
  assert.equal(windsurfPaths({ home: "/h", platform: "linux", env: { CAGIS_WINDSURF_SYSTEM_DIR: "/opt/ws" } }).systemHooks, "/opt/ws/hooks.json");
  assert.equal(windsurfPaths({ home: "/h", platform: "linux", env: { CAGIS_WINDSURF_SYSTEM_DIR: "rel/dir" } }).systemHooks, "/etc/windsurf/hooks.json", "a relative override is ignored");
  assert.equal(windsurfPaths({ home: "/h", platform: "linux", env: {}, systemDir: "/x" }).systemHooks, "/x/hooks.json");
});

test("windsurfHooksFileProblems: what Cascade's validator would reject", () => {
  assert.deepEqual(windsurfHooksFileProblems({}), []);
  assert.deepEqual(windsurfHooksFileProblems({ other: 1, hooks: { pre_run_command: [{ command: "x", working_directory: "/w", show_output: true }], post_future: [{ powershell: "y" }] } }), []);
  const bad = [
    [[], /top level/], [null, /top level/], [{ hooks: [] }, /"hooks" must be an object/], [{ hooks: { pre_run_command: {} } }, /pre_run_command must be an array/],
    [{ hooks: { pre_run_command: ["x"] } }, /pre_run_command\[0\] must be an object/], [{ hooks: { pre_run_command: [{}] } }, /needs "command" or "powershell"/],
    [{ hooks: { pre_run_command: [{ command: 1 }] } }, /"command" must be a string/], [{ hooks: { pre_run_command: [{ command: "x", powershell: 2 }] } }, /"powershell" must be a string/],
    [{ hooks: { pre_run_command: [{ command: "x", show_output: "no" }] } }, /"show_output" must be true or false/],
    [{ hooks: { pre_run_command: [{ command: "x", working_directory: 3 }] } }, /"working_directory" must be a string/],
  ];
  for (const [obj, re] of bad) assert.match(windsurfHooksFileProblems(obj).join("\n"), re, JSON.stringify(obj));
});

// ---- wire ----------------------------------------------------------------------------------------------

test("wire: refuses an absent Windsurf (no ~/.codeium/windsurf, no JetBrains plugin, no binary) and creates NOTHING", () => withHome((home) => {
  assert.throws(() => windsurf.wire(ctx(home)), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED" && /not found/.test(e.message));
  assert.deepEqual(readdirSync(home), []);
  mkdirSync(join(home, ".codeium")); // a bare Codeium folder (some other Codeium product) is not Windsurf
  assert.throws(() => windsurf.wire(ctx(home)), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED");
  assert.deepEqual(readdirSync(join(home, ".codeium")), []);
}));

test("wire: editor installed → ~/.codeium/windsurf/hooks.json with absolute-runtime commands; idempotent; 0600; summary + next steps", () => withHome((home) => {
  installEditor(home);
  const r = windsurf.wire(ctx(home));
  assert.equal(r.changed, true);
  assert.deepEqual(r.files, [editorHooks(home)]);
  assert.equal(existsSync(jetbrainsHooks(home)), false, "no JetBrains plugin → its file is not created");
  assert.deepEqual(readJson(editorHooks(home)), { hooks: PLAN });
  assert.ok(r.command.startsWith(`'${process.execPath}' `));
  assert.equal(r.backup, null, "nothing to back up");
  assert.equal(statSync(editorHooks(home)).mode & 0o777, 0o600);
  assert.match(r.summary, /deny-only/);
  assert.ok(r.nextSteps.some((s) => /Restart Windsurf/.test(s)));
  assert.deepEqual(r.warnings, []);
  const bytes = readFileSync(editorHooks(home), "utf8");
  const again = windsurf.wire(ctx(home));
  assert.equal(again.changed, false);
  assert.equal(readFileSync(editorHooks(home), "utf8"), bytes, "second run is byte-identical");
}));

test("wire: default cliDir is ~/.cagis/cli; binary mode; installed via a `windsurf` binary on PATH creates the editor folder", () => withHome((home) => {
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "windsurf"), "#!/bin/sh\n");
  chmodSync(join(bin, "windsurf"), 0o755);
  const r = windsurf.wire({ home, env: { PATH: bin }, platform: "linux", nodePath: process.execPath });
  assert.equal(r.commands.approval, windsurfCommand("approval", { cliDir: join(home, ".cagis", "cli"), nodePath: process.execPath, platform: "linux" }));
  assert.ok(existsSync(editorHooks(home)));
  const b = windsurf.wire({ home, env: { PATH: bin }, platform: "linux", binaryPath: "/usr/local/bin/cagis" });
  assert.equal(b.command, "'/usr/local/bin/cagis' hook approval --agent windsurf");
  assert.equal(b.changed, true);
  assert.equal(readJson(editorHooks(home)).hooks.pre_user_prompt[0].command, "'/usr/local/bin/cagis' hook prompt --agent windsurf");
}));

test("wire: merges into the user's config — keeps every key, event and the user's own hooks; backs up the original ONCE", () => withHome((home) => {
  installEditor(home);
  const user = {
    $schema: "https://example.invalid/hooks.schema.json",
    hooks: {
      pre_run_command: [{ command: "/usr/local/bin/my-audit.sh", show_output: true, working_directory: "/tmp" }],
      post_cascade_response: [{ command: "python3 ~/log.py" }],
      pre_read_code: [{ powershell: "Write-Host read" }],
    },
    note: { keep: ["me"] },
  };
  const original = JSON.stringify(user, null, 4);
  writeFileSync(editorHooks(home), original);
  const r = windsurf.wire(ctx(home));
  const out = readJson(editorHooks(home));
  assert.deepEqual(Object.keys(out), ["$schema", "hooks", "note"], "top-level keys and their order kept");
  assert.deepEqual(out.note, user.note);
  assert.deepEqual(out.hooks.pre_run_command, [user.hooks.pre_run_command[0], PLAN.pre_run_command[0]], "the user's hook stays first, ours appended");
  assert.deepEqual(out.hooks.post_cascade_response, user.hooks.post_cascade_response);
  assert.deepEqual(out.hooks.pre_read_code, user.hooks.pre_read_code);
  for (const e of ["pre_write_code", "pre_mcp_tool_use", "pre_user_prompt", "post_mcp_tool_use"]) assert.deepEqual(out.hooks[e], PLAN[e], e);
  assert.equal(r.backup, editorHooks(home) + ".pre-cagis.bak");
  assert.equal(readFileSync(r.backup, "utf8"), original, "the backup is the user's original bytes");
  // A later re-wire (CAGIS moved) does not overwrite the first backup.
  windsurf.wire(ctx(home, { cliDir: join(home, "other-cli") }));
  assert.equal(readFileSync(r.backup, "utf8"), original);
}));

test("wire: replaces older CAGIS entries in place (any form, any event) and keeps the user's", () => withHome((home) => {
  installEditor(home);
  const old = {
    hooks: {
      pre_run_command: [
        { command: "'/old/node' '/old/.cagis/cli/cagis-bin.mjs' hook approval --agent windsurf", show_output: false },
        { command: "/usr/local/bin/my-audit.sh" },
        { command: "cagis hook approval" },
      ],
      pre_read_code: [{ command: "\"$HOME/.cagis/bin/cagis\" hook approval --agent windsurf" }, { command: "my-reader" }],
      post_run_command: [{ command: "cagis hook usage --agent windsurf" }],
    },
  };
  writeFileSync(editorHooks(home), JSON.stringify(old));
  windsurf.wire(ctx(home));
  const out = readJson(editorHooks(home)).hooks;
  assert.deepEqual(out.pre_run_command, [PLAN.pre_run_command[0], { command: "/usr/local/bin/my-audit.sh" }], "ours takes the old entry's place; duplicates dropped");
  assert.deepEqual(out.pre_read_code, [{ command: "my-reader" }], "a stale CAGIS entry on an event CAGIS no longer wires is removed");
  assert.equal("post_run_command" in out, false, "an event left empty by removing CAGIS entries is dropped");
}));

test("wire: re-wiring keeps the node already wired while it still runs (no churn after a node upgrade path change)", () => withHome((home) => {
  installEditor(home);
  const stableNode = join(home, "bin", "node");
  mkdirSync(dirname(stableNode));
  writeFileSync(stableNode, "#!/bin/sh\n");
  chmodSync(stableNode, 0o755);
  windsurf.wire(ctx(home, { nodePath: stableNode }));
  const r = windsurf.wire(ctx(home, { nodePath: process.execPath }));
  assert.equal(r.changed, false);
  assert.ok(r.command.startsWith(`'${stableNode}' `));
  rmSync(stableNode);
  const moved = windsurf.wire(ctx(home, { nodePath: process.execPath }));
  assert.equal(moved.changed, true, "a wired node that no longer exists is replaced");
  assert.ok(!moved.command.includes(stableNode));
}));

test("wire: refuses an existing file Cascade would reject — clear error, file untouched, no backup", () => withHome((home) => {
  installEditor(home);
  for (const [text, re] of [["{ not json", /not valid JSON/], ["[]", /top level/], ['{"hooks":{"pre_run_command":{"command":"x"}}}', /must be an array/], ['{"hooks":{"pre_run_command":[{"show_output":false}]}}', /needs "command" or "powershell"/]]) {
    writeFileSync(editorHooks(home), text);
    assert.throws(() => windsurf.wire(ctx(home)), (e) => re.test(e.message) && e.message.includes(editorHooks(home)) && /left untouched/.test(e.message), text);
    assert.equal(readFileSync(editorHooks(home), "utf8"), text);
    assert.equal(existsSync(editorHooks(home) + ".pre-cagis.bak"), false);
  }
}));

test("wire: an empty or BOM-prefixed file is accepted", () => withHome((home) => {
  installEditor(home);
  writeFileSync(editorHooks(home), "  \n");
  assert.deepEqual(readJson((windsurf.wire(ctx(home)), editorHooks(home))), { hooks: PLAN });
  writeFileSync(editorHooks(home), "\uFEFF" + JSON.stringify({ hooks: { pre_run_command: [{ command: "mine" }] } }));
  windsurf.wire(ctx(home));
  assert.deepEqual(readJson(editorHooks(home)).hooks.pre_run_command, [{ command: "mine" }, PLAN.pre_run_command[0]]);
}));

test("wire: JetBrains plugin → ~/.codeium/hooks.json too; validates EVERY file before writing ANY", () => withHome((home) => {
  installEditor(home);
  installJetBrains(home, "linux");
  writeFileSync(jetbrainsHooks(home), "{ broken");
  assert.throws(() => windsurf.wire(ctx(home)), /hooks\.json is not valid JSON/);
  assert.equal(existsSync(editorHooks(home)), false, "the valid editor file was not written either");
  writeFileSync(jetbrainsHooks(home), JSON.stringify({ hooks: { pre_user_prompt: [{ command: "my-prompt-check" }] } }));
  const r = windsurf.wire(ctx(home));
  assert.deepEqual(r.files, [editorHooks(home), jetbrainsHooks(home)]);
  assert.deepEqual(readJson(jetbrainsHooks(home)).hooks.pre_user_prompt, [{ command: "my-prompt-check" }, PLAN.pre_user_prompt[0]]);
  assert.deepEqual(readJson(editorHooks(home)), { hooks: PLAN });
  assert.equal(r.backup, jetbrainsHooks(home) + ".pre-cagis.bak");
  assert.deepEqual(r.backups, [jetbrainsHooks(home) + ".pre-cagis.bak"]);
}));

test("wire: JetBrains only (macOS IDE config + ~/.codeium) or an existing ~/.codeium/hooks.json counts as installed", () => {
  withHome((home) => {
    installJetBrains(home, "darwin");
    const r = windsurf.wire(ctx(home, { platform: "darwin" }));
    assert.deepEqual(r.files, [jetbrainsHooks(home)]);
    assert.equal(existsSync(join(home, ".codeium", "windsurf")), false, "the editor folder is never created for a JetBrains-only install");
  });
  withHome((home) => {
    mkdirSync(join(home, ".codeium"));
    writeFileSync(jetbrainsHooks(home), "{}");
    assert.deepEqual(windsurf.wire(ctx(home)).files, [jetbrainsHooks(home)]);
  });
  withHome((home) => {
    installJetBrains(home, "win32");
    assert.deepEqual(windsurf.wire(ctx(home, { platform: "win32", cliDir: "C:\\cli", nodePath: "C:\\node.exe" })).files, [jetbrainsHooks(home)]);
  });
});

test("wire: Windows writes the PowerShell form in BOTH command and powershell (Cascade runs either via powershell -Command)", () => withHome((home) => {
  installEditor(home);
  const r = windsurf.wire(ctx(home, { platform: "win32", cliDir: "C:\\Users\\dev\\.cagis\\cli", nodePath: "C:\\Program Files\\nodejs\\node.exe" }));
  const e = readJson(editorHooks(home)).hooks.pre_run_command[0];
  const want = "& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\dev\\.cagis\\cli\\cagis-bin.mjs' hook approval --agent windsurf; exit $LASTEXITCODE";
  assert.deepEqual(e, { command: want, powershell: want, show_output: false });
  assert.equal(r.command, want);
  assert.equal(windsurf.wire(ctx(home, { platform: "win32", cliDir: "C:\\Users\\dev\\.cagis\\cli", nodePath: "C:\\Program Files\\nodejs\\node.exe" })).changed, false);
}));

test("wire: a symlinked hooks.json (dotfiles) is written through — the link survives", () => withHome((home) => {
  installEditor(home);
  const real = join(home, "dotfiles", "windsurf-hooks.json");
  mkdirSync(dirname(real));
  writeFileSync(real, JSON.stringify({ hooks: {} }));
  symlinkSync(real, editorHooks(home));
  windsurf.wire(ctx(home));
  assert.ok(lstatSync(editorHooks(home)).isSymbolicLink());
  assert.deepEqual(readJson(real), { hooks: PLAN });
}));

test("wire: a write that fails says which file, leaves no temp file behind", { skip: process.getuid?.() === 0 }, () => withHome((home) => {
  installEditor(home);
  const dir = join(home, ".codeium", "windsurf");
  chmodSync(dir, 0o500);
  try {
    assert.throws(() => windsurf.wire(ctx(home)), (e) => e.message.includes(editorHooks(home)) && /could not write/.test(e.message));
  } finally { chmodSync(dir, 0o700); }
  assert.deepEqual(readdirSync(dir), []);
}));

test("wire: Devin Desktop / Devin CLI present → a warning that Cascade is gone from Devin Desktop ≥ 3.9.19", () => withHome((home) => {
  installEditor(home);
  mkdirSync(join(home, ".config", "devin"), { recursive: true });
  const r = windsurf.wire(ctx(home));
  assert.match(r.warnings.join("\n"), /Devin Desktop ≥ 3\.9\.19 .*Cascade.*--agent devin/);
}));

// ---- unwire --------------------------------------------------------------------------------------------

test("unwire: removes only CAGIS entries from both files, keeps the user's; idempotent; works after Windsurf is gone", () => withHome((home) => {
  installEditor(home);
  installJetBrains(home, "linux");
  writeFileSync(editorHooks(home), JSON.stringify({ x: 1, hooks: { pre_run_command: [{ command: "mine.sh" }], post_cascade_response: [{ command: "log" }] } }));
  windsurf.wire(ctx(home));
  rmSync(join(home, ".config"), { recursive: true });
  const r = windsurf.unwire({ home });
  assert.equal(r.changed, true);
  assert.equal(r.removed, 10);
  assert.deepEqual(r.files, [editorHooks(home), jetbrainsHooks(home)]);
  assert.deepEqual(readJson(editorHooks(home)), { x: 1, hooks: { pre_run_command: [{ command: "mine.sh" }], post_cascade_response: [{ command: "log" }] } });
  assert.deepEqual(readJson(jetbrainsHooks(home)), { hooks: {} });
  assert.deepEqual(windsurf.unwire({ home }), { changed: false, removed: 0, files: [] });
}));

test("unwire: no files → nothing created; an invalid file → error, nothing written anywhere", () => withHome((home) => {
  assert.deepEqual(windsurf.unwire({ home }), { changed: false, removed: 0, files: [] });
  assert.deepEqual(readdirSync(home), []);
  installEditor(home);
  windsurf.wire(ctx(home));
  const wired = readFileSync(editorHooks(home), "utf8");
  writeFileSync(jetbrainsHooks(home), "{ nope");
  assert.throws(() => windsurf.unwire({ home }), (e) => e.message.includes(jetbrainsHooks(home)) && /left untouched/.test(e.message));
  assert.equal(readFileSync(editorHooks(home), "utf8"), wired);
  writeFileSync(jetbrainsHooks(home), "[1]");
  assert.throws(() => windsurf.unwire({ home }), /not a JSON object/);
  writeFileSync(jetbrainsHooks(home), '{"hooks":"odd"}');
  assert.equal(windsurf.unwire({ home }).changed, true, "a file without a hooks object has nothing of ours; the other file is still cleaned");
  assert.equal(readFileSync(jetbrainsHooks(home), "utf8"), '{"hooks":"odd"}');
}));

// ---- detect --------------------------------------------------------------------------------------------

test("detect: not installed → the contract shape, userWired false", () => withHome((home, sys) => {
  assert.deepEqual(det(home, sys), { installed: false, governed: false, via: null, problems: [], userWired: false });
}));

test("detect: installed but not wired → not governed, says what to run", () => withHome((home, sys) => {
  installEditor(home);
  const d = det(home, sys);
  assert.deepEqual([d.installed, d.governed, d.via, d.userWired], [true, false, null, false]);
  assert.match(d.problems.join("\n"), /no CAGIS gate .*~\/\.codeium\/windsurf\/hooks\.json.*cagis install --agent windsurf/);
}));

test("detect: wired → governed via the editor file, no problems, userWired", () => withHome((home, sys) => {
  installEditor(home);
  windsurf.wire(ctx(home));
  assert.deepEqual(det(home, sys), { installed: true, governed: true, via: "~/.codeium/windsurf/hooks.json", problems: [], userWired: true });
}));

test("detect: editor + JetBrains → governed only when BOTH files carry the gate", () => withHome((home, sys) => {
  installEditor(home);
  windsurf.wire(ctx(home));
  installJetBrains(home, "linux");
  const half = det(home, sys);
  assert.equal(half.governed, false);
  assert.match(half.problems.join("\n"), /~\/\.codeium\/hooks\.json \(JetBrains plugin\)/);
  windsurf.wire(ctx(home));
  const both = det(home, sys);
  assert.equal(both.governed, true);
  assert.equal(both.via, "~/.codeium/windsurf/hooks.json + ~/.codeium/hooks.json");
}));

test("detect: a wired gate whose node, cagis-bin.mjs or cagis binary no longer exists is NOT governed", () => withHome((home, sys) => {
  installEditor(home);
  const goneNode = join(home, "Cellar", "node", "21.0.0", "bin", "node");
  for (const [opts, what] of [
    [{ cliDir: CLI, nodePath: goneNode }, `its node runtime ${goneNode} no longer exists`],
    [{ cliDir: join(home, "deleted-cli"), nodePath: process.execPath }, `its entry point ${join(home, "deleted-cli", "cagis-bin.mjs")} no longer exists`],
    [{ binaryPath: join(home, "bin", "cagis") }, `the cagis binary ${join(home, "bin", "cagis")} no longer exists`],
  ]) {
    writeFileSync(editorHooks(home), JSON.stringify({ hooks: windsurfHookPlan((h) => windsurfCommand(h, { ...opts, platform: "linux" }), "linux") }));
    const d = det(home, sys);
    assert.equal(d.governed, false, what);
    assert.ok(d.problems.some((p) => p.includes(what) && /cagis install --agent windsurf/.test(p)), JSON.stringify(d.problems));
    assert.equal(d.userWired, true);
  }
  writeFileSync(editorHooks(home), JSON.stringify({ hooks: windsurfHookPlan((h) => `cagis hook ${h} --agent windsurf`, "linux") }));
  assert.equal(det(home, sys).governed, true, "a PATH-relative binary is not second-guessed");
}));

test("detect: governed means the SHELL tool is gated; missing write/MCP gates are reported", () => withHome((home, sys) => {
  installEditor(home);
  writeFileSync(editorHooks(home), JSON.stringify({ hooks: { pre_write_code: PLAN.pre_write_code, pre_mcp_tool_use: PLAN.pre_mcp_tool_use } }));
  const noShell = det(home, sys);
  assert.equal(noShell.governed, false);
  assert.match(noShell.problems.join("\n"), /no CAGIS gate on pre_run_command/);
  writeFileSync(editorHooks(home), JSON.stringify({ hooks: { pre_run_command: PLAN.pre_run_command } }));
  const shellOnly = det(home, sys);
  assert.equal(shellOnly.governed, true);
  assert.match(shellOnly.problems.join("\n"), /pre_write_code \(file writes\) is not gated/);
  assert.match(shellOnly.problems.join("\n"), /pre_mcp_tool_use \(MCP tools\) is not gated/);
  writeFileSync(editorHooks(home), JSON.stringify({ hooks: { pre_run_command: [{ command: cmd("prompt") }] } }));
  assert.equal(det(home, sys).governed, false, "a CAGIS prompt hook on pre_run_command is not a gate");
}));

test("detect: a hand-written gate without --agent windsurf still governs (sniffed) but is flagged", () => withHome((home, sys) => {
  installEditor(home);
  const bare = `'${process.execPath}' '${join(CLI, "cagis-bin.mjs")}' hook approval`;
  writeFileSync(editorHooks(home), JSON.stringify({ hooks: { pre_run_command: [{ command: bare }], pre_write_code: [{ command: bare }], pre_mcp_tool_use: [{ command: bare }] } }));
  const d = det(home, sys);
  assert.equal(d.governed, true);
  assert.match(d.problems.join("\n"), /without --agent windsurf/);
}));

test("detect: powershell-only gates do not run on macOS/Linux; Windows needs the call operator + exit $LASTEXITCODE", () => withHome((home, sys) => {
  installEditor(home);
  const ps = (h) => `& '${process.execPath}' '${join(CLI, "cagis-bin.mjs")}' hook ${h} --agent windsurf; exit $LASTEXITCODE`;
  const psOnly = Object.fromEntries(Object.entries(windsurfHookPlan(ps, "win32")).map(([e, l]) => [e, l.map(({ powershell }) => ({ powershell }))]));
  writeFileSync(editorHooks(home), JSON.stringify({ hooks: psOnly }));
  const linux = det(home, sys);
  assert.equal(linux.governed, false);
  assert.match(linux.problems.join("\n"), /only in "powershell", which Windsurf skips on macOS\/Linux/);
  assert.equal(det(home, sys, { platform: "win32" }).governed, true);
  assert.equal(det(home, sys, { platform: "win32" }).userWired, true);
  // Windows: a POSIX/cmd-style command (no call operator) or one without exit $LASTEXITCODE cannot block.
  for (const c of [`"${process.execPath}" "${join(CLI, "cagis-bin.mjs")}" hook approval --agent windsurf`, ps("approval").replace("; exit $LASTEXITCODE", "")]) {
    writeFileSync(editorHooks(home), JSON.stringify({ hooks: { pre_run_command: [{ command: c }] } }));
    const d = det(home, sys, { platform: "win32" });
    assert.equal(d.governed, false, c);
    assert.match(d.problems.join("\n"), /exit \$LASTEXITCODE/, c);
  }
  // Windows: `powershell` takes precedence over `command`.
  writeFileSync(editorHooks(home), JSON.stringify({ hooks: { pre_run_command: [{ command: ps("approval"), powershell: "Write-Host hi" }] } }));
  assert.equal(det(home, sys, { platform: "win32" }).governed, false);
  const gone = `& '${join(home, "gone", "node.exe")}' '${join(CLI, "cagis-bin.mjs")}' hook approval --agent windsurf; exit $LASTEXITCODE`;
  writeFileSync(editorHooks(home), JSON.stringify({ hooks: { pre_run_command: [{ powershell: gone }] } }));
  assert.match(det(home, sys, { platform: "win32" }).problems.join("\n"), /node runtime .*gone.*no longer exists/);
}));

test("detect: a hooks.json Cascade may reject is never 'governed'", () => withHome((home, sys) => {
  installEditor(home);
  for (const text of ["{ nope", JSON.stringify({ hooks: { ...PLAN, pre_read_code: [{}] } })]) {
    writeFileSync(editorHooks(home), text);
    const d = det(home, sys);
    assert.equal(d.governed, false, text);
    assert.match(d.problems.join("\n"), /~\/\.codeium\/windsurf\/hooks\.json .*(not valid JSON|may be rejected)/, text);
  }
}));

test("detect: a CAGIS gate in the SYSTEM hooks.json governs (admin-deployed), whatever the user files hold", () => withHome((home, sys) => {
  installEditor(home);
  mkdirSync(sys);
  writeFileSync(join(sys, "hooks.json"), JSON.stringify({ hooks: PLAN }));
  const d = det(home, sys);
  assert.equal(d.governed, true);
  assert.equal(d.via, `${join(sys, "hooks.json")} (system)`);
  assert.equal(d.userWired, false, "a system file is not the user's wiring");
  assert.deepEqual(d.problems, []);
  writeFileSync(join(sys, "hooks.json"), "{ bad");
  const bad = det(home, sys);
  assert.equal(bad.governed, false);
  assert.match(bad.problems.join("\n"), /system/);
  // A hand-written system gate (no --agent) still governs; the fix is the administrator's, not `cagis install`.
  const bare = `'${process.execPath}' '${join(CLI, "cagis-bin.mjs")}' hook approval`;
  writeFileSync(join(sys, "hooks.json"), JSON.stringify({ hooks: { pre_run_command: [{ command: bare }], pre_write_code: [{ command: bare }], pre_mcp_tool_use: [{ command: bare }] } }));
  const handWritten = det(home, sys);
  assert.equal(handWritten.governed, true);
  assert.deepEqual(handWritten.problems, [`${join(sys, "hooks.json")} (system): the CAGIS gate is a hand-written form without --agent windsurf (it still works — CAGIS recognises Cascade payloads) — your administrator can add --agent windsurf`]);
  // The env override reaches the same file when no systemDir is passed.
  writeFileSync(join(sys, "hooks.json"), JSON.stringify({ hooks: PLAN }));
  assert.equal(windsurf.detect({ home, env: { PATH: "", CAGIS_WINDSURF_SYSTEM_DIR: sys }, platform: "linux" }).governed, true);
}));

test("detect: userWired is true only for a CAGIS entry in a USER file (any event, any form)", () => withHome((home, sys) => {
  installEditor(home);
  writeFileSync(editorHooks(home), JSON.stringify({ hooks: { pre_run_command: [{ command: "mine.sh" }] } }));
  assert.equal(det(home, sys).userWired, false);
  writeFileSync(editorHooks(home), JSON.stringify({ hooks: { post_mcp_tool_use: [{ command: "cagis hook usage --agent windsurf" }] } }));
  assert.equal(det(home, sys).userWired, true);
  rmSync(editorHooks(home));
  mkdirSync(join(home, ".codeium"), { recursive: true });
  writeFileSync(jetbrainsHooks(home), JSON.stringify({ hooks: { pre_user_prompt: [{ powershell: "& 'C:\\Users\\x\\.cagis\\bin\\cagis.exe' hook prompt --agent windsurf; exit $LASTEXITCODE" }] } }));
  assert.equal(det(home, sys).userWired, true);
}));

test("detect: Devin Desktop / CLI present → a problem saying these hooks do not govern Devin Local", () => withHome((home, sys) => {
  installEditor(home);
  windsurf.wire(ctx(home));
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "devin"), "#!/bin/sh\n");
  chmodSync(join(bin, "devin"), 0o755);
  const d = det(home, sys, { env: { PATH: bin } });
  assert.equal(d.governed, true, "still governs Windsurf ≤ 3.8 / JetBrains");
  assert.match(d.problems.join("\n"), /Devin Desktop ≥ 3\.9\.19 .*--agent devin/);
}));

test("detect is read-only and never throws on a hostile filesystem", () => withHome((home, sys) => {
  installEditor(home);
  const boom = () => { throw new Error("EACCES"); };
  for (const extra of [{ readText: boom }, { exists: boom }, { readText: () => 42 }, { readText: boom, exists: boom }]) {
    const d = det(home, sys, extra);
    assert.equal(typeof d.installed, "boolean");
    assert.equal(d.governed, false);
    assert.ok(Array.isArray(d.problems));
  }
  assert.deepEqual(readdirSync(join(home, ".codeium", "windsurf")), [], "nothing written");
  const d = windsurf.detect({ home }); // defaults: real fs, process env/platform (shape only)
  assert.equal(typeof d.installed, "boolean");
}));

// ---- process level: the real gate through cagis-bin ----------------------------------------------------

const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CAGIS_")));
async function recorder(answer = () => ({ decision: "allow", reason: "server: allow" })) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let parsed; try { parsed = JSON.parse(body); } catch { parsed = body; }
      seen.push({ path: req.url, body: parsed });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer(parsed)));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, seen, server };
}
const ALLOW = await recorder(() => ({ decision: "allow", reason: "server: allow" }));
const DENYS = await recorder(() => ({ decision: "deny", reason: "server: deny" }));
const ASK = await recorder(() => ({ decision: "ask", reason: "server: ask" }));
const OFFLINE_URL = "http://127.0.0.1:9/v1/policy/evaluate";
after(() => { for (const s of [ALLOW, DENYS, ASK]) s.server.close(); });

function runHook(hook, { args = ["--agent", "windsurf"], stdin, env = {}, home = mkdtempSync(join(tmpdir(), "cagis-windsurf-gate-")), policyUrl = `${ALLOW.base}/v1/policy/evaluate` } = {}) {
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, [BIN, "hook", hook, ...args], {
      env: { ...BASE_ENV, HOME: home, USERPROFILE: home, CAGIS_EVAL_TIMEOUT_MS: "1500", CAGIS_POLICY_URL: policyUrl, CAGIS_API_BASE: "http://127.0.0.1:9", ...env },
    });
    let stdout = "", stderr = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => resolve({ code, stdout, stderr, home }));
    ch.stdin.end(typeof stdin === "string" ? stdin : JSON.stringify(stdin));
  });
}
const gate = (opts) => runHook("approval", opts);

test("gate (cagis-bin, --agent windsurf): policy deny → exit 2 + reason on stderr; ask → exit 2 (deny-only); allow → exit 0, silent", async () => {
  const stdin = fixture("pre-run-command");
  const deny = await gate({ stdin, policyUrl: `${DENYS.base}/v1/policy/evaluate` });
  assert.deepEqual({ code: deny.code, stderr: deny.stderr }, { code: 2, stderr: "server: deny\n" });
  assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, "deny");
  const ask = await gate({ stdin, policyUrl: `${ASK.base}/v1/policy/evaluate` });
  assert.deepEqual({ code: ask.code, stderr: ask.stderr }, { code: 2, stderr: "server: ask" + DENY_ONLY_SUFFIX + "\n" });
  const allow = await gate({ stdin });
  assert.deepEqual({ code: allow.code, stdout: allow.stdout, stderr: allow.stderr }, { code: 0, stdout: "", stderr: "" });
});

test("gate: the policy server sees the CANONICAL call — Bash / MultiEdit / mcp__ — attributed to windsurf", async () => {
  const before = ALLOW.seen.length;
  await gate({ stdin: fixture("pre-run-command") });
  await gate({ stdin: fixture("pre-write-code") });
  await gate({ stdin: fixture("pre-mcp-tool-use") });
  const [run, write, mcp] = ALLOW.seen.slice(before).map((s) => s.body);
  assert.deepEqual(run, { source: "windsurf", sessionId: TRAJ, cwd: "/Users/dev/project", toolName: "Bash", subject: "npm install && npm test", risk: run.risk });
  assert.deepEqual([write.source, write.toolName, write.subject], ["windsurf", "MultiEdit", "/Users/dev/project/src/config.ts"]);
  assert.deepEqual([mcp.source, mcp.toolName], ["windsurf", "mcp__github__create_issue"]);
});

test("gate offline: a local Bash deny rule FIRES on pre_run_command (the canonical name is what policy.json is keyed on)", async () => {
  const home = mkdtempSync(join(tmpdir(), "cagis-windsurf-policy-"));
  writeFileSync(join(home, "policy.json"), JSON.stringify({ autoDeny: { Bash: ["^npm install"], MultiEdit: ["\\.env$"] }, autoAllow: { Bash: [".*"], MultiEdit: [".*"] } }));
  const env = { CAGIS_POLICY_FILE: join(home, "policy.json") };
  const denied = await gate({ home, env, policyUrl: OFFLINE_URL, stdin: fixture("pre-run-command") });
  assert.equal(denied.code, 2);
  assert.match(denied.stderr, /Auto-denied by policy/);
  const ok = await gate({ home, env, policyUrl: OFFLINE_URL, stdin: { ...fixture("pre-run-command"), tool_info: { command_line: "ls -la", cwd: "/w" } } });
  assert.deepEqual({ code: ok.code, stderr: ok.stderr }, { code: 0, stderr: "" });
  const envWrite = await gate({ home, env, policyUrl: OFFLINE_URL, stdin: { ...fixture("pre-write-code"), tool_info: { file_path: "/w/.env", edits: [{ old_string: "", new_string: "A=1" }] } } });
  assert.equal(envWrite.code, 2, "a MultiEdit rule fires on pre_write_code");
});

test("gate: a secret inside a pre_write_code edit is DLP-scanned (metadata only reaches the server)", async () => {
  const key = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime
  const before = ALLOW.seen.length;
  await gate({ stdin: { ...fixture("pre-write-code"), tool_info: { file_path: "/w/.env", edits: [{ old_string: "", new_string: `AWS_ACCESS_KEY_ID=${key}` }] } } });
  const body = ALLOW.seen[before].body;
  assert.ok(Array.isArray(body.dlp) && body.dlp.some((h) => h.category === "secret"), JSON.stringify(body.dlp));
  assert.doesNotMatch(JSON.stringify(body), new RegExp(key));
});

test("gate: a call CAGIS cannot fully read is DENIED even when the server allows; garbage stdin is denied", async () => {
  for (const stdin of [fixture("edge-missing-fields"), fixture("edge-mcp-ambiguous-name"), fixture("edge-odd-types"), { tool_name: "Bash", tool_input: { command: "ls" } }]) {
    const r = await gate({ stdin });
    assert.equal(r.code, 2, JSON.stringify(stdin).slice(0, 80));
    assert.match(r.stderr, /could not|agent_action_name/);
  }
  const garbage = await gate({ stdin: "{not json" });
  assert.equal(garbage.code, 2);
  assert.match(garbage.stderr, /could not parse/);
});

test("gate WITHOUT --agent (a hand-written Cascade hook): the payload is sniffed — ask → exit 2, never Claude's exit-0 JSON", async () => {
  const before = ASK.seen.length;
  const r = await gate({ args: [], stdin: fixture("pre-run-command"), policyUrl: `${ASK.base}/v1/policy/evaluate` });
  assert.equal(r.code, 2);
  assert.doesNotMatch(r.stdout, /"permissionDecision":"ask"/);
  assert.equal(ASK.seen[before].body.source, "windsurf");
  const allow = await gate({ args: [], stdin: fixture("pre-run-command") });
  assert.deepEqual({ code: allow.code, stdout: allow.stdout }, { code: 0, stdout: "" });
});

test("prompt hook (pre_user_prompt): a secret blocks with exit 2 + reason on stderr; a clean prompt proceeds silently", async () => {
  const key = "AKIA" + "Q3EGX7LPMN4ZT2RW";
  const p = fixture("pre-user-prompt");
  const blocked = await runHook("prompt", { stdin: { ...p, tool_info: { user_prompt: `deploy with ${key}` } } });
  assert.equal(blocked.code, 2);
  assert.equal(blocked.stdout, "");
  assert.match(blocked.stderr, /CAGIS DLP blocked this prompt — it contains aws_key/);
  const clean = await runHook("prompt", { stdin: p });
  assert.deepEqual({ code: clean.code, stdout: clean.stdout, stderr: clean.stderr }, { code: 0, stdout: "", stderr: "" });
});

test("usage hook (post_mcp_tool_use): an MCP usage beacon names the server and the agent; exit 0", async () => {
  const before = ALLOW.seen.length;
  const r = await runHook("usage", { stdin: fixture("post-mcp-tool-use"), env: { CAGIS_TOKEN: "t-windsurf", CAGIS_USAGE_URL: `${ALLOW.base}/v1/asset-usage` } });
  assert.equal(r.code, 0);
  const post = ALLOW.seen.slice(before).find((s) => s.path === "/v1/asset-usage");
  assert.deepEqual(post.body, { kind: "mcp", name: "github", toolName: "mcp__github__create_issue", sessionId: TRAJ, source: "windsurf" });
});

test("capture hook: records the payload (redacted) and lets Cascade proceed (exit 0, nothing printed)", async () => {
  const r = await runHook("capture", { args: ["--agent", "windsurf", "--event", "pre_run_command"], stdin: fixture("pre-run-command") });
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "" });
  const files = readdirSync(join(r.home, ".cagis", "captures"));
  assert.deepEqual(files, ["windsurf-pre_run_command-1.json"]);
});
