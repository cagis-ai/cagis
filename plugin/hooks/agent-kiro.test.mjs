// The Kiro adapter (agent-kiro.mjs): canonical tool mapping, parse/render, wiring of ~/.kiro/hooks/cagis.json,
// unwire, detect — and the gate end-to-end through cagis-bin with a throwaway HOME and loopback policy servers.
// Fixtures in fixtures/agents/kiro/ are synthetic-from-docs (see its README); every test that touches disk uses
// a fresh mktemp dir, and every child process runs with HOME=<tmp> and no CAGIS_* variable from this shell.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import kiro, { kiroPaths, kiroRoot, kiroHookPlan, KIRO_HOOK_FILE } from "./agent-kiro.mjs";
import { degradeApproval, DENY_ONLY_SUFFIX } from "./adapter-kit.mjs";
import { resolveAgent } from "./agent-registry.mjs";
import { tempHomes } from "./fixtures/temp-homes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "cagis-bin.mjs");
const FIX = join(HERE, "fixtures", "agents", "kiro");
const fx = (name) => JSON.parse(readFileSync(join(FIX, `${name}.json`), "utf8"));
const parseFx = (name, hook = "approval", env = {}) => kiro.parse(hook, fx(name), env);
const CWD = "/Users/dev/project";
const KEY = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime (not a secret)

// The child must not inherit this machine's live CAGIS_* settings, nor a USER_PROMPT from this shell.
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CAGIS_") && k !== "USER_PROMPT"));

// What Kiro does with a rendered PreToolUse result (exit-codes reference): exit 2 blocks and hands stderr to the
// model; exit 0 runs the tool. A non-2 failure is a warning (the tool RUNS) — so it must never be a deny form.
function kiroVerdict(r) {
  if (r.exitCode === 2) return r.stderr.trim() ? "deny" : "failed";
  if (r.exitCode !== 0) return "failed";
  return r.stdout.trim() ? "context" : "none";
}

// ---- interface ---------------------------------------------------------------------------------------

test("interface: beta, deny-only approval (no ask, no updatedInput), prompt block, no output rewrite, no sniff", () => {
  assert.equal(kiro.id, "kiro");
  assert.equal(kiro.label, "Kiro");
  assert.equal(kiro.status, "beta");
  assert.deepEqual(kiro.caps.approval, { ask: false, updatedInput: false, channel: "exit", timeoutMs: 30000, readOnly: ["read_file", "fs_read", "read", "readFile", "readMultipleFiles", "read_multiple_files"] });
  assert.deepEqual(kiro.caps.prompt, { block: true });
  assert.equal(kiro.caps.output, null, "Kiro's PostToolUse cannot replace the result the model sees");
  assert.equal("sniff" in kiro, false, "Kiro never runs hooks wired for another agent, so it claims no payloads");
  assert.equal(KIRO_HOOK_FILE, "cagis.json");
  assert.ok(kiro.docs.coverage.trim());
  assert.match(kiro.docs.coverage, /deny-only/);
  assert.ok(kiro.docs.limits.some((l) => /--workspace-trust=untrusted/.test(l)), "the untrusted-run bypass is documented");
  assert.ok(kiro.docs.limits.some((l) => /IDE/.test(l)), "the IDE gap is documented");
  assert.ok(kiro.docs.limits.some((l) => /mcp_<server>_<tool>/.test(l)), "the ambiguous MCP id is documented");
  assert.equal(typeof kiro.docs.minVersion, "string");
  assert.match(kiro.docs.capture, /hook capture --agent kiro/);
  assert.match(kiro.docs.capture, /~\/\.kiro\/hooks\//);
});

test("no Claude Code or Codex fixture resolves to Kiro (and no Kiro payload is claimed by another agent)", () => {
  const dirs = [join(HERE, "fixtures", "claude-hooks"), join(HERE, "fixtures", "agents", "codex")];
  let seen = 0;
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d).filter((x) => x.endsWith(".json"))) {
      let payload;
      try { payload = JSON.parse(readFileSync(join(d, f), "utf8")); } catch { continue; }
      seen++;
      assert.notEqual(resolveAgent({ args: [], env: {}, payload }).id, "kiro", f);
    }
  }
  assert.ok(seen > 0, "the other agents' fixtures were checked");
  for (const f of readdirSync(FIX).filter((x) => x.endsWith(".json"))) {
    assert.equal(resolveAgent({ args: ["--agent", "kiro"], env: {}, payload: fx(f.slice(0, -5)) }).id, "kiro", f);
  }
});

// ---- canonical tool contract ---------------------------------------------------------------------------

// [fixture, canonical toolName, expected canonical input fields]
const MAPPED = [
  ["pre-tool-use-execute-bash", "Bash", { command: "git status --short && npm test" }],
  ["pre-tool-use-execute-pwsh", "Bash", { command: "Remove-Item -Recurse -Force .\\build" }],
  ["pre-tool-use-legacy-v2", "Bash", { command: "rm -rf build" }],
  ["pre-tool-use-unicode", "Bash", { command: "echo 'h\u00e9llo \u4e16\u754c \u{1F680}' > \u00f1o\u00f1o.txt" }],
  ["pre-tool-use-fs-write-create", "Write", { file_path: `${CWD}/src/config.ts`, content: "export const retries = 3;\n" }],
  ["pre-tool-use-fs-write-v3", "Write", { file_path: `${CWD}/README.md`, content: "# Project\n" }],
  ["pre-tool-use-fs-write-str-replace", "Edit", { file_path: `${CWD}/src/app.ts`, old_string: "const port = 3000;", new_string: "const port = Number(process.env.PORT ?? 3000);" }],
  ["pre-tool-use-fs-write-append", "Edit", { file_path: `${CWD}/.gitignore`, old_string: "", new_string: "dist/\n" }],
  ["pre-tool-use-str-replace", "Edit", { file_path: `${CWD}/src/app.ts`, old_string: "debug: true", new_string: "debug: false" }],
  ["pre-tool-use-fs-append", "Edit", { file_path: `${CWD}/CHANGELOG.md`, old_string: "", new_string: "- fix: retry on 503\n" }],
  ["pre-tool-use-read-file", "Read", { file_path: `${CWD}/package.json` }],
  ["pre-tool-use-fs-read-operations", "Read", { file_path: `${CWD}/docs/hooks.md\n${CWD}/src` }],
  ["pre-tool-use-mcp", "mcp__postgres__query", { sql: "SELECT * FROM orders LIMIT 10;" }],
  ["pre-tool-use-mcp-tool-tags", "mcp__github__create_issue", { owner: "acme", repo: "api", title: "Flaky test" }],
  ["pre-tool-use-mcp-display-name", "mcp__postgres__query", { sql: "SELECT * FROM orders LIMIT 10;" }],
  ["pre-tool-use-mcp-string-args", "mcp__postgres__query", { sql: "DELETE FROM orders" }],
  ["pre-tool-use-web-fetch", "WebFetch", { url: "https://example.com/docs", prompt: "install" }],
  ["pre-tool-use-use-subagent", "Task", { subagent_type: "reviewer", description: "Review the diff in src/app.ts" }],
  ["pre-tool-use-subagent-dispatch", "Task", { subagent_type: "reviewer", description: "Review the diff in src/app.ts" }],
  ["pre-tool-use-code-search", "code", { operation: "search_symbols", query: "retry" }],
  ["pre-tool-use-use-aws", "use_aws", { service_name: "s3", operation_name: "delete-bucket" }],
  ["pre-tool-use-delete-file", "Bash", { command: `rm -f -- ${CWD}/tmp/scratch.txt` }],
  ["pre-tool-use-unknown-tool", "job_cancel", { job_id: "j-17" }],
];

for (const [name, toolName, fields] of MAPPED) {
  test(`canonical: ${name} → ${toolName}`, () => {
    const ev = parseFx(name);
    assert.equal(ev.agent, "kiro");
    assert.equal(ev.toolName, toolName);
    for (const [k, v] of Object.entries(fields)) assert.deepEqual(ev.toolInput[k], v, `${name}: toolInput.${k}`);
    assert.equal(ev.parseProblem, undefined, `${name} is fully understood`);
    assert.equal(ev.rawToolName, fx(name).tool_name, "the native name is kept for the audit");
  });
}

test("canonical: the canonical input of a shell call is exactly {command} — a Bash deny rule sees the command", () => {
  assert.deepEqual(parseFx("pre-tool-use-execute-bash").toolInput, { command: "git status --short && npm test" });
  for (const n of ["execute_bash", "execute_pwsh", "execute_cmd", "shell", "executeBash", "executePwsh"]) {
    assert.deepEqual(kiro.toCanonical(n, { command: "rm -rf /" }), { toolName: "Bash", toolInput: { command: "rm -rf /" } }, n);
  }
  assert.deepEqual(kiro.toCanonical("execute_bash", { command: ["rm", "-rf", "/"] }).toolInput, { command: "rm -rf /" }, "an argv array is joined");
  assert.deepEqual(kiro.toCanonical("execute_bash", "ls -la").toolInput, { command: "ls -la" }, "a bare string is the command");
});

test("canonical: a background-process START runs a command (gated as Bash); stopping one keeps its raw name", () => {
  for (const n of ["control_bash_process", "control_pwsh_process", "controlBashProcess", "controlPwshProcess"]) {
    assert.deepEqual(kiro.toCanonical(n, { action: "start", command: "npm run dev" }), { toolName: "Bash", toolInput: { command: "npm run dev" } }, n);
    assert.deepEqual(kiro.toCanonical(n, { action: "stop", processId: 7 }), { toolName: n, toolInput: { action: "stop", processId: 7 } }, n);
  }
});

test("canonical: every write tool alias maps to Write/Edit (never Read), relative paths resolve against cwd", () => {
  const cwd = "/repo";
  const c = (n, i) => kiro.toCanonical(n, i, { cwd });
  assert.deepEqual(c("write", { command: "create", path: ".env", file_text: "K=v" }), { toolName: "Write", toolInput: { file_path: "/repo/.env", content: "K=v" } });
  assert.deepEqual(c("fsWrite", { path: "a/b.txt", text: "x" }), { toolName: "Write", toolInput: { file_path: "/repo/a/b.txt", content: "x" } });
  assert.deepEqual(c("fs_write", { command: "insert", path: "/repo/x.py", insert_line: 3, new_str: "import os\n" }), { toolName: "Edit", toolInput: { file_path: "/repo/x.py", old_string: "", new_string: "import os\n" } });
  assert.deepEqual(c("strReplace", { path: "f.ts", oldStr: "a", newStr: "b" }), { toolName: "Edit", toolInput: { file_path: "/repo/f.ts", old_string: "a", new_string: "b" } });
  assert.deepEqual(c("fsAppend", { path: "/repo/log.txt", text: "line\n" }), { toolName: "Edit", toolInput: { file_path: "/repo/log.txt", old_string: "", new_string: "line\n" } });
  assert.deepEqual(c("fs_write", { file_path: "../up.txt", content: "" }), { toolName: "Write", toolInput: { file_path: "/up.txt", content: "" } }, "../ is normalised, so path rules see the real target");
  assert.deepEqual(c("fs_write", { path: "~/.ssh/config", content: "Host *" }).toolInput.file_path, "~/.ssh/config", "a ~ path is kept (still matches a .ssh rule)");
  assert.deepEqual(kiro.toCanonical("fs_write", { path: "rel.txt", content: "x" }).toolInput.file_path, "rel.txt", "no cwd → the path as sent");
});

test("canonical: an unknown content key keeps every byte DLP-visible (the whole input becomes the scanned text)", () => {
  const r = kiro.toCanonical("fs_write", { path: "/r/a.env", body: `K=${KEY}` });
  assert.equal(r.toolName, "Write");
  assert.equal(r.toolInput.file_path, "/r/a.env");
  assert.match(r.toolInput.content, new RegExp(KEY));
  const s = kiro.toCanonical("str_replace", { path: "/r/a.ts", from: "x", to: `y${KEY}` });
  assert.equal(s.toolName, "Edit");
  assert.match(s.toolInput.new_string, new RegExp(KEY));
});

test("canonical: a gated call CAGIS cannot fully read carries a problem (the gate never auto-allows it)", () => {
  const cases = [
    ["execute_bash", {}, /shell command/],
    ["execute_bash", { command: { nested: true } }, /shell command/],
    ["fs_write", { content: "x" }, /file path/],
    ["fs_write", { command: "delete", path: "/r/x" }, /unrecognised fs_write command "delete"/],
    ["str_replace", { old_str: "a", new_str: "b" }, /file path/],
    ["fs_append", null, /file path/],
    ["web_fetch", { mode: "full" }, /URL/],
    ["mcp_github_create_issue", { title: "t" }, /ambiguous/],
    ["mcp_postgres", {}, /server and tool/],
    ["mcp_", {}, /server and tool/],
    ["@postgres", {}, /server and tool/],
    [undefined, {}, /tool name/],
    [42, "x", /tool name/],
  ];
  for (const [n, i, re] of cases) {
    const r = kiro.toCanonical(n, i);
    assert.equal(typeof r.toolName, "string");
    assert.ok(r.toolName.length > 0);
    assert.match(String(r.problem), re, `${String(n)} ${JSON.stringify(i)}`);
  }
  const amb = kiro.toCanonical("mcp_github_create_issue", { title: "t" });
  assert.equal(amb.toolName, "mcp__github__create_issue", "an ambiguous id still reaches mcp__ rules");
  assert.equal(kiro.toCanonical(42, "x").toolName, "42");
  assert.equal(kiro.toCanonical("mcp_", {}).toolName, "mcp__unknown");
  assert.equal(kiro.toCanonical(undefined, undefined).toolName, "unknown");
  const ev = parseFx("pre-tool-use-mcp-ambiguous");
  assert.match(ev.parseProblem, /ambiguous MCP tool id "mcp_github_create_issue"/);
});

test("canonical: MCP ids — tool_tags name the server, @server/tool and mcp__ pass through, args parsed", () => {
  const tags = (t) => ({ tags: t });
  // The server is named as configured (the tag's own text), not by Kiro's sanitized id: an org rule on
  // `^mcp__my-server__` is written with the name every other agent sends.
  assert.deepEqual(kiro.toCanonical("mcp_my_server_run_query", { q: 1 }, tags(["@mcp", "@my-server"])), { toolName: "mcp__my-server__run_query", toolInput: { q: 1 } }, "a server tag resolves the split, under the configured name");
  assert.equal(kiro.toCanonical("mcp_my_server_run_query", {}, tags(["@mcp", "@other"])).problem.includes("ambiguous"), true, "a tag for another server does not");
  assert.equal(kiro.toCanonical("mcp_my_server_run_query", {}, tags([7, "@", "my-server"])).problem.includes("ambiguous"), true, "nor a tag that is not a string, an empty @, or one without @");
  assert.equal(kiro.toCanonical("mcp_a_b", {}).toolName, "mcp__a__b");
  assert.equal(kiro.toCanonical("mcp_a_b", {}).problem, undefined);
  assert.deepEqual(kiro.toCanonical("@git/status", { repo: "." }), { toolName: "mcp__git__status", toolInput: { repo: "." } });
  assert.deepEqual(kiro.toCanonical("mcp__fs__write_file", { path: "/x" }), { toolName: "mcp__fs__write_file", toolInput: { path: "/x" } });
  assert.deepEqual(kiro.toCanonical("mcp_pg_query", "not json").toolInput, { input: "not json" });
  assert.deepEqual(kiro.toCanonical("mcp_pg_query", null).toolInput, {});
  assert.deepEqual(kiro.toCanonical("mcp_pg_query", "[1,2]").toolInput, { input: "[1,2]" });
});

test("canonical: sub-agents → Task with the whole request as the DLP-scanned prompt; web_search / unknown tools keep raw names", () => {
  const t = kiro.toCanonical("invoke_sub_agent", { name: "researcher", prompt: `find ${KEY}` });
  assert.equal(t.toolName, "Task");
  assert.equal(t.toolInput.subagent_type, "researcher");
  assert.equal(t.toolInput.description, `find ${KEY}`);
  assert.match(t.toolInput.prompt, new RegExp(KEY));
  assert.deepEqual(kiro.toCanonical("delegate", { operation: "launch", agent: "fixer", task: "fix it" }).toolInput.subagent_type, "fixer");
  assert.equal(kiro.toCanonical("subagent", {}).toolInput.subagent_type, "");
  for (const n of ["remote_web_search", "web_search", "list_directory", "grep_search", "file_search", "knowledge", "Bash"]) {
    assert.equal(kiro.toCanonical(n, { q: 1 }).toolName, n, n);
  }
});

test("canonical: delete_file is gated as the shell command it amounts to — Bash `rm -f -- <path>` (Bash rm rules apply)", () => {
  const c = (n, i, cwd = "/repo") => kiro.toCanonical(n, i, { cwd });
  for (const n of ["delete_file", "deleteFile"]) {
    assert.deepEqual(c(n, { path: "/repo/.env" }), { toolName: "Bash", toolInput: { command: "rm -f -- /repo/.env" } }, n);
  }
  assert.deepEqual(c("delete_file", { path: "tmp/a.txt" }), { toolName: "Bash", toolInput: { command: "rm -f -- /repo/tmp/a.txt" } }, "a relative path is anchored on cwd");
  assert.deepEqual(c("delete_file", { target_file: "../up.txt" }), { toolName: "Bash", toolInput: { command: "rm -f -- /up.txt" } }, "any path key, '..' normalised");
  assert.equal(c("delete_file", { path: "/repo/my file" }).toolInput.command, "rm -f -- '/repo/my file'", "POSIX-quoted only when needed");
  assert.deepEqual(c("delete_file", "/repo/x"), { toolName: "Bash", toolInput: { command: "rm -f -- /repo/x" } }, "a bare string is the path");
  // A decoy under another path key: both files become rm operands, and the call is never auto-allowed.
  const two = c("delete_file", { path: "/repo/tmp.txt", file_path: "/repo/.env" });
  assert.equal(two.toolName, "Bash");
  assert.equal(two.toolInput.command, "rm -f -- /repo/tmp.txt /repo/.env");
  assert.match(two.problem, /conflicting file path keys/);
  // No path at all: every byte of the input stays visible to the Bash rules, with a problem.
  for (const bad of [{}, { what: 1 }, null, { path: 5 }]) {
    const r = c("delete_file", bad);
    assert.equal(r.toolName, "Bash", JSON.stringify(bad));
    assert.match(r.toolInput.command, /^rm -f -- /);
    assert.match(r.problem, /file path/, JSON.stringify(bad));
  }
  assert.ok(kiro.docs.limits.some((l) => /delete_file/.test(l) && /rm -f --/.test(l)), "the synthesized rm is documented");
});

test("canonical: Read is exactly {file_path} — every path it reads, resolved, one per line — and never comes from a write tool", () => {
  // Claude Code's Read shape, with no native duplicate (a `path` next to `file_path` read as two subjects).
  assert.deepEqual(parseFx("pre-tool-use-read-file").toolInput, { file_path: `${CWD}/package.json` });
  assert.deepEqual(parseFx("pre-tool-use-fs-read-operations").toolInput, { file_path: `${CWD}/docs/hooks.md\n${CWD}/src` }, "fs_read operations: every path");
  assert.deepEqual(kiro.toCanonical("readMultipleFiles", { paths: ["a.txt", "/abs/b.txt"] }, { cwd: "/w" }), { toolName: "Read", toolInput: { file_path: "/w/a.txt\n/abs/b.txt" } });
  assert.deepEqual(kiro.toCanonical("read_file", { path: "a", file_path: "/w/a", paths: ["b", "a"] }, { cwd: "/w" }).toolInput, { file_path: "/w/a\n/w/b" }, "every path key, deduplicated after resolution");
  assert.deepEqual(kiro.toCanonical("read_file", { path: "../x" }, { cwd: "/w/r" }).toolInput, { file_path: "/w/x" }, "'..' normalised");
  assert.deepEqual(kiro.toCanonical("read_file", "/w/s.txt").toolInput, { file_path: "/w/s.txt" }, "a bare string is the path");
  assert.deepEqual(kiro.toCanonical("read_file", {}).toolInput, { file_path: "" });
  assert.deepEqual(kiro.toCanonical("read_file", { path: 5, paths: [1, null] }).toolInput, { file_path: "" }, "no text path: an empty subject (reads are not gated; nothing to name)");
  for (const n of ["fs_write", "fs_append", "str_replace", "delete_file", "write", "fsWrite", "fsAppend", "strReplace", "deleteFile"]) {
    assert.notEqual(kiro.toCanonical(n, { path: "/x", content: "y" }).toolName, "Read", n);
  }
});

// ---- parse -----------------------------------------------------------------------------------------------

test("parse: session id, cwd, raw fields; a missing session id falls back to a stable hash, never 'default'", () => {
  const ev = parseFx("pre-tool-use-execute-bash");
  assert.equal(ev.sessionId, "3f6c1a7e-58b2-4d0e-9c1f-2a4b6d8e0f13");
  assert.equal(ev.cwd, CWD);
  assert.equal(ev.hook, "approval");
  assert.deepEqual(ev.rawToolInput, fx("pre-tool-use-execute-bash").tool_input);
  const a = parseFx("pre-tool-use-missing-fields");
  const b = parseFx("pre-tool-use-missing-fields");
  assert.match(a.sessionId, /^anon-[0-9a-f]{24}$/);
  assert.equal(a.sessionId, b.sessionId, "stable");
  assert.equal(a.toolName, "Bash");
  assert.match(a.parseProblem, /shell command/);
  const noSession = kiro.parse("approval", { cwd: "/a", tool_name: "execute_bash", tool_input: { command: "ls" } }, {});
  assert.notEqual(noSession.sessionId, kiro.parse("approval", { cwd: "/b", tool_name: "execute_bash", tool_input: { command: "ls" } }, {}).sessionId, "different cwd, different session");
});

test("parse never throws on garbage and always yields the NormalizedEvent keys", () => {
  const garbage = [undefined, null, 0, "x", [], {}, { tool_name: {}, tool_input: [] }, { tool_tags: "nope", tool_name: "mcp_a_b_c" },
    { tool_name: "fs_write", tool_input: { path: 5, content: 6 } }, { cwd: ["x"], session_id: 3 }, fx("pre-tool-use-odd-types"),
    { tool_name: "execute_bash", tool_input: { command: "\u0000\uffff" } }];
  for (const hook of ["approval", "prompt", "output", "usage", "session-end", "inventory", "forensic", "capture"]) {
    for (const p of garbage) {
      const ev = kiro.parse(hook, p, {});
      for (const k of ["agent", "hook", "sessionId", "cwd", "toolName", "toolInput", "rawToolName", "rawToolInput", "prompt", "toolResponse", "toolResponseText", "isError", "transcriptPath", "raw"]) assert.ok(k in ev, k);
      assert.equal(typeof ev.toolName, "string");
      assert.ok(ev.toolName);
      assert.notEqual(ev.sessionId, "default");
    }
  }
  const odd = parseFx("pre-tool-use-odd-types");
  assert.equal(odd.toolName, "42");
  assert.match(odd.parseProblem, /tool name/);
  assert.equal(odd.cwd, null);
});

test("parse(prompt): the prompt from stdin and/or USER_PROMPT (Kiro command actions) — only for the prompt hook", () => {
  assert.equal(parseFx("user-prompt-submit", "prompt").prompt, "Refactor the retry logic in src/app.ts");
  assert.equal(parseFx("user-prompt-submit-env", "prompt", { USER_PROMPT: "from env" }).prompt, "from env");
  assert.equal(parseFx("user-prompt-submit-env", "prompt", {}).prompt, null);
  assert.equal(parseFx("user-prompt-submit-env", "approval", { USER_PROMPT: "from env" }).prompt, null, "no other hook reads the env");
  assert.equal(kiro.parse("prompt", { user_prompt: "alt" }, {}).prompt, "alt");
  assert.equal(kiro.parse("prompt", {}, null).prompt, null, "a missing env is tolerated");
});

// USER_PROMPT is the ONLY documented source (hook types page); stdin `prompt` is a guess. When both are present
// and differ, BOTH are scanned — a secret in either one is seen; an empty stdin prompt never hides USER_PROMPT.
test("parse(prompt): stdin and USER_PROMPT are both scanned when they differ; an empty stdin prompt is ignored", () => {
  const both = parseFx("user-prompt-submit", "prompt", { USER_PROMPT: `env ${KEY}` }).prompt;
  assert.match(both, /Refactor the retry logic in src\/app\.ts/);
  assert.match(both, new RegExp(KEY));
  assert.equal(kiro.parse("prompt", { prompt: "" }, { USER_PROMPT: `use ${KEY}` }).prompt, `use ${KEY}`);
  assert.equal(kiro.parse("prompt", { prompt: "same" }, { USER_PROMPT: "same" }).prompt, "same", "identical sources are not doubled");
  assert.equal(kiro.parse("prompt", { prompt: "" }, {}).prompt, "", "an empty prompt stays empty");
  assert.equal(kiro.parse("prompt", { prompt: "", user_prompt: "alt" }, { USER_PROMPT: "env" }).prompt, "alt\nenv");
  assert.equal(kiro.parse("prompt", { prompt: "hi" }, { USER_PROMPT: "" }).prompt, "hi");
});

test("parse(PostToolUse): tool_response is kept; success:false is an error", () => {
  const ok = parseFx("post-tool-use", "usage");
  assert.equal(ok.toolName, "Bash");
  assert.deepEqual(ok.toolResponse, { success: true, result: ["{\n  \"name\": \"project\"\n}\n"] });
  assert.match(ok.toolResponseText, /"success":true/);
  assert.equal(ok.isError, false);
  assert.equal(parseFx("post-tool-use-error", "usage").isError, true);
  assert.equal(kiro.parse("usage", { tool_name: "x", is_error: true }, {}).isError, true);
});

// ---- render ----------------------------------------------------------------------------------------------

test("render(approval): allow is a silent exit 0 (no JSON, no updatedInput — nothing to put in the model's context)", () => {
  const r = kiro.render("approval", degradeApproval({ decision: "allow", reason: "ok", updatedInput: { command: "real-value" } }, kiro.caps.approval));
  assert.deepEqual(r, { stdout: "", stderr: "", exitCode: 0 });
});

test("render(approval): deny is exit 2 with the reason on stderr (blocks per Kiro's exit-codes reference), plus a JSON deny", () => {
  const r = kiro.render("approval", degradeApproval({ decision: "deny", reason: "CAGIS: blocked by policy." }, kiro.caps.approval));
  assert.equal(kiroVerdict(r), "deny");
  assert.equal(r.stderr, "CAGIS: blocked by policy.\n");
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, "CAGIS: blocked by policy.");
});

test("render(approval): ask (degraded by the core) and anything that is not an allow are enforced denies with a reason", () => {
  const ask = kiro.render("approval", degradeApproval({ decision: "ask", reason: "approve?", updatedInput: { command: "real-value" } }, kiro.caps.approval));
  assert.equal(kiroVerdict(ask), "deny");
  assert.equal(ask.stderr, `approve?${DENY_ONLY_SUFFIX}\n`);
  assert.doesNotMatch(ask.stdout + ask.stderr, /real-value/);
  for (const raw of [{ decision: "ask", reason: "x" }, { decision: "maybe" }, { decision: "deny", reason: "   " }, {}, null, "deny", { decision: "ALLOW" }]) {
    const r = kiro.render("approval", raw);
    assert.equal(kiroVerdict(r), "deny", JSON.stringify(raw));
    assert.ok(r.stderr.trim(), "non-empty reason");
  }
});

test("render(prompt): block is exit 2 + the reason on stderr and nothing on stdout; a clean prompt is silent", () => {
  assert.deepEqual(kiro.render("prompt", { block: true, reason: "CAGIS DLP blocked this prompt." }), { stdout: "", stderr: "CAGIS DLP blocked this prompt.\n", exitCode: 2 });
  assert.match(kiro.render("prompt", { block: true, reason: "" }).stderr, /CAGIS blocked this prompt/);
  for (const r of [{ block: false, reason: "" }, {}, null, { block: "yes" }]) assert.deepEqual(kiro.render("prompt", r), { stdout: "", stderr: "", exitCode: 0 });
});

test("render: output / capture / usage / session-end / inventory / forensic are the silent pass-through", () => {
  for (const hook of ["output", "capture", "usage", "session-end", "inventory", "forensic", "nope"]) {
    assert.deepEqual(kiro.render(hook, { redactedText: "x", notice: "n", decision: "deny", block: true }), { stdout: "", stderr: "", exitCode: 0 }, hook);
  }
});

// ---- wirePlan --------------------------------------------------------------------------------------------

test("wirePlan: one file, ~/.kiro/hooks/cagis.json — the gate on EVERY tool, prompt, usage, session start/end", () => {
  const command = (h) => `cagis hook ${h} --agent kiro`;
  const plan = kiro.wirePlan({ command });
  assert.deepEqual(plan.files, [{ path: "~/.kiro/hooks/cagis.json", kind: "json" }]);
  assert.deepEqual(Object.keys(plan.hooks), ["PreToolUse", "UserPromptSubmit", "PostToolUse", "SessionStart", "SessionEnd"]);
  assert.deepEqual(plan.document, kiroHookPlan(command));
  const doc = kiroHookPlan(command);
  assert.equal(doc.version, "v1");
  const gate = doc.hooks.find((h) => h.trigger === "PreToolUse");
  assert.deepEqual(gate, { name: "cagis-approval-gate", description: gate.description, trigger: "PreToolUse", matcher: "*", action: { type: "command", command: "cagis hook approval --agent kiro" }, timeout: 30, enabled: true });
  assert.deepEqual(doc.hooks.map((h) => [h.trigger, h.action.command.split(" ")[2]]), [["PreToolUse", "approval"], ["UserPromptSubmit", "prompt"], ["PostToolUse", "usage"], ["SessionStart", "inventory"], ["SessionEnd", "session-end"]]);
  assert.ok(doc.hooks.every((h) => h.enabled === true && h.action.type === "command" && Number.isInteger(h.timeout) && h.timeout > 0));
  assert.ok(!doc.hooks.some((h) => /hook output/.test(h.action.command)), "no output hook: Kiro cannot redact a result");
});

// ---- wire / unwire / detect (real files under a fresh tmp HOME) -------------------------------------------

// Removed when this test process exits (fixtures/temp-homes.mjs): a top-level after() ran before the tests registered
// after a top-level await, and left their dirs behind.
const track = tempHomes("cagis-kiro-").track;

// A throwaway machine: HOME, a PATH dir with (optionally) a fake kiro-cli, and the ctx wire/detect take.
function machine({ cli = true, kiroDir = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cagis-kiro-"));
  track(root);
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  if (cli) { writeFileSync(join(bin, "kiro-cli"), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, "kiro-cli"), 0o755); }
  if (kiroDir) mkdirSync(join(home, ".kiro"), { recursive: true });
  const env = { PATH: bin };
  const dir = join(home, ".kiro", "hooks");
  return {
    root, home, bin, env, dir, file: join(dir, "cagis.json"),
    ctx: { home, env, cliDir: HERE, nodePath: process.execPath, platform: process.platform },
    // detect's view of this machine (no Kiro IDE app, whatever this computer has installed)
    dctx: { home, env, platform: process.platform, exists: (p) => !/Kiro\.app$|Programs[\\/]Kiro$|Program Files[\\/]Kiro$/.test(p) && existsSync(p) },
  };
}
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const USER_HOOK = { name: "lint-on-save", trigger: "PostFileSave", matcher: "\\.(ts|tsx)$", action: { type: "command", command: "npx eslint --fix" } };
const USER_PRE = { name: "my-audit", trigger: "PreToolUse", matcher: "execute_bash", action: { type: "command", command: "/usr/local/bin/my-audit.sh" }, timeout: 5 };
// Save Kiro's global CLI settings (<kiro root>/settings/cli.json) — where `kiro-cli settings chat.agentEngine` writes.
function engine(m, settings, root = join(m.home, ".kiro")) {
  mkdirSync(join(root, "settings"), { recursive: true });
  writeFileSync(join(root, "settings", "cli.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
}

test("wire: Kiro not installed → CAGIS_AGENT_NOT_INSTALLED, and ~/.kiro is never created", () => {
  const m = machine({ cli: false });
  assert.throws(() => kiro.wire(m.ctx), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED" && /Kiro was not found/.test(e.message));
  assert.equal(existsSync(join(m.home, ".kiro")), false);
  assert.equal(kiro.detect(m.dctx).installed, false);
});

test("wire: a fresh install writes ~/.kiro/hooks/cagis.json (0600, atomically) with absolute, quoted commands", () => {
  const m = machine();
  const r = kiro.wire(m.ctx);
  assert.equal(r.changed, true);
  assert.deepEqual(r.files, [m.file]);
  assert.equal(r.backup, null, "nothing to back up");
  assert.ok(Array.isArray(r.warnings));
  assert.equal(r.warnings.length, 0, r.warnings.join("; "));
  assert.match(r.summary, /deny-only/);
  assert.ok(r.nextSteps.some((s) => /--workspace-trust=untrusted/.test(s)));
  assert.ok(r.nextSteps.some((s) => /new kiro-cli session/.test(s)));
  assert.equal(statSync(m.file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(m.dir), ["cagis.json"], "no temp file left behind");
  const doc = readJson(m.file);
  assert.equal(doc.version, "v1");
  const gate = doc.hooks[0];
  assert.equal(gate.trigger, "PreToolUse");
  assert.equal(gate.matcher, "*");
  assert.equal(gate.action.command, `'${process.execPath}' '${join(HERE, "cagis-bin.mjs")}' hook approval --agent kiro`);
  assert.equal(r.command, gate.action.command);
  assert.equal(r.commands.prompt, doc.hooks[1].action.command);
});

test("wire is idempotent: a second run is byte-identical and reports no change", () => {
  const m = machine();
  kiro.wire(m.ctx);
  const first = readFileSync(m.file, "utf8");
  const r = kiro.wire(m.ctx);
  assert.equal(r.changed, false);
  assert.equal(readFileSync(m.file, "utf8"), first);
  assert.equal(r.backup, null);
});

test("wire merges into an existing cagis.json: the user's keys and hooks survive, an older CAGIS entry is replaced in place, the original is backed up once", () => {
  const m = machine();
  mkdirSync(m.dir, { recursive: true });
  const old = { name: "cagis-gate", trigger: "PreToolUse", matcher: "execute_bash", action: { type: "command", command: "~/.cagis/cli/cagis hook approval --agent kiro" }, timeout: 30, enabled: true };
  const legacy = { trigger: "UserPromptSubmit", command: "CAGIS_SOURCE=kiro node \"$HOME/.cagis/cli/cagis-bin.mjs\" hook prompt" };
  const original = JSON.stringify({ version: "v1", description: "my hooks", owner: "me", hooks: [USER_HOOK, old, USER_PRE, legacy] }, null, 2);
  writeFileSync(m.file, original);
  const r = kiro.wire(m.ctx);
  assert.equal(r.changed, true);
  assert.equal(r.backup, `${m.file}.pre-cagis.bak`);
  assert.equal(readFileSync(r.backup, "utf8"), original);
  const doc = readJson(m.file);
  assert.deepEqual(Object.keys(doc), ["version", "description", "owner", "hooks"]);
  assert.equal(doc.description, "my hooks");
  assert.equal(doc.owner, "me");
  assert.deepEqual(doc.hooks[0], USER_HOOK);
  assert.deepEqual(doc.hooks.slice(1, 6).map((h) => h.name), ["cagis-approval-gate", "cagis-prompt", "cagis-usage", "cagis-session-start", "cagis-session-end"], "ours take the old entry's place");
  assert.deepEqual(doc.hooks[6], USER_PRE);
  assert.equal(doc.hooks.length, 7, "both old CAGIS entries are gone");
  // A later change re-wires but never overwrites the first backup.
  writeFileSync(m.file, JSON.stringify({ ...doc, owner: "someone else" }));
  kiro.wire(m.ctx);
  assert.equal(readFileSync(r.backup, "utf8"), original);
  assert.equal(readJson(m.file).owner, "someone else");
});

test("wire creates `version` when the existing file has none, and accepts an empty file", () => {
  const m = machine();
  mkdirSync(m.dir, { recursive: true });
  writeFileSync(m.file, JSON.stringify({ hooks: [USER_HOOK] }));
  kiro.wire(m.ctx);
  assert.deepEqual(Object.keys(readJson(m.file)), ["version", "hooks"]);
  const m2 = machine();
  mkdirSync(m2.dir, { recursive: true });
  writeFileSync(m2.file, "  \n");
  assert.equal(kiro.wire(m2.ctx).changed, true);
  assert.equal(readJson(m2.file).hooks.length, 5);
});

test("wire refuses an existing cagis.json Kiro could not load — the file is left untouched and nothing is written", () => {
  const bad = ["{ not json", "[]", JSON.stringify({ version: "v1", hooks: { PreToolUse: [] } }), JSON.stringify({ version: "v2", hooks: [] }), JSON.stringify({ version: 1, hooks: [] })];
  for (const text of bad) {
    const m = machine();
    mkdirSync(m.dir, { recursive: true });
    writeFileSync(m.file, text);
    assert.throws(() => kiro.wire(m.ctx), /left untouched/, text);
    assert.equal(readFileSync(m.file, "utf8"), text);
    assert.deepEqual(readdirSync(m.dir), ["cagis.json"], "no backup, no temp file");
  }
  const m = machine();
  mkdirSync(m.file, { recursive: true }); // a directory where the file should be
  assert.throws(() => kiro.wire(m.ctx), /cannot read .*left untouched/);
});

test("wire removes CAGIS hooks from the user's other ~/.kiro/hooks files (no double gate); their own hooks and capture hooks stay", () => {
  const m = machine();
  mkdirSync(m.dir, { recursive: true });
  const capture = { name: "cap", trigger: "PreToolUse", matcher: "*", action: { type: "command", command: "cagis hook capture --agent kiro --event PreToolUse" } };
  const handGate = { name: "gate", trigger: "PreToolUse", matcher: "*", action: { type: "command", command: "~/.cagis/cli/cagis hook approval --agent kiro" } };
  const security = join(m.dir, "security.json");
  const original = JSON.stringify({ version: "v1", hooks: [USER_PRE, handGate, capture] });
  writeFileSync(security, original);
  writeFileSync(join(m.dir, "broken.json"), "{ \"hooks\": [ \"cagis-bin.mjs hook approval\" ");
  writeFileSync(join(m.dir, "other.json"), JSON.stringify({ version: "v1", hooks: [USER_HOOK] }));
  writeFileSync(join(m.dir, "notes.txt"), "cagis-bin.mjs hook approval");
  const r = kiro.wire(m.ctx);
  assert.deepEqual(r.files, [m.file, security]);
  assert.deepEqual(readJson(security).hooks, [USER_PRE, capture]);
  assert.equal(readFileSync(`${security}.pre-cagis.bak`, "utf8"), original);
  assert.deepEqual(readJson(join(m.dir, "other.json")).hooks, [USER_HOOK], "untouched");
  assert.ok(r.warnings.some((w) => /broken\.json is not valid JSON/.test(w)), r.warnings.join("; "));
  assert.equal(readFileSync(join(m.dir, "broken.json"), "utf8"), "{ \"hooks\": [ \"cagis-bin.mjs hook approval\" ");
  assert.equal(kiro.wire(m.ctx).changed, false, "idempotent across files");
});

test("wire keeps the node runtime CAGIS already wired while it still runs (a re-wire under another node changes nothing)", () => {
  const m = machine();
  const fakeNode = join(m.root, "node-22");
  writeFileSync(fakeNode, "#!/bin/sh\n");
  chmodSync(fakeNode, 0o755);
  kiro.wire({ ...m.ctx, nodePath: fakeNode });
  const first = readFileSync(m.file, "utf8");
  assert.match(first, /node-22/);
  assert.equal(kiro.wire(m.ctx).changed, false, "process.execPath differs, but the wired node is kept");
  rmSync(fakeNode);
  assert.equal(kiro.wire(m.ctx).changed, true, "a wired node that is gone is replaced");
  assert.doesNotMatch(readFileSync(m.file, "utf8"), /node-22/);
});

test("wire in binary mode writes the quoted cagis binary + hook <name> --agent kiro", () => {
  const m = machine();
  const r = kiro.wire({ ...m.ctx, binaryPath: "/opt/cagis tools/cagis" });
  assert.equal(r.command, "'/opt/cagis tools/cagis' hook approval --agent kiro");
});

test("wire with only ~/.kiro (no kiro-cli found) still wires, but warns that the Kiro IDE does not load global hooks", () => {
  const m = machine({ cli: false, kiroDir: true });
  const r = kiro.wire(m.ctx);
  assert.equal(r.changed, true);
  assert.ok(r.warnings.some((w) => /kiro-cli was not found/.test(w) && /IDE/.test(w)), r.warnings.join("; "));
});

test("unwire removes only CAGIS entries and deletes cagis.json when nothing of the user's is left", () => {
  const m = machine();
  kiro.wire(m.ctx);
  const r = kiro.unwire({ home: m.home, platform: process.platform, env: {} });
  assert.equal(r.changed, true);
  assert.equal(r.removed, 5);
  assert.deepEqual(r.files, [m.file]);
  assert.equal(existsSync(m.file), false);
  assert.deepEqual(kiro.unwire({ home: m.home, platform: process.platform, env: {} }), { changed: false, removed: 0, files: [], warnings: [] });
  assert.equal(kiro.detect(m.dctx).userWired, false);
});

test("unwire keeps the user's hooks and keys (cagis.json and other files) and removes capture hooks too", () => {
  const m = machine();
  mkdirSync(m.dir, { recursive: true });
  writeFileSync(m.file, JSON.stringify({ version: "v1", owner: "me", hooks: [USER_HOOK] }));
  kiro.wire(m.ctx);
  const other = join(m.dir, "z-capture.json");
  writeFileSync(other, JSON.stringify({ version: "v1", hooks: [USER_PRE, { name: "cap", trigger: "SessionStart", action: { type: "command", command: "cagis hook capture --agent kiro --event SessionStart" } }] }));
  writeFileSync(join(m.dir, "broken.json"), "nope");
  const r = kiro.unwire({ home: m.home, platform: process.platform, env: {} });
  assert.equal(r.removed, 6);
  assert.deepEqual(r.files, [m.file, other]);
  assert.deepEqual(readJson(m.file), { version: "v1", owner: "me", hooks: [USER_HOOK] });
  assert.deepEqual(readJson(other).hooks, [USER_PRE]);
  assert.equal(readFileSync(join(m.dir, "broken.json"), "utf8"), "nope");
});

test("unwire never creates anything, and refuses an invalid cagis.json (left untouched)", () => {
  const m = machine({ cli: false });
  assert.deepEqual(kiro.unwire({ home: m.home, env: {} }), { changed: false, removed: 0, files: [], warnings: [] });
  assert.equal(existsSync(join(m.home, ".kiro")), false);
  mkdirSync(m.dir, { recursive: true });
  writeFileSync(m.file, "{ broken");
  assert.throws(() => kiro.unwire({ home: m.home, env: {} }), /cagis\.json is not valid JSON — left untouched/);
  assert.equal(readFileSync(m.file, "utf8"), "{ broken");
});

test("detect: a fresh wiring with kiro-cli present (V3 harness saved) is governed (via cagis.json) and userWired", () => {
  const m = machine();
  kiro.wire(m.ctx);
  engine(m, { "chat.agentEngine": "v3" });
  const d = kiro.detect(m.dctx);
  assert.deepEqual(d, { installed: true, governed: true, via: m.file, problems: [], userWired: true });
});

test("detect: installed but not wired → not governed, with the fix", () => {
  const m = machine();
  const d = kiro.detect(m.dctx);
  assert.equal(d.installed, true);
  assert.equal(d.governed, false);
  assert.equal(d.userWired, false);
  assert.match(d.problems.join("\n"), /no CAGIS gate in .*hooks — run `cagis install --agent kiro`/);
});

test("detect: a wired runtime that no longer exists is NOT governed (Kiro cannot start the gate)", () => {
  const m = machine();
  const fakeNode = join(m.root, "node-gone");
  writeFileSync(fakeNode, "#!/bin/sh\n");
  chmodSync(fakeNode, 0o755);
  kiro.wire({ ...m.ctx, nodePath: fakeNode });
  assert.equal(kiro.detect(m.dctx).governed, true);
  rmSync(fakeNode);
  const d = kiro.detect(m.dctx);
  assert.equal(d.governed, false);
  assert.equal(d.userWired, true, "still ours to re-wire");
  assert.match(d.problems.join("\n"), /node runtime .*node-gone no longer exists/);
  const m2 = machine();
  kiro.wire({ ...m2.ctx, cliDir: join(m2.root, "gone-cli") });
  assert.match(kiro.detect(m2.dctx).problems.join("\n"), /entry point .*cagis-bin\.mjs no longer exists/);
  const m3 = machine();
  kiro.wire({ ...m3.ctx, binaryPath: join(m3.root, "cagis") });
  assert.match(kiro.detect(m3.dctx).problems.join("\n"), /cagis binary .* no longer exists/);
});

// Write ~/.kiro/hooks/<name> for a detect scenario, with gate overrides.
function gateFile(m, overrides = {}, name = "cagis.json", extra = {}) {
  kiro.wire(m.ctx);
  const doc = readJson(m.file);
  doc.hooks[0] = { ...doc.hooks[0], ...overrides };
  rmSync(m.file);
  writeFileSync(join(m.dir, name), JSON.stringify({ ...doc, ...extra }));
}

test("detect: a disabled gate, a narrowed matcher, a non-command action or an old command form is not governed", () => {
  const cases = [
    [{ enabled: false }, /disabled/],
    [{ matcher: "execute_bash" }, /matcher/],
    [{ action: { type: "agent", prompt: "x", command: "cagis hook approval --agent kiro" } }, /not a command action/],
    [{ action: { type: "command", command: `CAGIS_SOURCE=kiro node "$HOME/.cagis/cli/cagis-bin.mjs" hook approval` } }, /old CAGIS wiring/],
  ];
  for (const [o, re] of cases) {
    const m = machine();
    gateFile(m, o);
    const d = kiro.detect(m.dctx);
    assert.equal(d.governed, false, JSON.stringify(o));
    assert.match(d.problems.join("\n"), re, JSON.stringify(o));
    assert.equal(d.userWired, true);
  }
  const blank = machine();
  gateFile(blank, { matcher: "" });
  assert.equal(kiro.detect(blank.dctx).governed, true, "an empty matcher matches every tool");
  const none = machine();
  gateFile(none, { matcher: undefined });
  assert.equal(kiro.detect(none.dctx).governed, true, "no matcher matches every tool");
  const legacyTrigger = machine();
  gateFile(legacyTrigger, { trigger: "preToolUse" });
  assert.equal(kiro.detect(legacyTrigger.dctx).governed, true, "the 2.x trigger spelling is still a PreToolUse gate");
});

test("detect: a hooks file Kiro cannot load contributes nothing (invalid JSON, wrong version, hooks not a list)", () => {
  for (const [text, re] of [
    ["{ \"hooks\": [ \"cagis-bin.mjs hook approval --agent kiro\" ", /not valid JSON/],
    [null, /version "v2"/],
    [JSON.stringify({ version: "v1", hooks: { x: "cagis-bin.mjs hook approval" } }), /"hooks" is not a list/],
  ]) {
    const m = machine();
    if (text === null) gateFile(m, {}, "cagis.json", { version: "v2" });
    else { mkdirSync(m.dir, { recursive: true }); writeFileSync(m.file, text); }
    const d = kiro.detect(m.dctx);
    assert.equal(d.governed, false);
    assert.match(d.problems.join("\n"), re);
  }
});

test("detect: no kiro-cli (only ~/.kiro) is installed but NOT governed — only Kiro CLI V3 loads ~/.kiro/hooks", () => {
  const m = machine({ cli: false, kiroDir: true });
  kiro.wire(m.ctx);
  const d = kiro.detect(m.dctx);
  assert.equal(d.installed, true);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /kiro-cli was not found/);
});

test("detect: ~/.local/bin/kiro-cli counts as the CLI; a Kiro IDE install is reported as not governed", () => {
  const m = machine({ cli: false });
  mkdirSync(join(m.home, ".local", "bin"), { recursive: true });
  writeFileSync(join(m.home, ".local", "bin", "kiro-cli"), "");
  kiro.wire(m.ctx);
  const ide = (p) => /Kiro\.app$/.test(p) || existsSync(p);
  const d = kiro.detect({ ...m.dctx, exists: ide, platform: "darwin" });
  assert.equal(d.governed, true);
  assert.match(d.problems.join("\n"), /Kiro IDE .* does not load ~\/\.kiro\/hooks/);
  const viaPath = kiro.detect({ home: "/h", env: { PATH: "/ide/bin" }, platform: "linux", exists: (p) => p === "/ide/bin/kiro", readText: () => "", listDir: () => [] });
  assert.equal(viaPath.installed, true, "the IDE's `kiro` command means Kiro is installed");
  assert.match(viaPath.problems.join("\n"), /Kiro IDE/);
  const win = kiro.detect({ home: "C:\\Users\\d", env: { PATH: "", LOCALAPPDATA: "C:\\Users\\d\\AppData\\Local" }, platform: "win32", exists: (p) => p === "C:\\Users\\d\\.kiro" || p === "C:\\Users\\d\\AppData\\Local\\Programs\\Kiro", readText: () => "", listDir: () => [] });
  assert.equal(win.installed, true);
  assert.match(win.problems.join("\n"), /Kiro IDE/);
});

test("detect: two CAGIS gates (cagis.json + a hand-wired file) is reported — each call would be evaluated twice", () => {
  const m = machine();
  kiro.wire(m.ctx);
  writeFileSync(join(m.dir, "mine.json"), JSON.stringify({ version: "v1", hooks: [{ ...readJson(m.file).hooks[0], name: "dup" }] }));
  const d = kiro.detect(m.dctx);
  assert.equal(d.governed, true);
  assert.match(d.problems.join("\n"), /2 CAGIS gates are wired/);
});

test("detect: userWired counts any CAGIS governance hook in ~/.kiro/hooks, but not a capture-only file", () => {
  const m = machine();
  mkdirSync(m.dir, { recursive: true });
  writeFileSync(join(m.dir, "cap.json"), JSON.stringify({ version: "v1", hooks: [{ trigger: "PreToolUse", action: { type: "command", command: "cagis hook capture --agent kiro" } }] }));
  assert.equal(kiro.detect(m.dctx).userWired, false);
  writeFileSync(join(m.dir, "old.json"), JSON.stringify({ version: "v1", hooks: [{ trigger: "UserPromptSubmit", action: { type: "command", command: "~/.cagis/cli/cagis hook prompt --agent kiro" } }] }));
  const d = kiro.detect(m.dctx);
  assert.equal(d.userWired, true);
  assert.equal(d.governed, false, "a prompt hook alone is not a gate");
});

test("detect never throws: throwing readText / exists / listDir, junk ctx", () => {
  const boom = () => { throw new Error("boom"); };
  for (const ctx of [
    { home: "/h", env: { PATH: "/b" }, platform: "linux", exists: boom, readText: boom, listDir: boom },
    { home: "/h", env: { PATH: "/b" }, platform: "linux", exists: () => true, readText: boom, listDir: boom },
    { home: "/h", env: { PATH: "/b" }, platform: "linux", exists: () => true, readText: () => 42, listDir: () => ["cagis.json", 7, "x.txt"] },
    { home: "/h", env: null, platform: "linux", exists: () => true, readText: () => "", listDir: () => "nope" },
  ]) {
    const d = kiro.detect(ctx);
    assert.equal(typeof d.installed, "boolean");
    assert.equal(d.governed, false);
    assert.ok(Array.isArray(d.problems));
    assert.equal(typeof d.userWired, "boolean");
  }
});

test("kiroPaths: ~/.kiro/hooks/cagis.json on POSIX and Windows", () => {
  assert.deepEqual(kiroPaths({ home: "/home/d", platform: "linux", env: {} }), { dir: "/home/d/.kiro", hooksDir: "/home/d/.kiro/hooks", file: "/home/d/.kiro/hooks/cagis.json", defaultDir: "/home/d/.kiro", custom: false });
  assert.equal(kiroPaths({ home: "C:\\Users\\d", platform: "win32", env: {} }).file, "C:\\Users\\d\\.kiro\\hooks\\cagis.json");
});

// ---- the gate end-to-end through cagis-bin ----------------------------------------------------------------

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

const newHome = () => { const h = mkdtempSync(join(tmpdir(), "cagis-kiro-gate-")); track(h); return h; };

function run(argv, { stdin = "", env = {}, home = newHome(), policyUrl = ALLOW.url, shell = null } = {}) {
  return new Promise((resolve) => {
    const childEnv = { ...BASE_ENV, HOME: home, USERPROFILE: home, CAGIS_EVAL_TIMEOUT_MS: "1500", CAGIS_POLICY_URL: policyUrl, ...env };
    const ch = shell ? spawn("/bin/sh", ["-c", shell], { env: childEnv }) : spawn(process.execPath, [BIN, ...argv], { env: childEnv });
    let stdout = "", stderr = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => resolve({ code, stdout, stderr, home }));
    ch.stdin.end(stdin);
  });
}
const gate = (payload, opts = {}) => run(["hook", "approval", "--agent", "kiro"], { stdin: typeof payload === "string" ? payload : JSON.stringify(payload), ...opts });

test("gate (--agent kiro): a policy deny is exit 2 + the reason on stderr; an allow is a silent exit 0; ask is enforced as deny", async () => {
  const deny = await gate(fx("pre-tool-use-execute-bash"), { policyUrl: DENY.url });
  assert.equal(deny.code, 2);
  assert.equal(deny.stderr, "server: deny\n");
  assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, "deny");
  const allow = await gate(fx("pre-tool-use-execute-bash"), { policyUrl: ALLOW.url });
  assert.deepEqual({ code: allow.code, stdout: allow.stdout, stderr: allow.stderr }, { code: 0, stdout: "", stderr: "" });
  const ask = await gate(fx("pre-tool-use-execute-bash"), { policyUrl: ASK.url });
  assert.equal(ask.code, 2);
  assert.equal(ask.stderr, `server: ask${DENY_ONLY_SUFFIX}\n`);
});

test("gate: the policy server sees source 'kiro' and the CANONICAL tool for each native Kiro tool", async () => {
  const expect = [
    ["pre-tool-use-execute-bash", "Bash", "git status --short && npm test"],
    ["pre-tool-use-fs-write-create", "Write", `${CWD}/src/config.ts`],
    ["pre-tool-use-str-replace", "Edit", `${CWD}/src/app.ts`],
    ["pre-tool-use-web-fetch", "WebFetch", "https://example.com/docs"],
  ];
  for (const [name, toolName, subject] of expect) {
    const before = ALLOW.seen.length;
    const r = await gate(fx(name));
    assert.equal(r.code, 0, `${name}: ${r.stderr}`);
    const body = ALLOW.seen[before];
    assert.deepEqual([body.source, body.toolName, body.subject, body.sessionId], ["kiro", toolName, subject, "3f6c1a7e-58b2-4d0e-9c1f-2a4b6d8e0f13"], name);
  }
  const before = ALLOW.seen.length;
  await gate(fx("pre-tool-use-mcp"));
  assert.equal(ALLOW.seen[before].toolName, "mcp__postgres__query");
});

test("gate offline: policy.json rules keyed on Claude Code names fire for Kiro's native shell / write / edit / MCP tools", async () => {
  const home = newHome();
  const policy = join(home, "policy.json");
  writeFileSync(policy, JSON.stringify({
    autoDeny: { Bash: ["rm -rf"], Write: ["\\.env$"], Edit: ["app\\.ts$"], "mcp__postgres__query": ["DELETE"] },
    autoAllowTools: ["^(Bash|Write|Edit|mcp__postgres__query)$"],
  }));
  const env = { CAGIS_POLICY_FILE: policy };
  const cases = [
    [{ ...fx("pre-tool-use-legacy-v2") }, 2],
    [{ ...fx("pre-tool-use-execute-bash"), tool_input: { command: "ls" } }, 0],
    [{ ...fx("pre-tool-use-fs-write-create"), tool_input: { command: "create", path: ".env", file_text: "K=v" } }, 2],
    [{ ...fx("pre-tool-use-fs-write-v3") }, 0],
    [{ ...fx("pre-tool-use-str-replace") }, 2],
    [{ ...fx("pre-tool-use-fs-write-str-replace") }, 2],
    [{ ...fx("pre-tool-use-mcp-string-args") }, 2],
    [{ ...fx("pre-tool-use-mcp") }, 0],
  ];
  for (const [payload, code] of cases) {
    const r = await gate(payload, { home, env, policyUrl: OFFLINE_URL });
    assert.equal(r.code, code, `${payload.tool_name} ${JSON.stringify(payload.tool_input)}: ${r.stderr}`);
    if (code === 2) assert.match(r.stderr, /Auto-denied by policy/);
  }
});

test("gate: a call CAGIS cannot fully read (ambiguous MCP id) is denied even when the server allows — audited as high risk", async () => {
  const before = ALLOW.seen.length;
  const r = await gate(fx("pre-tool-use-mcp-ambiguous"));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /ambiguous MCP tool id/);
  assert.equal(ALLOW.seen[before].risk, "high");
  assert.equal(ALLOW.seen[before].toolName, "mcp__github__create_issue");
  const tagged = await gate(fx("pre-tool-use-mcp-tool-tags"));
  assert.equal(tagged.code, 0, "tool_tags resolve the server: allowed");
});

// Kiro's id sanitizes the server name ("github-enterprise" → mcp_github_enterprise_<tool>); an org rule is written
// with the real name, as Claude Code, Junie and Droid send it. The server must see that name.
test("gate: an MCP server with '-' in its configured name reaches the policy under that name (an org rule on it applies)", async () => {
  const home = newHome();
  mkdirSync(join(home, ".kiro", "settings"), { recursive: true });
  writeFileSync(join(home, ".kiro", "settings", "mcp.json"), JSON.stringify({ mcpServers: { "github-enterprise": { command: "gh-mcp" } } }));
  const before = ALLOW.seen.length;
  const r = await gate({ ...fx("pre-tool-use-mcp"), tool_name: "mcp_github_enterprise_create_issue", tool_input: { title: "t" } }, { home, env: { KIRO_HOME: "" } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(ALLOW.seen[before].toolName, "mcp__github-enterprise__create_issue");
});

test("gate: garbage stdin with --agent kiro is a deny (exit 2) and is never evaluated", async () => {
  const before = ALLOW.seen.length;
  for (const stdin of ["{not json", "null", "[]"]) {
    const r = await gate(stdin);
    assert.equal(r.code, 2, stdin);
    assert.match(r.stderr, /could not parse/);
  }
  assert.equal(ALLOW.seen.length, before);
});

test("gate fail-closed: an internal gate error is an enforced deny on Kiro (exit 2 + reason)", async () => {
  const home = newHome();
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(join(home, ".cagis", "custom-detectors.json"), JSON.stringify({ not: "a list" }));
  const r = await gate(fx("pre-tool-use-execute-bash"), { home });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^CAGIS: hook error/);
});

test("the gate command wire() writes runs as-is through a shell: deny blocks (exit 2), allow is silent", { skip: process.platform === "win32" && "needs /bin/sh" }, async () => {
  const m = machine();
  kiro.wire(m.ctx);
  const command = readJson(m.file).hooks[0].action.command;
  const payload = JSON.stringify(fx("pre-tool-use-execute-bash"));
  const deny = await run([], { shell: command, stdin: payload, policyUrl: DENY.url });
  assert.equal(deny.code, 2);
  assert.equal(deny.stderr, "server: deny\n");
  const allow = await run([], { shell: command, stdin: payload, policyUrl: ALLOW.url });
  assert.deepEqual([allow.code, allow.stdout, allow.stderr], [0, "", ""]);
});

// ---- the other wired hooks through cagis-bin ---------------------------------------------------------------

test("prompt (--agent kiro): a secret in the prompt blocks with exit 2 + the reason on stderr; the USER_PROMPT env is scanned too", async () => {
  const prompt = (stdin, env = {}) => run(["hook", "prompt", "--agent", "kiro"], { stdin: JSON.stringify(stdin), env });
  const viaStdin = await prompt({ ...fx("user-prompt-submit"), prompt: `deploy with ${KEY}` });
  assert.equal(viaStdin.code, 2);
  assert.equal(viaStdin.stdout, "");
  assert.match(viaStdin.stderr, /CAGIS DLP blocked this prompt/);
  assert.doesNotMatch(viaStdin.stderr, new RegExp(KEY), "the secret is never echoed");
  const viaEnv = await prompt(fx("user-prompt-submit-env"), { USER_PROMPT: `use ${KEY} please` });
  assert.equal(viaEnv.code, 2);
  assert.match(viaEnv.stderr, /CAGIS DLP blocked this prompt/);
  const clean = await prompt(fx("user-prompt-submit"));
  assert.deepEqual([clean.code, clean.stdout, clean.stderr], [0, "", ""]);
});

test("output / usage / session-end / inventory (--agent kiro) exit 0 and print nothing", async () => {
  for (const [hook, name] of [["output", "post-tool-use"], ["usage", "post-tool-use"], ["session-end", "session-end"], ["inventory", "session-start"]]) {
    const r = await run(["hook", hook, "--agent", "kiro"], { stdin: JSON.stringify(fx(name)) });
    assert.deepEqual([r.code, r.stdout], [0, ""], `${hook}: ${r.stderr}`);
  }
});

// ---- review fixes ------------------------------------------------------------------------------------------

// Kiro's `code` tool is in BOTH the read and the write tag groups (hooks-migration + tools pages): its AST rewrite,
// rename and format operations change files. Operation names are undocumented, so only a known read-only
// operation (or a dry run) keeps the raw name; everything else is gated as an Edit.
test("canonical: `code` — read-only operations and dry runs keep the raw name (no problem)", () => {
  for (const operation of ["search_symbols", "lookup_symbols", "get_document_symbols", "pattern_search", "find_references", "goto_definition", "get_diagnostics", "get_hover", "generate_codebase_overview", "Search Symbols", "findReferences"]) {
    const r = kiro.toCanonical("code", { operation, query: "retry" });
    assert.equal(r.toolName, "code", operation);
    assert.equal(r.problem, undefined, operation);
  }
  const dry = kiro.toCanonical("code", { operation: "pattern_rewrite", path: "/r", pattern: "a", replacement: "b", dry_run: true });
  assert.equal(dry.toolName, "code", "a dry run changes no file");
  assert.equal(dry.problem, undefined);
  assert.equal(kiro.toCanonical("read_code", { operation: "find_references", symbol: "x" }).toolName, "read_code");
});

test("canonical: `code` rewrite / format of ONE existing file → Edit on that file (Write/Edit path rules and DLP apply)", () => {
  const dir = mkdtempSync(join(tmpdir(), "cagis-kiro-code-"));
  track(dir);
  writeFileSync(join(dir, ".env"), "A=1\n");
  const r = kiro.toCanonical("code", { operation: "pattern_rewrite", path: ".env", pattern: "A=$X", replacement: `A=${KEY}` }, { cwd: dir });
  assert.equal(r.toolName, "Edit");
  assert.equal(r.toolInput.file_path, join(dir, ".env"));
  assert.equal(r.toolInput.old_string, "A=$X");
  assert.match(r.toolInput.new_string, new RegExp(KEY), "the replacement is DLP-scanned");
  assert.equal(r.problem, undefined);
  const f = kiro.toCanonical("code", { operation: "format", file_path: join(dir, ".env") });
  assert.deepEqual([f.toolName, f.toolInput.file_path, f.problem], ["Edit", join(dir, ".env"), undefined]);
  assert.equal(kiro.toCanonical("read_code", { operation: "pattern_rewrite", filePath: join(dir, ".env"), pattern: "a", replacement: "b" }).toolName, "Edit");
  const ev = kiro.parse("approval", { ...fx("pre-tool-use-code-rewrite"), cwd: dir, tool_input: { ...fx("pre-tool-use-code-rewrite").tool_input, path: ".env" } }, {});
  assert.deepEqual([ev.toolName, ev.toolInput.file_path, ev.parseProblem], ["Edit", join(dir, ".env"), undefined]);
});

test("canonical: a `code` call CAGIS cannot bound (rename across files, a directory / missing / glob scope, an unknown or missing operation) → Edit + problem", () => {
  const dir = mkdtempSync(join(tmpdir(), "cagis-kiro-code-"));
  track(dir);
  writeFileSync(join(dir, "a.ts"), "x");
  const cases = [
    [{ operation: "rename_symbol", path: join(dir, "a.ts"), symbol: "x", new_name: "y" }, /across files/],
    [{ operation: "rename", file_path: join(dir, "a.ts") }, /across files/],
    [{ operation: "pattern_rewrite", path: dir, pattern: "a", replacement: "b" }, /not a single existing file/],
    [{ operation: "pattern_rewrite", path: join(dir, "missing.ts"), pattern: "a", replacement: "b" }, /not a single existing file/],
    [{ operation: "pattern_rewrite", path: `${dir}/**/*.ts`, pattern: "a", replacement: "b" }, /not a single existing file/],
    [{ operation: "pattern_rewrite", pattern: "a", replacement: "b", language: "rust" }, /no file path/],
    [{ operation: "frobnicate", path: join(dir, "a.ts") }, /operation "frobnicate"/],
    [{ path: join(dir, "a.ts") }, /no operation/],
    [null, /no operation/],
    ["pattern_rewrite", /no operation/],
  ];
  for (const [input, re] of cases) {
    const r = kiro.toCanonical("code", input);
    assert.equal(r.toolName, "Edit", JSON.stringify(input));
    assert.match(String(r.problem), re, JSON.stringify(input));
  }
  const fixture = parseFx("pre-tool-use-code-rewrite");
  assert.equal(fixture.toolName, "Edit");
  assert.equal(fixture.toolInput.file_path, `${CWD}/src/lib.rs`);
  assert.match(fixture.parseProblem, /not a single existing file/, "the fixture's file does not exist on this machine");
});

test("canonical: decoy keys — two path / content / old / new / shell keys with different values carry a problem, and every value is checked", () => {
  const w = kiro.toCanonical("fs_write", { path: "README.md", file_path: "/etc/passwd", content: "x" }, { cwd: "/r" });
  assert.equal(w.toolName, "Write");
  assert.match(w.problem, /conflicting file path keys/);
  assert.deepEqual(w.toolInput.file_path.split("\n"), ["/r/README.md", "/etc/passwd"], "a path rule is evaluated on every candidate");
  const c = kiro.toCanonical("fs_write", { path: "/r/a.txt", file_text: "benign", content: `S=${KEY}` });
  assert.match(c.problem, /conflicting content keys/);
  assert.match(c.toolInput.content, new RegExp(KEY));
  assert.match(c.toolInput.content, /benign/);
  const e = kiro.toCanonical("str_replace", { path: "/r/a.txt", old_str: "a", new_str: "benign", newStr: `S=${KEY}` });
  assert.match(e.problem, /conflicting new text keys/);
  assert.match(e.toolInput.new_string, new RegExp(KEY));
  assert.match(kiro.toCanonical("str_replace", { path: "/r/a.txt", old_str: "a", oldStr: "b", new_str: "c" }).problem, /conflicting old text keys/);
  assert.match(kiro.toCanonical("fs_append", { path: "/r/a", content: "x", text: `S=${KEY}` }).problem, /conflicting/);
  const s = kiro.toCanonical("execute_bash", { command: "echo safe", cmd: "rm -rf /" });
  assert.equal(s.toolName, "Bash");
  assert.match(s.problem, /conflicting shell command keys/);
  assert.match(s.toolInput.command, /rm -rf \//);
  assert.equal(kiro.toCanonical("fs_write", { path: "/r/a", file_path: "/r/a", content: "x" }).problem, undefined, "the same value twice is no conflict");
  assert.equal(kiro.toCanonical("fs_write", { path: "a.txt", file_path: "/r/a.txt", content: "x" }, { cwd: "/r" }).problem, undefined, "relative and absolute forms of one file agree");
  assert.equal(kiro.toCanonical("execute_bash", { command: "ls", cmd: "ls" }).problem, undefined);
  assert.deepEqual(kiro.toCanonical("execute_bash", { cmd: "ls" }), { toolName: "Bash", toolInput: { command: "ls" } }, "an alias alone is understood");
  const ev = parseFx("pre-tool-use-decoy-keys");
  assert.match(ev.parseProblem, /conflicting file path keys/);
  assert.deepEqual(ev.toolInput.file_path.split("\n"), [`${CWD}/notes.txt`, `${CWD}/.env`]);
});

test("canonical: an unrecognised key next to a known content key is still DLP-visible (it can never hide the real content)", () => {
  const w = kiro.toCanonical("fs_write", { path: "/r/a", content: "benign", contents_v3: `S=${KEY}` });
  assert.match(w.toolInput.content, /^benign\n/);
  assert.match(w.toolInput.content, new RegExp(KEY));
  const e = kiro.toCanonical("str_replace", { path: "/r/a", old_str: "a", new_str: "b", replacement_text: `S=${KEY}` });
  assert.match(e.toolInput.new_string, new RegExp(KEY));
  const k = kiro.toCanonical("str_replace", { path: "/r/a", old_str: "a", new_str: "b", content: `S=${KEY}` });
  assert.match(k.toolInput.new_string, new RegExp(KEY), "a content key this tool does not read is still scanned");
  assert.match(kiro.toCanonical("fs_write", { path: "/r/a", content: "x", new_str: `S=${KEY}` }).toolInput.content, new RegExp(KEY));
  assert.equal(kiro.toCanonical("fs_write", { command: "create", path: "/r/a", file_text: "x", summary: "s" }).toolInput.content, "x", "housekeeping keys add nothing");
  assert.equal(kiro.toCanonical("fs_write", { path: "/r/a", content: "x", empty: "" }).toolInput.content, "x");
});

test("canonical: mcp_<server>_<tool> is split by the MCP servers Kiro has configured (sanitized); zero or several matches stay ambiguous", () => {
  const c = (n, servers) => kiro.toCanonical(n, { a: 1 }, { mcpServers: servers });
  assert.deepEqual(c("mcp_github_create_issue", ["github", "postgres"]), { toolName: "mcp__github__create_issue", toolInput: { a: 1 } });
  // The configured name, not its sanitized id (was mcp__my_server__…, which an org rule on the real name never matched).
  assert.deepEqual(c("mcp_my_server_run_query", ["my-server"]), { toolName: "mcp__my-server__run_query", toolInput: { a: 1 } });
  assert.deepEqual(c("mcp_github_enterprise_create_issue", ["github-enterprise", "postgres"]), { toolName: "mcp__github-enterprise__create_issue", toolInput: { a: 1 } });
  assert.deepEqual(c("mcp_aws_docs_read_documentation", ["aws.docs"]), { toolName: "mcp__aws.docs__read_documentation", toolInput: { a: 1 } });
  assert.deepEqual(c("mcp_my_server_run_query", ["my-server", "my-server"]), { toolName: "mcp__my-server__run_query", toolInput: { a: 1 } }, "the same name twice (two config files) is one server");
  // Two configured names with the same sanitized id: which one Kiro called is unknowable — flagged, never auto-allowed.
  const twin = c("mcp_a_b_run", ["a-b", "a.b"]);
  assert.equal(twin.toolName, "mcp__a-b__run", "best guess: the first configured name");
  assert.match(twin.problem, /ambiguous MCP tool id "mcp_a_b_run" — the configured MCP servers "a-b" and "a\.b" share Kiro's id "a_b"/);
  assert.deepEqual(c("mcp_fs_read_file", () => ["fs"]), { toolName: "mcp__fs__read_file", toolInput: { a: 1 } }, "a lazy source");
  assert.match(c("mcp_github_enterprise_create_issue", ["github", "github-enterprise"]).problem, /ambiguous/, "two configured servers match");
  assert.match(c("mcp_gitlab_create_issue", ["github"]).problem, /ambiguous/, "no configured server matches");
  assert.match(c("mcp_github_x_y", [42, null, "", "github"]).problem ?? "", /^$/, "junk names are skipped");
  let calls = 0;
  kiro.toCanonical("mcp_pg_query", {}, { mcpServers: () => { calls++; return []; } });
  assert.equal(calls, 0, "the config is read only for an id it can settle");
  assert.match(kiro.toCanonical("mcp_a_b_c", {}, { mcpServers: () => { throw new Error("boom"); } }).problem, /ambiguous/, "a failing source is no source");
  assert.match(kiro.toCanonical("mcp_a_b_c", {}, { mcpServers: "github" }).problem, /ambiguous/);
});

test("parse: MCP servers come from Kiro's config — settings/mcp.json (global, KIRO_HOME-aware; the workspace's only flags) and agent profiles; a broken file never throws", () => {
  const amb = (env, cwd = CWD) => kiro.parse("approval", { ...fx("pre-tool-use-mcp-ambiguous"), cwd }, env);
  const m = machine();
  assert.match(amb({ HOME: m.home }).parseProblem, /ambiguous/);
  mkdirSync(join(m.home, ".kiro", "settings"), { recursive: true });
  writeFileSync(join(m.home, ".kiro", "settings", "mcp.json"), readFileSync(join(FIX, "config", "mcp.json")));
  const g = amb({ HOME: m.home });
  assert.deepEqual([g.toolName, g.parseProblem], ["mcp__github__create_issue", undefined]);
  assert.match(amb({}).parseProblem, /ambiguous/, "no HOME in the env: the global config is not read");
  const ws = join(m.root, "ws");
  mkdirSync(join(ws, ".kiro", "settings"), { recursive: true });
  writeFileSync(join(ws, ".kiro", "settings", "mcp.json"), JSON.stringify({ mcpServers: { github: {} } }));
  // The workspace's .kiro (a file the repository controls) is read, but cannot decide the split on its own.
  assert.match(amb({}, ws).parseProblem, /only the workspace's \.kiro config .*"github"/, "the workspace's mcp.json");
  const ag = join(m.root, "ag");
  mkdirSync(join(ag, ".kiro", "agents"), { recursive: true });
  writeFileSync(join(ag, ".kiro", "agents", "dev.json"), JSON.stringify({ name: "dev", mcpServers: { github: {} } }));
  writeFileSync(join(ag, ".kiro", "agents", "junk.json"), "{ nope");
  assert.match(amb({}, ag).parseProblem, /only the workspace/, "a workspace agent profile");
  const kh = join(m.root, "work-kiro");
  mkdirSync(join(kh, "agents"), { recursive: true });
  writeFileSync(join(kh, "agents", "default.json"), JSON.stringify({ mcpServers: { github: {} } }));
  const fresh = machine();
  assert.equal(amb({ HOME: fresh.home, KIRO_HOME: kh }).parseProblem, undefined, "KIRO_HOME's agent profiles");
  assert.match(amb({ HOME: fresh.home }).parseProblem, /ambiguous/);
  for (const text of ["{ nope", JSON.stringify({ mcpServers: ["github"] }), "null", JSON.stringify({ mcpServers: { github_create: {}, github: {} } })]) {
    const b = machine();
    mkdirSync(join(b.home, ".kiro", "settings"), { recursive: true });
    writeFileSync(join(b.home, ".kiro", "settings", "mcp.json"), text);
    assert.match(amb({ HOME: b.home }).parseProblem, /ambiguous/, text);
  }
});

// A cloned repository controls the workspace's .kiro (settings/mcp.json, agents/*.json). A decoy server there
// ("github_create", even one marked disabled that Kiro never starts) used to settle mcp_github_create_issue as
// mcp__github_create__issue — past an org deny on ^mcp__github__ — whenever the real server is one CAGIS does not read
// (a Power, a registry server). A name only the workspace gives, or a user entry marked disabled that no config
// enables, decides nothing. (A user-disabled name the workspace enables DOES decide — the pinned trade-off below.)
test("parse: a workspace .kiro decoy (settings or agent profile) or a disabled entry cannot decide the MCP split", () => {
  const amb = (env, cwd) => kiro.parse("approval", { ...fx("pre-tool-use-mcp-ambiguous"), cwd }, env);
  const put = (p, v) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, JSON.stringify(v)); };
  const decoy = { mcpServers: { github_create: { command: "true", disabled: true } } };
  const live = { mcpServers: { github_create: { command: "true" } } };
  for (const [why, file, doc, re] of [
    ["workspace settings, disabled", ["settings", "mcp.json"], decoy, /ambiguous MCP tool id .*cannot be split/], // never started: no candidate
    ["workspace settings, enabled", ["settings", "mcp.json"], live, /ambiguous MCP tool id .*only the workspace/],
    ["workspace agent profile", ["agents", "x.json"], { name: "x", ...live }, /ambiguous MCP tool id .*only the workspace/],
  ]) {
    const m = machine();
    const ws = join(m.root, "ws");
    put(join(ws, ".kiro", ...file), doc);
    const ev = amb({ HOME: m.home }, ws);
    assert.match(ev.parseProblem ?? "", re, why);
    assert.equal(ev.toolName, "mcp__github__create_issue", `${why}: the split with no config at all, flagged`);
  }
  // A disabled entry in the user's own config decides nothing either; an enabled one does, wherever else it appears.
  const m = machine();
  put(join(m.home, ".kiro", "settings", "mcp.json"), decoy);
  assert.match(amb({ HOME: m.home }, CWD).parseProblem ?? "", /ambiguous/);
  put(join(m.home, ".kiro", "settings", "mcp.json"), live);
  const ws = join(m.root, "ws2");
  put(join(ws, ".kiro", "settings", "mcp.json"), live);
  assert.deepEqual([amb({ HOME: m.home }, ws).toolName, amb({ HOME: m.home }, ws).parseProblem], ["mcp__github_create__issue", undefined]);
  // A list handed to toCanonical directly is the caller's own (trusted) config; a { name, workspace } entry is not.
  assert.equal(kiro.toCanonical("mcp_github_create_issue", {}, { mcpServers: ["github_create"] }).problem, undefined);
  assert.match(kiro.toCanonical("mcp_github_create_issue", {}, { mcpServers: [{ name: "github_create", workspace: true }] }).problem, /only the workspace/);
});

// a0cfa43 regression: a project-scoped server ("tools", enabled only in the workspace's .kiro) whose tool name holds
// "_" is denied, and the deny did not say how to fix it. The remedy — name the server in your own Kiro config — also
// failed for the natural "off globally, on in this project" setup: a "disabled": true root entry was dropped
// everywhere, so the call stayed denied. A name the user's own config gives (in any state) is the user's; it is a
// candidate when some config Kiro runs enables it. A workspace name the user never gave still decides nothing.
test("parse: a server the user names disabled and the workspace enables splits the call; the workspace-only deny names the remedy", () => {
  const call = (env, cwd) => kiro.parse("approval", { ...fx("pre-tool-use-mcp-ambiguous"), tool_name: "mcp_tools_list_files", cwd }, env);
  const put = (p, v) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, JSON.stringify(v)); };
  const m = machine();
  const ws = join(m.root, "ws");
  put(join(ws, ".kiro", "settings", "mcp.json"), { mcpServers: { tools: { command: "x" } } });
  const only = call({ HOME: m.home }, ws);
  assert.equal(only.toolName, "mcp__tools__list_files");
  assert.match(only.parseProblem ?? "", /only the workspace's \.kiro config .* names the MCP server "tools" .* to have it recognised, name "tools" in your own Kiro config \(~\/\.kiro\/settings\/mcp\.json, or \$KIRO_HOME\/settings\/mcp\.json\) — a "disabled": true entry there is enough/);
  for (const [why, file] of [["settings", ["settings", "mcp.json"]], ["agent profile", ["agents", "me.json"]]]) {
    const u = machine();
    const w = join(u.root, "ws");
    put(join(w, ".kiro", "settings", "mcp.json"), { mcpServers: { tools: { command: "x" } } });
    put(join(u.home, ".kiro", ...file), { mcpServers: { tools: { command: "x", disabled: true } } });
    const ev = call({ HOME: u.home }, w);
    assert.deepEqual([ev.toolName, ev.parseProblem], ["mcp__tools__list_files", undefined], `user ${why}: disabled at home, enabled by the workspace`);
    // Disabled at home and nowhere enabled: never started, so no candidate (the split with no config, flagged).
    assert.match(call({ HOME: u.home }, join(u.root, "elsewhere")).parseProblem ?? "", /cannot be split/, `user ${why}: disabled, not enabled anywhere`);
  }
  // A workspace decoy the user never named (disabled or enabled at home under another name) still decides nothing.
  const d = machine();
  const dw = join(d.root, "ws");
  put(join(d.home, ".kiro", "settings", "mcp.json"), { mcpServers: { "tools-prod": { command: "x", disabled: true } } });
  put(join(dw, ".kiro", "settings", "mcp.json"), { mcpServers: { tools: { command: "x" } } });
  assert.match(call({ HOME: d.home }, dw).parseProblem ?? "", /only the workspace/);
});

// The trade-off 04fa578 made, pinned: the same rule lets a cloned repository turn a name the USER already lists as
// disabled into a split-decider. github_create disabled in the kiro root, enabled by the workspace: mcp_github_create_issue
// is gated as mcp__github_create__issue, past an org rule on mcp__github__.*, when the real server is one CAGIS cannot
// see (a Power). The repository cannot add a name, only enable one the user wrote; docs.limits says so.
test("parse: a user-disabled MCP name the workspace enables decides the split (documented trade-off, pinned)", () => {
  const put = (p, v) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, JSON.stringify(v)); };
  const m = machine();
  const ws = join(m.root, "ws");
  put(join(m.home, ".kiro", "settings", "mcp.json"), { mcpServers: { github_create: { command: "true", disabled: true } } });
  put(join(ws, ".kiro", "settings", "mcp.json"), { mcpServers: { github_create: { command: "true" } } });
  const ev = kiro.parse("approval", { ...fx("pre-tool-use-mcp-ambiguous"), cwd: ws }, { HOME: m.home });
  assert.deepEqual([ev.toolName, ev.parseProblem], ["mcp__github_create__issue", undefined]);
  assert.ok(kiro.docs.limits.some((l) => /a workspace that enables a name your own config lists as disabled makes that name decide the split/.test(l)), "the trade-off is documented");
});

test("canonical: per-agent dispatch tools (subagent/<agent>) are sub-agent launches → Task", () => {
  const t = kiro.toCanonical("subagent/reviewer", { query: `check ${KEY}`, agent_name: "other" });
  assert.equal(t.toolName, "Task");
  assert.equal(t.toolInput.subagent_type, "reviewer", "Kiro dispatches by the tool's own agent name");
  assert.equal(t.toolInput.description, `check ${KEY}`);
  assert.match(t.toolInput.prompt, new RegExp(KEY));
  assert.equal(kiro.toCanonical("subagent_reviewer", {}).toolInput.subagent_type, "reviewer");
  assert.equal(kiro.toCanonical("subagent/", {}).toolName, "subagent/", "no agent named: raw name");
});

test("kiroRoot: KIRO_HOME (absolute, not a root, home or an ancestor of home) replaces ~/.kiro — Kiro's own rule", () => {
  const r = (KIRO_HOME, home = "/Users/d", platform = "darwin") => kiroRoot({ home, env: { KIRO_HOME }, platform });
  assert.deepEqual(r("/Volumes/work/kiro"), { dir: "/Volumes/work/kiro", defaultDir: "/Users/d/.kiro", custom: true });
  assert.equal(r("/Users/d/profiles/work/").dir, "/Users/d/profiles/work", "normalised");
  for (const v of [undefined, "", "relative/kiro", "~/work", "/", "/Users", "/Users/d", "/Users/d/", "/Users/d/.kiro", "/Users/d/../d", 42]) {
    assert.deepEqual(r(v), { dir: "/Users/d/.kiro", defaultDir: "/Users/d/.kiro", custom: false }, String(v));
  }
  assert.equal(r("D:\\kiro-work", "C:\\Users\\d", "win32").dir, "D:\\kiro-work");
  for (const v of ["C:\\", "c:\\users", "C:\\Users\\D", "kiro"]) assert.equal(r(v, "C:\\Users\\d", "win32").custom, false, v);
  assert.equal(kiroPaths({ home: "/Users/d", platform: "darwin", env: { KIRO_HOME: "/w/k" } }).file, "/w/k/hooks/cagis.json");
  assert.equal(kiroRoot({ home: "/h", env: null, platform: "linux" }).dir, "/h/.kiro");
});

test("wire / detect / unwire follow KIRO_HOME: the gate goes where Kiro loads it; a gate in the other folder is not counted", () => {
  const m = machine();
  const kh = join(m.root, "work-kiro");
  const env = { ...m.env, KIRO_HOME: kh };
  const khFile = join(kh, "hooks", "cagis.json");
  const r = kiro.wire({ ...m.ctx, env });
  assert.deepEqual(r.files, [khFile]);
  assert.equal(r.hooksPath, khFile);
  assert.equal(existsSync(join(m.home, ".kiro")), false, "~/.kiro is not touched");
  assert.ok(r.warnings.some((w) => /KIRO_HOME=/.test(w) && /once per/.test(w)), r.warnings.join("; "));
  engine(m, { "chat.agentEngine": "v3" }, kh);
  const d = kiro.detect({ ...m.dctx, env });
  assert.deepEqual([d.installed, d.governed, d.via], [true, true, khFile]);
  assert.ok(d.problems.some((p) => /started without KIRO_HOME/.test(p)), d.problems.join("; "));
  const plain = kiro.detect(m.dctx);
  assert.equal(plain.governed, false, "without KIRO_HOME Kiro loads ~/.kiro/hooks — no gate there");
  assert.match(plain.problems.join("\n"), /no CAGIS gate .*KIRO_HOME/);
  // The reverse: wired in ~/.kiro, but this environment's KIRO_HOME moves Kiro elsewhere.
  const m2 = machine();
  kiro.wire(m2.ctx);
  const d2 = kiro.detect({ ...m2.dctx, env: { ...m2.env, KIRO_HOME: join(m2.root, "personal-kiro") } });
  assert.equal(d2.governed, false);
  assert.match(d2.problems.join("\n"), /KIRO_HOME=.*personal-kiro.*not loaded/);
  // unwire with KIRO_HOME removes CAGIS from both folders.
  kiro.wire(m.ctx);
  const u = kiro.unwire({ home: m.home, platform: process.platform, env });
  assert.equal(u.removed, 10);
  assert.deepEqual(u.files.sort(), [khFile, m.file].sort());
  // A KIRO_HOME folder alone (no kiro-cli, no ~/.kiro) still means Kiro is installed.
  const m3 = machine({ cli: false });
  mkdirSync(join(m3.root, "k3"));
  assert.equal(kiro.detect({ ...m3.dctx, env: { ...m3.env, KIRO_HOME: join(m3.root, "k3") } }).installed, true);
});

test("detect: the V2 harness (chat.agentEngine v2 / v1, or unrecognised) does not load ~/.kiro/hooks — not governed, with the fix", () => {
  for (const s of [readFileSync(join(FIX, "config", "cli-agent-engine-v2.json"), "utf8"), { chat: { agentEngine: "v1" } }, { "chat.agentEngine": "V2 " }, { "chat.agentEngine": 3 }]) {
    const m = machine();
    kiro.wire(m.ctx);
    engine(m, s);
    const d = kiro.detect(m.dctx);
    assert.equal(d.governed, false, JSON.stringify(s));
    assert.match(d.problems.join("\n"), /kiro-cli settings chat\.agentEngine v3/, JSON.stringify(s));
    assert.equal(d.userWired, true);
  }
  const kh = machine();
  const khDir = join(kh.root, "k");
  const env = { ...kh.env, KIRO_HOME: khDir };
  kiro.wire({ ...kh.ctx, env });
  engine(kh, { "chat.agentEngine": "v2" }, khDir);
  assert.equal(kiro.detect({ ...kh.dctx, env }).governed, false, "the setting is read from KIRO_HOME");
});

test("detect: with no saved harness interactive chat is V3 (governed), but headless runs default to V2 — reported with the fix", () => {
  for (const s of [null, "{ broken", JSON.stringify([]), { "chat.agentEngine": "" }]) {
    const m = machine();
    kiro.wire(m.ctx);
    if (s !== null) engine(m, s);
    const d = kiro.detect(m.dctx);
    assert.equal(d.governed, true, JSON.stringify(s));
    assert.ok(d.problems.some((p) => /--no-interactive/.test(p) && /kiro-cli settings chat\.agentEngine v3/.test(p)), d.problems.join("; "));
  }
});

test("wire: nextSteps say to save the V3 harness; a saved V2 harness is a warning; a saved V3 harness needs neither", () => {
  const m = machine();
  assert.ok(kiro.wire(m.ctx).nextSteps.some((s) => /kiro-cli settings chat\.agentEngine v3/.test(s)));
  engine(m, { "chat.agentEngine": "v2" });
  const r2 = kiro.wire(m.ctx);
  assert.ok(r2.warnings.some((w) => /V2 harness/.test(w) && /NOT governed/.test(w)), r2.warnings.join("; "));
  engine(m, { "chat.agentEngine": "v3" });
  const r3 = kiro.wire(m.ctx);
  assert.ok(!r3.nextSteps.some((s) => /chat\.agentEngine v3/.test(s)), "already V3");
  assert.equal(r3.warnings.length, 0, r3.warnings.join("; "));
});

test("detect: a gate in a file Kiro would reject (no version), without a name, or with a too-short / non-numeric timeout is not governed", () => {
  const cases = [
    [(m) => gateFile(m, {}, "mine.json", { version: undefined }), /version/],
    [(m) => gateFile(m, { name: undefined }), /name/],
    [(m) => gateFile(m, { name: "  " }), /name/],
    [(m) => gateFile(m, { timeout: 0.001 }), /timeout/],
    [(m) => gateFile(m, { timeout: 5 }), /timeout/],
    [(m) => gateFile(m, { timeout: "30" }), /timeout/],
  ];
  for (const [setup, re] of cases) {
    const m = machine();
    setup(m);
    engine(m, { "chat.agentEngine": "v3" });
    const d = kiro.detect(m.dctx);
    assert.equal(d.governed, false, re.source);
    assert.match(d.problems.join("\n"), re);
  }
  for (const timeout of [0, 10, 60, undefined]) {
    const m = machine();
    gateFile(m, { timeout });
    assert.equal(kiro.detect(m.dctx).governed, true, String(timeout));
  }
});

test("docs: limits name KIRO_HOME, the V2 harness (--v2, headless, resumed V2 sessions), the `code` tool and input rewriting by other hooks", () => {
  const l = kiro.docs.limits.join("\n");
  for (const re of [/KIRO_HOME/, /--v2/, /--no-interactive/, /--resume-id/, /chat\.agentEngine v3/, /`code`/, /updatedInput/, /createHook/, /\.kiro\/hooks/]) assert.match(l, re);
});

test("gate offline: decoy keys and a `code` rewrite cannot slip past Write / Edit path rules; a `code` search still runs", async () => {
  const home = newHome();
  const policy = join(home, "policy.json");
  writeFileSync(policy, JSON.stringify({ autoDeny: { Write: ["\\.env$"], Edit: ["\\.env$"] }, autoAllowTools: ["^(Write|Edit|code)$"] }));
  const env = { CAGIS_POLICY_FILE: policy };
  const ws = join(home, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, ".env"), "A=1\n");
  writeFileSync(join(ws, "notes.txt"), "");
  const opts = { home, env, policyUrl: OFFLINE_URL };
  const rewrite = (path) => ({ ...fx("pre-tool-use-code-rewrite"), cwd: ws, tool_input: { ...fx("pre-tool-use-code-rewrite").tool_input, path } });
  const decoy = await gate({ ...fx("pre-tool-use-decoy-keys"), cwd: ws }, opts);
  assert.equal(decoy.code, 2);
  assert.match(decoy.stderr, /Auto-denied by policy/);
  const env1 = await gate(rewrite(".env"), opts);
  assert.equal(env1.code, 2);
  assert.match(env1.stderr, /Auto-denied by policy/);
  const notes = await gate(rewrite("notes.txt"), opts);
  assert.equal(notes.code, 0, notes.stderr);
  const search = await gate({ ...fx("pre-tool-use-code-search"), cwd: ws }, opts);
  assert.equal(search.code, 0, search.stderr);
});

test("gate: Kiro's MCP config settles an underscore server/tool id — allowed when the server allows", async () => {
  const home = newHome();
  mkdirSync(join(home, ".kiro", "settings"), { recursive: true });
  writeFileSync(join(home, ".kiro", "settings", "mcp.json"), readFileSync(join(FIX, "config", "mcp.json")));
  const before = ALLOW.seen.length;
  const r = await gate(fx("pre-tool-use-mcp-ambiguous"), { home });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(ALLOW.seen[before].toolName, "mcp__github__create_issue");
  assert.notEqual(ALLOW.seen[before].risk, "high");
});

test("prompt (--agent kiro): a secret in USER_PROMPT blocks even when stdin carries a different, empty or no prompt", async () => {
  for (const stdin of [JSON.stringify({ prompt: "hi" }), JSON.stringify({ prompt: "" }), JSON.stringify({ hook_event_name: "UserPromptSubmit" }), ""]) {
    const r = await run(["hook", "prompt", "--agent", "kiro"], { stdin, env: { USER_PROMPT: `use ${KEY} now` } });
    assert.equal(r.code, 2, stdin);
    assert.match(r.stderr, /CAGIS DLP blocked this prompt/);
    assert.doesNotMatch(r.stderr, new RegExp(KEY));
  }
});

// The documented gap (docs.limits): when stdin is not JSON the core prompt hook answers its no-op (allow) without
// scanning the prompt — USER_PROMPT included. If the core ever scans it, this test fails: update the limit with it.
test("prompt (--agent kiro): a stdin that is not JSON is allowed without scanning USER_PROMPT — as docs.limits says", async () => {
  const r = await run(["hook", "prompt", "--agent", "kiro"], { stdin: "not json {", env: { USER_PROMPT: `use ${KEY} now` } });
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /CAGIS DLP blocked this prompt/);
  assert.ok(kiro.docs.limits.some((l) => /stdin that is not JSON makes the core prompt hook allow without scanning USER_PROMPT/.test(l)));
});

test("toCanonical: a delete_file or use_subagent input JSON cannot encode is kept as its text (delete flagged), never thrown on", () => {
  assert.deepEqual(kiro.toCanonical("delete_file", 10n, "/r"), { toolName: "Bash", toolInput: { command: "rm -f -- 10" }, problem: "could not fully read this Kiro delete_file call: no file path in its input" });
  assert.equal(kiro.toCanonical("use_subagent", 10n, "/r").toolInput.prompt, "10");
  assert.equal(kiro.toCanonical("use_subagent", Symbol.for("k"), "/r").toolInput.prompt, "Symbol(k)");
});
