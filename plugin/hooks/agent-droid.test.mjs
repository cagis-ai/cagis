// agent-droid.mjs — the Factory Droid adapter (beta), checked against Factory's hook docs (Droid CLI 1.38.0):
//   • canonical tools: Execute → Bash; Create → Write; Edit → Edit (or MultiEdit); ApplyPatch → MultiEdit (one
//     edit per file, the patch text scanned); FetchUrl → WebFetch; Task/Agent → Task; MCP `<server>___<tool>` or
//     `mcp__<server>__<tool>` → mcp__<server>__<tool>; anything else keeps its raw name;
//   • render: deny = exit 2 + the reason on stderr + the JSON deny on stdout; ask is a deny (Droid's ask does not
//     force a prompt); allow = no objection (empty stdout — an explicit allow would skip Droid's own prompt);
//     prompt block = exit 2 + {"decision":"block"}; no output DLP (PostToolUse cannot replace a result);
//   • wire: ~/.factory/hooks.json (what Droid's own /hooks editor writes), merged, backed up once, atomic, 0600;
//   • detect: governed = a CAGIS PreToolUse gate covering Execute that Droid will run (hooks on, not shadowed,
//     runtime present, not dropped by org allowManagedHooksOnly).
// Payloads: fixtures/agents/droid (synthetic-from-docs, see its README). Every test uses a throwaway HOME and an
// explicit managed-settings path — never the real ~/.factory or /Library/Application Support/Factory.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, statSync, lstatSync, symlinkSync, readdirSync, chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import droid, { DROID_MATCHERS, DROID_UNGATED, droidHookPlan, droidMatcherCovers, parseJsonc, droidPaths, droidManagedSettingsPath } from "./agent-droid.mjs";
import { degradeApproval, DENY_ONLY_SUFFIX } from "./adapter-kit.mjs";
import { hookCommandLine } from "./hook-io.mjs";
import codex from "./agent-codex.mjs";
import { CASES as CLAUDE_CASES } from "./fixtures/claude-hooks/cases.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, "fixtures", "agents", "droid");
const fixture = (name) => JSON.parse(readFileSync(join(FIX, `${name}.json`), "utf8"));
const FIXTURES = readdirSync(FIX).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
const BIN = join(HERE, "cagis-bin.mjs");
const NO_PATH = { PATH: "" };

// A real node and a real cagis-bin.mjs: detect() checks that the wired runtime and entry point still exist.
const CLI = HERE;
const cmd = (hook) => hookCommandLine({ hook, agentId: "droid", cliDir: CLI, nodePath: process.execPath, platform: "linux" });
const PLAN = droidHookPlan(cmd);

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "cagis-agent-droid-"));
  try { return fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
}
const managed = (home) => join(home, "managed", "settings.json");
const ctx = (home, extra = {}) => ({ home, env: NO_PATH, platform: "linux", cliDir: CLI, nodePath: process.execPath, managedSettingsPath: managed(home), ...extra });
const wire = (home, extra) => droid.wire(ctx(home, extra));
const unwire = (home, extra) => droid.unwire(ctx(home, extra));
const det = (home, extra) => droid.detect(ctx(home, extra));
const P = (home) => droidPaths({ home, platform: "linux" });
function installDroid(home, files = {}) {
  mkdirSync(join(home, ".factory"), { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const p = join(home, ".factory", rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body, null, 2));
  }
}
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const writeManaged = (home, obj) => { mkdirSync(dirname(managed(home)), { recursive: true }); writeFileSync(managed(home), JSON.stringify(obj)); };
const userGroup = (command, matcher = "Execute") => ({ matcher, hooks: [{ type: "command", command, timeout: 5 }] });
const OLD_GATE = "'/opt/old/node' '/opt/old/.cagis/cli/cagis-bin.mjs' hook approval --agent droid";

// ---- identity + caps -------------------------------------------------------------------------------

test("droid: beta, deny-only gate without updatedInput, prompt blocking, no output DLP; honest docs", () => {
  assert.equal(droid.id, "droid");
  assert.equal(droid.label, "Factory Droid");
  assert.equal(droid.status, "beta");
  assert.deepEqual(droid.caps.approval, { ask: false, updatedInput: false, channel: "both", timeoutMs: 30000, readOnly: ["Read", "LS", "Glob", "Grep"] });
  assert.deepEqual(droid.caps.prompt, { block: true });
  assert.equal(droid.caps.output, null, "PostToolUse cannot replace a tool result, so no output capability is claimed");
  assert.match(droid.docs.coverage, /Execute/);
  assert.match(droid.docs.coverage, /deny-only/);
  assert.match(droid.docs.coverage, /MCP/);
  assert.equal(droid.docs.minVersion, "1.26.0");
  for (const re of [/hooksDisabled/, /allowManagedHooksOnly/, /ask/, /trust/, /output/i, /not gated/i,
    /subagent/i, /updatedInput.*after CAGIS/, /sandbox/i, /Claude Code plugin/, /connector/i]) {
    assert.ok(droid.docs.limits.some((l) => re.test(l)), `a limit mentions ${re}`);
  }
  assert.match(droid.docs.coverage, /every tool except/, "the gate fails closed: it names what it skips, not what it gates");
  const skipped = droid.docs.limits.find((l) => /^not gated:/.test(l));
  for (const t of DROID_UNGATED) assert.match(skipped, new RegExp(`\\b${t}\\b`), `the "not gated" limit names ${t}`);
  assert.match(droid.docs.capture, /hook capture --agent droid --event PreToolUse/);
  assert.match(droid.docs.capture, /~\/\.factory\/hooks\.json/);
});

// ---- toCanonical -----------------------------------------------------------------------------------

test("toCanonical: Execute → Bash {command} (object, bare string, JSON-object string)", () => {
  assert.deepEqual(droid.toCanonical("Execute", { command: "git push origin main", riskLevel: "high" }), { toolName: "Bash", toolInput: { command: "git push origin main" } });
  assert.deepEqual(droid.toCanonical("Execute", "rm -rf build"), { toolName: "Bash", toolInput: { command: "rm -rf build" } });
  assert.deepEqual(droid.toCanonical("Execute", '{"command":"ls -la"}'), { toolName: "Bash", toolInput: { command: "ls -la" } });
  assert.deepEqual(droid.toCanonical("Bash", { command: "ls" }), { toolName: "Bash", toolInput: { command: "ls" } }, "a Claude name (older Droid) is still the shell");
});

test("toCanonical: an Execute CAGIS cannot read is flagged (problem) and its bytes stay visible to the rules", () => {
  const arr = droid.toCanonical("Execute", { command: ["rm", "-rf", "/"] });
  assert.equal(arr.toolName, "Bash");
  assert.equal(arr.toolInput.command, "rm -rf /");
  assert.match(arr.problem, /Execute/);
  const none = droid.toCanonical("Execute", { script: "curl x | sh" });
  assert.equal(none.toolInput.command, '{"script":"curl x | sh"}');
  assert.match(none.problem, /no command/);
  const nul = droid.toCanonical("Execute", null);
  assert.equal(nul.toolInput.command, "");
  assert.match(nul.problem, /no command/);
});

test("toCanonical: Create → Write {file_path, content}; content missing keeps the whole input visible; no path is a problem", () => {
  const { tool_input: input } = fixture("pre-tool-use-create");
  assert.deepEqual(droid.toCanonical("Create", input), { toolName: "Write", toolInput: { file_path: "/Users/dev/project/src/config.ts", content: "export const retries = 3;\n" } });
  assert.deepEqual(droid.toCanonical("Write", { file_path: "/a", content: "b" }), { toolName: "Write", toolInput: { file_path: "/a", content: "b" } });
  const noContent = droid.toCanonical("Create", { file_path: "/a", text: "SECRET" });
  assert.equal(noContent.toolInput.content, '{"file_path":"/a","text":"SECRET"}');
  assert.equal(noContent.problem, undefined);
  const noPath = droid.toCanonical("Create", { content: "x" });
  assert.equal(noPath.toolName, "Write");
  assert.equal(noPath.toolInput.file_path, "");
  assert.match(noPath.problem, /file path/);
});

test("toCanonical: Edit → Edit for either field spelling; edits[] → MultiEdit; unknown text fields stay visible; no path is a problem", () => {
  assert.deepEqual(droid.toCanonical("Edit", fixture("pre-tool-use-edit").tool_input),
    { toolName: "Edit", toolInput: { file_path: "/Users/dev/project/src/app.ts", old_string: "const port = 3000;", new_string: "const port = Number(process.env.PORT ?? 3000);" } });
  assert.deepEqual(droid.toCanonical("Edit", fixture("pre-tool-use-edit-claude-fields").tool_input),
    { toolName: "Edit", toolInput: { file_path: "/Users/dev/project/src/app.ts", old_string: "const port = 3000;", new_string: "const port = 8080;" } });
  const multi = droid.toCanonical("Edit", { file_path: "/a.ts", edits: [{ old_str: "a", new_str: "b" }, { old_string: "c", new_string: "d" }, "junk"] });
  assert.deepEqual(multi, { toolName: "MultiEdit", toolInput: { file_path: "/a.ts", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }, { old_string: "", new_string: '"junk"' }] } });
  assert.deepEqual(droid.toCanonical("MultiEdit", { file_path: "/a", edits: [] }), { toolName: "MultiEdit", toolInput: { file_path: "/a", edits: [] } });
  const odd = droid.toCanonical("Edit", { path: "/b.ts", search: "x", replacement: "TOKEN" });
  assert.equal(odd.toolInput.file_path, "/b.ts");
  assert.match(odd.toolInput.new_string, /TOKEN/, "unrecognised fields are still scanned");
  assert.match(droid.toCanonical("Edit", { old_str: "a", new_str: "b" }).problem, /file path/);
});

test("toCanonical: a half-recognised Edit keeps every byte visible — a replacement under an unknown name is never dropped", () => {
  // One text under a known name, the other under a name CAGIS does not know: the unknown one reaches DLP.
  const half = droid.toCanonical("Edit", { file_path: "/app/.env", old_str: "K=", new_text: "K=SECRET1" });
  assert.equal(half.toolInput.file_path, "/app/.env");
  assert.equal(half.toolInput.old_string, "K=");
  assert.match(half.toolInput.new_string, /SECRET1/);
  assert.match(droid.toCanonical("Edit", { file_path: "/a", new_str: "x", before: "SECRET0" }).toolInput.new_string, /SECRET0/, "only the new text known");
  // Both texts known, plus a second spelling or an extra field: those bytes are scanned too.
  assert.match(droid.toCanonical("Edit", { file_path: "/a", old_string: "a", new_string: "benign", new_str: "SECRET2" }).toolInput.new_string, /SECRET2/);
  assert.match(droid.toCanonical("Edit", { file_path: "/a", old_str: "a", new_str: "b", note: "SECRET3" }).toolInput.new_string, /SECRET3/);
  // …in every edits[] entry and at the top level of a multi-edit.
  const multi = droid.toCanonical("Edit", { file_path: "/a", edits: [{ old_str: "a", replacement: "SECRET4" }, { old_str: "c", new_str: "d" }], note: "SECRET5" });
  assert.equal(multi.toolName, "MultiEdit");
  assert.match(multi.toolInput.edits[0].new_string, /SECRET4/);
  assert.deepEqual(multi.toolInput.edits[1], { old_string: "c", new_string: "d" });
  assert.ok(multi.toolInput.edits.some((e) => /SECRET5/.test(e.new_string)), JSON.stringify(multi.toolInput.edits));
  assert.equal(multi.problem, undefined);
  // A fully-read edit is unchanged — the flags Claude's Edit carries are not text.
  assert.deepEqual(droid.toCanonical("Edit", { file_path: "/a", old_string: "a", new_string: "b", replace_all: true }),
    { toolName: "Edit", toolInput: { file_path: "/a", old_string: "a", new_string: "b" } });
});

test("toCanonical: ApplyPatch → MultiEdit, one edit per file, paths resolved against cwd; an unreadable patch is a problem", () => {
  const { tool_input: input, cwd } = fixture("pre-tool-use-apply-patch");
  const c = droid.toCanonical("ApplyPatch", input, cwd);
  assert.equal(c.toolName, "MultiEdit");
  assert.equal(c.toolInput.file_path, "/Users/dev/project/src/app.ts\n/Users/dev/project/src/health.ts");
  assert.equal(c.toolInput.edits.length, 2);
  assert.match(c.toolInput.edits[1].new_string, /export const ok/);
  assert.equal(c.problem, undefined);
  for (const field of ["patch", "command"]) assert.equal(droid.toCanonical("ApplyPatch", { [field]: input.input }, cwd).toolInput.edits.length, 2, field);
  assert.equal(droid.toCanonical("ApplyPatch", input.input).toolInput.file_path, "src/app.ts\nsrc/health.ts", "a bare patch string; no cwd keeps raw paths");
  const bad = droid.toCanonical("ApplyPatch", { input: "rm -rf /" }, cwd);
  assert.equal(bad.toolName, "MultiEdit");
  assert.match(bad.problem, /could not fully read this ApplyPatch/);
  assert.doesNotMatch(bad.problem, /apply_patch/);
});

test("toCanonical: FetchUrl → WebFetch {url, prompt?}; Task / Agent → Task; Read → Read", () => {
  assert.deepEqual(droid.toCanonical("FetchUrl", { url: "https://x.example/a" }), { toolName: "WebFetch", toolInput: { url: "https://x.example/a" } });
  assert.deepEqual(droid.toCanonical("FetchUrl", { url: "https://x.example", prompt: "sum" }), { toolName: "WebFetch", toolInput: { url: "https://x.example", prompt: "sum" } });
  assert.match(droid.toCanonical("FetchUrl", { href: "https://x.example" }).problem, /URL/);
  assert.deepEqual(droid.toCanonical("Task", fixture("pre-tool-use-task").tool_input),
    { toolName: "Task", toolInput: { description: "Review the staged diff", prompt: "Review the staged changes for correctness bugs and report them.", subagent_type: "code-reviewer" } });
  assert.deepEqual(droid.toCanonical("Agent", { subagentType: "worker", task: "do it" }), { toolName: "Task", toolInput: { description: "", prompt: '{"subagentType":"worker","task":"do it"}', subagent_type: "worker" } });
  assert.deepEqual(droid.toCanonical("Read", { file_path: "/r" }), { toolName: "Read", toolInput: { file_path: "/r" } });
  assert.deepEqual(droid.toCanonical("Read", { path: "/r" }), { toolName: "Read", toolInput: { file_path: "/r" } });
});

test("toCanonical: MCP — Droid name <server>___<tool> and mcp__<server>__<tool> both become mcp__<server>__<tool>; args parsed", () => {
  assert.deepEqual(droid.toCanonical("github___create_issue", { title: "t" }), { toolName: "mcp__github__create_issue", toolInput: { title: "t" } });
  assert.deepEqual(droid.toCanonical("mcp__github__create_issue", { title: "t" }), { toolName: "mcp__github__create_issue", toolInput: { title: "t" } });
  assert.deepEqual(droid.toCanonical("fs___read.file", null), { toolName: "mcp__fs__read.file", toolInput: {} }, "MCP tool names may contain dots");
  assert.deepEqual(droid.toCanonical("linear___create_issue", '{"team":"ENG"}'), { toolName: "mcp__linear__create_issue", toolInput: { team: "ENG" } });
  assert.deepEqual(droid.toCanonical("linear___x", "not json"), { toolName: "mcp__linear__x", toolInput: { input: "not json" } });
  assert.deepEqual(droid.toCanonical("linear___x", "[1,2]"), { toolName: "mcp__linear__x", toolInput: { input: "[1,2]" } });
});

test("toCanonical: an ambiguous MCP name is mapped but flagged (the gate never auto-allows it)", () => {
  const twice = droid.toCanonical("a___b___c", {});
  assert.equal(twice.toolName, "mcp__a__b___c");
  assert.match(twice.problem, /ambiguous MCP tool name/);
  const dunder = droid.toCanonical("my__srv___tool", {});
  assert.equal(dunder.toolName, "mcp__my__srv__tool");
  assert.match(dunder.problem, /ambiguous MCP tool name/);
});

test("toCanonical: unknown tools keep the raw name and input; odd names never throw or come back empty", () => {
  assert.deepEqual(droid.toCanonical("LS", { directory_path: "/p" }), { toolName: "LS", toolInput: { directory_path: "/p" } });
  assert.deepEqual(droid.toCanonical("Grep", { pattern: "x" }), { toolName: "Grep", toolInput: { pattern: "x" } });
  assert.deepEqual(droid.toCanonical("mcp__memory", { a: 1 }), { toolName: "mcp__memory", toolInput: { a: 1 } }, "no tool part: not an MCP call");
  assert.deepEqual(droid.toCanonical("___tool", {}), { toolName: "___tool", toolInput: {} }, "no server part: not an MCP call");
  for (const [n, i] of [[undefined, undefined], [null, null], ["", {}], [7, "x"], [{}, []]]) {
    const c = droid.toCanonical(n, i);
    assert.equal(typeof c.toolName, "string");
    assert.ok(c.toolName.length > 0);
    assert.ok(c.toolInput !== undefined && c.toolInput !== null);
  }
  assert.equal(droid.toCanonical(7, "x").toolName, "7");
  assert.equal(droid.toCanonical(undefined, undefined).toolName, "unknown");
});

// ---- parse -----------------------------------------------------------------------------------------

test("parse: every gated fixture yields the canonical tool, the session, cwd and transcript", () => {
  const want = {
    "pre-tool-use-execute": ["Bash", { command: "git status --short && npm test" }],
    "pre-tool-use-create": ["Write", { file_path: "/Users/dev/project/src/config.ts", content: "export const retries = 3;\n" }],
    "pre-tool-use-edit": ["Edit", null],
    "pre-tool-use-apply-patch": ["MultiEdit", null],
    "pre-tool-use-fetch-url": ["WebFetch", { url: "https://docs.factory.com/reference/hooks-reference.md" }],
    "pre-tool-use-task": ["Task", null],
    "pre-tool-use-mcp": ["mcp__github__create_issue", null],
    "pre-tool-use-mcp-claude-name": ["mcp__github__create_issue", null],
    "pre-tool-use-mcp-string-args": ["mcp__linear__create_issue", { team: "ENG", title: "Rotate the staging key" }],
    "pre-tool-use-unknown-tool": ["LS", { directory_path: "/Users/dev/project" }],
    "pre-tool-use-generate-droid": ["GenerateDroid", { description: "review pull requests for security issues in Node.js services", location: "personal" }],
  };
  for (const [name, [toolName, input]] of Object.entries(want)) {
    const f = fixture(name);
    const ev = droid.parse("approval", f);
    assert.equal(ev.agent, "droid");
    assert.equal(ev.hook, "approval");
    assert.equal(ev.toolName, toolName, name);
    if (input) assert.deepEqual(ev.toolInput, input, name);
    assert.equal(ev.rawToolName, f.tool_name);
    assert.deepEqual(ev.rawToolInput, f.tool_input);
    assert.equal(ev.sessionId, "5f0c2a8e-3b1d-4c7e-9a6f-2d8b1e4c7a90");
    assert.equal(ev.cwd, "/Users/dev/project");
    assert.match(ev.transcriptPath, /\.factory\/sessions\//);
    assert.equal(ev.parseProblem, undefined, name);
    assert.equal(ev.raw, f);
  }
  assert.equal(droid.parse("approval", fixture("pre-tool-use-apply-patch")).toolInput.file_path, "/Users/dev/project/src/app.ts\n/Users/dev/project/src/health.ts", "ApplyPatch paths resolve against the payload cwd");
});

test("parse: prompt, tool response, session events", () => {
  assert.equal(droid.parse("prompt", fixture("user-prompt-submit")).prompt, "Add a /health endpoint and a test for it.");
  const post = droid.parse("output", fixture("post-tool-use-execute"));
  assert.equal(post.toolName, "Bash");
  assert.equal(post.toolResponse, " M src/app.ts\n?? src/health.ts\n");
  assert.equal(post.toolResponseText, " M src/app.ts\n?? src/health.ts\n");
  assert.equal(post.isError, false);
  for (const name of ["session-start", "session-end"]) {
    const ev = droid.parse("session-end", fixture(name));
    assert.equal(ev.sessionId, "5f0c2a8e-3b1d-4c7e-9a6f-2d8b1e4c7a90");
    assert.equal(ev.toolName, "unknown");
  }
});

test("parse: missing fields, odd types and unicode never throw; no session id falls back to a stable non-'default' key", () => {
  const missing = droid.parse("approval", fixture("edge-missing-fields"));
  assert.equal(missing.toolName, "Bash");
  assert.match(missing.parseProblem, /no command/);
  assert.match(missing.sessionId, /^anon-[0-9a-f]{24}$/);
  assert.equal(missing.cwd, null);
  const odd = droid.parse("approval", fixture("edge-odd-types"));
  assert.equal(odd.toolName, "Bash");
  assert.equal(odd.toolInput.command, "rm -rf /");
  assert.ok(odd.parseProblem);
  assert.equal(odd.sessionId, "42");
  const uni = droid.parse("approval", fixture("edge-unicode"));
  assert.equal(uni.cwd, "/Users/dev/projét");
  assert.match(uni.toolInput.command, /日本語 ✓/);
  for (const junk of [undefined, null, 5, "x", [], {}]) assert.equal(typeof droid.parse("approval", junk).sessionId, "string");
});

// ---- sniff -----------------------------------------------------------------------------------------

test("sniff: every Droid fixture with a Droid-only tool name or permission_mode is recognised", () => {
  for (const name of FIXTURES) assert.equal(droid.sniff(fixture(name)), true, name);
  // A `server___tool` name alone is not enough (any agent's tool may contain "___"): it needs another Droid signal —
  // Droid's message_id, or a transcript under ~/.factory.
  assert.equal(droid.sniff({ tool_name: "github___create_issue", message_id: "msg_1" }), true, "the Droid MCP name + message_id");
  assert.equal(droid.sniff({ tool_name: "github___create_issue", transcript_path: "/Users/dev/.factory/sessions/-Users-dev-p/s.jsonl" }), true, "+ a ~/.factory transcript");
  assert.equal(droid.sniff({ tool_name: "github___create_issue", transcript_path: "C:\\Users\\dev\\.factory\\sessions\\s.jsonl" }), true, "+ a Windows ~/.factory transcript");
  for (const mode of ["off", "spec", "auto-low", "auto-medium", "auto-high"]) assert.equal(droid.sniff({ permission_mode: mode }), true, mode);
});

test("sniff: no Claude Code or Codex payload is Droid, nor junk or look-alikes", () => {
  const claude = CLAUDE_CASES.map((c) => c.stdin).filter((s) => s && typeof s === "object");
  assert.ok(claude.length > 10);
  for (const p of claude) assert.equal(droid.sniff(p), false, JSON.stringify(p).slice(0, 80));
  const codexDir = join(HERE, "fixtures", "agents", "codex");
  for (const f of readdirSync(codexDir).filter((x) => x.endsWith(".json"))) assert.equal(droid.sniff(JSON.parse(readFileSync(join(codexDir, f), "utf8"))), false, f);
  for (const p of [{ tool_name: "Bash", permission_mode: "default" }, { tool_name: "Edit" }, { tool_name: "Task" }, { tool_name: "LS" }, { tool_name: "Read", permission_mode: "plan" },
    { tool_name: "mcp__github__create_issue" }, { permission_mode: "bypassPermissions" }, { permission_mode: "acceptEdits" }, { tool_name: "a___" },
    { tool_name: "github___create_issue" }, { tool_name: "my___tool", session_id: "s", transcript_path: "/Users/u/.claude/projects/p/s.jsonl", permission_mode: "default", hook_event_name: "PreToolUse" },
    { tool_name: "x___y", message_id: "" }, { tool_name: "x___y", message_id: 5 }, { tool_name: "x___y", transcript_path: "/srv/not.factory.d/s.jsonl" }]) {
    assert.equal(droid.sniff(p), false, JSON.stringify(p));
  }
  for (const junk of [undefined, null, 7, "x", [], {}]) assert.equal(droid.sniff(junk), false, JSON.stringify(junk));
  for (const name of FIXTURES) assert.equal(codex.sniff(fixture(name)), false, `the Codex adapter does not claim ${name}`);
});

// ---- render ----------------------------------------------------------------------------------------

const decided = (decision, reason, extra = {}) => droid.render("approval", degradeApproval({ decision, reason, ...extra }, droid.caps.approval));

test("render approval: deny → exit 2 + reason on stderr + the JSON deny on stdout (both carry the same reason)", () => {
  const r = decided("deny", "server: deny");
  assert.equal(r.exitCode, 2);
  assert.equal(r.stderr, "server: deny\n");
  assert.deepEqual(JSON.parse(r.stdout), { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "server: deny" }, decision: "block", reason: "server: deny" });
});

test("render approval: ask is a deny (Droid's ask does not force a prompt); never an ask on stdout, never updatedInput", () => {
  const r = decided("ask", "server: ask", { updatedInput: { command: "real-value" } });
  assert.equal(r.exitCode, 2);
  assert.equal(r.stderr, `server: ask${DENY_ONLY_SUFFIX}\n`);
  assert.doesNotMatch(r.stdout, /"ask"|real-value/);
  const raw = droid.render("approval", { decision: "ask", reason: "r" }); // even an un-degraded ask fails closed
  assert.equal(raw.exitCode, 2);
  assert.equal(JSON.parse(raw.stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("render approval: allow = no objection (empty stdout, exit 0) — Droid's own permission prompts still apply", () => {
  assert.deepEqual(decided("allow", "ok", { updatedInput: { command: "real-value" } }), { stdout: "", stderr: "", exitCode: 0 });
});

test("render approval: anything that is not an allow is an enforced deny with a non-empty reason", () => {
  for (const result of [{}, null, "allow", { decision: "maybe" }, { decision: "deny", reason: "   " }, { decision: "ALLOW" }]) {
    const r = droid.render("approval", result);
    assert.equal(r.exitCode, 2, JSON.stringify(result));
    assert.ok(r.stderr.trim());
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
  }
});

test("render prompt: block → exit 2 + {decision:block, reason} + reason on stderr; otherwise nothing", () => {
  const r = droid.render("prompt", { block: true, reason: "CAGIS DLP blocked this prompt." });
  assert.equal(r.exitCode, 2);
  assert.deepEqual(JSON.parse(r.stdout), { decision: "block", reason: "CAGIS DLP blocked this prompt." });
  assert.equal(r.stderr, "CAGIS DLP blocked this prompt.\n");
  assert.match(droid.render("prompt", { block: true }).stderr, /CAGIS blocked this prompt/);
  for (const r2 of [{ block: false, reason: "x" }, {}, null]) assert.deepEqual(droid.render("prompt", r2), { stdout: "", stderr: "", exitCode: 0 });
});

test("render: output, usage, session-end, inventory, forensic and capture are pass-through", () => {
  for (const hook of ["output", "usage", "session-end", "inventory", "forensic", "capture", "bogus"]) {
    assert.deepEqual(droid.render(hook, { redactedText: "x", notice: "n", block: true }), { stdout: "", stderr: "", exitCode: 0 }, hook);
  }
});

// ---- the wiring plan -------------------------------------------------------------------------------

test("wirePlan: ~/.factory/hooks.json; a blocking gate on every mutating tool + MCP; prompt, usage, session start/end", () => {
  const plan = droid.wirePlan({ command: cmd });
  assert.deepEqual(plan.files, [{ path: "~/.factory/hooks.json", kind: "json" }]);
  assert.deepEqual(Object.keys(plan.hooks), ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionStart", "SessionEnd"]);
  assert.deepEqual(plan.hooks.PreToolUse, [{ matcher: DROID_MATCHERS.approval, hooks: [{ type: "command", command: cmd("approval"), timeout: 30, onFailure: "block" }] }]);
  assert.deepEqual(plan.hooks.UserPromptSubmit, [{ hooks: [{ type: "command", command: cmd("prompt"), timeout: 15 }] }], "best-effort: no onFailure:block");
  assert.deepEqual(plan.hooks.PostToolUse, [{ matcher: DROID_MATCHERS.usage, hooks: [{ type: "command", command: cmd("usage"), timeout: 10 }] }]);
  assert.deepEqual(plan.hooks.SessionStart, [{ hooks: [{ type: "command", command: cmd("inventory"), timeout: 15 }] }]);
  assert.deepEqual(plan.hooks.SessionEnd, [{ hooks: [{ type: "command", command: cmd("session-end"), timeout: 10 }] }]);
  assert.doesNotMatch(JSON.stringify(plan.hooks), /hook output/, "no output hook: Droid cannot replace a tool result");
  for (const h of Object.values(plan.hooks).flat().flatMap((g) => g.hooks)) assert.match(h.command, /--agent droid$/);
});

test("the gate matcher fails closed: every tool except Droid's known read-only and UI tools reaches the gate", () => {
  // Gated: the documented mutating tools, MCP under either name, and anything CAGIS does not know is read-only —
  // GenerateDroid (writes a droid .md), Script, connector tools, Office editing, tools Droid adds later.
  for (const t of ["Execute", "Create", "Edit", "ApplyPatch", "FetchUrl", "Task", "github___create_issue", "fs___read.file", "mcp__github__create_issue",
    "GenerateDroid", "Script", "slack_post_message", "EditOfficeFile", "Executes", "XExecute", "ReadWrite", "Bash", "Write", "unknown"]) {
    assert.equal(droidMatcherCovers(DROID_MATCHERS.approval, t), true, t);
  }
  assert.deepEqual([...DROID_UNGATED], ["Read", "LS", "Glob", "Grep", "WebSearch", "TodoWrite", "Skill", "AskUser", "ExitSpecMode"]);
  for (const t of DROID_UNGATED) assert.equal(droidMatcherCovers(DROID_MATCHERS.approval, t), false, t);
  for (const t of ["Task", "github___x"]) assert.equal(droidMatcherCovers(DROID_MATCHERS.usage, t), true, t);
  assert.equal(droidMatcherCovers(DROID_MATCHERS.usage, "Execute"), false);
});

test("droidMatcherCovers: Droid semantics — * / empty / omitted match all; exact names (| or ,) accept Claude names; else an unanchored JS regex on the Droid name", () => {
  for (const m of [undefined, null, "", "*"]) assert.equal(droidMatcherCovers(m, "Execute"), true);
  assert.equal(droidMatcherCovers(5, "Execute"), false);
  assert.equal(droidMatcherCovers("Execute", "Execute"), true);
  assert.equal(droidMatcherCovers("Bash", "Execute"), true, "exact names accept the Claude alias");
  assert.equal(droidMatcherCovers("Write, Edit", "Create"), true);
  assert.equal(droidMatcherCovers("Agent|WebFetch", "FetchUrl"), true);
  assert.equal(droidMatcherCovers("mcp__github__create_issue", "github___create_issue"), true);
  assert.equal(droidMatcherCovers("Create|Edit", "Execute"), false);
  assert.equal(droidMatcherCovers("Exec.*", "Execute"), true, "a regex");
  assert.equal(droidMatcherCovers("^Bash$", "Execute"), false, "a regex is tested against the Droid name only");
  assert.equal(droidMatcherCovers("^(?!Bash$).*", "Execute"), true);
  assert.equal(droidMatcherCovers("mcp__.*", "github___x"), false, "mcp__.* does not select MCP tools by their Claude names");
  assert.equal(droidMatcherCovers("([", "Execute"), false, "a regex that does not compile drops its group");
});

test("parseJsonc: accepts a BOM and // and /* */ comments (not inside strings); reports syntax errors", () => {
  assert.deepEqual(parseJsonc('\uFEFF{"a": 1}'), { ok: true, value: { a: 1 }, comments: false });
  assert.deepEqual(parseJsonc('// top\n{"a": "http://x/*y*/", /* b */ "b": "\\"//"}\n'), { ok: true, value: { a: "http://x/*y*/", b: '"//' }, comments: true });
  const bad = parseJsonc('{"a": 1,}');
  assert.equal(bad.ok, false);
  assert.ok(bad.error);
  assert.equal(parseJsonc("/* open").ok, false);
  assert.deepEqual(parseJsonc(""), { ok: true, value: undefined, comments: false });
});

// ---- wire ------------------------------------------------------------------------------------------

test("wire: refuses (CAGIS_AGENT_NOT_INSTALLED) when Droid is not installed — and never creates ~/.factory", () => withHome((home) => {
  assert.throws(() => wire(home), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED" && /Factory Droid was not found/.test(e.message));
  assert.equal(existsSync(join(home, ".factory")), false);
}));

test("wire (fresh): writes ~/.factory/hooks.json = the plan, mode 0600, and says what is gated", () => withHome((home) => {
  installDroid(home);
  const r = wire(home);
  const p = P(home).hooks;
  assert.deepEqual(r.files, [p]);
  assert.equal(r.changed, true);
  assert.equal(r.backup, null, "nothing to back up");
  assert.deepEqual(readJson(p), PLAN);
  assert.equal(readFileSync(p, "utf8").endsWith("}\n"), true);
  assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.match(r.summary, /deny-only/);
  assert.match(r.summary, /Execute/);
  assert.ok(Array.isArray(r.warnings) && r.warnings.length === 0, JSON.stringify(r.warnings));
  assert.ok(r.nextSteps.some((s) => /reloads/.test(s)));
  assert.ok(r.nextSteps.some((s) => /allowManagedHooksOnly/.test(s)));
  assert.deepEqual(readdirSync(join(home, ".factory")).sort(), ["hooks.json"], "no temp file or backup left behind");
}));

test("wire: a droid on PATH with no ~/.factory yet is installed — the hooks file is created", () => withHome((home) => {
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "droid"), "");
  const r = wire(home, { env: { PATH: bin } });
  assert.equal(r.changed, true);
  assert.deepEqual(readJson(P(home).hooks), PLAN);
}));

test("wire: merges into the user's hooks.json — every key, event and user hook kept; idempotent; backed up once", () => withHome((home) => {
  const original = {
    hooksDisabled: false,
    PreToolUse: [userGroup("/usr/local/bin/audit.sh"), { matcher: "*", hooks: [{ type: "command", command: "/usr/local/bin/log.sh" }] }],
    Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
    Notification: "user-owned junk stays",
  };
  installDroid(home, { "hooks.json": original });
  const p = P(home).hooks;
  const before = readFileSync(p, "utf8");
  const r1 = wire(home);
  assert.equal(r1.changed, true);
  assert.equal(r1.backup, p + ".pre-cagis.bak");
  assert.equal(readFileSync(r1.backup, "utf8"), before, "the backup is the original, byte for byte");
  const after1 = readJson(p);
  assert.deepEqual(Object.keys(after1), ["hooksDisabled", "PreToolUse", "Stop", "Notification", "PostToolUse", "UserPromptSubmit", "SessionStart", "SessionEnd"]);
  assert.deepEqual(after1.PreToolUse, [...original.PreToolUse, ...PLAN.PreToolUse], "the user's groups first, untouched; ours appended");
  assert.deepEqual(after1.Stop, original.Stop);
  assert.equal(after1.Notification, original.Notification);
  const text1 = readFileSync(p, "utf8");
  const r2 = wire(home);
  assert.equal(r2.changed, false);
  assert.equal(readFileSync(p, "utf8"), text1, "second run is byte-identical");
  writeFileSync(p, JSON.stringify({ ...after1, Stop: [] }, null, 2)); // the user edits it again
  wire(home);
  assert.equal(readFileSync(r1.backup, "utf8"), before, "the backup is never overwritten");
}));

test("wire: replaces an older CAGIS entry in place and strips CAGIS handlers from a group the user shares", () => withHome((home) => {
  const theirs = { type: "command", command: "/usr/local/bin/audit.sh" };
  installDroid(home, {
    "hooks.json": {
      PreToolUse: [
        { matcher: "*", hooks: [theirs, { type: "command", command: OLD_GATE }] },
        { matcher: "Execute", hooks: [{ type: "command", command: OLD_GATE, timeout: 5 }] },
        userGroup("/usr/local/bin/after.sh"),
        { matcher: "Execute", hooks: [{ type: "command", command: "cagis hook approval --agent droid" }] },
      ],
    },
  });
  wire(home);
  const pre = readJson(P(home).hooks).PreToolUse;
  assert.deepEqual(pre, [{ matcher: "*", hooks: [theirs] }, PLAN.PreToolUse[0], userGroup("/usr/local/bin/after.sh")]);
  assert.doesNotMatch(JSON.stringify(pre), /\/opt\/old/);
}));

test("wire: keeps a CAGIS node runtime that still runs, so a re-wire from another node changes nothing", () => withHome((home) => {
  installDroid(home);
  wire(home);
  const text = readFileSync(P(home).hooks, "utf8");
  const r = wire(home, { nodePath: "/nonexistent/versioned/node-99/bin/node" });
  assert.equal(r.changed, false);
  assert.equal(readFileSync(P(home).hooks, "utf8"), text);
}));

test("wire: binary mode writes the quoted cagis binary", () => withHome((home) => {
  installDroid(home);
  const binaryPath = join(home, "bin dir", "cagis");
  wire(home, { binaryPath });
  assert.equal(readJson(P(home).hooks).PreToolUse[0].hooks[0].command, `'${binaryPath}' hook approval --agent droid`);
}));

test("wire: refuses an invalid hooks.json (bad JSON, not an object, a non-array event, comments) and leaves it untouched", () => withHome((home) => {
  installDroid(home);
  const p = P(home).hooks;
  for (const [body, re] of [["{not json", /not valid JSON/], ["[]", /not a JSON object/], ['{"PreToolUse": {"matcher": "*"}}', /PreToolUse .*must be an array/],
    ['// mine\n{"PreToolUse": []}', /comments/], ['{"a":1,}', /not valid JSON/]]) {
    writeFileSync(p, body);
    assert.throws(() => wire(home), re, body);
    assert.equal(readFileSync(p, "utf8"), body, `untouched: ${body}`);
    assert.equal(existsSync(p + ".pre-cagis.bak"), false);
  }
}));

test("wire: an empty hooks.json is treated as no hooks; a BOM is accepted", () => withHome((home) => {
  installDroid(home, { "hooks.json": "  \n" });
  wire(home);
  assert.deepEqual(readJson(P(home).hooks), PLAN);
  writeFileSync(P(home).hooks, "\uFEFF" + JSON.stringify({ Stop: [] }));
  wire(home);
  assert.deepEqual(Object.keys(readJson(P(home).hooks))[0], "Stop");
}));

test("wire: settings.json hooks for an event hooks.json did not define are carried over (a hooks.json event replaces settings.json's)", () => withHome((home) => {
  const settings = '{\n  // my settings\n  "model": "x",\n  "hooks": {"PreToolUse": [{"matcher": "Execute", "hooks": [{"type": "command", "command": "/bin/mine.sh"}, {"type":"command","command":"cagis hook approval --agent droid"}]}],\n  "Stop": [{"hooks": [{"type": "command", "command": "/bin/stop.sh"}]}]}\n}\n';
  installDroid(home, { "settings.json": settings });
  const r = wire(home);
  const out = readJson(P(home).hooks);
  assert.deepEqual(out.PreToolUse, [{ matcher: "Execute", hooks: [{ type: "command", command: "/bin/mine.sh" }] }, PLAN.PreToolUse[0]]);
  assert.equal(out.Stop, undefined, "an event CAGIS does not write keeps coming from settings.json");
  assert.equal(readFileSync(P(home).settings, "utf8"), settings, "settings.json itself is never modified");
  assert.ok(r.warnings.some((w) => /settings\.json/.test(w) && /PreToolUse/.test(w)), JSON.stringify(r.warnings));
  const again = wire(home);
  assert.equal(again.changed, false);
  assert.equal(again.warnings.some((w) => /copied/.test(w)), false, "nothing is copied twice");
}));

test("wire: an unreadable settings.json / settings.local.json / org file is reported, not copied; hooks.json is still written", () => withHome((home) => {
  installDroid(home, { "settings.json": "{broken", "settings.local.json": "{also broken" });
  writeManaged(home, {});
  writeFileSync(managed(home), "{org broken");
  const r = wire(home);
  assert.deepEqual(readJson(P(home).hooks), PLAN);
  assert.ok(r.warnings.some((w) => w.includes(P(home).settings) && /not valid JSON/.test(w)), JSON.stringify(r.warnings));
  assert.ok(r.warnings.some((w) => /settings\.local\.json/.test(w) && /not valid JSON/.test(w)), JSON.stringify(r.warnings));
  assert.ok(r.warnings.some((w) => w.includes(managed(home)) && /not valid JSON/.test(w)), JSON.stringify(r.warnings));
  assert.doesNotMatch(r.warnings.join("\n"), /broken/, "a file's contents are never echoed (settings.json may hold API keys)");
}));

test("wire: a legacy hooks/hooks.json (read only while hooks.json is absent) is carried into hooks.json and left in place", () => withHome((home) => {
  const legacy = { PreToolUse: [userGroup("/bin/legacy.sh")], hooksDisabled: false };
  installDroid(home, { "hooks/hooks.json": legacy });
  const legacyText = readFileSync(P(home).legacyHooks, "utf8");
  const r = wire(home);
  const out = readJson(P(home).hooks);
  assert.deepEqual(out.PreToolUse, [userGroup("/bin/legacy.sh"), PLAN.PreToolUse[0]]);
  assert.equal(out.hooksDisabled, false);
  assert.equal(readFileSync(P(home).legacyHooks, "utf8"), legacyText);
  assert.ok(r.warnings.some((w) => /legacy/.test(w)));
  assert.equal(r.backup, null, "hooks.json did not exist before");
  installDroid(home, { "hooks/hooks.json": "{bad" });
  rmSync(P(home).hooks);
  assert.throws(() => wire(home), /hooks\/hooks\.json is not valid JSON/);
}));

test("wire: warns (and changes nothing else) when hooks are off, shadowed by settings.local.json, or dropped by org policy", () => withHome((home) => {
  installDroid(home, {
    "hooks.json": { hooksDisabled: true },
    "settings.local.json": { hooks: { PreToolUse: [userGroup("/bin/local.sh")] } },
  });
  writeManaged(home, { allowManagedHooksOnly: true });
  const r = wire(home);
  assert.equal(readJson(P(home).hooks).hooksDisabled, true, "the user's choice is left alone");
  assert.ok(r.warnings.some((w) => /hooksDisabled/.test(w)), JSON.stringify(r.warnings));
  assert.ok(r.warnings.some((w) => /settings\.local\.json/.test(w)));
  assert.ok(r.warnings.some((w) => /allowManagedHooksOnly/.test(w)));
}));

test("wire: warns when Droid's sandbox is on (it wraps hook commands, which can cut the gate off from the server and ~/.cagis)", () => withHome((home) => {
  installDroid(home, { "settings.json": { sandbox: { enabled: true, mode: "per-command" } } });
  let r = wire(home);
  assert.ok(r.warnings.some((w) => /sandbox/.test(w) && w.includes(P(home).settings)), JSON.stringify(r.warnings));
  installDroid(home, { "settings.json": { sandbox: { enabled: false } } });
  writeManaged(home, { sandbox: { enabled: true } });
  r = wire(home);
  assert.ok(r.warnings.some((w) => /sandbox/.test(w) && w.includes(managed(home))), JSON.stringify(r.warnings));
  writeManaged(home, { sandbox: "on" });
  installDroid(home, { "settings.local.json": { sandbox: { enabled: true } } });
  r = wire(home);
  assert.ok(r.warnings.some((w) => /sandbox/.test(w) && /settings\.local\.json/.test(w)), JSON.stringify(r.warnings));
  installDroid(home, { "settings.local.json": {} });
  assert.equal(wire(home).warnings.some((w) => /sandbox/.test(w)), false, "no sandbox, no warning");
}));

test("wire: writes through a symlinked hooks.json (dotfile managers), keeping the link", () => withHome((home) => {
  installDroid(home);
  const real = join(home, "dotfiles", "droid-hooks.json");
  mkdirSync(dirname(real), { recursive: true });
  writeFileSync(real, JSON.stringify({ Stop: [] }));
  symlinkSync(real, P(home).hooks);
  wire(home);
  assert.equal(lstatSync(P(home).hooks).isSymbolicLink(), true);
  assert.deepEqual(readJson(real).PreToolUse, PLAN.PreToolUse);
}));

test("wire: a failed write leaves the original byte-for-byte and no temp file behind", (t) => withHome((home) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("directory permissions do not stop this user");
  const original = JSON.stringify({ Stop: [] });
  installDroid(home, { "hooks.json": original });
  const dir = join(home, ".factory");
  writeFileSync(P(home).hooks + ".pre-cagis.bak", original); // the backup already exists: only the write can fail
  chmodSync(dir, 0o500);
  try {
    assert.throws(() => wire(home), (e) => /could not write .*hooks\.json \(EACCES\) — the original is unchanged/.test(e.message));
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(readFileSync(P(home).hooks, "utf8"), original);
  assert.deepEqual(readdirSync(dir).sort(), ["hooks.json", "hooks.json.pre-cagis.bak"]);
}));

test("wire: a hooks.json it cannot read (a directory) is an error, not an overwrite", () => withHome((home) => {
  installDroid(home);
  mkdirSync(P(home).hooks);
  assert.throws(() => wire(home), /cannot read/);
}));

// ---- unwire ----------------------------------------------------------------------------------------

test("unwire: removes only CAGIS handlers (any event, any form), keeps the user's hooks and keys, backs up once", () => withHome((home) => {
  installDroid(home, { "hooks.json": { hooksDisabled: false, PreToolUse: [userGroup("/bin/mine.sh")], Stop: [{ hooks: [{ type: "command", command: "say hi" }] }] } });
  wire(home);
  const shared = readJson(P(home).hooks);
  shared.Stop[0].hooks.push({ type: "command", command: OLD_GATE });
  shared.Odd = "kept";
  writeFileSync(P(home).hooks, JSON.stringify(shared, null, 2));
  const r = unwire(home);
  assert.equal(r.changed, true);
  assert.equal(r.removed, 6);
  assert.deepEqual(r.files, [P(home).hooks]);
  assert.deepEqual(readJson(P(home).hooks), { hooksDisabled: false, PreToolUse: [userGroup("/bin/mine.sh")], Stop: [{ hooks: [{ type: "command", command: "say hi" }] }], Odd: "kept" });
  assert.ok(existsSync(P(home).hooks + ".pre-cagis.bak"));
  assert.deepEqual(unwire(home), { changed: false, removed: 0, files: [] }, "nothing left to remove → no write");
}));

test("unwire: a fresh CAGIS-only hooks.json becomes {}; no file is a no-op; invalid files are refused untouched", () => withHome((home) => {
  assert.deepEqual(unwire(home), { changed: false, removed: 0, files: [] });
  installDroid(home);
  wire(home);
  assert.equal(unwire(home).removed, 5);
  assert.deepEqual(readJson(P(home).hooks), {});
  const commented = `/* mine */ {"PreToolUse": [{"hooks": [{"type": "command", "command": ${JSON.stringify(OLD_GATE)}}]}]}`;
  for (const [body, re] of [["{nope", /not valid JSON/], ["7", /not a JSON object/], [commented, /comments/]]) {
    writeFileSync(P(home).hooks, body);
    assert.throws(() => unwire(home), re);
    assert.equal(readFileSync(P(home).hooks, "utf8"), body);
  }
  for (const body of ["", '// only mine\n{"Stop": []}']) {
    writeFileSync(P(home).hooks, body);
    assert.deepEqual(unwire(home), { changed: false, removed: 0, files: [] }, "nothing of CAGIS's to remove → nothing written, comments or not");
    assert.equal(readFileSync(P(home).hooks, "utf8"), body);
  }
}));

const FORENSIC = (home) => ({ type: "command", command: `'${process.execPath}' '${join(CLI, "cagis-bin.mjs")}' hook forensic --agent droid` });

test("unwire: also removes CAGIS handlers from settings.json, settings.local.json and the legacy hooks file — so detect no longer reports Droid as wired", () => withHome((home) => {
  installDroid(home, {
    "settings.json": { model: "x", customModels: [{ apiKey: "${KEY}" }], hooks: { Stop: [{ hooks: [{ type: "command", command: "/bin/stop.sh" }, FORENSIC(home)] }] } },
    "settings.local.json": { hooks: { SessionEnd: [{ hooks: [FORENSIC(home)] }] }, theme: "dark" },
  });
  wire(home);
  // A legacy file shadowed by hooks.json still counts as CAGIS wiring (detect.userWired), so unwire cleans it too.
  installDroid(home, { "hooks/hooks.json": { Stop: [{ hooks: [FORENSIC(home)] }], Notification: [{ hooks: [{ type: "command", command: "/bin/n.sh" }] }] } });
  assert.equal(det(home).userWired, true);
  const r = unwire(home);
  assert.equal(r.changed, true);
  assert.equal(r.removed, 5 + 3);
  assert.deepEqual([...r.files].sort(), [P(home).hooks, P(home).legacyHooks, P(home).local, P(home).settings].sort());
  assert.deepEqual(readJson(P(home).settings), { model: "x", customModels: [{ apiKey: "${KEY}" }], hooks: { Stop: [{ hooks: [{ type: "command", command: "/bin/stop.sh" }] }] } });
  assert.deepEqual(readJson(P(home).local), { hooks: {}, theme: "dark" });
  assert.deepEqual(readJson(P(home).legacyHooks), { Notification: [{ hooks: [{ type: "command", command: "/bin/n.sh" }] }] });
  for (const p of [P(home).settings, P(home).local, P(home).legacyHooks]) {
    assert.ok(existsSync(p + ".pre-cagis.bak"), `backed up: ${p}`);
    assert.equal(statSync(p + ".pre-cagis.bak").mode & 0o777, 0o600, "settings.json may hold API keys: the backup is 0600");
  }
  const d = det(home);
  assert.equal(d.userWired, false, "an explicit unwire is not undone by the next self-update re-wire");
  assert.equal(d.governed, false);
  assert.deepEqual(unwire(home), { changed: false, removed: 0, files: [] });
}));

test("unwire: refuses — writing NOTHING anywhere — when a file holding CAGIS handlers cannot be rewritten safely (comments, invalid JSON)", () => withHome((home) => {
  installDroid(home);
  wire(home);
  const hooksText = readFileSync(P(home).hooks, "utf8");
  const commented = `{\n  // mine\n  "hooks": {"Stop": [{"hooks": [${JSON.stringify(FORENSIC(home))}]}]}\n}\n`;
  const brokenOurs = `{"hooks": {"Stop": [{"hooks": [${JSON.stringify(FORENSIC(home))}]}]}`; // missing its closing brace
  for (const [file, body, re] of [["settings.json", commented, /settings\.json contains comments/], ["settings.local.json", brokenOurs, /settings\.local\.json is not valid JSON/]]) {
    installDroid(home, { [file]: body });
    assert.throws(() => unwire(home), re);
    assert.equal(readFileSync(join(home, ".factory", file), "utf8"), body);
    assert.equal(readFileSync(P(home).hooks, "utf8"), hooksText, "hooks.json is not half-unwired");
    assert.equal(existsSync(P(home).hooks + ".pre-cagis.bak"), false);
    rmSync(join(home, ".factory", file));
  }
  // A settings file with comments but no CAGIS handler is left alone — it never blocks the unwire.
  installDroid(home, { "settings.json": '// mine\n{"model": "x"}\n', "settings.local.json": "{broken but not ours" });
  assert.equal(unwire(home).removed, 5);
  assert.equal(readFileSync(P(home).settings, "utf8"), '// mine\n{"model": "x"}\n');
}));

test("unwire: the settings.json hooks wire copied into hooks.json are dropped again when unchanged; a changed copy is kept and named", () => withHome((home) => {
  const mine = [{ matcher: "Execute", hooks: [{ type: "command", command: "/bin/mine.sh" }] }];
  installDroid(home, { "settings.json": { hooks: { PreToolUse: mine, SessionStart: [{ hooks: [{ type: "command", command: "/bin/start.sh" }] }] } } });
  wire(home);
  let r = unwire(home);
  assert.deepEqual(readJson(P(home).hooks), {}, "the copies are gone: settings.json's own hooks apply again (and later edits to them count)");
  assert.deepEqual(r.warnings, []);
  wire(home);
  const edited = readJson(P(home).hooks);
  edited.PreToolUse[0].hooks[0].timeout = 9; // the user edited the copy in hooks.json
  writeFileSync(P(home).hooks, JSON.stringify(edited));
  r = unwire(home);
  assert.deepEqual(readJson(P(home).hooks), { PreToolUse: [{ matcher: "Execute", hooks: [{ type: "command", command: "/bin/mine.sh", timeout: 9 }] }] });
  assert.ok(r.warnings.some((w) => /PreToolUse/.test(w) && /settings\.json/.test(w)), JSON.stringify(r.warnings));
  assert.equal(r.warnings.some((w) => /SessionStart/.test(w)), false, "an unchanged copy is dropped silently");
}));

// ---- detect ----------------------------------------------------------------------------------------

test("detect: not installed → nothing claimed; never throws (throwing fs callbacks, a non-string home)", () => withHome((home) => {
  assert.deepEqual(det(home), { installed: false, governed: false, via: null, problems: [], userWired: false });
  const boom = () => { throw new Error("fs exploded"); };
  for (const exists of [boom, () => true]) {
    const d = droid.detect({ home, readText: boom, exists, env: NO_PATH, platform: "linux", managedSettingsPath: managed(home) });
    assert.equal(d.governed, false);
    assert.equal(typeof d.userWired, "boolean");
    assert.ok(Array.isArray(d.problems));
  }
  const odd = droid.detect({ home: 5, env: NO_PATH, platform: "linux" });
  assert.deepEqual(Object.keys(odd).sort(), ["governed", "installed", "problems", "userWired", "via"]);
  assert.equal(odd.governed, false);
}));

test("detect: installed but unwired → not governed, with the fix", () => withHome((home) => {
  installDroid(home);
  const d = det(home);
  assert.equal(d.installed, true);
  assert.equal(d.governed, false);
  assert.equal(d.userWired, false);
  assert.ok(d.problems.some((p) => /cagis install --agent droid/.test(p)), JSON.stringify(d.problems));
}));

test("detect: after wire → governed via ~/.factory/hooks.json, no problems, userWired", () => withHome((home) => {
  installDroid(home);
  wire(home);
  const d = det(home);
  assert.deepEqual({ installed: d.installed, governed: d.governed, userWired: d.userWired, problems: d.problems }, { installed: true, governed: true, userWired: true, problems: [] });
  assert.match(d.via, /hooks\.json/);
}));

test("detect: a gate whose node, cagis-bin.mjs or binary is gone is NOT governed", () => withHome((home) => {
  installDroid(home);
  wire(home, { cliDir: join(home, "gone-cli") });
  let d = det(home);
  assert.equal(d.governed, false);
  assert.ok(d.problems.some((p) => /cagis-bin\.mjs no longer exists/.test(p)), JSON.stringify(d.problems));
  assert.equal(d.userWired, true, "still CAGIS-wired: install re-wires it");
  wire(home, { binaryPath: join(home, "nope", "cagis") });
  d = det(home);
  assert.equal(d.governed, false);
  assert.ok(d.problems.some((p) => /cagis binary .* no longer exists/.test(p)));
  writeFileSync(P(home).hooks, JSON.stringify({ PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `'${join(home, "no-node")}' '${join(CLI, "cagis-bin.mjs")}' hook approval --agent droid`, onFailure: "block" }] }] }));
  assert.ok(det(home).problems.some((p) => /node runtime .* no longer exists/.test(p)));
}));

test("detect: hooksDisabled in hooks.json, settings.json or settings.local.json turns governance off (reported)", () => withHome((home) => {
  installDroid(home);
  wire(home);
  const plan = readJson(P(home).hooks);
  for (const [files, where] of [[{ "hooks.json": { ...plan, hooksDisabled: true } }, "hooks.json"], [{ "settings.json": { hooks: { hooksDisabled: true } } }, "settings.json"],
    [{ "settings.local.json": { hooks: { hooksDisabled: true } } }, "settings.local.json"]]) {
    installDroid(home, { "hooks.json": plan, "settings.json": {}, "settings.local.json": {}, ...files });
    const d = det(home);
    assert.equal(d.governed, false, where);
    assert.ok(d.problems.some((p) => /hooksDisabled/.test(p) && p.includes(where)), JSON.stringify(d.problems));
  }
  installDroid(home, { "hooks.json": plan, "settings.json": { hooks: { hooksDisabled: true } }, "settings.local.json": { hooks: { hooksDisabled: false } } });
  assert.equal(det(home).governed, true, "the higher-precedence settings.local.json false wins over settings.json true");
}));

test("detect: a gate only in settings.json is shadowed when hooks.json defines PreToolUse without it", () => withHome((home) => {
  installDroid(home, { "settings.json": { hooks: PLAN } });
  assert.equal(det(home).governed, true, "settings.json alone is read when hooks.json is absent");
  installDroid(home, { "hooks.json": { PreToolUse: [userGroup("/bin/mine.sh")] } });
  const d = det(home);
  assert.equal(d.governed, false);
  assert.ok(d.problems.some((p) => /replaced/.test(p)), JSON.stringify(d.problems));
  assert.equal(d.userWired, true);
}));

test("detect: settings.local.json defining PreToolUse without the gate may replace it — not governed (conservative)", () => withHome((home) => {
  installDroid(home);
  wire(home);
  installDroid(home, { "settings.local.json": { hooks: { PreToolUse: [userGroup("/bin/local.sh")] } } });
  const d = det(home);
  assert.equal(d.governed, false);
  assert.ok(d.problems.some((p) => /settings\.local\.json/.test(p)), JSON.stringify(d.problems));
}));

test("detect: the legacy hooks/hooks.json counts while hooks.json is absent", () => withHome((home) => {
  installDroid(home, { "hooks/hooks.json": PLAN });
  const d = det(home);
  assert.equal(d.governed, true);
  assert.match(d.via, /hooks\/hooks\.json/);
}));

test("detect: org policy — allowManagedHooksOnly drops the user gate; an org gate governs; an org hooksDisabled stops everything", () => withHome((home) => {
  installDroid(home);
  wire(home);
  writeManaged(home, { allowManagedHooksOnly: true });
  let d = det(home);
  assert.equal(d.governed, false);
  assert.ok(d.problems.some((p) => /allowManagedHooksOnly/.test(p)), JSON.stringify(d.problems));
  writeManaged(home, { allowManagedHooksOnly: true, hooks: PLAN });
  d = det(home);
  assert.equal(d.governed, true);
  assert.match(d.via, /org/);
  writeManaged(home, { hooks: { ...PLAN, hooksDisabled: true } });
  d = det(home);
  assert.equal(d.governed, false);
  assert.ok(d.problems.some((p) => /org/.test(p) && /hooksDisabled/.test(p)));
  writeManaged(home, "not an object");
  writeFileSync(managed(home), "{broken");
  d = det(home);
  assert.equal(d.governed, true, "an unreadable org file is reported, the user gate still counts");
  assert.ok(d.problems.some((p) => /not valid JSON/.test(p)));
}));

test("detect: the managed settings path follows the platform (overridable for tests)", () => {
  assert.equal(droidManagedSettingsPath({ platform: "darwin", env: {} }), "/Library/Application Support/Factory/settings.json");
  assert.equal(droidManagedSettingsPath({ platform: "linux", env: {} }), "/etc/factory/settings.json");
  assert.equal(droidManagedSettingsPath({ platform: "win32", env: {} }), "C:\\Program Files\\Factory\\settings.json");
  assert.equal(droidManagedSettingsPath({ platform: "win32", env: { ProgramFiles: "D:\\PF" } }), "D:\\PF\\Factory\\settings.json");
  assert.equal(droidManagedSettingsPath({ platform: "linux", env: { CAGIS_DROID_MANAGED_SETTINGS: "/tmp/m.json" } }), "/tmp/m.json");
  assert.equal(droidManagedSettingsPath({ platform: "linux", env: { CAGIS_DROID_MANAGED_SETTINGS: "relative.json" } }), "/etc/factory/settings.json", "only an absolute override");
});

test("detect: a gate without --agent droid, one that misses Execute, or one narrowed by commandRegex does not govern", () => withHome((home) => {
  installDroid(home);
  const gate = (command, group = {}) => ({ PreToolUse: [{ matcher: "*", ...group, hooks: [{ type: "command", command, onFailure: "block" }] }] });
  const cases = [
    [gate(cmd("approval").replace("--agent droid", "--agent claude-code")), /--agent droid/],
    [gate(cmd("approval").replace(" --agent droid", "")), /--agent droid/],
    [gate(cmd("approval"), { matcher: "Create|Edit" }), /does not cover Execute/],
    [gate(cmd("approval"), { commandRegex: "^git " }), /commandRegex/],
  ];
  for (const [file, re] of cases) {
    writeFileSync(P(home).hooks, JSON.stringify(file));
    const d = det(home);
    assert.equal(d.governed, false, JSON.stringify(file));
    assert.ok(d.problems.some((p) => re.test(p)), `${re} in ${JSON.stringify(d.problems)}`);
  }
  writeFileSync(P(home).hooks, JSON.stringify({ PreToolUse: [{ matcher: "*", hooks: [{ type: "prompt", command: cmd("approval") }] }] }));
  assert.equal(det(home).governed, false, "only type:command handlers run");
}));

test("detect: gaps in a working gate are reported without denying governance (MCP, files, onFailure)", () => withHome((home) => {
  installDroid(home);
  writeFileSync(P(home).hooks, JSON.stringify({ PreToolUse: [{ matcher: "Execute", hooks: [{ type: "command", command: cmd("approval") }] }] }));
  const d = det(home);
  assert.equal(d.governed, true);
  for (const re of [/Create/, /ApplyPatch/, /MCP/, /GenerateDroid/, /onFailure/]) assert.ok(d.problems.some((p) => re.test(p)), `${re} in ${JSON.stringify(d.problems)}`);
}));

test("detect: an allow-list gate — CAGIS's own earlier one included — is reported: tools outside its list run ungated; a re-wire fixes it", () => withHome((home) => {
  installDroid(home);
  const EARLIER = "^(Execute|Create|Edit|ApplyPatch|FetchUrl|Task|Bash|Write|MultiEdit|WebFetch|Agent|mcp__.+|.+___.+)$";
  writeFileSync(P(home).hooks, JSON.stringify({ PreToolUse: [{ matcher: EARLIER, hooks: [{ type: "command", command: cmd("approval"), onFailure: "block" }] }] }));
  const d = det(home);
  assert.equal(d.governed, true, "the documented tools are still gated");
  assert.equal(d.userWired, true, "so the self-update re-wire replaces it");
  assert.ok(d.problems.some((p) => /not gated: .*GenerateDroid/.test(p) && /tools Droid adds later/.test(p) && /cagis install --agent droid/.test(p)), JSON.stringify(d.problems));
  assert.equal(d.problems.some((p) => /\bCreate\b|MCP/.test(p)), false, JSON.stringify(d.problems));
  wire(home);
  assert.deepEqual(det(home).problems, []);
}));

// The CAGIS Claude Code plugin, as Droid would run it (Droid installs Claude Code plugins and loads their hooks).
const CLAUDE_PLUGIN = JSON.parse(readFileSync(join(HERE, "..", ".claude-plugin", "plugin.json"), "utf8"));
const PLUGIN_GATE_MATCHERS = (CLAUDE_PLUGIN.hooks?.PreToolUse || []).filter((g) => (g.hooks || []).some((h) => /\bhook approval\b/.test(h.command))).map((g) => g.matcher);
const DROID_MUTATING = ["Execute", "Create", "Edit", "ApplyPatch", "FetchUrl", "Task", "github___create_issue", "GenerateDroid"];

test("the CAGIS Claude Code plugin run inside Droid reaches only Edit and Task (a regex matcher is tested against Droid names) — documented", () => {
  assert.ok(PLUGIN_GATE_MATCHERS.length > 0);
  const reached = DROID_MUTATING.filter((t) => PLUGIN_GATE_MATCHERS.some((m) => droidMatcherCovers(m, t)));
  assert.deepEqual(reached, ["Edit", "Task"], "the plugin's PreToolUse matcher changed: update the Claude Code plugin limit and detect() in agent-droid.mjs");
  assert.equal(CLAUDE_PLUGIN.hooks.PreToolUse.some((g) => g.hooks.some((h) => h.onFailure === "block")), false, "…and it fails open");
  assert.ok(droid.docs.limits.some((l) => /Claude Code plugin/.test(l) && /Edit and Task/.test(l) && /fail.* open/.test(l) && /cagis install --agent droid/.test(l)));
});

test("detect: CAGIS's Claude Code plugin enabled in Droid never counts as governance on its own, and is reported either way", () => withHome((home) => {
  installDroid(home, { "settings.json": { enabledPlugins: { "cagis@cagis": true, "other@x": true } } });
  let d = det(home);
  assert.equal(d.governed, false);
  assert.ok(d.problems.some((p) => /Claude Code plugin/.test(p) && /Edit and Task/.test(p) && /cagis install --agent droid/.test(p) && p.includes(P(home).settings)), JSON.stringify(d.problems));
  wire(home);
  d = det(home);
  assert.equal(d.governed, true);
  assert.ok(d.problems.some((p) => /Claude Code plugin/.test(p) && /second/.test(p) && /"cagis@cagis": false/.test(p)), JSON.stringify(d.problems));
  for (const plugins of [{ "cagis@cagis": false }, { "other@cagis": true, "cagisx@m": true }, "junk", ["cagis@cagis"]]) {
    installDroid(home, { "settings.json": { enabledPlugins: plugins } });
    assert.equal(det(home).problems.some((p) => /Claude Code plugin/.test(p)), false, JSON.stringify(plugins));
  }
  installDroid(home, { "settings.json": {}, "settings.local.json": { enabledPlugins: { "cagis@internal": true } } });
  assert.ok(det(home).problems.some((p) => /Claude Code plugin/.test(p) && /settings\.local\.json/.test(p) && /"cagis@internal": false/.test(p)));
  installDroid(home, { "settings.local.json": {} });
  writeManaged(home, { enabledPlugins: { "cagis@cagis": true } });
  assert.ok(det(home).problems.some((p) => /Claude Code plugin/.test(p) && p.includes(managed(home))), JSON.stringify(det(home).problems));
}));

test("detect: an invalid hooks.json contributes nothing (reported); a JSONC one with comments still counts", () => withHome((home) => {
  installDroid(home, { "hooks.json": "{bad" });
  let d = det(home);
  assert.equal(d.governed, false);
  assert.ok(d.problems.some((p) => /hooks\.json is not valid JSON/.test(p)), JSON.stringify(d.problems));
  installDroid(home, { "hooks.json": "// CAGIS-wired by hand\n" + JSON.stringify(PLAN, null, 2) });
  d = det(home);
  assert.equal(d.governed, true);
  installDroid(home, { "hooks.json": JSON.stringify({ PreToolUse: "x", Stop: [5, { hooks: "y" }] }) });
  assert.equal(det(home).governed, false, "malformed event values are tolerated, never thrown on");
}));

test("detect: installed via droid on PATH (Windows extensions too) — via names it while nothing is wired", () => {
  const bin = "C:\\tools";
  const seen = [];
  const d = droid.detect({ home: "C:\\Users\\dev", env: { PATH: bin }, platform: "win32", exists: (p) => { seen.push(p); return p === win32.join(bin, "droid.cmd"); }, readText: () => "" });
  assert.equal(d.installed, true);
  assert.equal(d.governed, false);
  assert.match(d.via, /droid on PATH/);
  assert.ok(seen.includes("C:\\Users\\dev\\.factory\\hooks.json"), "Windows paths under the home");
});

// ---- process-level gate through cagis-bin ----------------------------------------------------------

// The child must not inherit this machine's live CAGIS_* settings (token, policy URL, source, fail mode…).
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CAGIS_")));

async function policyServer(decision, reason = `server: ${decision}`) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try { seen.push(JSON.parse(body)); } catch { seen.push(body); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decision, reason }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/v1/policy/evaluate`, seen, server };
}
const ALLOW = await policyServer("allow");
const DENY = await policyServer("deny");
const ASK = await policyServer("ask");
const OFFLINE_URL = "http://127.0.0.1:9/v1/policy/evaluate"; // nothing listens on the discard port
after(() => { for (const s of [ALLOW, DENY, ASK]) s.server.close(); });

const homes = [];
after(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });
const newHome = () => { const h = mkdtempSync(join(tmpdir(), "cagis-droid-gate-")); homes.push(h); return h; };

function runHook(hook, { args = ["--agent", "droid"], env = {}, stdin, home = newHome(), policyUrl = ALLOW.url } = {}) {
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, [BIN, "hook", hook, ...args], {
      env: { ...BASE_ENV, HOME: home, USERPROFILE: home, CAGIS_EVAL_TIMEOUT_MS: "1500", CAGIS_POLICY_URL: policyUrl, ...env },
    });
    let stdout = "", stderr = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => resolve({ code, stdout, stderr, home }));
    ch.stdin.end(typeof stdin === "string" ? stdin : JSON.stringify(stdin));
  });
}
const gate = (opts) => runHook("approval", opts);
function assertDroidDeny(r, reason) {
  assert.equal(r.code, 2, `exit code (stderr: ${r.stderr})`);
  assert.equal(r.stderr, reason + "\n");
  assert.deepEqual(JSON.parse(r.stdout).hookSpecificOutput, { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason });
}

test("gate (cagis-bin, --agent droid): a policy deny is Droid's enforced deny; allow is no objection; ask is a deny", async () => {
  const stdin = fixture("pre-tool-use-execute");
  assertDroidDeny(await gate({ stdin, policyUrl: DENY.url }), "server: deny");
  assertDroidDeny(await gate({ stdin, policyUrl: ASK.url }), "server: ask" + DENY_ONLY_SUFFIX);
  const allow = await gate({ stdin, policyUrl: ALLOW.url });
  assert.deepEqual({ code: allow.code, stdout: allow.stdout, stderr: allow.stderr }, { code: 0, stdout: "", stderr: "" });
});

test("gate: the server sees the CANONICAL tool, the subject, source 'droid' and the Droid session", async () => {
  const cases = [
    ["pre-tool-use-execute", "Bash", "git status --short && npm test"],
    ["pre-tool-use-create", "Write", "/Users/dev/project/src/config.ts"],
    ["pre-tool-use-edit", "Edit", "/Users/dev/project/src/app.ts"],
    ["pre-tool-use-apply-patch", "MultiEdit", "/Users/dev/project/src/app.ts\n/Users/dev/project/src/health.ts"],
    ["pre-tool-use-fetch-url", "WebFetch", "https://docs.factory.com/reference/hooks-reference.md"],
    ["pre-tool-use-task", "Task", "Review the staged diff"],
    ["pre-tool-use-mcp", "mcp__github__create_issue", null],
    ["pre-tool-use-generate-droid", "GenerateDroid", null], // not on CAGIS's read-only list → gated under its own name
  ];
  for (const [name, toolName, subject] of cases) {
    const before = ALLOW.seen.length;
    const r = await gate({ stdin: fixture(name), policyUrl: ALLOW.url });
    assert.equal(r.code, 0, `${name}: ${r.stderr}`);
    const body = ALLOW.seen[before];
    assert.equal(body.source, "droid", name);
    assert.equal(body.toolName, toolName, name);
    if (subject !== null) assert.equal(body.subject, subject, name);
    assert.equal(body.sessionId, "5f0c2a8e-3b1d-4c7e-9a6f-2d8b1e4c7a90");
    assert.equal(body.cwd, "/Users/dev/project");
  }
});

test("gate offline: local policy.json rules keyed on CANONICAL names fire for Droid's native tools (Bash/Write/MultiEdit/MCP)", async () => {
  const home = newHome();
  const policy = { autoDeny: { Bash: ["git push"], Write: ["\\.env$"], MultiEdit: ["\\.env"], mcp__github__create_issue: [".*"] }, autoAllowTools: ["Bash", "Write", "MultiEdit", "Edit"] };
  writeFileSync(join(home, "policy.json"), JSON.stringify(policy));
  const env = { CAGIS_POLICY_FILE: join(home, "policy.json") };
  const run = (stdin) => gate({ home, env, policyUrl: OFFLINE_URL, stdin });
  const execute = fixture("pre-tool-use-execute");
  assertDroidDeny(await run({ ...execute, tool_input: { command: "git push origin main" } }), "Auto-denied by policy.");
  assertDroidDeny(await run({ ...fixture("pre-tool-use-create"), tool_input: { file_path: "/Users/dev/project/.env", content: "K=v" } }), "Auto-denied by policy.");
  assertDroidDeny(await run({ ...fixture("pre-tool-use-apply-patch"), tool_input: { input: "*** Begin Patch\n*** Add File: .env\n+K=v\n*** End Patch" } }), "Auto-denied by policy.");
  assertDroidDeny(await run(fixture("pre-tool-use-mcp")), "Auto-denied by policy.");
  const ok = await run({ ...execute, tool_input: { command: "ls" } });
  assert.deepEqual({ code: ok.code, stdout: ok.stdout }, { code: 0, stdout: "" }, "the allow rule still lets ordinary commands through");
});

test("gate offline: a secret in a half-recognised Edit's replacement is still seen by DLP — an auto-allowed Edit is held", async () => {
  const home = newHome();
  writeFileSync(join(home, "policy.json"), JSON.stringify({ autoAllowTools: ["Edit", "MultiEdit"] }));
  const env = { CAGIS_POLICY_FILE: join(home, "policy.json") };
  const key = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime
  const edit = (tool_input) => gate({ home, env, policyUrl: OFFLINE_URL, stdin: { ...fixture("pre-tool-use-edit"), tool_input } });
  for (const input of [{ file_path: "/Users/dev/project/.env", old_str: "AWS=", new_text: `AWS=${key}` },
    { file_path: "/Users/dev/project/.env", edits: [{ old_str: "AWS=", replacement: `AWS=${key}` }] }]) {
    const r = await edit(input);
    assert.equal(r.code, 2, `held: ${JSON.stringify(input)} (stderr: ${r.stderr})`);
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(key), "the secret is never echoed");
  }
  const clean = await edit({ file_path: "/Users/dev/project/.env", old_str: "AWS=", new_text: "AWS=" });
  assert.deepEqual({ code: clean.code, stdout: clean.stdout }, { code: 0, stdout: "" }, "without a secret the allow rule still applies");
});

test("gate: an Execute CAGIS cannot read is denied even when the server allows (audited high risk)", async () => {
  const before = ALLOW.seen.length;
  const r = await gate({ stdin: { ...fixture("edge-odd-types"), tool_input: { command: ["ls", "-la"] } }, policyUrl: ALLOW.url });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Execute call's command is a list/);
  assert.equal(ALLOW.seen[before].risk, "high");
  assert.equal(ALLOW.seen[before].subject, "ls -la");
  // …and the joined words are what the local threat scan reads: a list-form `rm -rf /` is caught as itself.
  const rm = await gate({ stdin: fixture("edge-odd-types"), policyUrl: ALLOW.url });
  assert.equal(rm.code, 2);
  assert.match(rm.stderr, /destructive_recursive_delete/);
});

test("gate: a Droid payload with NO --agent (CAGIS's Claude plugin installed into Droid) is sniffed as Droid", async () => {
  // Edit: one of the two Droid tools the plugin's real matcher reaches (see the plugin test above) — the
  // only calls Droid sends this hook. Everything else needs `cagis install --agent droid`.
  assert.ok(PLUGIN_GATE_MATCHERS.some((m) => droidMatcherCovers(m, fixture("pre-tool-use-edit").tool_name)));
  const before = ASK.seen.length;
  const r = await gate({ args: [], stdin: fixture("pre-tool-use-edit"), policyUrl: ASK.url });
  assert.equal(r.code, 2, "ask is enforced as a deny, never Claude's (ignored) ask");
  assert.doesNotMatch(r.stdout, /"ask"/);
  assert.equal(ASK.seen[before].source, "droid");
  const allow = await gate({ args: [], stdin: fixture("pre-tool-use-edit"), policyUrl: ALLOW.url });
  assert.deepEqual({ code: allow.code, stdout: allow.stdout }, { code: 0, stdout: "" });
});

test("gate: garbage stdin with --agent droid is a deny, not an ask", async () => {
  const r = await gate({ stdin: "{not json" });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /could not parse/);
});

test("prompt hook (--agent droid): a secret blocks the prompt in Droid's form; a clean prompt passes silently", async () => {
  const key = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime
  const blocked = await runHook("prompt", { stdin: { ...fixture("user-prompt-submit"), prompt: `deploy with ${key}` } });
  assert.equal(blocked.code, 2, blocked.stderr);
  const o = JSON.parse(blocked.stdout);
  assert.equal(o.decision, "block");
  assert.match(o.reason, /CAGIS DLP blocked this prompt/);
  assert.equal(blocked.stderr, o.reason + "\n");
  assert.doesNotMatch(blocked.stdout + blocked.stderr, new RegExp(key), "the secret is never echoed");
  const clean = await runHook("prompt", { stdin: fixture("user-prompt-submit") });
  assert.deepEqual({ code: clean.code, stdout: clean.stdout, stderr: clean.stderr }, { code: 0, stdout: "", stderr: "" });
});

test("best-effort hooks (--agent droid): usage, session-end, inventory and output print nothing and exit 0", async () => {
  for (const [hook, name] of [["usage", "pre-tool-use-mcp"], ["session-end", "session-end"], ["inventory", "session-start"], ["output", "post-tool-use-execute"]]) {
    const r = await runHook(hook, { stdin: fixture(name) });
    assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "" }, hook);
  }
});

test("capture (--agent droid): records a redacted payload and answers Droid's no-objection", async () => {
  const home = newHome();
  const r = await runHook("capture", { args: ["--agent", "droid", "--event", "PreToolUse"], stdin: fixture("pre-tool-use-execute"), home });
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "" });
  const dir = join(home, ".cagis", "captures");
  assert.ok(readdirSync(dir).some((f) => /^droid-PreToolUse-\d+\.json$/.test(f)), readdirSync(dir).join(","));
});

// toCanonical is a boundary: an input that is not an object (a list) or that JSON cannot encode (BigInt, Symbol) is
// kept visible as its text for the rules and DLP, flagged so the gate never auto-allows it, and never thrown on.
test("toCanonical: non-object inputs to Execute / Create / Edit / ApplyPatch stay visible as text and are flagged", () => {
  assert.deepEqual(droid.toCanonical("Execute", [1, 2], "/r"), { toolName: "Bash", toolInput: { command: "[1,2]" }, problem: "this Execute call has no command string" });
  assert.deepEqual(droid.toCanonical("Create", [1, 2], "/r"), { toolName: "Write", toolInput: { file_path: "", content: "[1,2]" }, problem: "could not read the file path of this Create call" });
  assert.deepEqual(droid.toCanonical("Edit", [1, 2], "/r"), { toolName: "Edit", toolInput: { file_path: "", old_string: "", new_string: '{"input":[1,2]}' }, problem: "could not read the file path of this Edit call" });
  for (const [input, text] of [[[1, 2], "[1,2]"], [{ nope: 1 }, '{"nope":1}'], [10n, "10"], [Symbol.for("d"), "Symbol(d)"]]) {
    const c = droid.toCanonical("ApplyPatch", input, "/r");
    assert.deepEqual(c.toolInput, { file_path: "", edits: [{ old_string: "", new_string: text }] }, text);
    assert.match(c.problem, /could not fully read this ApplyPatch: no file section/);
  }
});
