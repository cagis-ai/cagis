// agent-cline.mjs — the Cline adapter: native tool → canonical mapping (fixtures in fixtures/agents/cline,
// synthetic-from-docs), the {cancel, errorMessage} render, the per-event sh wrappers wire() writes into
// ~/Documents/Cline/Hooks (and the Linux extension's XDG Documents dir), unwire, detect, and the approval
// gate end to end through cagis-bin and through the written wrapper. Every spawned child gets a throwaway
// HOME and no inherited CAGIS_* variable.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, readdirSync, rmSync, chmodSync, symlinkSync, unlinkSync, realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { tempHomes } from "./fixtures/temp-homes.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import cline from "./agent-cline.mjs";
import { degradeApproval, DENY_ONLY_SUFFIX, isCagisCommand } from "./adapter-kit.mjs";
import { hookCommandPaths } from "./hook-io.mjs";
import { resolveAgent } from "./agent-registry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "cagis-bin.mjs");
const NODE = process.execPath;
const FIX = join(HERE, "fixtures", "agents", "cline");
const fx = (name) => JSON.parse(readFileSync(join(FIX, `${name}.json`), "utf8"));
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CAGIS_")));
const CAPS = cline.caps.approval;

// Each throwaway HOME is removed when this test process exits (fixtures/temp-homes.mjs). A top-level after() ran
// before the tests registered after this file's top-level await, and left their homes behind.
const tempHome = tempHomes("cagis-cline-");
const newHome = (installed = true) => {
  const h = tempHome();
  if (installed) mkdirSync(join(h, ".cline"), { recursive: true });
  return h;
};

const hooksDir = (home) => join(home, "Documents", "Cline", "Hooks");
const EVENTS = ["PreToolUse", "UserPromptSubmit", "TaskStart"];
const CMD_LINE = /^cagis_hook\(\) \{ (.*); \}$/m;
const cmdOf = (text) => (String(text).match(CMD_LINE) || [])[1] ?? null;
// Deterministic wiring context: no PATH lookups, the host's platform (the wrappers are executed below).
const HOST = process.platform === "win32" ? "linux" : process.platform;
const wireCtx = (home, extra = {}) => ({ home, cliDir: HERE, env: { PATH: "" }, platform: HOST, nodePath: NODE, ...extra });

// Cline validates hook stdout by hand: a JSON object whose only keys are cancel (boolean, required),
// contextModification and errorMessage (strings). Anything else is invalid — and invalid fails OPEN.
function clineAccepts(stdout) {
  let o;
  try { o = JSON.parse(stdout); } catch { return false; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return false;
  if (typeof o.cancel !== "boolean") return false;
  for (const [k, v] of Object.entries(o)) {
    if (!["cancel", "contextModification", "errorMessage"].includes(k)) return false;
    if (k !== "cancel" && typeof v !== "string") return false;
  }
  return true;
}

// ---- identity & capabilities -----------------------------------------------------------------------

test("identity: beta, deny-only gate, prompt block, no output rewrite, no sniff", () => {
  assert.equal(cline.id, "cline");
  assert.equal(cline.label, "Cline");
  assert.equal(cline.status, "beta");
  assert.deepEqual(cline.caps, { approval: { ask: false, updatedInput: false, channel: "json", timeoutMs: 30000, readOnly: ["read_file", "read_files", "search_codebase", "search_files"] }, prompt: { block: true }, output: null });
  // Cline only ever runs the hook files in its own hook directories, so a payload never needs sniffing —
  // and a Cline payload without --agent is never mistaken for Cline (it falls to the default).
  assert.equal("sniff" in cline, false);
  for (const name of readdirSync(FIX).filter((f) => f.endsWith(".json"))) {
    assert.notEqual(resolveAgent({ args: [], env: {}, payload: JSON.parse(readFileSync(join(FIX, name), "utf8")) }).id, "cline", name);
  }
});

test("docs: one honest coverage line, limits, minVersion and a capture snippet", () => {
  assert.equal(typeof cline.docs.coverage, "string");
  assert.ok(cline.docs.coverage.trim() && !cline.docs.coverage.includes("\n"));
  assert.match(cline.docs.coverage, /cancels the whole task/);
  assert.ok(Array.isArray(cline.docs.limits) && cline.docs.limits.length >= 8);
  for (const l of cline.docs.limits) assert.ok(typeof l === "string" && l.trim());
  assert.match(cline.docs.limits.join("\n"), /whole task/);
  assert.match(cline.docs.limits.join("\n"), /Windows/);
  assert.match(cline.docs.limits.join("\n"), /runs the tool/i);
  assert.match(cline.docs.minVersion, /3\.36/);
  assert.match(cline.docs.capture, /hook capture --agent cline --event PreToolUse/);
  assert.match(cline.docs.capture, /cagis-managed: cline/);
});

// ---- toCanonical through parse (the fixtures) ------------------------------------------------------

const SDK_ROOT = "/home/dev/acme-app";
const EXT_ROOT = "/Users/dev/acme-app";
const MAPPED = [
  ["pre-tool-use-run-commands-sdk", "Bash", { command: "npm test\ngit status --short" }],
  ["pre-tool-use-run-commands-extension", "Bash", { command: "npm run build" }],
  ["pre-tool-use-run-commands-structured", "Bash", { command: "git commit -m 'fix: it'\\''s done'" }],
  ["pre-tool-use-string-input-sdk", "Bash", { command: "ls -la" }],
  ["pre-tool-use-legacy-execute-command", "Bash", { command: "rm -rf build" }],
  ["pre-tool-use-editor-replace", "Edit", { file_path: `${EXT_ROOT}/src/app.ts`, old_string: "const a = 1;", new_string: "const a = 2;" }],
  ["pre-tool-use-editor-create", "Write", { file_path: `${SDK_ROOT}/.env.example`, content: "API_URL=http://localhost\n" }],
  ["pre-tool-use-editor-insert", "Edit", { file_path: `${EXT_ROOT}/README.md`, old_string: "", new_string: "## Setup" }],
  ["pre-tool-use-unicode", "Write", { file_path: `${EXT_ROOT}/docs/日本語/naïve 🚀.md`, content: "Grüße — 你好 🚀" }],
  ["pre-tool-use-legacy-write-to-file", "Write", { file_path: `${EXT_ROOT}/notes/todo.md`, content: "- ship it" }],
  ["pre-tool-use-legacy-replace-in-file", "Edit", { file_path: `${EXT_ROOT}/src/x.ts`, old_string: "", new_string: "------- SEARCH\na\n=======\nb\n+++++++ REPLACE" }],
  ["pre-tool-use-apply-patch", "MultiEdit", {
    file_path: [`${SDK_ROOT}/docs/new.md`, `${SDK_ROOT}/src/a.ts`, `${SDK_ROOT}/src/b.ts`, `${SDK_ROOT}/tmp/old.txt`].join("\n"),
    edits: [
      { old_string: "", new_string: "*** Add File: docs/new.md\n+# New" },
      { old_string: "", new_string: "*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n-old\n+new" },
      { old_string: "", new_string: "*** Delete File: tmp/old.txt" },
    ],
  }],
  ["pre-tool-use-read-files", "Read", { file_path: `${SDK_ROOT}/src/a.ts\n/etc/hosts` }],
  ["pre-tool-use-search-codebase", "Grep", { pattern: "TODO\nFIXME" }],
  ["pre-tool-use-fetch-web-content", "WebFetch", { url: "https://docs.example.com/api", prompt: "Summarize the auth section" }],
  ["pre-tool-use-mcp", "mcp__github__create_issue", { owner: "acme", repo: "app", title: "Bug" }],
  ["pre-tool-use-legacy-use-mcp-tool", "mcp__github__create_issue", { title: "Bug" }],
  ["pre-tool-use-skills", "Skill", { skill: "pdf", args: "report.pdf" }],
  ["pre-tool-use-unknown-tool", "ask_question", { question: "Which database?", options: ["postgres", "mysql"] }],
  // OpenAI strict mode sends every optional as null and the extension stringifies it to "null": still a create.
  ["pre-tool-use-editor-create-nulls-extension", "Write", { file_path: `${EXT_ROOT}/config/app.yml`, content: "port: 8080\n" }],
  ["pre-tool-use-legacy-new-rule", "Write", { file_path: `${EXT_ROOT}/.clinerules/team-style.md`, content: "Always run the linter before committing." }],
  ["pre-tool-use-spawn-agent", "Task", { description: "Review src/auth for injection bugs", prompt: "You are a careful security reviewer.\n\nReview src/auth for injection bugs", subagent_type: "spawn_agent" }],
  ["pre-tool-use-legacy-use-subagents", "Task", { description: "Find every TODO in src\nList the failing tests", prompt: "Find every TODO in src\n\nList the failing tests", subagent_type: "use_subagents" }],
];

for (const [name, toolName, toolInput] of MAPPED) {
  test(`parse(approval) ${name} → ${toolName}, fully interpreted`, () => {
    const p = fx(name);
    const ev = cline.parse("approval", p);
    assert.equal(ev.agent, "cline");
    assert.equal(ev.hook, "approval");
    assert.equal(ev.toolName, toolName);
    assert.deepEqual(ev.toolInput, toolInput);
    assert.equal("parseProblem" in ev, false, ev.parseProblem);
    const sdkShape = "tool_call" in p;
    assert.equal(ev.sessionId, sdkShape ? "sess_4c2f80" : "1766311190000", "rootSessionId (SDK), else taskId");
    assert.equal(ev.cwd, sdkShape ? SDK_ROOT : EXT_ROOT);
    assert.equal(ev.rawToolName, sdkShape ? p.tool_call.name : p.preToolUse.toolName);
    assert.deepEqual(ev.rawToolInput, sdkShape ? p.tool_call.input : p.preToolUse.parameters);
    assert.equal(ev.raw, p);
    for (const k of ["prompt", "toolResponse", "toolResponseText", "transcriptPath"]) assert.equal(ev[k], null, k);
    assert.equal(ev.isError, false);
  });
}

const PROBLEMS = [
  ["pre-tool-use-string-input-extension", "Bash", /no command/],
  ["pre-tool-use-fetch-web-content-multi", "WebFetch", /2 URLs/],
  ["pre-tool-use-mcp-hashed", "mcp__my_company_kb__search_1a2b3c4d", /shortened or sanitized/],
  ["pre-tool-use-name-mismatch", "Read", /two different tools/],
  ["pre-tool-use-missing-fields", "unknown", /names no tool/],
  ["pre-tool-use-odd-types", "42", /not a string/],
  // The extension drops a bare-string patch (toStringRecord → {}), or omits the empty parameters entirely.
  ["pre-tool-use-apply-patch-string-extension", "MultiEdit", /no patch text/],
  ["pre-tool-use-apply-patch-no-parameters", "MultiEdit", /no patch text/],
  ["pre-tool-use-mcp-long-server", "acme-internal-knowledge-base-production-eu-west-1-prima_8a389cd5", /shortened or sanitized/],
  ["pre-tool-use-mcp-server-named-mcp", "mcp__mcp__github__create_issue", /ambiguous/],
];
for (const [name, toolName, problem] of PROBLEMS) {
  test(`parse(approval) ${name} → ${toolName} with a parseProblem (never auto-allowed)`, () => {
    const ev = cline.parse("approval", fx(name));
    assert.equal(ev.toolName, toolName);
    assert.match(ev.parseProblem, problem);
    assert.ok(ev.toolInput !== null && ev.toolInput !== undefined);
    assert.ok(ev.sessionId && ev.sessionId !== "default");
  });
}

// Cline's mapParams (CLI + SDK): strings kept, every other value JSON-stringified, a non-object input → {}.
const mapParams = (input) => (!input || typeof input !== "object" ? {} : Object.fromEntries(Object.entries(input).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])));
const sdkFixtures = () => readdirSync(FIX).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).filter((n) => "tool_call" in fx(n));

test("fixtures: every CLI payload carries preToolUse.parameters exactly as Cline's mapParams builds them", () => {
  for (const name of sdkFixtures()) {
    const p = fx(name);
    if (name === "pre-tool-use-name-mismatch") { assert.ok(Object.values(p.preToolUse.parameters).every((v) => typeof v === "string"), name); continue; }
    assert.deepEqual(p.preToolUse.parameters, mapParams(p.tool_call.input), name);
  }
});

test("parse: the CLI's stringified preToolUse.parameters alone (no tool_call) canonicalizes the same way", () => {
  const checked = [];
  for (const name of sdkFixtures()) {
    const p = fx(name);
    // A non-object input is lost by mapParams (→ {}), and an unmapped tool keeps its raw, now-stringified input.
    if (!p.tool_call.input || typeof p.tool_call.input !== "object" || Array.isArray(p.tool_call.input)) continue;
    if (["pre-tool-use-name-mismatch", "pre-tool-use-unknown-tool"].includes(name)) continue;
    const full = cline.parse("approval", p);
    const { tool_call: _dropped, ...paramsOnly } = p;
    const alone = cline.parse("approval", paramsOnly);
    assert.equal(alone.toolName, full.toolName, name);
    assert.deepEqual(alone.toolInput, full.toolInput, name);
    assert.equal("parseProblem" in alone, "parseProblem" in full, name);
    checked.push(name);
  }
  assert.ok(checked.length >= 10, `only ${checked.length} CLI fixtures checked`);
  // The bare-string input the CLI's mapParams drops is a problem on the parameters path (never auto-allowed).
  const { tool_call: _gone, ...stringInput } = fx("pre-tool-use-string-input-sdk");
  assert.match(cline.parse("approval", stringInput).parseProblem, /no command/);
});

// The CLI reports the git toplevel as workspaceRoots[0] but its tools resolve relative paths against the session
// cwd (the hook process's cwd). When the hook runs inside the workspace but below its root, a relative path is
// evaluated against BOTH, so an anchored path rule cannot be stepped around by running `cline` in a subdirectory.
test("parse: a CLI relative path is resolved against the workspace root AND the session cwd below it", () => {
  const sub = `${SDK_ROOT}/packages/web`;
  const patch = cline.parse("approval", fx("pre-tool-use-apply-patch"), { processCwd: sub });
  assert.deepEqual(patch.toolInput.file_path.split("\n"), [
    `${SDK_ROOT}/docs/new.md`, `${sub}/docs/new.md`, `${SDK_ROOT}/src/a.ts`, `${sub}/src/a.ts`,
    `${SDK_ROOT}/src/b.ts`, `${sub}/src/b.ts`, `${SDK_ROOT}/tmp/old.txt`, `${sub}/tmp/old.txt`,
  ]);
  assert.equal(patch.cwd, SDK_ROOT, "the reported cwd stays the workspace root");
  assert.equal("parseProblem" in patch, false);
  const read = cline.parse("approval", fx("pre-tool-use-read-files"), { processCwd: sub });
  assert.equal(read.toolInput.file_path, `${SDK_ROOT}/src/a.ts\n${sub}/src/a.ts\n/etc/hosts`, "an absolute path resolves once");
  const rel = { ...fx("pre-tool-use-editor-create"), tool_call: { id: "c", name: "editor", input: { path: ".env", new_text: "X=1" } } };
  assert.deepEqual(cline.parse("approval", rel, { processCwd: sub }).toolInput, { file_path: `${SDK_ROOT}/.env\n${sub}/.env`, content: "X=1" });
  // The session cwd is always inside the git toplevel: a hook cwd elsewhere is not the tools' cwd, so it is ignored —
  // as is one equal to the root (one resolution) and the extension's payload (its hooks run at the workspace root).
  for (const processCwd of ["/", "/home/dev/other-app", "/home/dev/acme-app-2", SDK_ROOT, "relative/dir", ""]) {
    assert.deepEqual(cline.parse("approval", rel, { processCwd }).toolInput.file_path, `${SDK_ROOT}/.env`, processCwd);
  }
  assert.equal(cline.parse("approval", fx("pre-tool-use-editor-replace"), { processCwd: `${EXT_ROOT}/src` }).toolInput.file_path, `${EXT_ROOT}/src/app.ts`);
});

test("parse: the multi-URL fetch keeps every URL and prompt visible to the rules and DLP", () => {
  assert.deepEqual(cline.parse("approval", fx("pre-tool-use-fetch-web-content-multi")).toolInput, { url: "https://a.example.com\nhttps://b.example.net/x", prompt: "p1\np2" });
});

test("parse: odd payloads → anon session, no cwd, never throws", () => {
  const ev = cline.parse("approval", fx("pre-tool-use-odd-types"));
  assert.match(ev.sessionId, /^anon-[0-9a-f]{24}$/);
  assert.equal(ev.cwd, null);
  assert.equal(ev.toolInput, "x");
  for (const hook of ["approval", "prompt", "output", "usage", "inventory", "session-end", "forensic", "capture"]) {
    for (const p of [undefined, null, 0, "s", [], {}, { workspaceRoots: [7, { path: "/r" }] }, { tool_call: "x", preToolUse: [] }, { tool_call: { name: "" } }, { sessionContext: { rootSessionId: "" }, taskId: 5 }]) {
      const e = cline.parse(hook, p);
      assert.equal(typeof e.toolName, "string");
      assert.ok(e.toolName);
      assert.ok(e.sessionId && e.sessionId !== "default");
    }
  }
  assert.equal(cline.parse("approval", { workspaceRoots: [7, { path: "/r" }] }).cwd, "/r", "a {path} root is read too");
  assert.equal(cline.parse("approval", { sessionContext: { rootSessionId: "" }, taskId: 5 }).sessionId, "5");
});

test("parse: prompt (extension and SDK), task start and post-tool-use payloads", () => {
  const p1 = cline.parse("prompt", fx("user-prompt-submit"));
  assert.equal(p1.prompt, "Refactor the login flow — keep the API stable");
  assert.equal(p1.sessionId, "1766311190000");
  assert.equal(p1.toolName, "unknown");
  assert.equal("parseProblem" in p1, false, "a prompt event carries no tool, and that is no problem");
  assert.equal(cline.parse("prompt", fx("user-prompt-submit-sdk")).prompt, "Add a health check endpoint");
  assert.equal(cline.parse("prompt", fx("user-prompt-submit-sdk")).sessionId, "sess_4c2f80");
  const start = cline.parse("inventory", fx("task-start"));
  assert.equal(start.cwd, EXT_ROOT);
  assert.equal(start.prompt, null);
  const post = cline.parse("output", fx("post-tool-use"));
  assert.equal(post.toolName, "Bash");
  assert.deepEqual(post.toolInput, { command: "npm test" });
  assert.equal(post.toolResponse, "3 passing (812ms)");
  assert.equal(post.toolResponseText, "3 passing (812ms)");
  assert.equal(post.isError, false);
  const failed = cline.parse("output", fx("post-tool-use-failure"));
  assert.equal(failed.isError, true);
  assert.equal(failed.toolName, "Edit");
  // SDK tool_result record (shape unverified): used when no postToolUse.result string is present.
  const sdkResult = cline.parse("output", { tool_result: { id: "c1", output: "ok" } });
  assert.deepEqual(sdkResult.toolResponse, { id: "c1", output: "ok" });
  assert.equal(sdkResult.toolResponseText, '{"id":"c1","output":"ok"}');
});

test("parse(approval) on a non-tool payload (a mis-wired event) is a parse problem → never allowed", () => {
  for (const name of ["user-prompt-submit", "task-start"]) assert.match(cline.parse("approval", fx(name)).parseProblem, /names no tool/, name);
});

// ---- toCanonical directly: the branches the fixtures do not reach --------------------------------

test("toCanonical: run_commands / execute_command input forms", () => {
  const bash = (input) => cline.toCanonical("run_commands", input);
  assert.deepEqual(bash({ command: "ls" }), { toolName: "Bash", toolInput: { command: "ls" } });
  assert.deepEqual(bash({ cmd: "pwd" }), { toolName: "Bash", toolInput: { command: "pwd" } });
  assert.deepEqual(bash(["a", "b"]), { toolName: "Bash", toolInput: { command: "a\nb" } });
  assert.deepEqual(bash({ commands: "make" }), { toolName: "Bash", toolInput: { command: "make" } });
  assert.deepEqual(bash({ commands: { command: "git", args: ["status"] } }), { toolName: "Bash", toolInput: { command: "git status" } });
  assert.deepEqual(bash({ commands: [{ command: "echo", args: '["a b", 2, "$HOME"]' }] }), { toolName: "Bash", toolInput: { command: "echo 'a b' 2 '$HOME'" } });
  assert.deepEqual(bash({ commands: [{ command: "echo", args: [""] }] }), { toolName: "Bash", toolInput: { command: "echo ''" } });
  assert.deepEqual(bash({ command: "git", args: null }), { toolName: "Bash", toolInput: { command: "git" } });
  assert.deepEqual(cline.toCanonical("execute_command", { command: "id", requires_approval: false }), { toolName: "Bash", toolInput: { command: "id" } });
  assert.deepEqual(bash("[not json"), { toolName: "Bash", toolInput: { command: "[not json" } });
  for (const bad of [{ commands: [1] }, { commands: [] }, { commands: [{ command: "x", args: { a: 1 } }] }, { commands: 7 }, {}, null, 5, { other: "x" }]) {
    const c = bash(bad);
    assert.equal(c.toolName, "Bash");
    assert.equal(typeof c.toolInput.command, "string");
    assert.match(c.problem, /command/, JSON.stringify(bad));
  }
  // What could not be read stays visible to DLP and the rules.
  assert.match(bash({ commands: ["ok", { weird: "value" }] }).toolInput.command, /^ok\n.*weird/s);
});

test("toCanonical: editor / file tools / read / search / fetch / skills edge cases", () => {
  assert.match(cline.toCanonical("editor", { new_text: "x" }).problem, /no file path/);
  assert.deepEqual(cline.toCanonical("editor", { filePath: "a.txt", new_text: "x", old_text: "y" }), { toolName: "Edit", toolInput: { file_path: "a.txt", old_string: "y", new_string: "x" } });
  assert.deepEqual(cline.toCanonical("editor", { file_path: "/a", insert_line: 0 }), { toolName: "Edit", toolInput: { file_path: "/a", old_string: "", new_string: "" } });
  assert.deepEqual(cline.toCanonical("editor", "nope"), { toolName: "Write", toolInput: { file_path: "", content: "" }, problem: "could not read this editor call: no file path" });
  assert.match(cline.toCanonical("write_to_file", {}).problem, /no file path/);
  assert.match(cline.toCanonical("replace_in_file", { diff: "d" }).problem, /no file path/);
  assert.deepEqual(cline.toCanonical("read_file", { path: "a" }, "/r"), { toolName: "Read", toolInput: { file_path: "/r/a" } });
  assert.deepEqual(cline.toCanonical("read_files", "a.txt", "C:\\work"), { toolName: "Read", toolInput: { file_path: "C:\\work\\a.txt" } });
  assert.deepEqual(cline.toCanonical("read_files", '["x","y"]'), { toolName: "Read", toolInput: { file_path: "x\ny" } });
  assert.deepEqual(cline.toCanonical("read_files", { file_paths: ["x"], paths: "y" }), { toolName: "Read", toolInput: { file_path: "x\ny" } });
  assert.deepEqual(cline.toCanonical("read_files", { files: "[{\"file_path\":\"z\"}]" }), { toolName: "Read", toolInput: { file_path: "z" } });
  assert.deepEqual(cline.toCanonical("read_files", [["n"], { filePath: "m" }]), { toolName: "Read", toolInput: { file_path: "n\nm" } });
  for (const bad of [{}, { files: [] }, { files: [7] }, 3]) assert.match(cline.toCanonical("read_files", bad).problem, /no file path|could not read/, JSON.stringify(bad));
  assert.deepEqual(cline.toCanonical("search_codebase", "needle"), { toolName: "Grep", toolInput: { pattern: "needle" } });
  assert.deepEqual(cline.toCanonical("search_codebase", ["a", "b"]), { toolName: "Grep", toolInput: { pattern: "a\nb" } });
  assert.deepEqual(cline.toCanonical("search_files", { path: "src", regex: "TODO", file_pattern: "*.ts" }, "/r"), { toolName: "Grep", toolInput: { pattern: "TODO", path: "/r/src", glob: "*.ts" } });
  assert.match(cline.toCanonical("search_codebase", { queries: [] }).problem, /no search query/);
  assert.match(cline.toCanonical("search_files", {}).problem, /no search query/);
  assert.deepEqual(cline.toCanonical("web_fetch", { url: "https://x.example" }), { toolName: "WebFetch", toolInput: { url: "https://x.example", prompt: "" } });
  assert.deepEqual(cline.toCanonical("fetch_web_content", { requests: '[{"url":"https://y.example"}]' }), { toolName: "WebFetch", toolInput: { url: "https://y.example", prompt: "" } });
  assert.deepEqual(cline.toCanonical("fetch_web_content", { requests: ["https://z.example"] }), { toolName: "WebFetch", toolInput: { url: "https://z.example", prompt: "" } });
  assert.match(cline.toCanonical("fetch_web_content", { requests: [] }).problem, /no URL/);
  assert.match(cline.toCanonical("fetch_web_content", { requests: [{ prompt: "p" }] }).problem, /no URL/);
  assert.deepEqual(cline.toCanonical("use_skill", { skill_name: "docx" }), { toolName: "Skill", toolInput: { skill: "docx", args: "" } });
  assert.match(cline.toCanonical("skills", {}).problem, /no skill/);
});

test("toCanonical: apply_patch it cannot fully read carries a problem; relative paths stay relative without a cwd", () => {
  const plain = cline.toCanonical("apply_patch", "*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch");
  assert.deepEqual(plain, { toolName: "MultiEdit", toolInput: { file_path: "a.txt", edits: [{ old_string: "", new_string: "*** Add File: a.txt\n+x" }] } });
  assert.match(cline.toCanonical("apply_patch", { input: "just some text" }).problem, /no file section/);
  assert.match(cline.toCanonical("apply_patch", { input: "*** Begin Patch\n*** Add File: \n*** End Patch" }).problem, /names no path/);
  assert.match(cline.toCanonical("apply_patch", { input: "*** Begin Patch\n*** add file: x\n*** End Patch" }).problem, /header-like/);
  assert.match(cline.toCanonical("apply_patch", { input: "*** Begin Patch\n*** Add File: a\u0007b\n*** End Patch" }).problem, /control character/);
  assert.match(cline.toCanonical("apply_patch", { patch: 7 }).problem, /no file section|could not read/);
  const crlf = cline.toCanonical("apply_patch", { input: "*** Begin Patch\r\n  *** Update File: w.txt\r\n-a\r\n+b\r\n*** End Patch\r\n" }, "/r");
  assert.equal(crlf.toolInput.file_path, "/r/w.txt");
  assert.equal(crlf.problem, undefined);
});

test("toCanonical: an apply_patch with no patch text at all is a problem (the extension drops a bare-string patch)", () => {
  for (const input of [{}, null, undefined, "", "   \n", { input: "" }, { input: "  " }, { patch: "" }]) {
    const c = cline.toCanonical("apply_patch", input);
    assert.equal(c.toolName, "MultiEdit", JSON.stringify(input));
    assert.match(c.problem, /no patch text/, JSON.stringify(input));
    assert.deepEqual(c.toolInput, { file_path: "", edits: [{ old_string: "", new_string: "" }] });
  }
});

test("toCanonical: editor optionals sent as null (raw, or stringified to \"null\" by the extension) are absent", () => {
  const ed = (input) => cline.toCanonical("editor", input, "/r");
  const create = { toolName: "Write", toolInput: { file_path: "/r/a.yml", content: "x" } };
  assert.deepEqual(ed({ path: "a.yml", old_text: null, new_text: "x", insert_line: null }), create);
  assert.deepEqual(ed({ path: "a.yml", old_text: "null", new_text: "x", insert_line: "null" }), create);
  assert.deepEqual(ed({ path: "a.yml", old_text: "null", new_text: "x" }), create, "never a literal old_string \"null\"");
  assert.deepEqual(ed({ path: "a.yml", new_text: "x", insert_line: "" }), create);
  assert.deepEqual(ed({ path: "a.yml", old_text: "y", new_text: "x", insert_line: "null" }), { toolName: "Edit", toolInput: { file_path: "/r/a.yml", old_string: "y", new_string: "x" } });
  assert.deepEqual(ed({ path: "a.yml", old_text: "null", new_text: "x", insert_line: "3" }), { toolName: "Edit", toolInput: { file_path: "/r/a.yml", old_string: "", new_string: "x" } });
  // Other nullable optionals: skills.args, a structured command's args.
  assert.deepEqual(cline.toCanonical("skills", { skill: "pdf", args: "null" }), { toolName: "Skill", toolInput: { skill: "pdf", args: "" } });
  assert.deepEqual(cline.toCanonical("skills", { skill: "pdf", args: null }), { toolName: "Skill", toolInput: { skill: "pdf", args: "" } });
  assert.deepEqual(cline.toCanonical("run_commands", { command: "ls", args: "null" }), { toolName: "Bash", toolInput: { command: "ls" } });
});

test("toCanonical: v3 new_rule is a Write; every v3 file tool also reads absolutePath", () => {
  assert.deepEqual(cline.toCanonical("new_rule", { path: ".clinerules/x.md", content: "RULE TEXT" }, "/repo"), { toolName: "Write", toolInput: { file_path: "/repo/.clinerules/x.md", content: "RULE TEXT" } });
  assert.deepEqual(cline.toCanonical("new_rule", { absolutePath: "/repo/.clinerules/y.md", content: "R" }), { toolName: "Write", toolInput: { file_path: "/repo/.clinerules/y.md", content: "R" } });
  assert.match(cline.toCanonical("new_rule", { content: "R" }).problem, /no file path/);
  assert.deepEqual(cline.toCanonical("write_to_file", { absolutePath: "/abs/a.md", content: "c" }), { toolName: "Write", toolInput: { file_path: "/abs/a.md", content: "c" } });
  assert.deepEqual(cline.toCanonical("replace_in_file", { absolutePath: "/abs/a.md", diff: "d" }), { toolName: "Edit", toolInput: { file_path: "/abs/a.md", old_string: "", new_string: "d" } });
  // Cline reads `path || absolutePath`: path wins when both are present.
  assert.equal(cline.toCanonical("write_to_file", { path: "/p", absolutePath: "/q", content: "c" }).toolInput.file_path, "/p");
});

test("toCanonical: sub-agent launches (SDK spawn_agent / team / configured agents, v3 use_subagents) → Task", () => {
  const task = (description, prompt, subagent_type) => ({ toolName: "Task", toolInput: { description, prompt, subagent_type } });
  assert.deepEqual(cline.toCanonical("spawn_agent", { task: "do x" }), task("do x", "do x", "spawn_agent"));
  assert.deepEqual(cline.toCanonical("use_subagents", { prompt: "one" }), task("one", "one", "use_subagents"));
  assert.deepEqual(cline.toCanonical("use_subagents", { prompt_1: " a ", prompt_3: "c", prompt_2: "" }), task("a\nc", "a\n\nc", "use_subagents"));
  assert.deepEqual(cline.toCanonical("use_subagent_reviewer", { prompt: "review it" }), task("review it", "review it", "reviewer"));
  assert.deepEqual(cline.toCanonical("subagent_code_reviewer", { prompt: "review it" }), task("review it", "review it", "code_reviewer"));
  assert.deepEqual(cline.toCanonical("team_spawn_teammate", { agentId: "qa", rolePrompt: "You test things" }), task("You test things", "You test things", "qa"));
  assert.deepEqual(cline.toCanonical("team_run_task", { agentId: "qa", task: "run the suite", runMode: "sync" }), task("run the suite", "run the suite", "qa"));
  for (const [n, i] of [["spawn_agent", { systemPrompt: "s" }], ["use_subagents", {}], ["use_subagents", { prompt_1: "  " }], ["subagent_x", {}], ["team_run_task", { agentId: "qa" }], ["team_spawn_teammate", { rolePrompt: "r" }], ["spawn_agent", "do it"]]) {
    const c = cline.toCanonical(n, i);
    assert.equal(c.toolName, "Task", n);
    assert.match(c.problem, /no task text|no sub-agent/, `${n} ${JSON.stringify(i)}`);
  }
  // A configured-agent name with an 8-hex tail may equally be a shortened MCP name: Task, but never auto-allowed.
  assert.match(cline.toCanonical("subagent_kb_deadbeef", { prompt: "p" }).problem, /shortened/);
});

test("toCanonical: MCP names Cline never produces unshortened — mcp__ prefixes and …_<8 hex> tails", () => {
  // Cline never prefixes mcp__ itself: an mcp__ name is a server literally called "mcp".
  assert.deepEqual(cline.toCanonical("mcp__search", { q: 1 }), { toolName: "mcp__mcp__search", toolInput: { q: 1 } });
  assert.match(cline.toCanonical("mcp__github__create_issue", {}).problem, /ambiguous/);
  // A server name long enough that truncation cut the __ separator away: kept raw, but never auto-allowed.
  const long = cline.toCanonical(`${"a".repeat(55)}_9f5cd422`, { cmd: "x" });
  assert.equal(long.toolName, `${"a".repeat(55)}_9f5cd422`);
  assert.deepEqual(long.toolInput, { cmd: "x" });
  assert.match(long.problem, /shortened or sanitized/);
  assert.match(cline.toCanonical("mcp_tool_1a2b3c4d", {}).problem, /shortened or sanitized/);
  // Not every underscore is suspicious.
  for (const n of ["list_files", "load_mcp_documentation", "browser_action", "web_search_12345678x"]) assert.equal(cline.toCanonical(n, {}).problem, undefined, n);
});

test("toCanonical: MCP names — SDK server__tool, legacy use_mcp_tool, and the names it cannot split safely", () => {
  assert.deepEqual(cline.toCanonical("fs-server__read-file", { p: 1 }), { toolName: "mcp__fs-server__read-file", toolInput: { p: 1 } });
  assert.deepEqual(cline.toCanonical("srv__tool", '{"a":1}'), { toolName: "mcp__srv__tool", toolInput: { a: 1 } });
  assert.deepEqual(cline.toCanonical("srv__tool", undefined), { toolName: "mcp__srv__tool", toolInput: {} });
  assert.deepEqual(cline.toCanonical("srv__tool", "plain"), { toolName: "mcp__srv__tool", toolInput: { input: "plain" } });
  assert.match(cline.toCanonical("a__b__c", {}).problem, /ambiguous/);
  assert.match(cline.toCanonical("__tool", {}).problem, /ambiguous/);
  assert.match(cline.toCanonical("use_mcp_tool", { tool_name: "t" }).problem, /server/);
  assert.match(cline.toCanonical("use_mcp_tool", { server_name: "s", tool_name: "t", arguments: "{bad" }).problem, /arguments/);
  assert.deepEqual(cline.toCanonical("use_mcp_tool", { server_name: "s", tool_name: "t" }), { toolName: "mcp__s__t", toolInput: {} });
  assert.deepEqual(cline.toCanonical("use_mcp_tool", { server_name: "s", tool_name: "t", arguments: { k: "v" } }), { toolName: "mcp__s__t", toolInput: { k: "v" } });
});

test("toCanonical: unknown tools keep their raw name and input; a missing or non-string name is a problem", () => {
  for (const n of ["access_mcp_resource", "submit_and_exit", "Bash", "list_files", "browser_action", "mcp_like_name"]) {
    assert.deepEqual(cline.toCanonical(n, { a: 1 }), { toolName: n, toolInput: { a: 1 } }, n);
  }
  assert.deepEqual(cline.toCanonical("plan_mode_respond", undefined), { toolName: "plan_mode_respond", toolInput: {} });
  for (const [n, i] of [[undefined, undefined], [null, null], ["", {}]]) {
    const c = cline.toCanonical(n, i);
    assert.equal(c.toolName, "unknown");
    assert.match(c.problem, /no tool name/);
  }
  assert.deepEqual(cline.toCanonical(7, "x"), { toolName: "7", toolInput: "x", problem: "the tool name is not a string (7)" });
  // An input that throws when read (never JSON, but toCanonical is total): a problem, never a throw.
  const hostile = new Proxy({}, { get() { throw new Error("boom"); }, has() { throw new Error("boom"); } });
  for (const n of ["editor", "run_commands", "read_files"]) {
    const c = cline.toCanonical(n, hostile);
    assert.equal(c.toolName, n);
    assert.match(c.problem, /could not interpret/);
  }
});

// ---- render -------------------------------------------------------------------------------------

test("render(approval): allow → {cancel:false}; deny and degraded ask → {cancel:true, errorMessage}; always valid for Cline", () => {
  const allow = cline.render("approval", degradeApproval({ decision: "allow", reason: "ok", updatedInput: { command: "real-value" } }, CAPS));
  assert.deepEqual(allow, { stdout: '{"cancel":false}', stderr: "", exitCode: 0 });
  const deny = cline.render("approval", degradeApproval({ decision: "deny", reason: "CAGIS: blocked by policy." }, CAPS));
  assert.deepEqual(deny, { stdout: '{"cancel":true,"errorMessage":"CAGIS: blocked by policy."}', stderr: "", exitCode: 0 });
  const ask = cline.render("approval", degradeApproval({ decision: "ask", reason: "CAGIS: approve?", updatedInput: { command: "real-value" } }, CAPS));
  assert.deepEqual(JSON.parse(ask.stdout), { cancel: true, errorMessage: `CAGIS: approve?${DENY_ONLY_SUFFIX}` });
  assert.doesNotMatch(ask.stdout + allow.stdout, /real-value/);
  for (const r of [allow, deny, ask]) assert.ok(clineAccepts(r.stdout), r.stdout);
});

test("render(approval): anything that is not an allow blocks, with a non-empty message (fail closed)", () => {
  for (const result of [{ decision: "deny", reason: "" }, { decision: "deny", reason: "   " }, { decision: "ask" }, { decision: "maybe" }, {}, null, "allow", { decision: "deny", reason: 5 }]) {
    const r = cline.render("approval", result);
    const o = JSON.parse(r.stdout);
    assert.equal(o.cancel, true, JSON.stringify(result));
    assert.ok(o.errorMessage.trim());
    assert.ok(clineAccepts(r.stdout));
    assert.equal(r.exitCode, 0);
  }
  const long = JSON.parse(cline.render("approval", { decision: "deny", reason: "x".repeat(5000) }).stdout).errorMessage;
  assert.ok(long.length <= 2000);
});

test("render(prompt): block → {cancel:true, errorMessage}; otherwise {cancel:false}", () => {
  assert.deepEqual(JSON.parse(cline.render("prompt", { block: true, reason: "CAGIS DLP blocked this prompt — aws_key" }).stdout), { cancel: true, errorMessage: "CAGIS DLP blocked this prompt — aws_key" });
  assert.deepEqual(JSON.parse(cline.render("prompt", { block: true }).stdout), { cancel: true, errorMessage: "CAGIS blocked this prompt." });
  for (const r of [{ block: false, reason: "" }, {}, null, { block: "true" }]) assert.equal(cline.render("prompt", r).stdout, '{"cancel":false}');
});

test("render: every other hook answers {cancel:false} (never blocks, always valid)", () => {
  for (const hook of ["output", "capture", "inventory", "usage", "session-end", "forensic", "bogus", undefined]) {
    for (const result of [{}, { redactedText: "x", notice: "n" }, { decision: "deny" }, null]) {
      assert.deepEqual(cline.render(hook, result), { stdout: '{"cancel":false}', stderr: "", exitCode: 0 }, String(hook));
    }
  }
});

// ---- wirePlan ---------------------------------------------------------------------------------------

test("wirePlan: one sh wrapper per event in ~/Documents/Cline/Hooks", () => {
  const plan = cline.wirePlan({ command: (h) => `cagis hook ${h} --agent cline` });
  assert.deepEqual(plan.files.map((f) => f.path), EVENTS.map((e) => `~/Documents/Cline/Hooks/${e}`));
  assert.ok(plan.files.every((f) => f.kind === "sh"));
  assert.deepEqual(plan.hooks, { PreToolUse: "cagis hook approval --agent cline", UserPromptSubmit: "cagis hook prompt --agent cline", TaskStart: "cagis hook inventory --agent cline" });
});

// ---- wire -------------------------------------------------------------------------------------------

test("wire: Cline not installed → CAGIS_AGENT_NOT_INSTALLED, nothing created (not even ~/Documents)", () => {
  const home = newHome(false);
  assert.throws(() => cline.wire(wireCtx(home)), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED" && /Cline was not found/.test(e.message));
  assert.deepEqual(readdirSync(home), []);
  // Windows with no Cline is still "not installed" (so --all-agents skips it quietly).
  assert.throws(() => cline.wire(wireCtx(home, { platform: "win32" })), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED");
});

// A POSIX temp HOME joined with win32 separators: read it back through the host's separators.
const winExists = (p) => existsSync(p.replace(/\\/g, "/"));

test("wire: Windows with Cline → a clear refusal (CAGIS_AGENT_UNSUPPORTED), nothing written — and an accurate reason", () => {
  const home = newHome();
  // Cline itself runs <Event>.ps1 hooks on Windows; it is CAGIS that does not wire them yet.
  const why = (e) => e.code === "CAGIS_AGENT_UNSUPPORTED" && /Cline runs <Event>\.ps1 hooks on Windows/.test(e.message) && /CAGIS does not wire them yet/.test(e.message) && !/documents hooks for macOS and Linux/.test(e.message);
  assert.throws(() => cline.wire(wireCtx(home, { platform: "win32", exists: winExists })), why);
  assert.equal(existsSync(join(home, "Documents")), false);
  const d = cline.detect({ home, env: { PATH: "" }, platform: "win32", exists: winExists });
  assert.match(d.problems.join("\n"), /Cline runs <Event>\.ps1 hooks on Windows/);
  assert.doesNotMatch(d.problems.join("\n") + cline.docs.limits.join("\n"), /documents hooks for macOS and Linux/);
});

test("wire: writes three owner-only executable sh wrappers, the gate fail-closed, and reports what it did", () => {
  const home = newHome();
  const r = cline.wire(wireCtx(home));
  const dir = hooksDir(home);
  assert.deepEqual(r.files, EVENTS.map((e) => join(dir, e)));
  assert.equal(r.changed, true);
  assert.equal(r.backup, null);
  assert.deepEqual(r.hooksDirs, [dir]);
  assert.match(r.summary, /deny-only/);
  assert.ok(Array.isArray(r.warnings));
  assert.ok(r.nextSteps.some((s) => /whole task/.test(s)));
  assert.deepEqual(readdirSync(dir).sort(), [...EVENTS].sort(), "no temp file left behind");
  const want = { PreToolUse: "approval", UserPromptSubmit: "prompt", TaskStart: "inventory" };
  for (const e of EVENTS) {
    const f = join(dir, e);
    assert.equal(statSync(f).mode & 0o777, 0o700, `${e} is rwx for the owner only`);
    const text = readFileSync(f, "utf8");
    assert.ok(text.startsWith("#!/bin/sh\n"));
    assert.match(text, new RegExp(`^# cagis-managed: cline ${e}`, "m"));
    const cmd = cmdOf(text);
    assert.equal(cmd, `'${NODE}' '${join(HERE, "cagis-bin.mjs")}' hook ${want[e]} --agent cline`);
    assert.equal(r.commands[want[e]], cmd);
    assert.ok(isCagisCommand(cmd));
    assert.deepEqual(hookCommandPaths(cmd, "linux"), { runtime: NODE, entry: join(HERE, "cagis-bin.mjs") });
  }
  assert.match(readFileSync(join(dir, "PreToolUse"), "utf8"), /"cancel":true,"errorMessage":"CAGIS: the approval gate did not answer/);
  assert.match(readFileSync(join(dir, "TaskStart"), "utf8"), /<\/dev\/null >\/dev\/null 2>&1 &/);
});

test("wire: idempotent — a second run changes nothing, byte for byte", () => {
  const home = newHome();
  cline.wire(wireCtx(home));
  const before = EVENTS.map((e) => readFileSync(join(hooksDir(home), e)));
  const r2 = cline.wire(wireCtx(home));
  assert.equal(r2.changed, false);
  assert.equal(r2.backup, null);
  assert.deepEqual(EVENTS.map((e) => readFileSync(join(hooksDir(home), e))), before);
  // Lost its executable bit (copied around, chmod'ed by hand): re-wire repairs it.
  chmodSync(join(hooksDir(home), "PreToolUse"), 0o644);
  assert.equal(cline.wire(wireCtx(home)).changed, true);
  assert.equal(statSync(join(hooksDir(home), "PreToolUse")).mode & 0o777, 0o700);
});

test("wire: keeps every other file in the hooks dir untouched (the user's own hooks for other events)", () => {
  const home = newHome();
  const dir = hooksDir(home);
  mkdirSync(dir, { recursive: true });
  const theirs = { "PreToolUse.sh": "#!/bin/sh\necho '{\"cancel\":false}'\n", TaskComplete: "#!/bin/sh\necho done\n", "notes.txt": "mine" };
  for (const [n, t] of Object.entries(theirs)) writeFileSync(join(dir, n), t, { mode: 0o755 });
  cline.wire(wireCtx(home));
  for (const [n, t] of Object.entries(theirs)) assert.equal(readFileSync(join(dir, n), "utf8"), t, n);
  assert.deepEqual(readdirSync(dir).sort(), [...EVENTS, ...Object.keys(theirs)].sort());
});

test("wire: refuses to overwrite the user's own hook file of the same name — and writes nothing at all", () => {
  for (const event of EVENTS) {
    const home = newHome();
    const dir = hooksDir(home);
    mkdirSync(dir, { recursive: true });
    const mine = "#!/bin/sh\n# my own gate\necho '{\"cancel\":false}'\n";
    writeFileSync(join(dir, event), mine, { mode: 0o755 });
    assert.throws(() => cline.wire(wireCtx(home)), (e) => new RegExp(`${event} already exists and is not a CAGIS hook`).test(e.message) && /left untouched/.test(e.message), event);
    assert.equal(readFileSync(join(dir, event), "utf8"), mine);
    assert.deepEqual(readdirSync(dir), [event], "no other wrapper was written");
  }
});

test("wire: the refusal never advises merging into the CAGIS wrapper — it points at a folder Cline also runs", () => {
  const home = newHome();
  mkdirSync(hooksDir(home), { recursive: true });
  writeFileSync(join(hooksDir(home), "PreToolUse"), "#!/bin/sh\necho '{\"cancel\":false}'\n", { mode: 0o755 });
  assert.throws(() => cline.wire(wireCtx(home)), (e) => !/merge/i.test(e.message) && /\.clinerules\/hooks/.test(e.message));
});

// A CAGIS-marked wrapper that differs from what CAGIS renders (hand-edited, or written by another CAGIS version)
// may hold the user's own logic: every replacement or removal of one is backed up first, never over an older backup.
test("wire / unwire: a hand-edited CAGIS wrapper is backed up before it is replaced or removed — every time", () => {
  const home = newHome();
  const dir = hooksDir(home);
  cline.wire(wireCtx(home));
  const gate = join(dir, "PreToolUse");
  const pristine = readFileSync(gate, "utf8");
  const edit1 = pristine.replace("out=$(cagis_hook)", "my_audit \"$@\"\nout=$(cagis_hook)");
  writeFileSync(gate, edit1, { mode: 0o700 });
  const r1 = cline.wire(wireCtx(home));
  assert.equal(readFileSync(gate, "utf8"), pristine, "the gate is restored");
  assert.equal(readFileSync(`${gate}.pre-cagis.bak`, "utf8"), edit1);
  assert.equal(statSync(`${gate}.pre-cagis.bak`).mode & 0o077, 0);
  assert.ok(r1.warnings.some((w) => w.includes(`${gate}.pre-cagis.bak`)), r1.warnings.join("\n"));
  const edit2 = pristine.replace("out=$(cagis_hook)", "my_other_audit\nout=$(cagis_hook)");
  writeFileSync(gate, edit2, { mode: 0o700 });
  const r2 = cline.wire(wireCtx(home));
  assert.equal(readFileSync(`${gate}.pre-cagis.bak`, "utf8"), edit1, "an earlier backup is never overwritten");
  assert.equal(readFileSync(`${gate}.pre-cagis-2.bak`, "utf8"), edit2);
  assert.ok(r2.warnings.some((w) => w.includes(`${gate}.pre-cagis-2.bak`)));
  // Re-wiring a pristine wrapper backs nothing up and warns about nothing.
  assert.deepEqual(cline.wire(wireCtx(home)).warnings, []);
  // unwire: the pristine wrappers go without a trace; an edited one is saved first.
  const edit3 = pristine.replace("out=$(cagis_hook)", "third\nout=$(cagis_hook)");
  writeFileSync(gate, edit3, { mode: 0o700 });
  const u = cline.unwire({ home, env: { PATH: "" }, platform: "darwin" });
  assert.equal(u.removed, 3);
  assert.deepEqual(u.backups, [`${gate}.pre-cagis-3.bak`]);
  assert.equal(readFileSync(`${gate}.pre-cagis-3.bak`, "utf8"), edit3);
  assert.equal(existsSync(gate), false);
});

test("wire: refuses a directory, or a CAGIS-marked file whose command is not CAGIS's (hand-edited)", () => {
  const home = newHome();
  mkdirSync(join(hooksDir(home), "PreToolUse"), { recursive: true });
  assert.throws(() => cline.wire(wireCtx(home)), /PreToolUse is not a regular file/);
  const home2 = newHome();
  mkdirSync(hooksDir(home2), { recursive: true });
  const edited = "#!/bin/sh\n# cagis-managed: cline PreToolUse\ncagis_hook() { /usr/local/bin/my-gate; }\nout=$(cagis_hook)\n";
  writeFileSync(join(hooksDir(home2), "PreToolUse"), edited);
  assert.throws(() => cline.wire(wireCtx(home2)), /not a CAGIS hook/);
  assert.equal(readFileSync(join(hooksDir(home2), "PreToolUse"), "utf8"), edited);
});

test("wire: replaces an older CAGIS wrapper (backed up ONCE), keeps a still-running wired node (stableNodePath)", () => {
  const home = newHome();
  const dir = hooksDir(home);
  mkdirSync(dir, { recursive: true });
  // A runtime CAGIS wired earlier that still runs: re-wiring must keep it (no needless churn).
  const keptNode = join(home, "stable", "node");
  mkdirSync(dirname(keptNode), { recursive: true });
  symlinkSync(NODE, keptNode);
  const old = `#!/bin/sh\n# cagis-managed: cline PreToolUse\ncagis_hook() { '${keptNode}' '/old/cli/cagis-bin.mjs' hook approval; }\nout=$(cagis_hook)\nprintf '%s\\n' "$out"\n`;
  writeFileSync(join(dir, "PreToolUse"), old, { mode: 0o700 });
  const r = cline.wire(wireCtx(home));
  assert.equal(r.changed, true);
  assert.equal(r.backup, join(dir, "PreToolUse.pre-cagis.bak"));
  assert.equal(readFileSync(r.backup, "utf8"), old);
  assert.equal(statSync(r.backup).mode & 0o077, 0, "the backup is owner-only too");
  const cmd = cmdOf(readFileSync(join(dir, "PreToolUse"), "utf8"));
  assert.equal(cmd, `'${keptNode}' '${join(HERE, "cagis-bin.mjs")}' hook approval --agent cline`);
  // Once: a later change never overwrites the first backup.
  writeFileSync(join(dir, "PreToolUse"), old.replace("/old/cli", "/older/cli"));
  const r3 = cline.wire(wireCtx(home));
  assert.equal(r3.changed, true);
  assert.equal(readFileSync(r3.backup, "utf8"), old);
});

test("wire: never pins a versioned node — the PATH link that resolves to it wins", () => {
  const home = newHome();
  const versioned = join(home, "Cellar", "node", "22.1.0", "bin", "node");
  mkdirSync(dirname(versioned), { recursive: true });
  writeFileSync(versioned, "#!/bin/sh\n", { mode: 0o755 });
  const binDir = join(home, "brew-bin");
  mkdirSync(binDir);
  symlinkSync(versioned, join(binDir, "node"));
  const r = cline.wire(wireCtx(home, { nodePath: versioned, env: { PATH: binDir } }));
  assert.ok(r.commands.approval.startsWith(`'${join(binDir, "node")}' `), r.commands.approval);
});

test("wire: binary mode writes `<cagis> hook …` commands", () => {
  const home = newHome();
  const bin = join(home, "bin", "cagis");
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  const r = cline.wire(wireCtx(home, { binaryPath: bin }));
  assert.equal(r.commands.approval, `'${bin}' hook approval --agent cline`);
  assert.ok(isCagisCommand(r.commands.prompt));
});

test("wire: validates the gate before writing — a missing entry point / runtime or an unquotable path writes nothing", () => {
  const home = newHome();
  const empty = join(home, "no-cli");
  mkdirSync(empty);
  assert.throws(() => cline.wire(wireCtx(home, { cliDir: empty })), /cagis-bin\.mjs.*does not exist/);
  assert.throws(() => cline.wire(wireCtx(home, { nodePath: join(home, "gone", "node") })), /node runtime.*does not exist/);
  assert.throws(() => cline.wire(wireCtx(home, { binaryPath: join(home, "gone", "cagis") })), /cagis binary.*does not exist/);
  assert.throws(() => cline.wire(wireCtx(home, { cliDir: `${HERE}\nrm -rf ~` })), /control character/);
  assert.equal(existsSync(join(home, "Documents")), false);
});

test("wire: an unreadable existing wrapper is an error (never silently replaced)", { skip: process.getuid?.() === 0 }, () => {
  const home = newHome();
  cline.wire(wireCtx(home));
  chmodSync(join(hooksDir(home), "TaskStart"), 0o000);
  try {
    assert.throws(() => cline.wire(wireCtx(home)), /cannot read .*TaskStart/);
  } finally { chmodSync(join(hooksDir(home), "TaskStart"), 0o700); }
});

test("wire: a hooks folder it cannot write to is a clear error, with no temp file left behind", { skip: process.getuid?.() === 0 }, () => {
  const home = newHome();
  const dir = hooksDir(home);
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o500);
  try {
    assert.throws(() => cline.wire(wireCtx(home)), /cannot write .*PreToolUse \(EACCES\) — Cline is not fully wired/);
    assert.deepEqual(readdirSync(dir), []);
  } finally { chmodSync(dir, 0o700); }
});

test("wire (Linux): also wires the extension's XDG Documents dir; ~/Cline when xdg-user-dir has no Documents", () => {
  const xdgHome = () => {
    const h = newHome();
    const bin = join(h, "usr-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "xdg-user-dir"), "#!/bin/sh\n", { mode: 0o755 });
    return { h, bin };
  };
  const a = xdgHome();
  mkdirSync(join(a.h, ".config"));
  writeFileSync(join(a.h, ".config", "user-dirs.dirs"), '# generated\nXDG_DESKTOP_DIR="$HOME/Desktop"\nXDG_DOCUMENTS_DIR="$HOME/Dokumente"\n');
  const r = cline.wire(wireCtx(a.h, { platform: "linux", env: { PATH: a.bin } }));
  assert.deepEqual(r.hooksDirs, [join(a.h, "Dokumente", "Cline", "Hooks"), hooksDir(a.h)]);
  for (const d of r.hooksDirs) for (const e of EVENTS) assert.ok(existsSync(join(d, e)), join(d, e));
  assert.equal(r.files.length, 6);
  assert.equal(cline.detect({ home: a.h, platform: "linux", env: { PATH: a.bin } }).governed, true);
  // Unconfigured xdg-user-dir prints bare $HOME → the extension uses ~/Cline/Hooks.
  const b = xdgHome();
  assert.deepEqual(cline.wire(wireCtx(b.h, { platform: "linux", env: { PATH: b.bin } })).hooksDirs, [join(b.h, "Cline", "Hooks"), hooksDir(b.h)]);
  // XDG_CONFIG_HOME and a ${HOME} value are honoured; an exported XDG_DOCUMENTS_DIR is the fallback.
  const c = xdgHome();
  mkdirSync(join(c.h, "cfg"));
  writeFileSync(join(c.h, "cfg", "user-dirs.dirs"), 'XDG_DOCUMENTS_DIR="${HOME}/Docs"\n');
  assert.deepEqual(cline.wire(wireCtx(c.h, { platform: "linux", env: { PATH: c.bin, XDG_CONFIG_HOME: join(c.h, "cfg") } })).hooksDirs, [join(c.h, "Docs", "Cline", "Hooks"), hooksDir(c.h)]);
  const d = xdgHome();
  assert.deepEqual(cline.wire(wireCtx(d.h, { platform: "linux", env: { PATH: d.bin, XDG_DOCUMENTS_DIR: join(d.h, "D") } })).hooksDirs, [join(d.h, "D", "Cline", "Hooks"), hooksDir(d.h)]);
  // No xdg-user-dir: the extension falls back to ~/Documents — the same dir the CLI reads.
  const e = newHome();
  assert.deepEqual(cline.wire(wireCtx(e, { platform: "linux" })).hooksDirs, [hooksDir(e)]);
});

// ---- unwire -----------------------------------------------------------------------------------------

test("unwire: removes only the CAGIS wrappers; the user's hooks (and a hand-edited marked file) stay", () => {
  const home = newHome();
  const dir = hooksDir(home);
  cline.wire(wireCtx(home));
  writeFileSync(join(dir, "PreToolUse.sh"), "#!/bin/sh\necho mine\n", { mode: 0o755 });
  writeFileSync(join(dir, "TaskCancel"), "#!/bin/sh\n# cagis-managed: cline TaskCancel\ncagis_hook() { /usr/local/bin/mine; }\n", { mode: 0o755 });
  const r = cline.unwire({ home, env: { PATH: "" }, platform: "darwin" });
  assert.deepEqual(r, { changed: true, removed: 3, files: EVENTS.map((e) => join(dir, e)), backups: [] });
  assert.deepEqual(readdirSync(dir).sort(), ["PreToolUse.sh", "TaskCancel"]);
  assert.deepEqual(cline.unwire({ home, env: { PATH: "" }, platform: "darwin" }), { changed: false, removed: 0, files: [], backups: [] });
});

test("unwire: nothing wired / Cline gone → no change, nothing created; Linux removes from every hooks dir", () => {
  const home = newHome(false);
  assert.deepEqual(cline.unwire({ home, env: {}, platform: "darwin" }), { changed: false, removed: 0, files: [], backups: [] });
  assert.deepEqual(readdirSync(home), []);
  const lx = newHome();
  const xdg = join(lx, "usr-bin");
  mkdirSync(xdg);
  writeFileSync(join(xdg, "xdg-user-dir"), "#!/bin/sh\n", { mode: 0o755 });
  cline.wire(wireCtx(lx, { platform: "linux", env: { PATH: xdg } }));
  // The xdg tool is gone by the time of unwire: CAGIS still cleans ~/Cline/Hooks.
  const r = cline.unwire({ home: lx, env: { PATH: "" }, platform: "linux" });
  assert.equal(r.removed, 6);
  assert.deepEqual(readdirSync(join(lx, "Cline", "Hooks")), []);
});

// ---- detect -----------------------------------------------------------------------------------------

test("detect: not installed (fake empty fs, or an empty HOME) → not installed, never governed", () => {
  const d = cline.detect({ home: "/nonexistent-home", readText: () => "", exists: () => false, env: { PATH: "" }, platform: "linux" });
  assert.deepEqual(d, { installed: false, governed: false, via: null, problems: [], userWired: false });
  assert.equal(cline.detect({ home: newHome(false), env: { PATH: "" }, platform: "darwin" }).installed, false);
});

test("detect: installed via the CLI, CLINE_DIR, the VS Code extension's globalStorage, or Documents/Cline/Rules", () => {
  const exists = (set) => (p) => set.has(p);
  const cases = [
    [{ env: { PATH: "/bin" } }, ["/bin/cline"]],
    [{ env: { PATH: "", CLINE_DIR: "/opt/cline-data" } }, ["/opt/cline-data"]],
    [{ env: { PATH: "" }, platform: "darwin" }, ["/h/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev"]],
    [{ env: { PATH: "" }, platform: "linux" }, ["/h/.config/Cursor/User/globalStorage/saoudrizwan.claude-dev"]],
    [{ env: { PATH: "" }, platform: "darwin" }, ["/h/Documents/Cline/Rules"]],
  ];
  for (const [ctx, paths] of cases) {
    const d = cline.detect({ home: "/h", readText: () => "", exists: exists(new Set(paths)), platform: "darwin", ...ctx });
    assert.equal(d.installed, true, paths[0]);
    assert.equal(d.governed, false);
    assert.match(d.problems.join("\n"), /no CAGIS gate/);
    assert.equal(d.userWired, false);
  }
  // CAGIS's own hooks dir is NOT evidence of Cline (it would keep a removed Cline "installed").
  assert.equal(cline.detect({ home: "/h", readText: () => "", exists: exists(new Set(["/h/Documents/Cline/Hooks", "/h/Documents/Cline"])), env: { PATH: "" }, platform: "darwin" }).installed, false);
});

test("detect: wired → governed, via the gate, userWired; Windows is never governed", () => {
  const home = newHome();
  cline.wire(wireCtx(home));
  const d = cline.detect({ home, env: { PATH: "" }, platform: "darwin" });
  assert.deepEqual(d, { installed: true, governed: true, via: join(hooksDir(home), "PreToolUse"), problems: [], userWired: true });
  const w = cline.detect({ home, env: { PATH: "" }, platform: "win32", exists: winExists });
  assert.equal(w.installed, true);
  assert.equal(w.governed, false);
  assert.match(w.problems.join("\n"), /Windows/);
});

// The VS Code extension skips every hook while its Enable Hooks setting is off: hooksEnabled in
// <CLINE_DATA_DIR | $CLINE_DIR/data | ~/.cline/data>/globalState.json, read as `value ?? true`.
test("detect: Cline's Enable Hooks turned off → not governed, with a problem naming the setting", () => {
  const home = newHome();
  cline.wire(wireCtx(home));
  const dataDir = join(home, ".cline", "data");
  mkdirSync(dataDir, { recursive: true });
  const state = (v) => writeFileSync(join(dataDir, "globalState.json"), typeof v === "string" ? v : JSON.stringify(v));
  const look = (env = {}) => cline.detect({ home, env: { PATH: "", ...env }, platform: "darwin" });
  for (const off of [{ hooksEnabled: false }, { hooksEnabled: 0 }, { mode: "act", hooksEnabled: "" }]) {
    state(off);
    const d = look();
    assert.equal(d.governed, false, JSON.stringify(off));
    assert.equal(d.installed, true);
    assert.equal(d.userWired, true);
    assert.match(d.problems.join("\n"), /Enable Hooks.*off/, JSON.stringify(off));
    assert.match(d.problems.join("\n"), /globalState\.json/);
  }
  for (const on of [{ hooksEnabled: true }, { hooksEnabled: null }, { mode: "act" }, { hooksEnabled: "false" }]) {
    state(on);
    assert.deepEqual([look().governed, look().problems], [true, []], JSON.stringify(on));
  }
  // Cline falls back to its defaults (hooks on) when the file is not a JSON object — reported, still governed.
  for (const garbled of ["{not json", "", "[1]", "null"]) {
    state(garbled);
    const d = look();
    assert.equal(d.governed, true, garbled);
    assert.match(d.problems.join("\n"), /could not read Cline's Enable Hooks setting/, garbled);
  }
  // CLINE_DATA_DIR, then $CLINE_DIR/data, win over ~/.cline/data.
  state({ hooksEnabled: true });
  const custom = join(home, "custom-data");
  mkdirSync(custom);
  writeFileSync(join(custom, "globalState.json"), '{"hooksEnabled":false}');
  assert.equal(look({ CLINE_DATA_DIR: ` ${custom} ` }).governed, false);
  const clineDir = join(home, "cline-home");
  mkdirSync(join(clineDir, "data"), { recursive: true });
  writeFileSync(join(clineDir, "data", "globalState.json"), '{"hooksEnabled":false}');
  assert.equal(look({ CLINE_DIR: clineDir }).governed, false);
  assert.equal(look({ CLINE_DIR: clineDir, CLINE_DATA_DIR: join(home, "nowhere") }).governed, true, "an absent file means the default: on");
});

test("detect: honest about a gate that cannot start — missing runtime, entry point or binary", () => {
  const home = newHome();
  const node = join(home, "n", "node");
  mkdirSync(dirname(node), { recursive: true });
  symlinkSync(NODE, node);
  cline.wire(wireCtx(home, { nodePath: node }));
  unlinkSync(node);
  let d = cline.detect({ home, env: { PATH: "" }, platform: "darwin" });
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /node runtime .* no longer exists/);
  assert.equal(d.userWired, true);

  const home2 = newHome();
  const cli = join(home2, "cli");
  mkdirSync(cli);
  writeFileSync(join(cli, "cagis-bin.mjs"), "");
  cline.wire(wireCtx(home2, { cliDir: cli }));
  rmSync(join(cli, "cagis-bin.mjs"));
  d = cline.detect({ home: home2, env: { PATH: "" }, platform: "darwin" });
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /entry point .* no longer exists/);

  const home3 = newHome();
  const bin = join(home3, "cagis");
  writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  cline.wire(wireCtx(home3, { binaryPath: bin }));
  rmSync(bin);
  d = cline.detect({ home: home3, env: { PATH: "" }, platform: "darwin" });
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /cagis binary .* no longer exists/);
});

test("detect: a non-executable gate, the user's own PreToolUse, stale wiring and missing side hooks are problems", () => {
  const home = newHome();
  cline.wire(wireCtx(home));
  const gatePath = join(hooksDir(home), "PreToolUse");
  chmodSync(gatePath, 0o600);
  let d = cline.detect({ home, env: { PATH: "" }, platform: "darwin" });
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /not executable/);

  writeFileSync(gatePath, "#!/bin/sh\necho '{\"cancel\":false}'\n", { mode: 0o755 });
  d = cline.detect({ home, env: { PATH: "" }, platform: "darwin" });
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /not a CAGIS hook/);
  assert.equal(d.userWired, true, "the prompt/task-start wrappers are still CAGIS's");

  writeFileSync(gatePath, `#!/bin/sh\n# cagis-managed: cline PreToolUse\ncagis_hook() { '${NODE}' '${BIN}' hook approval; }\n`, { mode: 0o700 });
  d = cline.detect({ home, env: { PATH: "" }, platform: "darwin" });
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /old CAGIS wiring/);

  cline.wire(wireCtx(home));
  rmSync(join(hooksDir(home), "UserPromptSubmit"));
  d = cline.detect({ home, env: { PATH: "" }, platform: "darwin" });
  assert.equal(d.governed, true, "the gate is what governs");
  assert.match(d.problems.join("\n"), /prompt DLP is not wired/);
});

test("detect: never throws, whatever the filesystem does", () => {
  const boom = () => { throw new Error("fs exploded"); };
  for (const ctx of [{ exists: boom, readText: boom }, { exists: () => true, readText: boom, isExecutable: boom }, { exists: () => true, readText: () => 42 }, { env: null, exists: () => true, readText: () => "" }]) {
    const d = cline.detect({ home: "/h", platform: "linux", env: { PATH: "/bin" }, ...ctx });
    assert.equal(typeof d.installed, "boolean");
    assert.equal(d.governed, false);
    assert.ok(Array.isArray(d.problems));
  }
  // Even a context it cannot use at all (no usable home) is reported, never thrown.
  const bad = cline.detect({ home: 42, platform: "darwin", env: {} });
  assert.equal(bad.governed, false);
  assert.match(bad.problems.join("\n"), /could not inspect the Cline wiring/);
});

// ---- the gate end to end through cagis-bin --------------------------------------------------------

async function policyServer(decision) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try { seen.push(JSON.parse(body)); } catch { seen.push(body); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decision, reason: `server: ${decision}` }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/v1/policy/evaluate`, seen, server };
}
const ALLOW = await policyServer("allow");
const DENY = await policyServer("deny");
const ASK = await policyServer("ask");
after(() => { for (const s of [ALLOW, DENY, ASK]) s.server.close(); });

// Spawns `file args` (argv array, no shell) with a throwaway HOME and no inherited CAGIS_* variable.
function run(file, args, { stdin = "", env = {}, home, cwd } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const ch = spawn(file, args, { cwd, env: { ...BASE_ENV, HOME: home, USERPROFILE: home, CAGIS_EVAL_TIMEOUT_MS: "1500", ...env } });
    let stdout = "", stderr = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
    ch.stdin.on("error", () => {}); // a hook that never reads stdin
    ch.stdin.end(stdin);
  });
}
const gate = (stdin, policyUrl, home = newHome()) => run(NODE, [BIN, "hook", "approval", "--agent", "cline"], { stdin, home, env: { CAGIS_POLICY_URL: policyUrl } });

test("cagis-bin gate: a policy deny → Cline's cancel; allow → {cancel:false}; ask → cancel (deny-only)", async () => {
  const payload = JSON.stringify(fx("pre-tool-use-run-commands-sdk"));
  const deny = await gate(payload, DENY.url);
  assert.deepEqual({ code: deny.code, stdout: deny.stdout, stderr: deny.stderr }, { code: 0, stdout: '{"cancel":true,"errorMessage":"server: deny"}', stderr: "" });
  const allow = await gate(payload, ALLOW.url);
  assert.deepEqual({ code: allow.code, stdout: allow.stdout, stderr: allow.stderr }, { code: 0, stdout: '{"cancel":false}', stderr: "" });
  const ask = await gate(payload, ASK.url);
  assert.deepEqual(JSON.parse(ask.stdout), { cancel: true, errorMessage: `server: ask${DENY_ONLY_SUFFIX}` });
  for (const r of [deny, allow, ask]) assert.ok(clineAccepts(r.stdout));
  const body = ALLOW.seen.at(-1);
  assert.equal(body.source, "cline");
  assert.equal(body.toolName, "Bash");
  assert.equal(body.subject, "npm test\ngit status --short");
  assert.equal(body.sessionId, "sess_4c2f80");
  assert.equal(body.cwd, "/home/dev/acme-app");
});

test("cagis-bin gate: the extension payload, an MCP call and a file edit reach the server canonically", async () => {
  await gate(JSON.stringify(fx("pre-tool-use-editor-replace")), ALLOW.url);
  assert.deepEqual([ALLOW.seen.at(-1).toolName, ALLOW.seen.at(-1).subject, ALLOW.seen.at(-1).sessionId], ["Edit", "/Users/dev/acme-app/src/app.ts", "1766311190000"]);
  await gate(JSON.stringify(fx("pre-tool-use-mcp")), ALLOW.url);
  assert.equal(ALLOW.seen.at(-1).toolName, "mcp__github__create_issue");
  await gate(JSON.stringify(fx("pre-tool-use-spawn-agent")), ALLOW.url);
  assert.deepEqual([ALLOW.seen.at(-1).toolName, ALLOW.seen.at(-1).subject], ["Task", "Review src/auth for injection bugs"]);
  await gate(JSON.stringify(fx("pre-tool-use-legacy-new-rule")), ALLOW.url);
  assert.deepEqual([ALLOW.seen.at(-1).toolName, ALLOW.seen.at(-1).subject], ["Write", "/Users/dev/acme-app/.clinerules/team-style.md"]);
});

test("cagis-bin gate: `cline` run in a subdirectory — the server sees the relative path under the root AND the session cwd", async () => {
  const home = newHome();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cagis-cline-repo-")));
  tempHome.track(root);
  const sub = join(root, "packages", "web");
  mkdirSync(sub, { recursive: true });
  const payload = { ...fx("pre-tool-use-apply-patch"), workspaceRoots: [root] };
  payload.tool_call = { ...payload.tool_call, input: { input: "*** Begin Patch\n*** Add File: .github/workflows/x.yml\n+on: push\n*** End Patch" } };
  payload.preToolUse = { toolName: "apply_patch", parameters: mapParams(payload.tool_call.input) };
  const before = ALLOW.seen.length;
  const r = await run(NODE, [BIN, "hook", "approval", "--agent", "cline"], { stdin: JSON.stringify(payload), home, cwd: sub, env: { CAGIS_POLICY_URL: ALLOW.url } });
  assert.equal(r.stdout, '{"cancel":false}');
  // The joined subject first (as before), then each candidate path as its own subject — an anchored rule such as
  // ^/repo/\.github/ could not match past the first line of the joined one.
  const [rootPath, subPath] = [`${root}/.github/workflows/x.yml`, `${sub}/.github/workflows/x.yml`];
  const seen = ALLOW.seen.slice(before).map((s) => s.subject);
  assert.equal(seen[0], `${rootPath}\n${subPath}`);
  assert.deepEqual(seen.slice(1).sort(), [rootPath, subPath].sort());
});

test("cagis-bin gate: a call the adapter cannot fully read is never allowed, even on a policy allow", async () => {
  for (const name of [
    "pre-tool-use-name-mismatch", "pre-tool-use-fetch-web-content-multi", "pre-tool-use-string-input-extension", "pre-tool-use-missing-fields",
    "pre-tool-use-apply-patch-string-extension", "pre-tool-use-apply-patch-no-parameters", "pre-tool-use-mcp-long-server", "pre-tool-use-mcp-server-named-mcp",
  ]) {
    const r = await gate(JSON.stringify(fx(name)), ALLOW.url);
    const o = JSON.parse(r.stdout);
    assert.equal(o.cancel, true, name);
    assert.match(o.errorMessage, /approve only if you expect it/);
  }
});

test("cagis-bin gate: garbage stdin and an unreachable server both block (fail closed)", async () => {
  const garbage = await gate("not json at all", ALLOW.url);
  assert.equal(JSON.parse(garbage.stdout).cancel, true);
  assert.equal(garbage.code, 0);
  const offline = await gate(JSON.stringify(fx("pre-tool-use-run-commands-sdk")), "http://127.0.0.1:9/v1/policy/evaluate");
  assert.equal(JSON.parse(offline.stdout).cancel, true);
});

test("cagis-bin prompt hook: a secret in the prompt → {cancel:true, errorMessage}; a clean prompt → {cancel:false}", async () => {
  const home = newHome();
  const env = { CAGIS_TOKEN: "t-cline", CAGIS_API_BASE: "http://127.0.0.1:9" };
  const key = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime
  const secret = { ...fx("user-prompt-submit"), userPromptSubmit: { prompt: `deploy with ${key}`, attachments: [] } };
  const blocked = await run(NODE, [BIN, "hook", "prompt", "--agent", "cline"], { stdin: JSON.stringify(secret), home, env });
  const o = JSON.parse(blocked.stdout);
  assert.equal(o.cancel, true);
  assert.match(o.errorMessage, /aws_key/);
  assert.ok(!blocked.stdout.includes(key));
  const clean = await run(NODE, [BIN, "hook", "prompt", "--agent", "cline"], { stdin: JSON.stringify(fx("user-prompt-submit")), home, env });
  assert.equal(clean.stdout, '{"cancel":false}');
});

test("cagis-bin capture hook answers Cline's no-objection form", async () => {
  const home = newHome();
  const r = await run(NODE, [BIN, "hook", "capture", "--agent", "cline", "--event", "PreToolUse"], { stdin: JSON.stringify(fx("pre-tool-use-mcp")), home });
  assert.equal(r.stdout, '{"cancel":false}');
  assert.equal(readdirSync(join(home, ".cagis", "captures")).length, 1);
});

// ---- the written wrappers, executed ----------------------------------------------------------------

const unix = process.platform !== "win32";
let fakes = 0;
const fakeCli = (home, body) => {
  const dir = join(home, `cli-${++fakes}`);
  mkdirSync(dir);
  writeFileSync(join(dir, "cagis-bin.mjs"), body);
  return dir;
};

test("wrapper: PreToolUse runs the real gate (policy deny → cancel, allow → {cancel:false})", { skip: !unix }, async () => {
  const home = newHome();
  cline.wire(wireCtx(home));
  const hook = join(hooksDir(home), "PreToolUse");
  const payload = JSON.stringify(fx("pre-tool-use-run-commands-extension"));
  const deny = await run(hook, [], { stdin: payload, home, env: { CAGIS_POLICY_URL: DENY.url } });
  assert.equal(deny.stdout, '{"cancel":true,"errorMessage":"server: deny"}\n');
  assert.equal(deny.code, 0);
  const allow = await run(hook, [], { stdin: payload, home, env: { CAGIS_POLICY_URL: ALLOW.url } });
  assert.equal(allow.stdout, '{"cancel":false}\n');
  assert.equal(ALLOW.seen.at(-1).subject, "npm run build");
});

test("wrapper: PreToolUse fails CLOSED when the gate cannot run or answers in another protocol", { skip: !unix }, async () => {
  const home = newHome();
  const node = join(home, "n", "node");
  mkdirSync(dirname(node), { recursive: true });
  symlinkSync(NODE, node);
  cline.wire(wireCtx(home, { nodePath: node }));
  unlinkSync(node); // a node upgrade removed the wired runtime
  const hook = join(hooksDir(home), "PreToolUse");
  const gone = await run(hook, [], { stdin: JSON.stringify(fx("pre-tool-use-mcp")), home });
  assert.equal(gone.code, 0);
  const o = JSON.parse(gone.stdout);
  assert.equal(o.cancel, true);
  assert.match(o.errorMessage, /fail closed/);
  assert.ok(clineAccepts(gone.stdout.trim()));

  // An older CAGIS without this adapter answers Claude-style (exit 2): still a block for Cline.
  const home2 = newHome();
  cline.wire(wireCtx(home2, { cliDir: fakeCli(home2, 'process.stdout.write(JSON.stringify({hookSpecificOutput:{permissionDecision:"deny"}})); process.exitCode = 2;') }));
  const other = await run(join(hooksDir(home2), "PreToolUse"), [], { stdin: "{}", home: home2 });
  assert.equal(JSON.parse(other.stdout).cancel, true);
  // Noise before the answer: only the last line is passed on (Cline's CLI reads the whole stdout as JSON).
  const home3 = newHome();
  cline.wire(wireCtx(home3, { cliDir: fakeCli(home3, 'console.log("warming up"); process.stdout.write(\'{"cancel":false}\');') }));
  const noisy = await run(join(hooksDir(home3), "PreToolUse"), [], { stdin: "{}", home: home3 });
  assert.equal(noisy.stdout, '{"cancel":false}\n');
});

test("wrapper: UserPromptSubmit is best-effort (no answer → {cancel:false}); TaskStart never waits for the sync", { skip: !unix }, async () => {
  const home = newHome();
  const marker = join(home, "inventory-ran");
  const pidFile = join(home, "inventory-pid");
  const cli = fakeCli(home, [
    "const hook = process.argv[3];",
    "if (hook === 'prompt') process.exitCode = 1;",
    `if (hook === 'inventory') process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    `if (hook === 'inventory') setTimeout(() => process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(' ')), 3000);`,
  ].join("\n"));
  cline.wire(wireCtx(home, { cliDir: cli }));
  try {
    const prompt = await run(join(hooksDir(home), "UserPromptSubmit"), [], { stdin: JSON.stringify(fx("user-prompt-submit")), home });
    assert.equal(prompt.stdout, '{"cancel":false}\n');
    const start = await run(join(hooksDir(home), "TaskStart"), [], { stdin: JSON.stringify(fx("task-start")), home });
    assert.equal(start.stdout, '{"cancel":false}\n');
    assert.ok(start.ms < 2500, `TaskStart returned after ${start.ms} ms — it must not wait for the background sync`);
    for (let i = 0; i < 100 && !existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(readFileSync(marker, "utf8"), "hook inventory --agent cline");
  } finally {
    // The detached sync outlives the wrapper: never leave it running (writing into a removed HOME) when this test
    // fails before the marker appears. A pid that has already exited is fine.
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
    if (pid > 0) { try { process.kill(pid); } catch { /* already exited */ } }
  }
});

// ---- fixtures hygiene -------------------------------------------------------------------------------

test("fixtures: every payload file is exercised by this suite, and the README marks them synthetic", () => {
  const used = new Set([...MAPPED.map((m) => m[0]), ...PROBLEMS.map((m) => m[0]), "user-prompt-submit", "user-prompt-submit-sdk", "task-start", "post-tool-use", "post-tool-use-failure"]);
  const files = readdirSync(FIX).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
  assert.deepEqual(files.filter((f) => !used.has(f)), []);
  const readme = readFileSync(join(FIX, "README.md"), "utf8");
  assert.match(readme, /synthetic-from-docs — replace with captured payloads/);
  for (const f of files) assert.ok(readme.includes(`\`${f}.json\``), `README lists ${f}.json`);
});

// A value JSON cannot encode (BigInt, Symbol) is shown as its text, never thrown on; a root that is not absolute
// cannot anchor a relative path, which then stays as sent.
test("toCanonical: a tool name JSON cannot encode is shown as its text; a relative workspace root leaves a path as sent", () => {
  assert.deepEqual(cline.toCanonical(10n, {}), { toolName: "10", toolInput: {}, problem: "the tool name is not a string (10)" });
  assert.equal(cline.toCanonical(Symbol.for("s"), {}).toolName, "Symbol(s)");
  assert.deepEqual(cline.toCanonical("write_to_file", { path: "a.txt", content: "x" }, "rel/dir"), { toolName: "Write", toolInput: { file_path: "a.txt", content: "x" } });
  assert.equal(cline.toCanonical("write_to_file", { path: "a.txt", content: "x" }, ["rel/dir", "/abs"]).toolInput.file_path, "a.txt\n/abs/a.txt", "every root, as each reads it");
});
