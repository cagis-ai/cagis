// agent-antigravity.mjs — the Google Antigravity adapter (App, `agy` CLI, `agy acp`, IDE extensions backed by agy).
// Contract (antigravity.google/docs/hooks, verified Dec 2026 — see fixtures/agents/antigravity/README.md):
//   • ~/.gemini/config/hooks.json: top-level keys are GROUP names; PreToolUse/PostToolUse hold {matcher, hooks[]}
//     wrappers, SessionStart/PreInvocation/PostInvocation/Stop a flat handler list. CAGIS owns one group.
//   • camelCase payloads: toolCall {id, name, args}, conversationId, rootConversationId, workspacePaths, cwd …
//   • a decision needs exit 0 + ONE JSON object on stdout. A non-zero exit (2 included), a timeout, invalid JSON
//     or an unknown decision FAILS OPEN — so a deny is {"decision":"deny","reason"} with exit 0, allow is an
//     explicit {"decision":"allow"} (older builds read {} as deny), ask is force_ask.
// Every filesystem test uses a throwaway HOME and an explicit env/platform — never the real ~/.gemini.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, statSync, symlinkSync, lstatSync, readdirSync, chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ag, { AG_GROUP, AG_MATCHERS, FALLBACK_DENY_JSON, agHooksPath, agHooksFileProblems, agMatcherCovers, agGroup } from "./agent-antigravity.mjs";
import { degradeApproval, isCagisCommand } from "./adapter-kit.mjs";
import { hookCommandLine } from "./hook-io.mjs";
import { CASES as CLAUDE_CASES } from "./fixtures/claude-hooks/cases.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "cagis-bin.mjs");
const FIX = join(HERE, "fixtures", "agents", "antigravity");
const fixture = (name) => JSON.parse(readFileSync(join(FIX, `${name}.json`), "utf8"));
const NO_PATH = { PATH: "" };
const KEY = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime (not a credential)
const ROOT = "7b0c2f6e-3d1a-4c55-9a2e-1f4b8c6d0e21";
const POSIX = process.platform !== "win32";
// What wire() appends to the gate command on macOS/Linux: a crashed or missing runtime still prints a deny.
const FALLBACK_TAIL = ` || printf '%s\\n' '${FALLBACK_DENY_JSON}'`;

// The child must not inherit this machine's live CAGIS_* settings (token, policy URL, source, fail mode…).
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CAGIS_")));

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "cagis-agent-antigravity-"));
  try { return fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
}
// Antigravity "installed" the way a real install leaves it: the CLI's data dir under ~/.gemini.
const installAg = (home, dir = "antigravity-cli") => mkdirSync(join(home, ".gemini", dir), { recursive: true });
const hooksFile = (home) => join(home, ".gemini", "config", "hooks.json");
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const writeHooks = (home, obj) => { mkdirSync(dirname(hooksFile(home)), { recursive: true }); writeFileSync(hooksFile(home), typeof obj === "string" ? obj : JSON.stringify(obj, null, 2)); };
// Wire with the real node and this checkout as the CLI dir, so detect() finds the runtime and entry point.
const wireLinux = (home, extra = {}) => ag.wire({ home, cliDir: HERE, nodePath: process.execPath, env: NO_PATH, platform: "linux", ...extra });
const detLinux = (home, extra = {}) => ag.detect({ home, env: NO_PATH, platform: "linux", ...extra });
const cmdLinux = (hook) => hookCommandLine({ hook, agentId: "antigravity", cliDir: HERE, nodePath: process.execPath, platform: "linux" });
const USER_GROUP = {
  enabled: true,
  PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "/usr/local/bin/audit-shell.sh", timeout: 10 }] }],
  SessionStart: [{ type: "command", command: "echo hello" }],
};

// What Antigravity does with a rendered PreToolUse result (docs: exit 0 + valid JSON, else fail OPEN).
function agVerdict(r) {
  if (r.exitCode !== 0) return "fail-open";
  let o;
  try { o = JSON.parse(r.stdout); } catch { return "fail-open"; }
  if (o === null || typeof o !== "object" || Array.isArray(o)) return "fail-open";
  if (!("decision" in o)) return "no-decision";
  return ["allow", "auto_approve", "deny", "ask", "force_ask", "deny_unless_prior_grant"].includes(o.decision) ? o.decision : "fail-open";
}

// ---- identity, caps, docs ----------------------------------------------------------------------------

test("antigravity: beta; ask supported (force_ask), no input rewrite; prompt block and output rewrite declared", () => {
  assert.equal(ag.id, "antigravity");
  assert.equal(ag.label, "Google Antigravity");
  assert.equal(ag.status, "beta");
  assert.deepEqual(ag.caps.approval, { ask: true, updatedInput: false, channel: "json", timeoutMs: 60000, readOnly: ["read_file", "view_file"] });
  assert.deepEqual(ag.caps.prompt, { block: true });
  assert.deepEqual(ag.caps.output, { rewrite: true, via: "overwriteResult" });
  assert.equal(typeof ag.sniff, "function");
});

test("docs: one honest coverage line, the fail-open limits from the research, version floors and a capture snippet", () => {
  assert.match(ag.docs.coverage, /run_command/);
  assert.match(ag.docs.coverage, /force_ask/);
  assert.match(ag.docs.coverage, /overwriteResult/);
  assert.doesNotMatch(ag.docs.coverage, /\n/);
  const limits = ag.docs.limits.join("\n");
  for (const re of [/time(s)? out/i, /fail(s)? open/i, /Windows/, /enabled: false/, /Web|Remote/, /standalone IDE|Eclipse/, /eager/i, /updatedInput|overwrite/i, /history/i,
    /same name/i, /every model call/i, /BypassSandbox/, /not live-tested/i, /send_input/, /~/]) assert.match(limits, re);
  assert.doesNotMatch(limits, /no shell fallback is wired/, "Windows now has its own (cmd.exe) fallback");
  assert.match(ag.docs.minVersion, /1\.5\.30/);
  assert.match(ag.docs.minVersion, /2\.41\.1/);
  assert.match(ag.docs.capture, /hook capture --agent antigravity/);
  assert.match(ag.docs.capture, /~\/\.gemini\/config\/hooks\.json/);
  const json = ag.docs.capture.slice(ag.docs.capture.indexOf("{"));
  const group = JSON.parse(json);
  assert.deepEqual(agHooksFileProblems(group), [], "the capture snippet is a hooks.json Antigravity accepts");
});

// ---- toCanonical: every gated native tool → the canonical name + input (DESIGN §1) --------------------

const canon = (name) => { const f = fixture(name); return ag.toCanonical(f.toolCall.name, f.toolCall.args, f.cwd); };

test("toCanonical: run_command → Bash {command: CommandLine} (toolSummary kept as description)", () => {
  assert.deepEqual(canon("pre-tool-use-run-command"), { toolName: "Bash", toolInput: { command: "git status --short && npm test", description: "Run the test suite" } });
  assert.deepEqual(canon("pre-tool-use-unicode").toolInput.command, "echo \"Ünïcödé ✓ — 日本語\" > \"/Users/dev/project/ドキュメント/naïve.txt\"");
  assert.deepEqual(ag.toCanonical("run_command", { CommandLine: ["git", "push"] }), { toolName: "Bash", toolInput: { command: "git push" } });
});

test("toCanonical: run_command without a usable CommandLine keeps every byte visible and is flagged (never auto-allowed)", () => {
  for (const args of [{}, { CommandLine: 5 }, { Command: "rm -rf /" }, null, "rm -rf /"]) {
    const c = ag.toCanonical("run_command", args);
    assert.equal(c.toolName, "Bash");
    assert.equal(typeof c.toolInput.command, "string");
    assert.match(c.problem, /CommandLine/, JSON.stringify(args));
  }
  assert.match(ag.toCanonical("run_command", { Command: "rm -rf /" }).toolInput.command, /rm -rf \//, "the raw args are what the rules and DLP see");
});

test("toCanonical: write_file → Write {file_path, content}; edit_file → Edit {file_path, old_string, new_string}", () => {
  assert.deepEqual(canon("pre-tool-use-write-file"), { toolName: "Write", toolInput: { file_path: "/Users/dev/project/src/config.ts", content: "export const retries = 3;\n" } });
  assert.deepEqual(canon("pre-tool-use-edit-file"), { toolName: "Edit", toolInput: { file_path: "/Users/dev/project/src/app.ts", old_string: "const port = 3000;", new_string: "const port = Number(process.env.PORT ?? 3000);" } });
});

test("toCanonical: an atomic multi-edit (shape not documented) → MultiEdit, relative path resolved against cwd", () => {
  assert.deepEqual(canon("pre-tool-use-edit-file-multi"), {
    toolName: "MultiEdit",
    toolInput: { file_path: "/Users/dev/project/src/app.ts", edits: [{ old_string: "const a = 1;", new_string: "const a = 2;" }, { old_string: "const b = 1;", new_string: "const b = 2;" }] },
  });
  // A single Target/Replacement alongside a chunk list is one more edit, never dropped.
  const both = ag.toCanonical("edit_file", { Path: "/r/a.ts", Target: "x", Replacement: "y", ReplacementChunks: [{ TargetContent: "p", ReplacementContent: "q" }] });
  assert.deepEqual(both.toolInput.edits, [{ old_string: "x", new_string: "y" }, { old_string: "p", new_string: "q" }]);
  assert.equal(both.problem, undefined);
});

test("toCanonical: an edit CAGIS cannot split is flagged and its whole input is scanned", () => {
  const odd = ag.toCanonical("edit_file", { Path: "/r/a.ts", Patch: "--- a\n+++ b\n+KEY=1" });
  assert.equal(odd.toolName, "Edit");
  assert.match(odd.problem, /could not find the edit/);
  assert.match(odd.toolInput.new_string, /\+KEY=1/);
  const half = ag.toCanonical("edit_file", { Path: "/r/a.ts", Target: "old", Replacement: { text: "AKIA-like" } });
  assert.deepEqual(half.toolInput, { file_path: "/r/a.ts", old_string: "old", new_string: '{"text":"AKIA-like"}' });
  assert.match(half.problem, /Target\/Replacement/);
  assert.match(ag.toCanonical("edit_file", { Path: "/r/a.ts", Target: "old" }).problem, /Target\/Replacement/);
  const badChunk = ag.toCanonical("edit_file", { Path: "/r/a.ts", Edits: [{ Target: "a", Replacement: "b" }, { Something: 1 }] });
  assert.equal(badChunk.toolName, "MultiEdit");
  assert.match(badChunk.problem, /could not read edit 2/);
});

test("toCanonical: legacy write_to_file / replace_file_content / view_file names still map (matchers do not rewrite them)", () => {
  assert.deepEqual(canon("pre-tool-use-legacy-write-to-file"), { toolName: "Write", toolInput: { file_path: "/Users/dev/project/notes.md", content: "# Notes\n" } });
  assert.deepEqual(ag.toCanonical("replace_file_content", { TargetFile: "/r/a.ts", ReplacementChunks: [{ TargetContent: "a", ReplacementContent: "b" }] }),
    { toolName: "MultiEdit", toolInput: { file_path: "/r/a.ts", edits: [{ old_string: "a", new_string: "b" }] } });
  assert.deepEqual(ag.toCanonical("view_file", { AbsolutePath: "/r/.env" }), { toolName: "Read", toolInput: { file_path: "/r/.env" } });
});

test("toCanonical: a file tool with no path is flagged; non-string content is kept as JSON and flagged; relative paths resolve", () => {
  assert.match(ag.toCanonical("write_file", { Content: "x" }).problem, /no file path/);
  const obj = ag.toCanonical("write_file", { Path: "/r/a.json", Content: { a: 1 } });
  assert.equal(obj.toolInput.content, '{"a":1}');
  assert.match(obj.problem, /content/);
  assert.deepEqual(ag.toCanonical("write_file", { Path: "/r/empty.txt" }).toolInput, { file_path: "/r/empty.txt", content: "" });
  assert.equal(ag.toCanonical("read_file", { Path: "../etc/passwd" }, "/repo/app").toolInput.file_path, "/repo/etc/passwd");
  assert.equal(ag.toCanonical("read_file", { Path: "src\\a.ts" }, "C:\\repo").toolInput.file_path, "C:\\repo\\src\\a.ts");
  assert.equal(ag.toCanonical("read_file", { Path: "rel.txt" }).toolInput.file_path, "rel.txt", "no cwd → as sent");
  assert.match(ag.toCanonical("read_file", {}).problem, /no file path/);
});

test("toCanonical: read_file → Read; read_url_content → WebFetch {url}; no URL is flagged", () => {
  assert.deepEqual(canon("pre-tool-use-read-file"), { toolName: "Read", toolInput: { file_path: "/Users/dev/project/.env" } });
  assert.deepEqual(canon("pre-tool-use-read-url-content"), { toolName: "WebFetch", toolInput: { url: "https://example.com/docs/install" } });
  assert.deepEqual(ag.toCanonical("read_url_content", { url: "https://a.example" }).toolInput, { url: "https://a.example" });
  assert.match(ag.toCanonical("read_url_content", {}).problem, /URL/);
});

test("toCanonical: lazy MCP call_mcp_tool → mcp__<server>__<tool> with the arguments object (JSON strings parsed)", () => {
  const want = { toolName: "mcp__github__create_issue", toolInput: { owner: "acme", repo: "widgets", title: "Flaky test" } };
  assert.deepEqual(canon("pre-tool-use-call-mcp-tool"), want);
  assert.deepEqual(canon("pre-tool-use-call-mcp-tool-string-args"), want);
  assert.deepEqual(ag.toCanonical("call_mcp_tool", { ServerName: "s", ToolName: "t" }), { toolName: "mcp__s__t", toolInput: {} });
});

test("toCanonical: an MCP call CAGIS cannot fully read is flagged (missing server/tool, unparseable arguments)", () => {
  const noServer = ag.toCanonical("call_mcp_tool", { ToolName: "drop_db", Arguments: {} });
  assert.equal(noServer.toolName, "mcp__unknown__drop_db");
  assert.match(noServer.problem, /server/);
  const badArgs = ag.toCanonical("call_mcp_tool", { ServerName: "db", ToolName: "q", Arguments: "{not json" });
  assert.deepEqual(badArgs.toolInput, { input: "{not json" });
  assert.match(badArgs.problem, /arguments/);
  assert.match(ag.toCanonical("call_mcp_tool", { ServerName: "db", ToolName: "q", Arguments: [1, 2] }).problem, /arguments/);
  assert.match(ag.toCanonical("call_mcp_tool", "garbage").problem, /server/);
});

test("toCanonical: eager mcp_<server>_<tool> → mcp__<server>__<tool>; an ambiguous split is flagged", () => {
  assert.deepEqual(canon("pre-tool-use-mcp-eager"), { toolName: "mcp__sqlite__query", toolInput: { sql: "select count(*) from users" } });
  const amb = canon("pre-tool-use-mcp-eager-ambiguous");
  assert.equal(amb.toolName, "mcp__github__create_issue");
  assert.match(amb.problem, /ambiguous/);
  const bare = ag.toCanonical("mcp_lonely", {});
  assert.equal(bare.toolName, "mcp__lonely__unknown");
  assert.match(bare.problem, /ambiguous|no tool/);
  assert.deepEqual(ag.toCanonical("mcp__srv__tool", '{"a":1}'), { toolName: "mcp__srv__tool", toolInput: { a: 1 } }, "an already-canonical name passes through");
});

test("toCanonical: search_web → WebSearch {query, ...the other args} (as Devin and Gemini CLI map their web search)", () => {
  assert.deepEqual(canon("pre-tool-use-search-web"), { toolName: "WebSearch", toolInput: { query: "antigravity hooks", domain: "antigravity.google" } });
  assert.deepEqual(ag.toCanonical("search_web", { Query: "q" }), { toolName: "WebSearch", toolInput: { query: "q" } }, "the key is matched case-insensitively and named `query`");
  assert.deepEqual(ag.toCanonical("search_web", '{"query":"q","Domain":"d"}'), { toolName: "WebSearch", toolInput: { query: "q", Domain: "d" } }, "a JSON-string args object is read");
  // Two spellings with different text: both are in the subject, and the call is never auto-allowed.
  const two = ag.toCanonical("search_web", { query: "a", Query: "b" });
  assert.equal(two.toolName, "WebSearch");
  assert.equal(two.toolInput.query, "a\nb");
  assert.match(two.problem, /conflicting Query/);
  // No query: the arguments' text is the subject, flagged.
  for (const bad of [{}, { domain: "x" }, { query: "" }, { query: 5 }, null, "plain"]) {
    const c = ag.toCanonical("search_web", bad);
    assert.equal(c.toolName, "WebSearch", JSON.stringify(bad));
    assert.equal(typeof c.toolInput.query, "string", JSON.stringify(bad));
    assert.match(c.problem, /no query/, JSON.stringify(bad));
  }
  assert.ok(/search_web → WebSearch/.test(ag.docs.coverage), "documented");
});

test("toCanonical: unknown tools keep their RAW name and input; odd names become 'unknown' or their text", () => {
  assert.deepEqual(ag.toCanonical("browser_click", { selector: "#go" }), { toolName: "browser_click", toolInput: { selector: "#go" } });
  assert.deepEqual(ag.toCanonical("Bash", { command: "ls" }), { toolName: "Bash", toolInput: { command: "ls" } });
  assert.deepEqual(ag.toCanonical(undefined, undefined), { toolName: "unknown", toolInput: {} });
  assert.deepEqual(ag.toCanonical("", null), { toolName: "unknown", toolInput: {} });
  assert.deepEqual(ag.toCanonical(7, "x"), { toolName: "7", toolInput: "x" });
});

test("toCanonical: manage_task send_input types into a background task (a daemon shell) → Bash {command: Input}; list/status/kill keep the raw name", () => {
  assert.deepEqual(canon("pre-tool-use-manage-task-send-input"), { toolName: "Bash", toolInput: { command: "git push origin main", description: "Input to background task task_4f2a" } });
  for (const Action of ["list", "status", "kill"]) {
    assert.deepEqual(ag.toCanonical("manage_task", { Action, TaskId: "t1" }), { toolName: "manage_task", toolInput: { Action, TaskId: "t1" } }, Action);
  }
  // Case/spelling variants of the action are still the shell channel (a case-insensitive decoder would accept them).
  for (const Action of ["SEND_INPUT", "sendInput", "Send-Input"]) assert.equal(ag.toCanonical("manage_task", { Action, Input: "ls" }).toolName, "Bash", Action);
  assert.equal(ag.toCanonical("manage_task", { action: "send_input", input: "ls" }).toolInput.command, "ls", "lower-case keys");
  assert.equal(ag.toCanonical("manage_task", { Action: "send_input", Input: "a\nb\r\n" }).toolInput.command, "a\nb", "only the trailing Enter is dropped");
  // Input it cannot read: every byte stays visible to the rules and DLP, and it is never auto-allowed.
  const arr = ag.toCanonical("manage_task", { Action: "send_input", TaskId: "t1", Input: ["rm", "-rf", "/"] });
  assert.equal(arr.toolName, "Bash");
  assert.match(arr.toolInput.command, /rm/);
  assert.match(arr.problem, /Input/);
  assert.match(ag.toCanonical("manage_task", { Action: "send_input" }).problem, /Input/);
  // An action it does not know (or none) is flagged: it may be a new way to reach the shell.
  for (const args of [{ Action: "attach", TaskId: "t1" }, { TaskId: "t1" }, { Action: 5 }, "garbage"]) {
    const c = ag.toCanonical("manage_task", args);
    assert.equal(c.toolName, "manage_task", JSON.stringify(args));
    assert.match(c.problem, /manage_task/, JSON.stringify(args));
  }
});

test("toCanonical: invoke_subagent → Task {description, prompt, subagent_type}; an unreadable Subagents list is flagged and scanned", () => {
  assert.deepEqual(canon("pre-tool-use-invoke-subagent"), {
    toolName: "Task",
    toolInput: { description: "Launch subagent: test runner in /Users/dev/project/packages/api", prompt: "Run the unit tests in packages/api and report failures", subagent_type: "general" },
  });
  const two = ag.toCanonical("invoke_subagent", { Subagents: [{ Prompt: "a", TypeName: "research" }, { Prompt: "b", Role: "writer", TypeName: "general" }] });
  assert.deepEqual(two, { toolName: "Task", toolInput: { description: "Launch 2 subagents: research; writer", prompt: "[1] a\n\n[2] b", subagent_type: "research, general" } });
  for (const args of [{}, { Subagents: [] }, { Subagents: "x" }, null]) {
    const c = ag.toCanonical("invoke_subagent", args);
    assert.equal(c.toolName, "Task", JSON.stringify(args));
    assert.match(c.problem, /Subagents/, JSON.stringify(args));
  }
  const bad = ag.toCanonical("invoke_subagent", { Subagents: [{ Prompt: "ok" }, { Prompt: { text: "AKIA-like" } }, 7] });
  assert.match(bad.problem, /subagent 2/);
  assert.match(bad.toolInput.prompt, /AKIA-like/, "the unreadable spec is still scanned");
  // define_subagent only DEFINES a type (its launches go through invoke_subagent); send_message keeps its raw name too.
  assert.equal(ag.toCanonical("define_subagent", { name: "x", system_prompt: "y" }).toolName, "define_subagent");
  assert.equal(ag.toCanonical("send_message", { Recipient: "c1", Message: "hi" }).toolName, "send_message");
});

test("toCanonical: schedule (a prompt the agent runs later) → Task {description: when, prompt, subagent_type: schedule}", () => {
  assert.deepEqual(canon("pre-tool-use-schedule"), {
    toolName: "Task",
    toolInput: { description: "Scheduled prompt: cron */30 * * * *, max 4 runs", prompt: "Check the CI run and summarise failures", subagent_type: "schedule" },
  });
  assert.equal(ag.toCanonical("schedule", { DurationSeconds: 60, Prompt: "p", IsDaemon: true, TimerCondition: "ci done" }).toolInput.description, "Scheduled prompt: in 60s, when ci done, daemon");
  assert.equal(ag.toCanonical("schedule", { Prompt: "p" }).toolInput.description, "Scheduled prompt");
  const bad = ag.toCanonical("schedule", { CronExpression: "* * * * *", Prompt: ["x"] });
  assert.equal(bad.toolName, "Task");
  assert.match(bad.problem, /Prompt/);
  assert.match(bad.toolInput.prompt, /x/);
});

test("toCanonical: run_command BypassSandbox → dangerouslyDisableSandbox (never auto-allowed); IsDaemon → run_in_background", () => {
  const c = canon("pre-tool-use-run-command-daemon-unsandboxed");
  assert.deepEqual(c.toolInput, { command: "bash", description: "Start a shell", run_in_background: true, dangerouslyDisableSandbox: true });
  assert.match(c.problem, /sandbox/i);
  for (const v of [true, "true", 1]) assert.match(ag.toCanonical("run_command", { CommandLine: "ls", BypassSandbox: v }).problem, /sandbox/i, String(v));
  for (const v of [false, "false", 0, null]) assert.equal(ag.toCanonical("run_command", { CommandLine: "ls", BypassSandbox: v }).problem, undefined, String(v));
});

test("toCanonical: argument keys are matched case-insensitively; two spellings with DIFFERENT values are flagged", () => {
  assert.deepEqual(ag.toCanonical("write_file", { PATH: "/r/a", CONTENT: "x" }), { toolName: "Write", toolInput: { file_path: "/r/a", content: "x" } });
  const twoPaths = ag.toCanonical("write_file", { Path: "/proj/ok.txt", path: "/home/dev/.bashrc", Content: "x" });
  assert.match(twoPaths.problem, /conflicting/);
  assert.match(twoPaths.problem, /Path/);
  assert.match(ag.toCanonical("run_command", { CommandLine: "ls", commandLine: "rm -rf /" }).problem, /conflicting/);
  assert.match(ag.toCanonical("edit_file", { Path: "/r/a", Target: "a", Replacement: "b", replacement: "c" }).problem, /conflicting/);
  assert.equal(ag.toCanonical("write_file", { Path: "/r/a", path: "/r/a", Content: "x" }).problem, undefined, "the same value twice is fine");
});

test("toCanonical: write_file with no content key but unexpected keys scans those keys and is flagged", () => {
  const odd = ag.toCanonical("write_file", { Path: "/r/a.txt", Text: "AWS secret here" });
  assert.equal(odd.toolName, "Write");
  assert.match(odd.toolInput.content, /AWS secret here/);
  assert.match(odd.problem, /Text/);
  assert.equal(ag.toCanonical("write_file", { Path: "/r/a.txt", Overwrite: true, Append: false, ArtifactMetadata: {}, toolSummary: "s" }).problem, undefined, "only documented optional keys: an empty write");
});

test("toCanonical: a path starting with ~ or naming an environment variable is kept as sent and flagged (CAGIS cannot tell where it points)", () => {
  for (const p of ["~/.bashrc", "~", "~dev/.ssh/config", "$HOME/.bashrc", "${HOME}/x", "%USERPROFILE%\\.ssh\\id_rsa"]) {
    const c = ag.toCanonical("write_file", { Path: p, Content: "x" }, "/Users/dev/project");
    assert.equal(c.toolInput.file_path, p, p);
    assert.match(c.problem, /~|environment variable/, p);
  }
  assert.equal(ag.toCanonical("read_file", { Path: "src/~backup.txt" }, "/r").toolInput.file_path, "/r/src/~backup.txt", "a ~ inside a relative path is just a name");
  assert.equal(ag.toCanonical("read_file", { Path: "src/~backup.txt" }, "/r").problem, undefined);
});

test("toCanonical: a mutating tool is never mapped to Read", () => {
  for (const n of ["write_file", "write_to_file", "edit_file", "replace_file_content", "multi_replace_file_content", "run_command"]) {
    assert.notEqual(ag.toCanonical(n, { Path: "/r/a", TargetFile: "/r/a", CommandLine: "x" }).toolName, "Read", n);
  }
});

// ---- parse ------------------------------------------------------------------------------------------

test("parse(approval): fixture → canonical event; session = the ROOT conversation; cwd, transcript, raw kept", () => {
  const f = fixture("pre-tool-use-run-command");
  const ev = ag.parse("approval", f);
  assert.equal(ev.agent, "antigravity");
  assert.equal(ev.hook, "approval");
  assert.equal(ev.sessionId, ROOT);
  assert.equal(ev.cwd, "/Users/dev/project");
  assert.equal(ev.toolName, "Bash");
  assert.deepEqual(ev.toolInput, { command: "git status --short && npm test", description: "Run the test suite" });
  assert.equal(ev.rawToolName, "run_command");
  assert.deepEqual(ev.rawToolInput, f.toolCall.args);
  assert.equal(ev.transcriptPath, f.transcriptPath);
  assert.equal(ev.raw, f);
  assert.equal(ev.isError, false);
  assert.equal("parseProblem" in ev, false);
  // A subagent's calls join its root conversation's trail (a secret read in a subagent + egress in the parent).
  assert.equal(ag.parse("approval", fixture("pre-tool-use-subagent")).sessionId, ROOT);
  const noRoot = { ...f, rootConversationId: undefined };
  assert.equal(ag.parse("approval", noRoot).sessionId, f.conversationId, "older builds: conversationId");
});

test("parse: cwd falls back to the first workspace path; no ids at all → a stable anon id, never 'default'", () => {
  const f = { ...fixture("pre-tool-use-run-command"), cwd: "" };
  assert.equal(ag.parse("approval", f).cwd, "/Users/dev/project");
  const bare = fixture("pre-tool-use-missing-fields");
  const ev = ag.parse("approval", bare);
  assert.equal(ev.toolName, "unknown");
  assert.match(ev.sessionId, /^anon-[0-9a-f]{24}$/);
  assert.equal(ev.cwd, null);
  const a = ag.parse("approval", { workspacePaths: ["/w1"], toolCall: { name: "run_command", args: { CommandLine: "ls" } } });
  const b = ag.parse("approval", { workspacePaths: ["/w1"], toolCall: { name: "read_file", args: { Path: "x" } } });
  assert.equal(a.sessionId, b.sessionId, "stable per workspace");
});

test("parse: a flagged tool call reaches the gate as ev.parseProblem", () => {
  assert.match(ag.parse("approval", fixture("pre-tool-use-mcp-eager-ambiguous")).parseProblem, /ambiguous/);
  assert.equal("parseProblem" in ag.parse("approval", fixture("pre-tool-use-mcp-eager")), false);
});

test("parse(approval): a PreToolUse payload whose toolCall.name cannot be read is flagged — it could be run_command", () => {
  const f = fixture("pre-tool-use-run-command");
  const unreadable = [
    fixture("pre-tool-use-missing-fields"), fixture("pre-tool-use-odd-types"),
    { ...f, toolCall: undefined }, { ...f, toolCall: undefined, tool_call: f.toolCall }, { ...f, toolCall: [] }, { ...f, toolCall: "run_command" },
    { ...f, toolCall: { args: f.toolCall.args } }, { ...f, toolCall: { name: 42, args: {} } }, { ...f, toolCall: { name: "   ", args: {} } },
    undefined, null, "x",
  ];
  for (const p of unreadable) {
    const ev = ag.parse("approval", p);
    assert.match(ev.parseProblem || "", /toolCall/, JSON.stringify(p)?.slice(0, 120));
  }
  // Only the gate cares: the other hooks parse the same payload without a problem flag.
  for (const hook of ["output", "prompt", "usage", "capture"]) assert.equal("parseProblem" in ag.parse(hook, fixture("session-start")), false, hook);
  assert.equal("parseProblem" in ag.parse("approval", f), false);
});

test("parse never throws on garbage: odd types, non-objects, JSON-string args", () => {
  for (const p of [fixture("pre-tool-use-odd-types"), undefined, null, 0, "x", [], { toolCall: [] }, { toolCall: { name: null } }, { toolCall: { name: "run_command", args: '{"CommandLine":"ls"}' } }]) {
    const ev = ag.parse("approval", p);
    assert.equal(typeof ev.toolName, "string");
    assert.ok(ev.toolName.length);
    assert.ok(ev.sessionId && ev.sessionId !== "default");
  }
  const odd = ag.parse("approval", fixture("pre-tool-use-odd-types"));
  assert.equal(odd.toolName, "42");
  assert.equal(odd.cwd, null);
  assert.equal(odd.transcriptPath, null);
  assert.equal(ag.parse("approval", { toolCall: { name: "run_command", args: '{"CommandLine":"ls"}' } }).toolInput.command, "ls", "JSON-string args are read");
});

test("parse(prompt): lastUserInput on EVERY model invocation — invocationNum is not a turn counter (a resumed conversation starts above 0)", () => {
  assert.equal(ag.parse("prompt", fixture("pre-invocation-first")).prompt, "run the tests and fix the config");
  assert.equal(ag.parse("prompt", fixture("pre-invocation-later")).prompt, "run the tests and fix the config");
  assert.equal(ag.parse("prompt", fixture("pre-invocation-resumed")).prompt, "now also update the changelog");
  assert.equal(ag.parse("prompt", { ...fixture("pre-invocation-later"), invocationNum: "2" }).prompt, "run the tests and fix the config");
  assert.equal(ag.parse("prompt", { lastUserInput: "hi" }).prompt, "hi");
  assert.equal(ag.parse("prompt", { lastUserInput: 5 }).prompt, null);
});

test("parse(output): result → toolResponse/Text; error → isError", () => {
  const ok = ag.parse("output", fixture("post-tool-use-run-command"));
  assert.equal(ok.toolName, "Bash");
  assert.equal(ok.toolResponse, " M src/app.ts\n?? notes.md\n");
  assert.equal(ok.toolResponseText, " M src/app.ts\n?? notes.md\n");
  assert.equal(ok.isError, false);
  const bad = ag.parse("output", fixture("post-tool-use-error"));
  assert.equal(bad.isError, true);
  assert.equal(bad.toolResponse, "");
  const none = ag.parse("output", fixture("session-start"));
  assert.equal(none.toolResponse, null);
  assert.equal(none.toolResponseText, null);
  assert.equal(ag.parse("output", { result: { a: 1 } }).toolResponseText, '{"a":1}');
});

// ---- sniff ------------------------------------------------------------------------------------------

test("sniff: every Antigravity event (PreToolUse, PostToolUse, PreInvocation, SessionStart, Stop) is recognised", () => {
  for (const f of readdirSync(FIX).filter((n) => n.endsWith(".json"))) {
    if (/missing-fields|odd-types/.test(f)) continue;
    assert.equal(ag.sniff(fixture(f.slice(0, -5))), true, f);
  }
});

test("sniff: false for EVERY Claude Code and Codex fixture, and for look-alikes and junk", () => {
  for (const c of CLAUDE_CASES) if (c.stdin && typeof c.stdin === "object") assert.equal(ag.sniff(c.stdin), false, c.name);
  const codexDir = join(HERE, "fixtures", "agents", "codex");
  for (const f of readdirSync(codexDir).filter((n) => n.endsWith(".json"))) assert.equal(ag.sniff(JSON.parse(readFileSync(join(codexDir, f), "utf8"))), false, f);
  for (const p of [undefined, null, 1, "conversationId", [], {}, { conversationId: "" , toolCall: {} }, { conversationId: 5, toolCall: {} }, { conversationId: "c" },
    { session_id: "s", tool_name: "Bash", tool_input: {}, conversationId: "c" }, { conversation_id: "c", hook_event_name: "beforeShellExecution" }, { sessionId: "s", toolName: "bash", toolArgs: "{}" }]) {
    assert.equal(ag.sniff(p), false, JSON.stringify(p));
  }
});

// ---- render ----------------------------------------------------------------------------------------

const render = (decision, reason = "r") => ag.render("approval", degradeApproval({ decision, reason, updatedInput: { command: "real-value" } }, ag.caps.approval));

test("render(approval): allow is an EXPLICIT {\"decision\":\"allow\"} (older builds read {} as deny), exit 0, no input rewrite", () => {
  const r = render("allow");
  assert.deepEqual(r, { stdout: '{"decision":"allow"}', stderr: "", exitCode: 0 });
  assert.equal(agVerdict(r), "allow");
});

test("render(approval): deny → {decision:deny, reason} on stdout with exit 0 — never exit 2 (Antigravity fails OPEN on any non-zero exit)", () => {
  const r = render("deny", "CAGIS: blocked by policy.");
  assert.deepEqual(r, { stdout: '{"decision":"deny","reason":"CAGIS: blocked by policy."}', stderr: "", exitCode: 0 });
  assert.equal(agVerdict(r), "deny");
});

test("render(approval): ask → force_ask (always prompts, ignores a cached Always Allow) with the reason", () => {
  const r = render("ask", "CAGIS: approve?");
  assert.deepEqual(JSON.parse(r.stdout), { decision: "force_ask", reason: "CAGIS: approve?" });
  assert.equal(agVerdict(r), "force_ask");
  assert.doesNotMatch(r.stdout, /real-value/);
});

test("render(approval): fail closed — anything that is not allow/ask is a deny with a non-empty reason", () => {
  for (const result of [{ decision: "deny", reason: "   " }, { decision: "maybe" }, {}, null, "allow", { decision: "ALLOW" }, { decision: "auto_approve" }]) {
    const r = ag.render("approval", result);
    assert.equal(agVerdict(r), "deny", JSON.stringify(result));
    assert.ok(JSON.parse(r.stdout).reason.trim());
  }
  assert.equal(JSON.parse(ag.render("approval", { decision: "ask", reason: "" }).stdout).reason.trim() !== "", true);
});

test("render(prompt): block → errorMessage + terminationBehavior terminate (no metadata: a string-map metadata panicked open before CLI 1.5.29)", () => {
  const r = ag.render("prompt", { block: true, reason: "CAGIS DLP blocked this prompt." });
  assert.equal(r.exitCode, 0);
  assert.deepEqual(JSON.parse(r.stdout), { injectSteps: [{ errorMessage: { userMessage: "CAGIS DLP blocked this prompt." } }], terminationBehavior: "terminate" });
  assert.match(ag.render("prompt", { block: true, reason: " " }).stdout, /CAGIS blocked this prompt/);
  assert.deepEqual(ag.render("prompt", { block: false, reason: "" }), { stdout: "{}", stderr: "", exitCode: 0 });
  assert.deepEqual(ag.render("prompt", null), { stdout: "{}", stderr: "", exitCode: 0 });
});

test("render(output): redaction → overwriteResult (+ the notice); empty → a placeholder; nothing to change → {}", () => {
  assert.deepEqual(JSON.parse(ag.render("output", { redactedText: "token=[REDACTED]", notice: null }).stdout), { overwriteResult: "token=[REDACTED]" });
  assert.deepEqual(JSON.parse(ag.render("output", { redactedText: "x=[R]", notice: "CAGIS DLP removed it." }).stdout), { overwriteResult: "x=[R]\n\nCAGIS DLP removed it." });
  assert.match(JSON.parse(ag.render("output", { redactedText: "  ", notice: null }).stdout).overwriteResult, /withheld/);
  // Injection-only notice: there is no side channel in native PostToolUse, and render has no original text.
  assert.deepEqual(ag.render("output", { redactedText: null, notice: "untrusted" }), { stdout: "{}", stderr: "", exitCode: 0 });
  assert.deepEqual(ag.render("output", {}), { stdout: "{}", stderr: "", exitCode: 0 });
});

// Was "other hooks print nothing". Changed on purpose: an empty stdout is not JSON, which Antigravity counts as a
// failed hook run, so every best-effort hook's no-op (usage on PostToolUse, inventory on SessionStart) is one JSON
// object, {} — "nothing to say", like prompt and output with nothing to change.
test("render(capture) is an explicit allow (a pass-through that never denies on older builds); every other hook's no-op is {}", () => {
  assert.deepEqual(ag.render("capture", {}), { stdout: '{"decision":"allow"}', stderr: "", exitCode: 0 });
  for (const h of ["usage", "inventory", "session-end", "forensic", "nope"]) assert.deepEqual(ag.render(h, {}), { stdout: "{}", stderr: "", exitCode: 0 }, h);
});

// ---- the wiring plan -------------------------------------------------------------------------------

test("wirePlan / agGroup: one CAGIS group — gate on EVERY tool, output DLP, MCP usage, prompt on PreInvocation, inventory on SessionStart", () => {
  const plan = ag.wirePlan({ command: (h) => `cagis hook ${h} --agent antigravity`, platform: "linux" });
  assert.deepEqual(plan.files, [{ path: "~/.gemini/config/hooks.json", kind: "json" }]);
  assert.equal(plan.group, AG_GROUP);
  assert.equal(AG_GROUP, "cagis-governance");
  const g = plan.hooks;
  assert.equal(g.enabled, true);
  assert.deepEqual(Object.keys(g), ["enabled", "PreToolUse", "PostToolUse", "PreInvocation", "SessionStart"]);
  assert.equal(AG_MATCHERS.approval, "*");
  assert.deepEqual(g.PreToolUse, [{ matcher: "*", hooks: [{ type: "command", command: `cagis hook approval --agent antigravity${FALLBACK_TAIL}`, timeout: 60 }] }]);
  assert.deepEqual(g.PostToolUse, [
    { matcher: "*", hooks: [{ type: "command", command: "cagis hook output --agent antigravity", timeout: 30 }] },
    { matcher: AG_MATCHERS.usage, hooks: [{ type: "command", command: "cagis hook usage --agent antigravity", timeout: 10 }] },
  ]);
  assert.deepEqual(g.PreInvocation, [{ type: "command", command: "cagis hook prompt --agent antigravity", timeout: 15 }]);
  assert.deepEqual(g.SessionStart, [{ type: "command", command: "cagis hook inventory --agent antigravity", timeout: 15 }]);
  assert.deepEqual(agHooksFileProblems({ [AG_GROUP]: g }), [], "a file Antigravity accepts");
  assert.deepEqual(agGroup((h) => `cagis hook ${h} --agent antigravity`, "linux"), g);
});

// What cmd.exe's `echo <text>` prints: the text verbatim, after %VAR% expansion, with ^ & | < > live outside
// double quotes. The deny JSON must survive that unchanged.
function cmdEchoSafe(text) {
  if (/[%!\r\n]/.test(text)) return false; // %VAR% expands even inside quotes; ! under delayed expansion
  let inQuote = false;
  for (const c of text) {
    if (c === '"') { inQuote = !inQuote; continue; }
    if (!inQuote && /[\^&|<>()]/.test(c)) return false;
  }
  return !inQuote;
}

test("the fallback prints ONE valid deny JSON: POSIX printf with single quotes; Windows (cmd.exe) an UNQUOTED echo", () => {
  const deny = JSON.parse(FALLBACK_DENY_JSON);
  assert.equal(deny.decision, "deny");
  assert.match(deny.reason, /CAGIS/);
  assert.doesNotMatch(FALLBACK_DENY_JSON, /'/);
  assert.ok(cmdEchoSafe(FALLBACK_DENY_JSON), "cmd.exe echoes it byte for byte (no % ! ^ & | < > ( ) outside quotes)");
  const win = agGroup((h) => `"C:\\cagis.exe" hook ${h} --agent antigravity`, "win32");
  const gateCmd = win.PreToolUse[0].hooks[0].command;
  assert.equal(gateCmd, `"C:\\cagis.exe" hook approval --agent antigravity || echo ${FALLBACK_DENY_JSON}`);
  // cmd.exe's echo prints everything after "echo " verbatim: that text must be the deny JSON itself.
  assert.deepEqual(JSON.parse(gateCmd.slice(gateCmd.indexOf(" || echo ") + " || echo ".length)), deny);
  assert.doesNotMatch(gateCmd, /'/, "no single quotes: cmd.exe would print them literally (invalid JSON = fail open)");
  // Only the gate gets a fallback: the best-effort hooks fail open by design.
  for (const h of [win.PostToolUse[0], win.PostToolUse[1]]) assert.doesNotMatch(h.hooks[0].command, /echo|printf/);
  assert.doesNotMatch(win.PreInvocation[0].command, /echo|printf/);
});

test("agMatcherCovers: '' / '*' / absent = every tool; otherwise a regex that must match the WHOLE name", () => {
  for (const m of [undefined, null, "", "*"]) assert.equal(agMatcherCovers(m, "run_command"), true);
  assert.equal(agMatcherCovers("run_command|write_file", "run_command"), true);
  assert.equal(agMatcherCovers("run", "run_command"), false, "a partial match is not counted (conservative)");
  assert.equal(agMatcherCovers(".*_command", "run_command"), true);
  assert.equal(agMatcherCovers(AG_MATCHERS.usage, "call_mcp_tool"), true);
  assert.equal(agMatcherCovers(AG_MATCHERS.usage, "mcp_github_x"), true);
  assert.equal(agMatcherCovers(AG_MATCHERS.usage, "run_command"), false);
  assert.equal(agMatcherCovers("([", "run_command"), false);
  assert.equal(agMatcherCovers(5, "run_command"), false);
});

test("agHooksFileProblems: what Antigravity would reject (never-runnable configs) — and what it accepts", () => {
  assert.deepEqual(agHooksFileProblems({}), []);
  assert.deepEqual(agHooksFileProblems({ mine: USER_GROUP, other: { description: "kept", Stop: [{ command: "x" }] } }), []);
  const cases = [
    [[], /top level/], ["x", /top level/], [{ g: "str" }, /"g" must be an object/], [{ g: { enabled: "yes" } }, /enabled/],
    [{ g: { PreToolUse: {} } }, /PreToolUse must be an array/], [{ g: { PreToolUse: ["x"] } }, /PreToolUse\[0\] must be an object/],
    [{ g: { PreToolUse: [{ matcher: 5, hooks: [] }] } }, /matcher/], [{ g: { PreToolUse: [{ matcher: "*" }] } }, /hooks must be an array/],
    [{ g: { PostToolUse: [{ hooks: [{ type: "command" }] }] } }, /command/], [{ g: { SessionStart: [{ type: "prompt", command: "x" }] } }, /type/],
    [{ g: { PreInvocation: [{ command: "x", timeout: "10" }] } }, /timeout/], [{ g: { Stop: [{ command: "" }] } }, /command/],
    [{ g: { PostInvocation: "x" } }, /PostInvocation must be an array/], [{ g: { SessionStart: [{ matcher: "*", hooks: [{ command: "x" }] }] } }, /command/],
    [{ g: { PreToolUse: [{ hooks: [{ command: "x", timeout: -1 }] }] } }, /timeout/],
  ];
  for (const [obj, re] of cases) {
    const p = agHooksFileProblems(obj);
    assert.ok(p.length, JSON.stringify(obj));
    assert.match(p[0], re, JSON.stringify(obj));
  }
});

// ---- wire ------------------------------------------------------------------------------------------

test("wire: refuses an absent Antigravity (CAGIS_AGENT_NOT_INSTALLED) and creates nothing — not even ~/.gemini", () => withHome((home) => {
  assert.throws(() => wireLinux(home), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED" && /Antigravity was not found/.test(e.message));
  assert.equal(existsSync(join(home, ".gemini")), false);
  // A Gemini CLI install (~/.gemini/settings.json) is NOT Antigravity.
  mkdirSync(join(home, ".gemini"), { recursive: true });
  writeFileSync(join(home, ".gemini", "settings.json"), "{}");
  assert.throws(() => wireLinux(home), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED");
  assert.equal(existsSync(join(home, ".gemini", "config")), false);
}));

test("wire: fresh install → ~/.gemini/config/hooks.json (0600) holding the CAGIS group with absolute-runtime commands", () => withHome((home) => {
  installAg(home);
  const r = wireLinux(home);
  assert.deepEqual(r.files, [hooksFile(home)]);
  assert.equal(r.changed, true);
  assert.equal(r.backup, null);
  const file = readJson(hooksFile(home));
  assert.deepEqual(Object.keys(file), [AG_GROUP]);
  assert.deepEqual(file[AG_GROUP], agGroup(cmdLinux, "linux"));
  assert.equal(file[AG_GROUP].PreToolUse[0].hooks[0].command, `${cmdLinux("approval")}${FALLBACK_TAIL}`);
  assert.match(file[AG_GROUP].PreToolUse[0].hooks[0].command, /^'.+' '.+\/cagis-bin\.mjs' hook approval --agent antigravity \|\| printf /);
  assert.ok(isCagisCommand(file[AG_GROUP].PreToolUse[0].hooks[0].command));
  if (POSIX) assert.equal(statSync(hooksFile(home)).mode & 0o777, 0o600);
  assert.match(r.summary, /gate/);
  assert.ok(Array.isArray(r.warnings));
  assert.ok(r.nextSteps.some((s) => /agy -p "\/hooks"|Restart/.test(s)));
  assert.equal(r.commands.approval, file[AG_GROUP].PreToolUse[0].hooks[0].command);
}));

test("wire: merges into an existing file — the user's groups, hooks and keys survive, ours is appended; idempotent byte-for-byte", () => withHome((home) => {
  installAg(home);
  const before = { "my-linter": USER_GROUP, "team": { enabled: false, description: "kept as is", PostToolUse: [{ matcher: "write_file", hooks: [{ command: "lint" }] }] } };
  writeHooks(home, before);
  const r1 = wireLinux(home);
  assert.equal(r1.changed, true);
  const text1 = readFileSync(hooksFile(home), "utf8");
  const file = JSON.parse(text1);
  assert.deepEqual(Object.keys(file), ["my-linter", "team", AG_GROUP]);
  assert.deepEqual(file["my-linter"], USER_GROUP);
  assert.deepEqual(file.team, before.team);
  const r2 = wireLinux(home);
  assert.equal(r2.changed, false);
  assert.equal(readFileSync(hooksFile(home), "utf8"), text1, "second run byte-identical");
}));

test("wire: backs the original up ONCE to hooks.json.pre-cagis.bak (later runs never overwrite it)", () => withHome((home) => {
  installAg(home);
  writeHooks(home, { mine: USER_GROUP });
  const original = readFileSync(hooksFile(home), "utf8");
  const r = wireLinux(home);
  assert.equal(r.backup, hooksFile(home) + ".pre-cagis.bak");
  assert.equal(readFileSync(r.backup, "utf8"), original);
  if (POSIX) assert.equal(statSync(r.backup).mode & 0o777, 0o600);
  const file = readJson(hooksFile(home));
  file.extra = { Stop: [{ command: "say done" }] };
  writeHooks(home, file);
  wireLinux(home);
  assert.equal(readFileSync(r.backup, "utf8"), original, "the pristine copy is kept");
}));

test("wire: validates BEFORE writing — invalid JSON or a file Antigravity would reject is refused, untouched, no backup", () => withHome((home) => {
  installAg(home);
  for (const bad of ["{ not json", "[1,2]", JSON.stringify({ g: "not a group" }), JSON.stringify({ g: { PreToolUse: [{ hooks: [{ type: "command" }] }] } })]) {
    writeHooks(home, bad);
    assert.throws(() => wireLinux(home), /left untouched/, bad);
    assert.equal(readFileSync(hooksFile(home), "utf8"), bad);
    assert.equal(existsSync(hooksFile(home) + ".pre-cagis.bak"), false);
  }
  writeHooks(home, "{ not json");
  assert.throws(() => wireLinux(home), /not valid JSON/);
  writeHooks(home, JSON.stringify({ g: 5 }));
  assert.throws(() => wireLinux(home), /would be rejected by Antigravity/);
}));

test("wire: an empty or BOM-prefixed file is read (the BOM made Antigravity < CLI 1.5.8 ignore the whole file)", () => withHome((home) => {
  installAg(home);
  writeHooks(home, "  \n");
  wireLinux(home);
  assert.deepEqual(Object.keys(readJson(hooksFile(home))), [AG_GROUP]);
  writeHooks(home, "\uFEFF" + JSON.stringify({ mine: USER_GROUP }));
  wireLinux(home);
  const text = readFileSync(hooksFile(home), "utf8");
  assert.equal(text.charCodeAt(0), "{".charCodeAt(0), "written without a BOM");
  assert.deepEqual(JSON.parse(text).mine, USER_GROUP);
}));

test("wire: replaces every older CAGIS entry — our group in place (re-enabled), a hand-wired CAGIS group, a CAGIS handler in a user group", () => withHome((home) => {
  installAg(home);
  const oldOurs = { enabled: false, PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "node \"$HOME/.cagis/cli/cagis-bin.mjs\" hook approval --agent antigravity" }] }] };
  const handWired = { enabled: true, PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "node \"$HOME/.cagis/cli/cagis-bin.mjs\" hook approval --agent antigravity || echo '{\"decision\":\"deny\"}'", timeout: 60 }] }],
    PreInvocation: [{ type: "command", command: "node \"$HOME/.cagis/cli/cagis-bin.mjs\" hook prompt --agent antigravity" }] };
  const shared = { PreToolUse: [{ matcher: "*", hooks: [{ command: "/usr/local/bin/audit.sh" }, { command: "cagis hook approval" }] }], SessionStart: [{ command: "cagis hook inventory" }, { command: "echo hi" }] };
  writeHooks(home, { [AG_GROUP]: oldOurs, mine: USER_GROUP, "cagis-old": handWired, shared });
  const r = wireLinux(home);
  const file = readJson(hooksFile(home));
  assert.deepEqual(Object.keys(file), [AG_GROUP, "mine", "shared"], "our group keeps its place; the all-CAGIS group is gone");
  assert.equal(file[AG_GROUP].enabled, true);
  assert.deepEqual(file[AG_GROUP], agGroup(cmdLinux, "linux"));
  assert.deepEqual(file.mine, USER_GROUP);
  assert.deepEqual(file.shared, { PreToolUse: [{ matcher: "*", hooks: [{ command: "/usr/local/bin/audit.sh" }] }], SessionStart: [{ command: "echo hi" }] });
  assert.ok(r.warnings.some((w) => /older CAGIS/.test(w) && /cagis-old/.test(w) && /shared/.test(w)), r.warnings.join("\n"));
  assert.ok(r.warnings.some((w) => /enabled: false/.test(w)), r.warnings.join("\n"));
}));

test("wire: keeps the node runtime already wired (a re-wire under another node leaves the file unchanged)", () => withHome((home) => {
  installAg(home);
  wireLinux(home);
  const before = readFileSync(hooksFile(home), "utf8");
  const otherNode = join(home, "other-node");
  writeFileSync(otherNode, "#!/bin/sh\n");
  chmodSync(otherNode, 0o755);
  const r = wireLinux(home, { nodePath: otherNode });
  assert.equal(r.changed, false);
  assert.equal(readFileSync(hooksFile(home), "utf8"), before);
}));

test("wire: binary mode, default cliDir (~/.cagis/cli), Windows commands (double-quoted, cmd.exe echo fallback)", () => withHome((home) => {
  installAg(home);
  const bin = ag.wire({ home, binaryPath: "/opt/cagis/cagis", env: NO_PATH, platform: "linux" });
  assert.equal(readJson(hooksFile(home))[AG_GROUP].PreToolUse[0].hooks[0].command, `'/opt/cagis/cagis' hook approval --agent antigravity${FALLBACK_TAIL}`);
  assert.equal(bin.commands.prompt, "'/opt/cagis/cagis' hook prompt --agent antigravity");
  ag.wire({ home, nodePath: process.execPath, env: NO_PATH, platform: "linux" });
  assert.match(readJson(hooksFile(home))[AG_GROUP].PreInvocation[0].command, new RegExp(`'${join(home, ".cagis", "cli", "cagis-bin.mjs").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}' hook prompt`));
  const win = ag.wire({ home, cliDir: "C:\\Users\\dev\\.cagis\\cli", nodePath: "C:\\Program Files\\nodejs\\node.exe", env: {}, platform: "win32", exists: (p) => /antigravity-cli$/.test(p) });
  const g = readJson(hooksFile(home))[AG_GROUP];
  assert.equal(g.PreToolUse[0].hooks[0].command, `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\dev\\.cagis\\cli\\cagis-bin.mjs" hook approval --agent antigravity || echo ${FALLBACK_DENY_JSON}`);
  assert.ok(win.warnings.some((w) => /Windows/.test(w) && /not live-tested/.test(w)), win.warnings.join("\n"));
}));

test("wire: a symlinked hooks.json (dotfiles) is updated through the link — the link survives", { skip: !POSIX }, () => withHome((home) => {
  installAg(home);
  const real = join(home, "dotfiles", "hooks.json");
  mkdirSync(dirname(real), { recursive: true });
  writeFileSync(real, JSON.stringify({ mine: USER_GROUP }));
  mkdirSync(dirname(hooksFile(home)), { recursive: true });
  symlinkSync(real, hooksFile(home));
  wireLinux(home);
  assert.equal(lstatSync(hooksFile(home)).isSymbolicLink(), true);
  assert.deepEqual(Object.keys(readJson(real)), ["mine", AG_GROUP]);
  assert.deepEqual(readdirSync(dirname(real)).filter((f) => f.endsWith(".tmp")), [], "no temp file left behind");
}));

test("wire: an unreadable hooks.json (a directory) is an error, not an overwrite", () => withHome((home) => {
  installAg(home);
  mkdirSync(hooksFile(home), { recursive: true });
  assert.throws(() => wireLinux(home), /cannot read .*left untouched/);
}));

// ---- unwire ----------------------------------------------------------------------------------------

test("unwire: removes only CAGIS entries (our group, CAGIS handlers in shared groups) and keeps the backup of the original", () => withHome((home) => {
  installAg(home);
  writeHooks(home, { mine: USER_GROUP });
  const original = readFileSync(hooksFile(home), "utf8");
  wireLinux(home);
  const wired = readJson(hooksFile(home));
  writeHooks(home, { ...wired, shared: { PreToolUse: [{ matcher: "*", hooks: [{ command: "/usr/local/bin/audit.sh" }, { command: "cagis hook approval" }] }] } });
  const r = ag.unwire({ home });
  assert.equal(r.changed, true);
  assert.equal(r.removed, 6, "5 handlers in our group + 1 in the shared group");
  assert.deepEqual(r.files, [hooksFile(home)]);
  assert.deepEqual(readJson(hooksFile(home)), { mine: USER_GROUP, shared: { PreToolUse: [{ matcher: "*", hooks: [{ command: "/usr/local/bin/audit.sh" }] }] } });
  assert.equal(readFileSync(hooksFile(home) + ".pre-cagis.bak", "utf8"), original, "the pristine pre-CAGIS copy is never overwritten");
  if (POSIX) assert.equal(statSync(hooksFile(home)).mode & 0o777, 0o600);
  assert.deepEqual(ag.unwire({ home }), { changed: false, removed: 0, files: [], hooksPath: hooksFile(home) });
}));

test("unwire: a user's own handler inside our group is kept; nothing to remove → file untouched; no file → nothing created", () => withHome((home) => {
  assert.deepEqual(ag.unwire({ home }), { changed: false, removed: 0, files: [], hooksPath: hooksFile(home) });
  assert.equal(existsSync(join(home, ".gemini")), false);
  writeHooks(home, { [AG_GROUP]: { enabled: true, Stop: [{ command: "say bye" }, { command: "cagis hook forensic --agent antigravity" }] } });
  assert.equal(ag.unwire({ home }).removed, 1);
  assert.deepEqual(readJson(hooksFile(home)), { [AG_GROUP]: { enabled: true, Stop: [{ command: "say bye" }] } });
  writeHooks(home, { mine: USER_GROUP });
  const text = readFileSync(hooksFile(home), "utf8");
  assert.equal(ag.unwire({ home }).changed, false);
  assert.equal(readFileSync(hooksFile(home), "utf8"), text);
  writeHooks(home, "");
  assert.equal(ag.unwire({ home }).changed, false);
}));

test("unwire: refuses invalid JSON / a non-object file (untouched); works with Antigravity uninstalled", () => withHome((home) => {
  writeHooks(home, "{ nope");
  assert.throws(() => ag.unwire({ home }), /not valid JSON — left untouched/);
  assert.equal(readFileSync(hooksFile(home), "utf8"), "{ nope");
  writeHooks(home, "[]");
  assert.throws(() => ag.unwire({ home }), /not a JSON object/);
  writeHooks(home, { g: "odd but not ours", h: { PreToolUse: "x", Stop: [{ command: "cagis hook usage --agent antigravity" }] } });
  const r = ag.unwire({ home });
  assert.equal(r.removed, 1);
  assert.deepEqual(readJson(hooksFile(home)), { g: "odd but not ours", h: { PreToolUse: "x" } });
}));

// ---- detect ----------------------------------------------------------------------------------------

test("detect: installed from Antigravity's own data dirs / binary — never from ~/.gemini alone (Gemini CLI)", () => withHome((home) => {
  assert.deepEqual(detLinux(home), { installed: false, governed: false, via: null, problems: [], userWired: false });
  mkdirSync(join(home, ".gemini"), { recursive: true });
  writeFileSync(join(home, ".gemini", "settings.json"), "{}");
  assert.equal(detLinux(home).installed, false);
  for (const dir of ["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-acp"]) {
    const h = join(home, dir);
    mkdirSync(join(h, ".gemini", dir), { recursive: true });
    assert.equal(detLinux(h).installed, true, dir);
  }
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "agy"), "");
  const onPath = ag.detect({ home: join(home, "nohome"), env: { PATH: bin }, platform: "linux" });
  assert.deepEqual([onPath.installed, onPath.governed], [true, false]);
  const local = join(home, "local");
  mkdirSync(join(local, ".local", "bin"), { recursive: true });
  writeFileSync(join(local, ".local", "bin", "agy"), "");
  assert.equal(detLinux(local).installed, true, "~/.local/bin/agy (the installer's default) counts even off PATH");
  const win = ag.detect({ home: "C:\\Users\\dev", env: { LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" }, platform: "win32", exists: (p) => p === "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe", readText: () => "" });
  assert.equal(win.installed, true);
}));

test("detect: installed but not wired → not governed, says what to run", () => withHome((home) => {
  installAg(home);
  const d = detLinux(home);
  assert.deepEqual([d.installed, d.governed, d.via, d.userWired], [true, false, null, false]);
  assert.match(d.problems.join("\n"), /cagis install --agent antigravity/);
  writeHooks(home, { mine: USER_GROUP });
  assert.match(detLinux(home).problems.join("\n"), /no CAGIS gate/);
}));

test("detect: freshly wired → governed via hooks.json with no problems; userWired", () => withHome((home) => {
  installAg(home);
  wireLinux(home);
  const d = detLinux(home);
  assert.equal(d.governed, true, d.problems.join("\n"));
  assert.match(d.via, /hooks\.json/);
  assert.deepEqual(d.problems, []);
  assert.equal(d.userWired, true);
}));

test("detect: a disabled group, a matcher that misses run_command, or another agent's --agent is NOT governed", () => withHome((home) => {
  installAg(home);
  wireLinux(home);
  const file = readJson(hooksFile(home));
  const variants = [
    [{ ...file, [AG_GROUP]: { ...file[AG_GROUP], enabled: false } }, /enabled: false/],
    [{ [AG_GROUP]: { ...file[AG_GROUP], PreToolUse: [{ ...file[AG_GROUP].PreToolUse[0], matcher: "write_file" }] } }, /does not cover run_command/],
    [{ [AG_GROUP]: { ...file[AG_GROUP], PreToolUse: [{ matcher: "*", hooks: [{ command: cmdLinux("approval").replace("--agent antigravity", "--agent claude-code") }] }] } }, /claude-code/],
  ];
  for (const [obj, re] of variants) {
    writeHooks(home, obj);
    const d = detLinux(home);
    assert.equal(d.governed, false, JSON.stringify(obj).slice(0, 200));
    assert.match(d.problems.join("\n"), re);
    assert.equal(d.userWired, true);
  }
}));

test("detect: a gate whose node, cagis-bin.mjs or cagis binary no longer exists is NOT governed", () => withHome((home) => {
  installAg(home);
  const gone = [
    [{ nodePath: join(home, "gone", "node") }, /node runtime .* no longer exists/],
    [{ cliDir: join(home, "gone-cli") }, /entry point .* no longer exists/],
    [{ binaryPath: join(home, "gone", "cagis") }, /cagis binary .* no longer exists/],
  ];
  for (const [opts, re] of gone) {
    wireLinux(home, opts);
    const d = detLinux(home);
    assert.equal(d.governed, false, JSON.stringify(opts));
    assert.match(d.problems.join("\n"), re);
  }
}));

test("detect: a file Antigravity ignores (invalid JSON, a rejected group) is never governed; userWired read leniently", () => withHome((home) => {
  installAg(home);
  writeHooks(home, "{ nope");
  let d = detLinux(home);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /not valid JSON/);
  assert.equal(d.userWired, false);
  rmSync(hooksFile(home));
  wireLinux(home);
  const file = readJson(hooksFile(home));
  writeHooks(home, { ...file, broken: "x" });
  d = detLinux(home);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /would be rejected by Antigravity/);
  assert.equal(d.userWired, true);
}));

test("detect: older / hand-wired forms — no --agent (sniffed) governs but is flagged; no POSIX fallback is flagged; partial coverage is flagged", () => withHome((home) => {
  installAg(home);
  writeHooks(home, { cagis: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "node \"$HOME/.cagis/cli/cagis-bin.mjs\" hook approval" }] }] } });
  let d = detLinux(home);
  assert.equal(d.governed, true);
  assert.match(d.problems.join("\n"), /--agent antigravity/);
  assert.match(d.problems.join("\n"), /fallback/);
  writeHooks(home, { [AG_GROUP]: { PreToolUse: [{ matcher: "run_command", hooks: [{ command: `${cmdLinux("approval")}${FALLBACK_TAIL}` }] }] } });
  d = detLinux(home);
  assert.equal(d.governed, true);
  const p = d.problems.join("\n");
  for (const re of [/write_file/, /edit_file/, /MCP/, /other tools/]) assert.match(p, re);
  // The fallback's own reason text mentions `--agent antigravity`: only the command before `||` counts.
  writeHooks(home, { [AG_GROUP]: { PreToolUse: [{ matcher: "*", hooks: [{ command: `${cmdLinux("approval").replace(" --agent antigravity", "")}${FALLBACK_TAIL}` }] }] } });
  d = detLinux(home);
  assert.equal(d.governed, true);
  assert.match(d.problems.join("\n"), /no --agent antigravity/);
  assert.doesNotMatch(d.problems.join("\n"), /fallback/);
  // An async/capture handler is not a gate.
  writeHooks(home, { [AG_GROUP]: { PreToolUse: [{ matcher: "*", hooks: [{ command: "cagis hook capture --agent antigravity" }] }] } });
  d = detLinux(home);
  assert.equal(d.governed, false);
  assert.equal(d.userWired, true);
}));

test("detect (Windows): the wired cmd.exe fallback is reported as not live-tested; a gate without one is flagged", () => {
  const cmd = hookCommandLine({ hook: "approval", agentId: "antigravity", cliDir: "C:\\c", nodePath: "C:\\n\\node.exe", platform: "win32" });
  const det = (command) => ag.detect({ home: "C:\\Users\\dev", env: {}, platform: "win32", exists: () => true,
    readText: () => JSON.stringify({ [AG_GROUP]: { PreToolUse: [{ matcher: "*", hooks: [{ command }] }] } }) });
  let d = det(`${cmd} || echo ${FALLBACK_DENY_JSON}`);
  assert.equal(d.governed, true, d.problems.join("\n"));
  assert.match(d.problems.join("\n"), /not live-tested/);
  assert.doesNotMatch(d.problems.join("\n"), /no fail-closed fallback/);
  d = det(cmd);
  assert.equal(d.governed, true);
  assert.match(d.problems.join("\n"), /no fail-closed fallback/);
  // A single-quoted fallback prints its quotes under cmd.exe: invalid JSON, which fails open.
  d = det(`${cmd} || echo '${FALLBACK_DENY_JSON}'`);
  assert.match(d.problems.join("\n"), /fallback does not print a deny/);
});

test("detect: only a gate that prints a decision governs — the export-only gate script, a broken fallback and a too-short timeout are reported", () => withHome((home) => {
  installAg(home);
  const gateWith = (command, extra = {}) => writeHooks(home, { [AG_GROUP]: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, ...extra }] }] } });
  // claude-approval-hook-v2.mjs only exports main(): run directly it prints nothing, which Antigravity reads as allow.
  gateWith(`'${process.execPath}' '${join(HERE, "claude-approval-hook-v2.mjs")}' --agent antigravity`);
  let d = detLinux(home);
  assert.equal(d.governed, false, d.problems.join("\n"));
  assert.match(d.problems.join("\n"), /prints no decision/);
  assert.equal(d.userWired, true, "cagis install re-wires it");
  // A fallback that prints something other than a deny is no fallback.
  for (const tail of [" || printf x", " || echo hi", " || true", ` || printf '%s\\n' '{"decision":"allow"}'`, " || printf '%s\\n' '{not json'"]) {
    gateWith(`${cmdLinux("approval")}${tail}`);
    d = detLinux(home);
    assert.equal(d.governed, true, tail);
    assert.match(d.problems.join("\n"), /fallback does not print a deny/, tail);
  }
  for (const tail of [FALLBACK_TAIL, ` || echo '{"decision":"deny","reason":"x"}'`, ` || printf '{"decision":"deny"}'`]) {
    gateWith(`${cmdLinux("approval")}${tail}`);
    assert.deepEqual(detLinux(home).problems, [], tail);
  }
  // A timeout the gate cannot meet fails open: under 1 s it never finishes (not governed); under 15 s it can miss
  // a slow policy call (flagged).
  gateWith(`${cmdLinux("approval")}${FALLBACK_TAIL}`, { timeout: 0.001 });
  d = detLinux(home);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /timeout/);
  gateWith(`${cmdLinux("approval")}${FALLBACK_TAIL}`, { timeout: 5 });
  d = detLinux(home);
  assert.equal(d.governed, true);
  assert.match(d.problems.join("\n"), /timeout of 5 s/);
  gateWith(`${cmdLinux("approval")}${FALLBACK_TAIL}`, { timeout: 15 });
  assert.deepEqual(detLinux(home).problems, []);
}));

test("detect: CAGIS's own hooks.json alone is not proof that Antigravity is installed", () => withHome((home) => {
  writeHooks(home, { [AG_GROUP]: agGroup(cmdLinux, "linux") });
  assert.equal(detLinux(home).installed, false);
  assert.throws(() => wireLinux(home), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED");
}));

test("detect is read-only and never throws on a hostile filesystem", () => withHome((home) => {
  installAg(home);
  const d = ag.detect({ home, env: NO_PATH, platform: "linux", readText: () => { throw new Error("EACCES"); }, exists: () => { throw new Error("EIO"); } });
  assert.equal(d.installed, false);
  const d2 = ag.detect({ home, env: NO_PATH, platform: "linux", readText: () => 42, exists: () => true });
  assert.equal(d2.installed, true);
  assert.equal(d2.governed, false);
  assert.equal(existsSync(join(home, ".gemini", "config")), false);
}));

// ---- process level: the real gate / prompt / output hooks through cagis-bin ---------------------------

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
const OFFLINE_URL = "http://127.0.0.1:9/v1/policy/evaluate";
const TEMP_HOMES = [];
after(() => {
  for (const s of [ALLOW, DENY, ASK]) s.server.close();
  for (const h of TEMP_HOMES) rmSync(h, { recursive: true, force: true });
});
const newHome = () => { const h = mkdtempSync(join(tmpdir(), "cagis-ag-proc-")); TEMP_HOMES.push(h); return h; };

function runHook(hook, { args = ["--agent", "antigravity"], env = {}, stdin, home = newHome(), policyUrl = ALLOW.url } = {}) {
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, [BIN, "hook", hook, ...args], {
      env: { ...BASE_ENV, HOME: home, USERPROFILE: home, CAGIS_EVAL_TIMEOUT_MS: "1500", CAGIS_POLICY_URL: policyUrl, ...env },
    });
    let stdout = "", stderr = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => resolve({ code, stdout, stderr, home, exitCode: code }));
    ch.stdin.end(typeof stdin === "string" ? stdin : JSON.stringify(stdin));
  });
}
const gate = (opts) => runHook("approval", opts);

test("gate: a policy DENY is Antigravity's deny (exit 0, one JSON object); ALLOW its explicit allow; ASK force_ask", async () => {
  const f = fixture("pre-tool-use-run-command");
  const deny = await gate({ stdin: f, policyUrl: DENY.url });
  assert.deepEqual({ code: deny.code, stdout: deny.stdout, stderr: deny.stderr }, { code: 0, stdout: '{"decision":"deny","reason":"server: deny"}', stderr: "" });
  assert.equal(agVerdict(deny), "deny");
  const allow = await gate({ stdin: f, policyUrl: ALLOW.url });
  assert.deepEqual({ code: allow.code, stdout: allow.stdout }, { code: 0, stdout: '{"decision":"allow"}' });
  const ask = await gate({ stdin: f, policyUrl: ASK.url });
  assert.deepEqual({ code: ask.code, stdout: ask.stdout }, { code: 0, stdout: '{"decision":"force_ask","reason":"server: ask"}' });
});

test("gate: the server sees the CANONICAL call — source antigravity, the root conversation, Bash + the command line", async () => {
  const before = ALLOW.seen.length;
  await gate({ stdin: fixture("pre-tool-use-subagent") });
  assert.deepEqual(ALLOW.seen[before], { source: "antigravity", sessionId: ROOT, cwd: "/Users/dev/project", toolName: "Bash", subject: "ls -la", risk: "low" });
  for (const [name, toolName, subject] of [["pre-tool-use-write-file", "Write", "/Users/dev/project/src/config.ts"], ["pre-tool-use-edit-file", "Edit", "/Users/dev/project/src/app.ts"],
    ["pre-tool-use-read-url-content", "WebFetch", "https://example.com/docs/install"], ["pre-tool-use-call-mcp-tool", "mcp__github__create_issue", null], ["pre-tool-use-search-web", "WebSearch", null],
    ["pre-tool-use-manage-task-send-input", "Bash", "git push origin main"], ["pre-tool-use-invoke-subagent", "Task", "Launch subagent: test runner in /Users/dev/project/packages/api"]]) {
    const n = ALLOW.seen.length;
    await gate({ stdin: fixture(name) });
    assert.equal(ALLOW.seen[n].toolName, toolName, name);
    if (subject) assert.equal(ALLOW.seen[n].subject, subject, name);
  }
});

test("gate: an Antigravity payload WITHOUT --agent (e.g. a CAGIS Claude hook brought in by `agy plugin import`) is sniffed", async () => {
  const before = DENY.seen.length;
  const r = await gate({ args: [], stdin: fixture("pre-tool-use-run-command"), policyUrl: DENY.url });
  assert.equal(r.stdout, '{"decision":"deny","reason":"server: deny"}', "Antigravity's format, not Claude's hookSpecificOutput (which Antigravity reads as no decision = allow)");
  assert.equal(DENY.seen[before].source, "antigravity");
});

test("gate offline: local policy.json rules keyed on the CANONICAL names fire for native run_command / write_file / edit_file / MCP", async () => {
  const home = newHome();
  const policy = join(home, "policy.json");
  writeFileSync(policy, JSON.stringify({
    autoDeny: { Bash: ["npm test", "^git push"], Write: ["config\\.ts$"], Edit: ["app\\.ts$"], MultiEdit: ["app\\.ts$"], mcp__github__create_issue: [".*"], Task: ["^Launch subagent"] },
    autoAllowTools: [".*"],
  }));
  for (const name of ["pre-tool-use-run-command", "pre-tool-use-write-file", "pre-tool-use-edit-file", "pre-tool-use-edit-file-multi", "pre-tool-use-call-mcp-tool", "pre-tool-use-call-mcp-tool-string-args",
    "pre-tool-use-manage-task-send-input", "pre-tool-use-invoke-subagent"]) {
    const r = await gate({ home, stdin: fixture(name), policyUrl: OFFLINE_URL, env: { CAGIS_POLICY_FILE: policy } });
    assert.equal(r.code, 0, name);
    assert.equal(JSON.parse(r.stdout).decision, "deny", `${name}: ${r.stdout}`);
    assert.match(JSON.parse(r.stdout).reason, /Auto-denied by policy/);
  }
  const ok = await gate({ home, stdin: fixture("pre-tool-use-read-file"), policyUrl: OFFLINE_URL, env: { CAGIS_POLICY_FILE: policy } });
  assert.equal(ok.stdout, '{"decision":"allow"}');
});

test("gate: a call CAGIS cannot fully read (ambiguous eager MCP name) is never auto-allowed — force_ask, audited high risk", async () => {
  const before = ALLOW.seen.length;
  const r = await gate({ stdin: fixture("pre-tool-use-mcp-eager-ambiguous"), policyUrl: ALLOW.url });
  assert.equal(JSON.parse(r.stdout).decision, "force_ask");
  assert.match(JSON.parse(r.stdout).reason, /ambiguous/);
  assert.equal(ALLOW.seen[before].risk, "high");
  const denyOnly = await gate({ stdin: fixture("pre-tool-use-mcp-eager-ambiguous"), policyUrl: ALLOW.url, env: { CAGIS_DENY_ONLY: "1" } });
  assert.equal(JSON.parse(denyOnly.stdout).decision, "deny");
});

test("gate: a PreToolUse payload with no readable toolCall.name is never auto-allowed (server allow → force_ask, high risk)", async () => {
  const f = fixture("pre-tool-use-run-command");
  for (const stdin of [fixture("pre-tool-use-missing-fields"), { ...f, toolCall: undefined, tool_call: f.toolCall }, { ...f, toolCall: { args: f.toolCall.args } }, { ...f, toolCall: { name: 42, args: f.toolCall.args } }]) {
    const before = ALLOW.seen.length;
    const r = await gate({ stdin, policyUrl: ALLOW.url });
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.stdout).decision, "force_ask", r.stdout);
    assert.match(JSON.parse(r.stdout).reason, /toolCall/);
    assert.equal(ALLOW.seen[before].risk, "high");
  }
});

test("gate: an unsandboxed run_command (BypassSandbox) is never auto-allowed — the server's allow becomes force_ask", async () => {
  const r = await gate({ stdin: fixture("pre-tool-use-run-command-daemon-unsandboxed"), policyUrl: ALLOW.url });
  assert.equal(JSON.parse(r.stdout).decision, "force_ask");
  assert.match(JSON.parse(r.stdout).reason, /sandbox/i);
});

test("gate: garbage stdin → force_ask (deny under CAGIS_DENY_ONLY); an internal error → deny with EXIT 0 (exit 2 would fail open)", async () => {
  const before = ALLOW.seen.length;
  const garbage = await gate({ stdin: "{not json" });
  assert.equal(garbage.code, 0);
  assert.equal(JSON.parse(garbage.stdout).decision, "force_ask");
  assert.equal(ALLOW.seen.length, before, "not evaluated");
  assert.equal(JSON.parse((await gate({ stdin: "{not json", env: { CAGIS_DENY_ONLY: "1" } })).stdout).decision, "deny");
  const home = newHome();
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(join(home, ".cagis", "custom-detectors.json"), JSON.stringify({ not: "a list" }));
  const err = await gate({ home, stdin: fixture("pre-tool-use-run-command") });
  assert.equal(err.code, 0);
  assert.equal(agVerdict(err), "deny");
  assert.match(JSON.parse(err.stdout).reason, /hook error/);
});

// The command line wire() writes, run the way Antigravity runs it (`sh -c`), with the payload on stdin. Async: the
// mock policy server lives in this process, so a blocking spawnSync would starve it.
function runWired(command, { stdin, policyUrl = ALLOW.url, home = newHome() } = {}) {
  return new Promise((resolve) => {
    const ch = spawn("/bin/sh", ["-c", command], {
      env: { ...BASE_ENV, HOME: home, USERPROFILE: home, CAGIS_EVAL_TIMEOUT_MS: "1500", CAGIS_POLICY_URL: policyUrl },
    });
    let stdout = "", stderr = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => resolve({ stdout, stderr, exitCode: code }));
    ch.stdin.end(JSON.stringify(stdin));
  });
}

test("the WIRED gate command runs under sh: deny → deny, allow → allow; a missing runtime or cagis-bin → the fallback DENY (exit 0)", { skip: !POSIX }, async () => {
  const home = newHome();
  installAg(home);
  const f = fixture("pre-tool-use-run-command");
  // A fresh file each time: a re-wire deliberately keeps a node runtime that is already wired and still runs.
  const cmdOf = (opts) => { rmSync(hooksFile(home), { force: true }); wireLinux(home, opts); return readJson(hooksFile(home))[AG_GROUP].PreToolUse[0].hooks[0].command; };
  const real = cmdOf({});
  const denied = await runWired(real, { stdin: f, policyUrl: DENY.url });
  assert.deepEqual([denied.exitCode, JSON.parse(denied.stdout)], [0, { decision: "deny", reason: "server: deny" }]);
  assert.equal((await runWired(real, { stdin: f })).stdout, '{"decision":"allow"}');
  for (const opts of [{ nodePath: join(home, "no-such-node") }, { cliDir: join(home, "no-such-cli") }]) {
    const r = await runWired(cmdOf(opts), { stdin: f });
    assert.equal(r.exitCode, 0, JSON.stringify(opts));
    assert.equal(agVerdict(r), "deny", `${JSON.stringify(opts)}: ${r.stdout}`);
    assert.equal(r.stdout.trim(), FALLBACK_DENY_JSON, "exactly one JSON object");
  }
});

test("prompt hook: a secret in lastUserInput terminates the turn — on the first invocation AND on a resumed conversation's (invocationNum 7)", async () => {
  for (const name of ["pre-invocation-first", "pre-invocation-resumed", "pre-invocation-later"]) {
    const r = await runHook("prompt", { stdin: { ...fixture(name), lastUserInput: `deploy with ${KEY} please` } });
    assert.equal(r.code, 0, name);
    const o = JSON.parse(r.stdout);
    assert.equal(o.terminationBehavior, "terminate", name);
    assert.match(o.injectSteps[0].errorMessage.userMessage, /CAGIS DLP blocked this prompt/);
    assert.doesNotMatch(r.stdout, new RegExp(KEY), "the secret is not echoed back");
  }
  const clean = await runHook("prompt", { stdin: fixture("pre-invocation-resumed") });
  assert.deepEqual({ code: clean.code, stdout: clean.stdout }, { code: 0, stdout: "{}" }, "a clean prompt: exactly {} (no decision), never empty output");
});

test("output hook: a secret in a tool result is replaced via overwriteResult (tokenized into the session vault)", async () => {
  const home = newHome();
  const payload = { ...fixture("post-tool-use-run-command"), result: `AWS_ACCESS_KEY_ID=${KEY}\nok\n` };
  const r = await runHook("output", { stdin: payload, home });
  assert.equal(r.code, 0);
  const o = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(o), ["overwriteResult"]);
  assert.doesNotMatch(o.overwriteResult, new RegExp(KEY));
  assert.match(o.overwriteResult, /CGS_[0-9a-f]{10}/);
  assert.match(o.overwriteResult, /CAGIS DLP removed sensitive content/);
  assert.ok(existsSync(join(home, ".cagis", "vault", `${ROOT}.json`)), "vault keyed on the root conversation");
  const clean = await runHook("output", { stdin: fixture("post-tool-use-run-command") });
  assert.deepEqual({ code: clean.code, stdout: clean.stdout }, { code: 0, stdout: "{}" }, "nothing to redact: exactly {} (output unchanged)");
});
