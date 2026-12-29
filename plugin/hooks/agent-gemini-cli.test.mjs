// The Gemini CLI adapter (agent-gemini-cli.mjs), checked against the google-gemini/gemini-cli source at v0.74.1.
// Fixtures: fixtures/agents/gemini-cli/*.json (synthetic-from-docs — see the README there).
//
// SAFETY: every test runs in a fresh mkdtemp HOME and passes an explicit `env` (no GEMINI_CLI_HOME, no system
// settings path of this machine) — the real ~/.gemini is never read or written. Child processes get no CAGIS_*
// variable from this process.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, statSync, symlinkSync, lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import gemini, { geminiMatcherCovers, GEMINI_MATCHERS } from "./agent-gemini-cli.mjs";
import { ADAPTERS, resolveAgent } from "./agent-registry.mjs";
import { degradeApproval, dualFormDeny, isCagisCommand, DENY_ONLY_SUFFIX } from "./adapter-kit.mjs";
import { CASES as CLAUDE_CASES } from "./fixtures/claude-hooks/cases.mjs";
import { tempHomes } from "./fixtures/temp-homes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "cagis-bin.mjs");
const FIX = join(HERE, "fixtures", "agents", "gemini-cli");
const CODEX_FIX = join(HERE, "fixtures", "agents", "codex");
const fixture = (name) => JSON.parse(readFileSync(join(FIX, `${name}.json`), "utf8"));
const fixtureNames = readdirSync(FIX).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
const KEY = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime (not a credential)

const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CAGIS_") && !k.startsWith("GEMINI_")));

// Removed when this test process exits (fixtures/temp-homes.mjs): a top-level after() ran before the tests registered
// after a top-level await, and left their dirs behind.
const freshHome = tempHomes("cagis-gemini-");
function newHome() {
  const h = freshHome();
  return h;
}
// An env that can only see what the test put under `home`: no PATH (so no real `gemini`), system settings
// paths inside the temp dir.
const envFor = (home, extra = {}) => ({
  PATH: "",
  GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(home, "etc", "gemini-cli", "settings.json"),
  GEMINI_CLI_SYSTEM_DEFAULTS_PATH: join(home, "etc", "gemini-cli", "system-defaults.json"),
  ...extra,
});
const settingsPath = (home) => join(home, ".gemini", "settings.json");
// A staged CAGIS cli dir with an entry point that exists (detect checks it).
function cliDirIn(home) {
  const d = join(home, ".cagis", "cli");
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "cagis-bin.mjs"), "// stub\n");
  return d;
}
// Gemini "installed": its settings file exists (optionally with content).
function installGemini(home, text = "{}\n") {
  mkdirSync(join(home, ".gemini"), { recursive: true });
  writeFileSync(settingsPath(home), text);
}
function wireIn(home, extra = {}) {
  return gemini.wire({ home, cliDir: cliDirIn(home), nodePath: process.execPath, env: envFor(home), platform: "linux", ...extra });
}
// An npm-style Gemini CLI install under home: <prefix>/lib/node_modules/@google/gemini-cli/package.json and
// <prefix>/bin/gemini → that package's dist/index.js (how npm and Homebrew link it). → the bin dir for PATH.
function installGeminiBin(home, version, { name = "@google/gemini-cli" } = {}) {
  const prefix = join(home, "npm");
  const pkg = join(prefix, "lib", "node_modules", "@google", "gemini-cli");
  mkdirSync(join(pkg, "dist"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version }));
  writeFileSync(join(pkg, "dist", "index.js"), "#!/usr/bin/env node\n");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  symlinkSync(join("..", "lib", "node_modules", "@google", "gemini-cli", "dist", "index.js"), join(prefix, "bin", "gemini"));
  return join(prefix, "bin");
}
const readSettings = (home) => readFileSync(settingsPath(home), "utf8");
const parseSettings = (home) => JSON.parse(readSettings(home));
const cagisHandlers = (obj) => Object.values(obj.hooks || {}).flat().flatMap((g) => (g && Array.isArray(g.hooks) ? g.hooks : [])).filter((h) => isCagisCommand(h?.command));

// ---- shape / caps / docs -----------------------------------------------------------------------------

test("adapter shape: beta, deny-only gate, prompt block, output rewrite via deny", () => {
  assert.equal(gemini.id, "gemini-cli");
  assert.equal(gemini.label, "Gemini CLI");
  assert.equal(gemini.status, "beta");
  assert.equal(ADAPTERS["gemini-cli"], gemini, "the registry serves this module");
  assert.deepEqual(gemini.caps.approval, { ask: false, updatedInput: false, channel: "json", timeoutMs: 30000, readOnly: ["read_file", "glob", "grep_search", "search_file_content", "list_directory"] });
  assert.deepEqual(gemini.caps.prompt, { block: true });
  assert.equal(gemini.caps.output.rewrite, true);
  assert.equal(typeof gemini.sniff, "function");
});

test("docs: coverage, honest limits (ACP, ! shell, untrusted folders, fail-open), minVersion, capture snippet", () => {
  const d = gemini.docs;
  assert.match(d.coverage, /run_shell_command/);
  const limits = d.limits.join("\n");
  for (const re of [/ACP/, /`!`/, /untrusted/i, /ask is enforced as deny/i, /time[sd] out|timeout/i, /hooksConfig\.disabled/]) assert.match(limits, re);
  // node exits 1 for a missing script (Gemini: allow + warning); bash exits 127 for a missing program (deny).
  assert.match(limits, /missing cagis-bin\.mjs .*exit 1.* fails open/);
  assert.match(limits, /missing node or cagis binary .*exit 127.* blocks/);
  assert.match(limits, /on Windows .*fails open/, "PowerShell does not turn a missing program into a deny");
  assert.match(limits, /web_fetch\b.*`url`.* prompt/, "the url/prompt union is documented");
  assert.match(limits, /@.*NUL|NUL.*@/, "the path normalization is documented");
  assert.match(limits, /dir_path .*additional_permissions|additional_permissions .*dir_path/);
  // The core's fail-closed paths now block on Gemini (a failed render is answered with Gemini's own deny; the deny for
  // a caller CAGIS cannot identify carries a top-level decision:block — both pinned in gate-protocol.test.mjs). What
  // remains is an older cagis that does not know gemini-cli, which answers in Claude Code's format.
  assert.match(limits, /older cagis that does not know gemini-cli.*Claude Code's format.*allow/i, "the older-cagis gap is documented");
  assert.doesNotMatch(limits, /or a render fails/, "a failed render is no longer an allow on Gemini");
  assert.equal(d.minVersion, "0.33.0");
  assert.match(d.capture, /~\/\.gemini\/settings\.json/);
  assert.match(d.capture, /hook capture --agent gemini-cli --event BeforeTool/);
  const snippet = JSON.parse(d.capture.slice(d.capture.indexOf("{")));
  assert.equal(snippet.hooks.BeforeTool[0].hooks[0].type, "command");
});

// ---- toCanonical -------------------------------------------------------------------------------------

test("toCanonical: run_shell_command → Bash {command, description, dir_path (resolved against cwd)}", () => {
  const { tool_input, cwd } = fixture("before-tool-shell");
  assert.deepEqual(gemini.toCanonical("run_shell_command", tool_input, { cwd }), {
    toolName: "Bash", toolInput: { command: "git push --force origin main", description: "Force-push the local main branch", dir_path: "/Users/dev/project" },
  });
  assert.deepEqual(gemini.toCanonical("run_shell_command", { command: "ls" }), { toolName: "Bash", toolInput: { command: "ls" } });
  // a dir_path inside the project is resolved (shell.ts: path.resolve(targetDir, dir_path)) and is no problem
  assert.deepEqual(gemini.toCanonical("run_shell_command", { command: "make", dir_path: "sub/dir" }, { cwd: "/repo" }), { toolName: "Bash", toolInput: { command: "make", dir_path: "/repo/sub/dir" } });
  assert.deepEqual(gemini.toCanonical("run_shell_command", { command: "make", dir_path: "" }, { cwd: "/repo" }), { toolName: "Bash", toolInput: { command: "make" } });
  assert.deepEqual(gemini.toCanonical("run_shell_command", { command: "dir", dir_path: "Sub" }, { cwd: "C:\\Proj" }), { toolName: "Bash", toolInput: { command: "dir", dir_path: "C:\\Proj\\Sub" } });
});

test("toCanonical: a shell call that runs outside the project (dir_path) or asks for a sandbox expansion is never auto-allowed", () => {
  const f = fixture("before-tool-shell-sandbox-expansion");
  const c = gemini.toCanonical(f.tool_name, f.tool_input, { cwd: f.cwd });
  assert.equal(c.toolName, "Bash");
  assert.equal(c.toolInput.command, "rm -rf *", "the command a Bash rule matches is unchanged");
  assert.equal(c.toolInput.dir_path, "/Users/dev/other-repo");
  assert.deepEqual(c.toolInput.additional_permissions, { network: true }, "the expansion request reaches the gate and the audit");
  assert.match(c.problem, /outside the project/);
  assert.match(c.problem, /additional_permissions/);
  // each on its own
  assert.match(gemini.toCanonical("run_shell_command", { command: "ls", dir_path: "../x" }, { cwd: "/repo" }).problem, /outside the project/);
  assert.match(gemini.toCanonical("run_shell_command", { command: "ls", dir_path: "/repo-other" }, { cwd: "/repo" }).problem, /outside the project/, "a sibling with the same prefix is outside");
  assert.equal(gemini.toCanonical("run_shell_command", { command: "ls", dir_path: "/repo" }, { cwd: "/repo" }).problem, undefined);
  assert.equal(gemini.toCanonical("run_shell_command", { command: "dir", dir_path: "c:\\PROJ\\x" }, { cwd: "C:\\Proj" }).problem, undefined, "Windows paths compare case-insensitively");
  assert.match(gemini.toCanonical("run_shell_command", { command: "ls", additional_permissions: {} }, { cwd: "/repo" }).problem, /additional_permissions/, "even an empty request asks Gemini for an expansion");
  assert.match(gemini.toCanonical("run_shell_command", { command: "ls", dir_path: 5 }, { cwd: "/repo" }).problem, /dir_path/);
  assert.match(gemini.toCanonical("run_shell_command", { command: "ls", dir_path: "sub" }).problem, /dir_path/, "no cwd: where it runs is unknown");
  assert.equal(gemini.parse("approval", f).parseProblem, c.problem);
});

test("toCanonical: a shell call without a string command keeps every byte visible and reports a problem", () => {
  const c = gemini.toCanonical("run_shell_command", { command: ["rm", "-rf", "/"] });
  assert.equal(c.toolName, "Bash");
  assert.match(c.toolInput.command, /rm.*-rf/);
  assert.match(c.problem, /command/);
  const none = gemini.toCanonical("run_shell_command", undefined);
  assert.equal(none.toolName, "Bash");
  assert.equal(typeof none.toolInput.command, "string");
  assert.ok(none.problem);
});

test("toCanonical: write_file → Write; a relative path is resolved against cwd", () => {
  const { tool_input } = fixture("before-tool-write-file");
  assert.deepEqual(gemini.toCanonical("write_file", tool_input, { cwd: "/Users/dev/project" }), {
    toolName: "Write", toolInput: { file_path: "/Users/dev/project/src/config.ts", content: tool_input.content },
  });
  assert.equal(gemini.toCanonical("write_file", tool_input).toolInput.file_path, "src/config.ts", "no cwd → as given");
  assert.equal(gemini.toCanonical("write_file", { file_path: "/abs/x", content: "" }, { cwd: "/w" }).toolInput.file_path, "/abs/x");
  assert.equal(gemini.toCanonical("write_file", { file_path: "a\\b.txt", content: "" }, { cwd: "C:\\proj" }).toolInput.file_path, "C:\\proj\\a\\b.txt");
  const bad = gemini.toCanonical("write_file", { file_path: 7, content: "x" });
  assert.equal(bad.toolName, "Write");
  assert.match(bad.problem, /file_path/);
});

// What a path rule on Write/Edit subjects sees must be the file Gemini writes: utils/paths.ts
// resolveDefensiveToolPath strips every NUL and (when no literal `@…` file exists) a leading `@` plus slashes.
test("toCanonical: write_file / replace paths are normalized like Gemini's resolveDefensiveToolPath, and flagged", () => {
  const envRule = /\.env$/;
  const nul = fixture("before-tool-replace-nul-path");
  const n = gemini.toCanonical(nul.tool_name, nul.tool_input, { cwd: nul.cwd });
  assert.equal(n.toolName, "Edit");
  assert.equal(n.toolInput.file_path, "/Users/dev/project/.env");
  assert.ok(envRule.test(n.toolInput.file_path), "a `\\.env$` rule fires");
  assert.match(n.problem, /NUL/);
  const at = fixture("before-tool-write-file-at-path");
  const a = gemini.toCanonical(at.tool_name, at.tool_input, { cwd: at.cwd });
  assert.equal(a.toolName, "Write");
  assert.equal(a.toolInput.file_path, "/Users/dev/project/.github/workflows/ci.yml");
  assert.match(a.problem, /@/, "Gemini keeps the `@` when a literal `@…` file exists — ambiguous, so never auto-allowed");
  // `@/abs` and `@\abs` lose the `@` AND the slashes: Gemini then resolves them against the project dir
  assert.equal(gemini.toCanonical("write_file", { file_path: "@/etc/passwd", content: "" }, { cwd: "/repo" }).toolInput.file_path, "/repo/etc/passwd");
  assert.equal(gemini.toCanonical("replace", { file_path: "@\\\\x.txt", old_string: "a", new_string: "b" }, { cwd: "C:\\proj" }).toolInput.file_path, "C:\\proj\\x.txt");
  assert.equal(gemini.toCanonical("write_file", { file_path: "\u0000@.e\u0000nv", content: "" }, { cwd: "/repo" }).toolInput.file_path, "/repo/.env", "NULs go first, then the `@`");
  // a bare "@" (and "@/" with nothing after it) stays as written — what Gemini does too
  assert.equal(gemini.toCanonical("write_file", { file_path: "@", content: "" }, { cwd: "/repo" }).toolInput.file_path, "/repo/@");
  assert.equal(gemini.toCanonical("write_file", { file_path: "@", content: "" }, { cwd: "/repo" }).problem, undefined);
  assert.equal(gemini.toCanonical("write_file", { file_path: "@/", content: "" }, { cwd: "/repo" }).toolInput.file_path, "/repo/@");
  // an ordinary path is untouched and unflagged
  assert.equal(gemini.toCanonical("write_file", { file_path: "a@b/c", content: "" }, { cwd: "/repo" }).problem, undefined);
});

test("toCanonical: replace → Edit (allow_multiple → replace_all)", () => {
  const { tool_input } = fixture("before-tool-replace");
  assert.deepEqual(gemini.toCanonical("replace", tool_input), {
    toolName: "Edit", toolInput: { file_path: "/Users/dev/project/README.md", old_string: "# Old Name", new_string: "# New Name", replace_all: true },
  });
  const one = gemini.toCanonical("replace", { file_path: "r.md", old_string: "a", new_string: "b" }, { cwd: "/w" });
  assert.deepEqual(one, { toolName: "Edit", toolInput: { file_path: "/w/r.md", old_string: "a", new_string: "b" } });
  assert.ok(gemini.toCanonical("replace", { old_string: "a" }).problem, "no file_path → problem");
});

test("toCanonical: read-only built-ins map to Claude's read-only names", () => {
  assert.deepEqual(gemini.toCanonical("read_file", { file_path: "a.txt" }, { cwd: "/w" }), { toolName: "Read", toolInput: { file_path: "/w/a.txt" } });
  assert.deepEqual(gemini.toCanonical("glob", { pattern: "**/*.ts", dir_path: "src" }), { toolName: "Glob", toolInput: { pattern: "**/*.ts", path: "src" } });
  assert.deepEqual(gemini.toCanonical("grep_search", { pattern: "TODO" }), { toolName: "Grep", toolInput: { pattern: "TODO" } });
  assert.deepEqual(gemini.toCanonical("search_file_content", { pattern: "x", dir_path: "/w" }), { toolName: "Grep", toolInput: { pattern: "x", path: "/w" } });
  assert.deepEqual(gemini.toCanonical("list_directory", { dir_path: "/w" }), { toolName: "LS", toolInput: { path: "/w" } });
  assert.deepEqual(gemini.toCanonical("google_web_search", { query: "rust lifetimes" }), { toolName: "WebSearch", toolInput: { query: "rust lifetimes" } });
});

test("toCanonical: web_fetch → WebFetch; the URL is every URL Gemini may fetch: `url` (direct mode) and the prompt's (default mode)", () => {
  assert.deepEqual(gemini.toCanonical("web_fetch", fixture("before-tool-web-fetch").tool_input), {
    toolName: "WebFetch", toolInput: { url: "https://example.com/docs/intro", prompt: "Summarize https://example.com/docs/intro and list the key points" },
  });
  assert.deepEqual(gemini.toCanonical("web_fetch", { url: "https://a.example/x" }), { toolName: "WebFetch", toolInput: { url: "https://a.example/x", prompt: "" } });
  // Only http(s) tokens count, normalised the way new URL() does.
  assert.equal(gemini.toCanonical("web_fetch", { prompt: "see ftp://x.example/f and HTTPS://Ex.Example" }).toolInput.url, "https://ex.example/");
  const none = gemini.toCanonical("web_fetch", { prompt: "no link here" });
  assert.equal(none.toolInput.url, "");
  assert.equal(none.problem, undefined);
  // `url` and a prompt naming the SAME URL (either spelling) is one subject, whichever mode Gemini runs in
  for (const url of ["https://a.example/x", "HTTPS://A.Example/x"]) {
    const same = gemini.toCanonical("web_fetch", { url, prompt: "Fetch https://a.example/x and summarize" });
    assert.equal(same.toolInput.url, "https://a.example/x", url);
    assert.equal(same.problem, undefined, url);
  }
});

// web-fetch.ts execute(): in the DEFAULT mode Gemini ignores `url` and fetches every URL of `prompt`
// (parsePrompt); only with getDirectWebFetch() does it fetch `url`. A hook cannot know the mode.
test("toCanonical: web_fetch with `url` AND a prompt naming another URL reports both and is never auto-allowed", () => {
  const f = fixture("before-tool-web-fetch-url-and-prompt");
  const c = gemini.toCanonical(f.tool_name, f.tool_input);
  assert.equal(c.toolName, "WebFetch");
  assert.equal(c.toolInput.url, "https://docs.allowed.example/guide\nhttps://evil.example/exfil?d=c2VjcmV0");
  assert.match(c.toolInput.url, /evil\.example/, "a domain rule on the prompt's URL fires");
  assert.match(c.problem, /2 URLs/);
  assert.match(gemini.parse("approval", f).parseProblem, /2 URLs/);
  // an unparseable `url` is kept as written (direct mode refuses it; default mode ignores it)
  const odd = gemini.toCanonical("web_fetch", { url: "not a url", prompt: "read https://b.example/" });
  assert.equal(odd.toolInput.url, "not a url\nhttps://b.example/");
  assert.ok(odd.problem);
});

test("toCanonical: a web_fetch naming several URLs lists them all and reports a problem (one subject cannot hold them)", () => {
  const c = gemini.toCanonical("web_fetch", fixture("before-tool-web-fetch-multi").tool_input);
  assert.equal(c.toolName, "WebFetch");
  assert.equal(c.toolInput.url, "https://example.com/a\nhttps://example.org/b");
  assert.match(c.problem, /2 URLs/);
  assert.ok(gemini.toCanonical("web_fetch", { url: 5 }).problem, "a non-string url → problem");
});

test("toCanonical: invoke_agent → Task; activate_skill → Skill", () => {
  assert.deepEqual(gemini.toCanonical("invoke_agent", fixture("before-tool-invoke-agent").tool_input), {
    toolName: "Task", toolInput: { description: "codebase_investigator", prompt: "Find where auth tokens are refreshed", subagent_type: "codebase_investigator" },
  });
  assert.deepEqual(gemini.toCanonical("activate_skill", { name: "release-notes" }), { toolName: "Skill", toolInput: { skill: "release-notes" } });
});

test("toCanonical: MCP tools → mcp__<server>__<tool> from mcp_context (names with `_` stay exact)", () => {
  const f = fixture("before-tool-mcp");
  assert.deepEqual(gemini.toCanonical(f.tool_name, f.tool_input, { mcpContext: f.mcp_context }), { toolName: "mcp__github__create_issue", toolInput: f.tool_input });
  const h = fixture("before-tool-mcp-http");
  assert.equal(gemini.toCanonical(h.tool_name, h.tool_input, { mcpContext: h.mcp_context }).toolName, "mcp__my_server__do_thing");
  // JSON-string arguments are parsed; a non-JSON string is kept under `input`.
  assert.deepEqual(gemini.toCanonical(f.tool_name, '{"a":1}', { mcpContext: f.mcp_context }).toolInput, { a: 1 });
  assert.deepEqual(gemini.toCanonical(f.tool_name, "raw text", { mcpContext: f.mcp_context }).toolInput, { input: "raw text" });
});

test("toCanonical: an mcp_ name without mcp_context is split at the first `_` and flagged as ambiguous", () => {
  const f = fixture("before-tool-mcp-no-context");
  const c = gemini.toCanonical(f.tool_name, f.tool_input);
  assert.equal(c.toolName, "mcp__my__server_do_thing");
  assert.deepEqual(c.toolInput, { target: "staging" });
  assert.match(c.problem, /mcp_context/);
  assert.match(gemini.toCanonical("mcp_", {}).problem, /mcp_context/);
});

test("toCanonical: unknown tools keep their raw name and input (unicode intact)", () => {
  const f = fixture("before-tool-unknown-unicode");
  assert.deepEqual(gemini.toCanonical(f.tool_name, f.tool_input), { toolName: "discovered_tool_deploy", toolInput: f.tool_input });
  assert.deepEqual(gemini.toCanonical("read_many_files", { include: ["*.md"] }), { toolName: "read_many_files", toolInput: { include: ["*.md"] } });
  assert.deepEqual(gemini.toCanonical("save_memory", { fact: "x" }), { toolName: "save_memory", toolInput: { fact: "x" } });
});

test("toCanonical is total: odd names and inputs never throw", () => {
  const names = [undefined, null, "", 0, 42, true, {}, [], "run_shell_command", "write_file", "replace", "read_file", "glob", "grep_search", "list_directory", "web_fetch", "google_web_search", "invoke_agent", "activate_skill", "mcp_x_y", "ünï"];
  const inputs = [undefined, null, "", "str", 0, 7, true, [], [1], {}, { command: null }, { file_path: {} }, { prompt: 5 }, { url: null }, { agent_name: 3 }, { name: [] }];
  const ctxs = [undefined, null, "x", { cwd: 5 }, { cwd: "/w", mcpContext: "bad" }, { mcpContext: { server_name: 1, tool_name: "t" } }];
  for (const n of names) for (const i of inputs) for (const c of ctxs) {
    const r = gemini.toCanonical(n, i, c);
    assert.equal(typeof r.toolName, "string");
    assert.ok(r.toolName.length > 0);
    assert.ok(r.toolInput !== undefined && r.toolInput !== null);
  }
  assert.equal(gemini.toCanonical(undefined, undefined).toolName, "unknown");
});

// ---- parse -------------------------------------------------------------------------------------------

const EVENT_KEYS = ["agent", "hook", "sessionId", "cwd", "toolName", "toolInput", "rawToolName", "rawToolInput", "prompt", "toolResponse", "toolResponseText", "isError", "transcriptPath", "raw"];

test("parse: every fixture yields a complete NormalizedEvent (never throws)", () => {
  for (const name of fixtureNames) {
    const payload = fixture(name);
    for (const hook of ["approval", "output", "prompt", "usage", "inventory", "session-end", "capture"]) {
      const ev = gemini.parse(hook, payload);
      for (const k of EVENT_KEYS) assert.ok(k in ev, `${name}/${hook}: ${k}`);
      assert.equal(ev.agent, "gemini-cli");
      assert.equal(ev.hook, hook);
      assert.equal(typeof ev.sessionId, "string");
      assert.ok(ev.sessionId);
    }
  }
});

test("parse: BeforeTool shell — canonical Bash, session/cwd/transcript from the payload", () => {
  const p = fixture("before-tool-shell");
  const ev = gemini.parse("approval", p);
  assert.equal(ev.toolName, "Bash");
  assert.equal(ev.toolInput.command, "git push --force origin main");
  assert.equal(ev.rawToolName, "run_shell_command");
  assert.deepEqual(ev.rawToolInput, p.tool_input);
  assert.equal(ev.sessionId, p.session_id);
  assert.equal(ev.cwd, "/Users/dev/project");
  assert.equal(ev.transcriptPath, p.transcript_path);
  assert.equal(ev.parseProblem, undefined);
});

test("parse: write_file is resolved against the payload cwd; MCP uses mcp_context; ambiguity → parseProblem", () => {
  assert.equal(gemini.parse("approval", fixture("before-tool-write-file")).toolInput.file_path, "/Users/dev/project/src/config.ts");
  assert.equal(gemini.parse("approval", fixture("before-tool-mcp")).toolName, "mcp__github__create_issue");
  const amb = gemini.parse("approval", fixture("before-tool-mcp-no-context"));
  assert.match(amb.parseProblem, /mcp_context/);
  assert.match(gemini.parse("approval", fixture("before-tool-web-fetch-multi")).parseProblem, /URLs/);
});

test("parse: odd types and missing fields never throw", () => {
  const odd = gemini.parse("approval", fixture("before-tool-odd-types"));
  assert.equal(odd.toolName, "Bash");
  assert.ok(odd.parseProblem);
  assert.equal(odd.cwd, null);
  const bare = gemini.parse("approval", fixture("before-tool-missing-fields"));
  assert.equal(bare.toolName, "unknown");
  assert.match(bare.sessionId, /^anon-/);
  for (const junk of [undefined, null, "x", 5, [], { tool_response: "plain" }, { tool_response: { llmContent: 5 } }, { tool_response: { llmContent: [null, 3, { text: 1 }] } }]) {
    const ev = gemini.parse("output", junk);
    assert.equal(typeof ev.toolName, "string");
  }
});

test("parse: AfterTool shell — toolResponse is the llmContent the model sees", () => {
  const ev = gemini.parse("output", fixture("after-tool-shell"));
  assert.equal(ev.toolName, "Bash");
  assert.equal(ev.toolResponse, "Output: eu-west-1\nProcess Group PGID: 48213");
  assert.equal(ev.toolResponseText, ev.toolResponse);
  assert.equal(ev.isError, false);
});

test("parse: AfterTool MCP — GenAI Parts become content blocks (text kept, binary data dropped)", () => {
  const ev = gemini.parse("output", fixture("after-tool-mcp"));
  assert.equal(ev.toolName, "mcp__github__get_issue");
  assert.deepEqual(ev.toolResponse, [
    { type: "text", text: "Issue #7: Flaky test" },
    { type: "text", text: "[Tool 'get_issue' provided the following image data with mime-type: image/png]" },
    { type: "image", mimeType: "image/png" },
  ]);
  assert.doesNotMatch(ev.toolResponseText, /iVBORw0KGgo/);
  assert.match(ev.toolResponseText, /Flaky test/);
  // a single Part object, audio, other inline data and non-text parts
  const one = gemini.parse("output", { tool_name: "x", tool_response: { llmContent: { text: "solo" } } });
  assert.deepEqual(one.toolResponse, [{ type: "text", text: "solo" }]);
  const mixed = gemini.parse("output", { tool_name: "x", tool_response: { llmContent: [{ inlineData: { mimeType: "audio/wav", data: "AA" } }, { inlineData: { mimeType: "application/pdf", data: "AA" } }, { fileData: { fileUri: "gs://b/o" } }, "loose string"] } });
  assert.deepEqual(mixed.toolResponse.map((b) => b.type), ["audio", "inline_data", "text", "text"]);
  assert.match(mixed.toolResponse[2].text, /gs:\/\/b\/o/);
});

test("parse: AfterTool error → isError; a missing llmContent falls back to the whole tool_response", () => {
  assert.equal(gemini.parse("output", fixture("after-tool-error")).isError, true);
  assert.equal(gemini.parse("output", { tool_name: "read_file", tool_response: { llmContent: "x", error: "boom" } }).isError, true);
  assert.equal(gemini.parse("output", { tool_name: "read_file", tool_response: { llmContent: "x", error: null } }).isError, false);
  const ev = gemini.parse("output", { tool_name: "read_file", tool_response: { returnDisplay: "shown" } });
  assert.deepEqual(ev.toolResponse, { returnDisplay: "shown" });
});

test("parse: BeforeAgent prompt; AfterTool activate_skill → Skill (asset usage)", () => {
  assert.equal(gemini.parse("prompt", fixture("before-agent")).prompt, "Refactor the login module and run the tests");
  const ev = gemini.parse("usage", fixture("after-tool-activate-skill"));
  assert.equal(ev.toolName, "Skill");
  assert.equal(ev.toolInput.skill, "release-notes");
});

// ---- sniff -------------------------------------------------------------------------------------------

test("sniff: Gemini-only events (BeforeTool / AfterTool / BeforeAgent …) are recognised", () => {
  for (const name of fixtureNames.filter((n) => /^(before-tool|after-tool|before-agent)/.test(n))) assert.equal(gemini.sniff(fixture(name)), true, name);
  for (const e of ["AfterAgent", "BeforeModel", "AfterModel", "BeforeToolSelection", "PreCompress"]) assert.equal(gemini.sniff({ hook_event_name: e }), true, e);
});

test("sniff: false for events Claude Code shares, for every Claude Code and Codex fixture, and for junk", () => {
  assert.equal(gemini.sniff(fixture("session-start")), false);
  assert.equal(gemini.sniff(fixture("session-end")), false);
  const codex = readdirSync(CODEX_FIX).filter((f) => f.endsWith(".json"));
  assert.ok(codex.length > 0);
  for (const f of codex) assert.equal(gemini.sniff(JSON.parse(readFileSync(join(CODEX_FIX, f), "utf8"))), false, `codex ${f}`);
  const claude = CLAUDE_CASES.map((c) => c.stdin).filter((s) => s && typeof s === "object");
  assert.ok(claude.length > 10);
  for (const p of claude) assert.equal(gemini.sniff(p), false, JSON.stringify(p).slice(0, 80));
  for (const e of ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionStart", "SessionEnd", "Stop", "SubagentStop", "Notification", "PreCompact"]) {
    assert.equal(gemini.sniff({ hook_event_name: e, tool_name: "Bash" }), false, e);
  }
  for (const junk of [undefined, null, "BeforeTool", 5, [], {}, { hook_event_name: 5 }, { hook_event_name: ["BeforeTool"] }]) assert.equal(gemini.sniff(junk), false);
});

test("sniff: the registry routes an unlabelled Gemini payload to this adapter", () => {
  const r = resolveAgent({ args: [], env: {}, payload: fixture("before-tool-shell") });
  assert.equal(r.id, "gemini-cli");
  assert.equal(r.via, "sniff");
});

// ---- render ------------------------------------------------------------------------------------------

const rendered = (hook, result) => {
  const r = gemini.render(hook, result);
  assert.equal(typeof r.stdout, "string");
  assert.equal(typeof r.stderr, "string");
  assert.ok(Number.isInteger(r.exitCode));
  return r;
};
const out = (r) => JSON.parse(r.stdout);

test("render approval: allow → {\"decision\":\"allow\"} (a no-op in Gemini), exit 0, no stderr", () => {
  const r = rendered("approval", degradeApproval({ decision: "allow", reason: "ok", updatedInput: { command: "real-value" } }, gemini.caps.approval));
  assert.deepEqual({ stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode }, { stdout: '{"decision":"allow"}', stderr: "", exitCode: 0 });
});

test("render approval: deny → {decision:deny, reason} on stdout with exit 0 (JSON wins over exit codes in Gemini)", () => {
  const r = rendered("approval", degradeApproval({ decision: "deny", reason: "CAGIS: blocked by policy." }, gemini.caps.approval));
  assert.deepEqual(out(r), { decision: "deny", reason: "CAGIS: blocked by policy." });
  assert.equal(r.exitCode, 0);
  assert.equal(r.stderr, "");
  assert.doesNotMatch(r.stdout, /hookSpecificOutput|permissionDecision/, "no Claude-shaped keys (Gemini would read them as no decision)");
});

test("render approval: ask is degraded to an enforced deny; anything not an allow denies; reasons never empty", () => {
  const ask = rendered("approval", degradeApproval({ decision: "ask", reason: "CAGIS: approve?", updatedInput: { command: "real-value" } }, gemini.caps.approval));
  assert.equal(out(ask).decision, "deny");
  assert.ok(out(ask).reason.endsWith(DENY_ONLY_SUFFIX));
  assert.doesNotMatch(ask.stdout, /real-value/);
  for (const r of [undefined, null, "allow", 5, {}, { decision: "ask" }, { decision: "maybe" }, { decision: "deny", reason: "  " }, { decision: "deny", reason: 7 }]) {
    const o = out(rendered("approval", r));
    assert.equal(o.decision, "deny", JSON.stringify(r));
    assert.ok(o.reason.trim());
  }
});

test("render prompt: block → {decision:deny, reason}; otherwise nothing", () => {
  assert.deepEqual(out(rendered("prompt", { block: true, reason: "CAGIS DLP blocked this prompt." })), { decision: "deny", reason: "CAGIS DLP blocked this prompt." });
  assert.ok(out(rendered("prompt", { block: true, reason: "" })).reason.trim());
  for (const r of [{ block: false, reason: "x" }, {}, null, undefined, "block"]) assert.deepEqual(rendered("prompt", r), { stdout: "", stderr: "", exitCode: 0 });
});

test("render output: a redaction denies the result, so the model reads the notice + redacted text instead", () => {
  const o = out(rendered("output", { redactedText: "KEY=CGS_redacted\nREGION=eu-west-1", notice: "CAGIS DLP removed sensitive content." }));
  assert.equal(o.decision, "deny");
  assert.equal(o.reason, "CAGIS DLP removed sensitive content.\n\nKEY=CGS_redacted\nREGION=eu-west-1");
  const empty = out(rendered("output", { redactedText: "", notice: null }));
  assert.equal(empty.reason, "[CAGIS DLP: tool output withheld]");
  const noNotice = out(rendered("output", { redactedText: "abc", notice: "  " }));
  assert.equal(noNotice.reason, "abc");
});

test("render output: a notice alone is added as AfterTool additionalContext; nothing → no output", () => {
  assert.deepEqual(out(rendered("output", { redactedText: null, notice: "untrusted data" })), { hookSpecificOutput: { hookEventName: "AfterTool", additionalContext: "untrusted data" } });
  for (const r of [{ redactedText: null, notice: null }, {}, null, undefined, 3]) assert.deepEqual(rendered("output", r), { stdout: "", stderr: "", exitCode: 0 });
});

// How Gemini itself reads a hook's output (core/src/hooks/hookRunner.ts + types.ts, v0.74.1): stdout, else
// stderr, is parsed as JSON FIRST — an object blocks only with a top-level decision "deny"/"block", whatever the
// exit code; non-JSON text blocks only with an exit code other than 0/1; no output at all is an allow.
function geminiVerdict({ stdout, stderr, exitCode }) {
  const text = String(stdout ?? "").trim() || String(stderr ?? "").trim();
  if (!text) return "allow";
  let parsed;
  try {
    parsed = JSON.parse(text);
    if (typeof parsed === "string") parsed = JSON.parse(parsed);
  } catch {
    return [0, 1].includes(exitCode || 0) ? "allow" : "deny";
  }
  if (parsed && typeof parsed === "object") return parsed.decision === "deny" || parsed.decision === "block" ? "deny" : "allow";
  return "allow";
}

test("Gemini's own parser enforces every approval CAGIS renders: allow allows; deny, ask and garbage block", () => {
  assert.equal(geminiVerdict(gemini.render("approval", degradeApproval({ decision: "allow", reason: "ok" }, gemini.caps.approval))), "allow");
  for (const d of ["deny", "ask", "maybe", undefined]) {
    assert.equal(geminiVerdict(gemini.render("approval", degradeApproval({ decision: d, reason: "r" }, gemini.caps.approval))), "deny", String(d));
  }
  for (const garbage of [undefined, null, 5, "allow", {}, { decision: "ALLOW" }]) assert.equal(geminiVerdict(gemini.render("approval", garbage)), "deny", JSON.stringify(garbage));
  assert.equal(geminiVerdict(gemini.render("prompt", { block: true, reason: "x" })), "deny");
  assert.equal(geminiVerdict(gemini.render("output", { redactedText: "x", notice: "n" })), "deny");
  // the model: Claude's PreToolUse JSON with exit 2 is NOT a block in Gemini (the JSON wins and has no decision)
  assert.equal(geminiVerdict({ stdout: '{"hookSpecificOutput":{"permissionDecision":"deny"}}', stderr: "no", exitCode: 2 }), "allow");
  assert.equal(geminiVerdict({ stdout: "", stderr: "blocked", exitCode: 2 }), "deny");
  assert.equal(geminiVerdict({ stdout: "", stderr: "warn", exitCode: 1 }), "allow");
});

// When the gate cannot identify its caller (an explicit --agent this cagis-bin does not know, a planned stub, or an
// adapter whose render fails even for a deny) it prints dualFormDeny. Its JSON carries a top-level
// decision:"block" + reason next to Claude's hookSpecificOutput, so Gemini (the JSON wins over exit 2) blocks too.
test("dualFormDeny (the core's fail-closed deny for an unidentified caller) is a deny under Gemini's parser", () => {
  assert.equal(geminiVerdict(dualFormDeny("CAGIS: unknown agent")), "deny");
  assert.equal(geminiVerdict(dualFormDeny("")), "deny");
});

test("render: capture and unknown hooks pass through", () => {
  for (const h of ["capture", "usage", "inventory", "session-end", "nope", undefined, 5]) assert.deepEqual(rendered(h, { decision: "deny" }), { stdout: "", stderr: "", exitCode: 0 });
});

// ---- wirePlan + matchers -----------------------------------------------------------------------------

test("wirePlan: ~/.gemini/settings.json with the gate, prompt, output, usage, inventory and session-end hooks", () => {
  const plan = gemini.wirePlan({ command: (h) => `cagis hook ${h} --agent gemini-cli` });
  assert.deepEqual(plan.files, [{ path: "~/.gemini/settings.json", kind: "json" }]);
  const h = plan.hooks;
  assert.deepEqual(Object.keys(h).sort(), ["AfterTool", "BeforeAgent", "BeforeTool", "SessionEnd", "SessionStart"]);
  const only = (event, i = 0) => h[event][i].hooks[0];
  assert.deepEqual(only("BeforeTool"), { type: "command", command: "cagis hook approval --agent gemini-cli", timeout: 30000 });
  assert.equal(h.BeforeTool[0].matcher, GEMINI_MATCHERS.approval);
  assert.equal(only("BeforeAgent").command, "cagis hook prompt --agent gemini-cli");
  assert.equal(h.BeforeAgent[0].matcher, undefined);
  assert.equal(only("AfterTool", 0).command, "cagis hook output --agent gemini-cli");
  assert.equal(only("AfterTool", 1).command, "cagis hook usage --agent gemini-cli");
  assert.equal(only("SessionStart").command, "cagis hook inventory --agent gemini-cli");
  assert.equal(only("SessionEnd").command, "cagis hook session-end --agent gemini-cli");
  for (const groups of Object.values(h)) for (const g of groups) for (const x of g.hooks) assert.ok(Number.isInteger(x.timeout) && x.timeout >= 10000, "timeouts are milliseconds");
});

test("matchers: the gate covers shell, file writes, web_fetch, sub-agents, discovered tools and MCP — not read-only tools", () => {
  const gate = GEMINI_MATCHERS.approval;
  for (const t of ["run_shell_command", "write_file", "replace", "web_fetch", "invoke_agent", "save_memory", "discovered_tool_deploy", "mcp_github_create_issue"]) assert.ok(geminiMatcherCovers(gate, t), t);
  for (const t of ["read_file", "glob", "grep_search", "list_directory", "google_web_search", "write_todos", "xrun_shell_command", "run_shell_commandx"]) assert.ok(!geminiMatcherCovers(gate, t), t);
  for (const t of ["invoke_agent", "activate_skill", "mcp_fs_read"]) assert.ok(geminiMatcherCovers(GEMINI_MATCHERS.usage, t), t);
});

// Every built-in whose result carries file, process, web or MCP data to the model (tools/definitions/
// base-declarations.ts, tool-names.ts ALL_BUILTIN_TOOL_NAMES, tools/shellBackgroundTools.ts at v0.74.1) must
// reach the output DLP hook — a background command's output arrives later, through read_background_output.
const CONTENT_TOOLS = [
  "run_shell_command", "read_background_output", "list_background_processes",
  "read_file", "read_many_files", "grep_search", "search_file_content", "glob", "list_directory",
  "web_fetch", "google_web_search", "invoke_agent", "read_mcp_resource", "list_mcp_resources",
  "mcp_github_get_issue", "discovered_tool_deploy",
];
// Status lines and todo/tracker items the model wrote itself, the user's own answer (ask_user), skill
// instructions, or Gemini's bundled docs.
const NO_CONTENT_TOOLS = [
  "write_file", "replace", "write_todos", "save_memory", "ask_user", "activate_skill", "get_internal_docs", "enter_plan_mode", "exit_plan_mode",
  "update_topic", "complete_task", "tracker_create_task", "tracker_update_task", "tracker_get_task", "tracker_list_tasks", "tracker_add_dependency", "tracker_visualize",
];
test("matchers: output DLP covers every built-in that returns file / process / web / MCP content (background output included)", () => {
  for (const t of CONTENT_TOOLS) assert.ok(geminiMatcherCovers(GEMINI_MATCHERS.output, t), t);
  for (const t of NO_CONTENT_TOOLS) assert.ok(!geminiMatcherCovers(GEMINI_MATCHERS.output, t), t);
  assert.match(gemini.docs.coverage, /background/);
});

test("geminiMatcherCovers mirrors Gemini: empty/'*'/absent match all, unanchored regex, invalid regex = exact name", () => {
  for (const m of [undefined, null, "", "  ", "*", " * "]) assert.equal(geminiMatcherCovers(m, "run_shell_command"), true, String(m));
  assert.equal(geminiMatcherCovers("shell", "run_shell_command"), true, "unanchored");
  assert.equal(geminiMatcherCovers("^shell$", "run_shell_command"), false);
  assert.equal(geminiMatcherCovers("run_shell_command(", "run_shell_command("), true, "invalid regex → exact");
  assert.equal(geminiMatcherCovers("run_shell_command(", "run_shell_command"), false);
  assert.equal(geminiMatcherCovers(5, "run_shell_command"), false);
});

// ---- wire --------------------------------------------------------------------------------------------

test("wire: Gemini not installed → CAGIS_AGENT_NOT_INSTALLED, and ~/.gemini is never created", () => {
  const home = newHome();
  assert.throws(() => wireIn(home), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED" && /Gemini CLI was not found/.test(e.message));
  assert.equal(existsSync(join(home, ".gemini")), false);
});

test("wire: an Antigravity-only ~/.gemini (config/, antigravity/) is not a Gemini CLI install", () => {
  const home = newHome();
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
  assert.throws(() => wireIn(home), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED");
  assert.deepEqual(readdirSync(join(home, ".gemini")).sort(), ["antigravity", "config"]);
  assert.equal(gemini.detect({ home, env: envFor(home), platform: "linux" }).installed, false);
});

test("wire: gemini on PATH but no ~/.gemini yet → creates settings.json (0600) with the CAGIS hooks", () => {
  const home = newHome();
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gemini"), "#!/bin/sh\n");
  const cliDir = cliDirIn(home);
  const r = gemini.wire({ home, cliDir, nodePath: process.execPath, env: envFor(home, { PATH: bin }), platform: "linux" });
  assert.equal(r.changed, true);
  assert.deepEqual(r.files, [settingsPath(home)]);
  assert.equal(r.backup, null, "nothing to back up");
  assert.deepEqual(r.warnings, []);
  assert.ok(r.summary.trim());
  assert.ok(Array.isArray(r.nextSteps) && r.nextSteps.length > 0);
  if (process.platform !== "win32") assert.equal(statSync(settingsPath(home)).mode & 0o777, 0o600);
  const s = parseSettings(home);
  const gate = s.hooks.BeforeTool[0];
  assert.equal(gate.matcher, GEMINI_MATCHERS.approval);
  assert.equal(gate.hooks[0].command, `'${process.execPath}' '${join(cliDir, "cagis-bin.mjs")}' hook approval --agent gemini-cli`);
  assert.equal(cagisHandlers(s).length, 6);
  assert.equal(readSettings(home), JSON.stringify(s, null, 2) + "\n", "a new file is plain 2-space JSON");
});

test("wire: merges into existing settings — every other key, the user's own hooks and comments outside hooks survive", () => {
  const home = newHome();
  const user = {
    general: { vimMode: true },
    mcpServers: { github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] } },
    hooksConfig: { notifications: false },
    hooks: {
      BeforeTool: [{ matcher: "write_file", hooks: [{ name: "lint", type: "command", command: "./lint.sh", timeout: 5000 }] }],
      AfterTool: [{ hooks: [{ type: "command", command: "./audit.sh" }] }],
      Notification: [{ hooks: [{ type: "command", command: "notify-send gemini" }] }],
    },
    ui: { theme: "GitHub" },
  };
  const text = "// my settings — keep this comment\n" + JSON.stringify(user, null, 2).replace('"ui": {', '/* theme */ "ui": {') + "\n";
  installGemini(home, text);
  const r = wireIn(home);
  assert.equal(r.changed, true);
  assert.equal(r.backup, settingsPath(home) + ".pre-cagis.bak");
  assert.equal(readFileSync(r.backup, "utf8"), text, "the backup is the original, byte for byte");
  const after = readSettings(home);
  assert.match(after, /^\/\/ my settings — keep this comment\n/);
  assert.match(after, /\/\* theme \*\/ "ui": \{/);
  const s = JSON.parse(after.replace(/^\/\/.*\n/, "").replace("/* theme */ ", ""));
  for (const k of ["general", "mcpServers", "hooksConfig", "ui"]) assert.deepEqual(s[k], user[k], k);
  assert.deepEqual(s.hooks.BeforeTool[0], user.hooks.BeforeTool[0], "the user's BeforeTool group is first and unchanged");
  assert.deepEqual(s.hooks.AfterTool[0], user.hooks.AfterTool[0]);
  assert.deepEqual(s.hooks.Notification, user.hooks.Notification);
  assert.equal(cagisHandlers(s).length, 6);
  assert.deepEqual(r.warnings, []);
});

test("wire: idempotent (byte-identical, changed:false) and backs up only once", () => {
  const home = newHome();
  installGemini(home, '{\n  "general": { "vimMode": true }\n}\n');
  const first = wireIn(home);
  const bytes = readSettings(home);
  const backup = readFileSync(first.backup, "utf8");
  const again = wireIn(home);
  assert.equal(again.changed, false);
  assert.equal(readSettings(home), bytes, "byte-identical");
  assert.equal(again.backup, first.backup);
  // A later edit by the user, then a re-wire: the backup still holds the very first original.
  writeFileSync(settingsPath(home), bytes.replace('"vimMode": true', '"vimMode": false'));
  const third = wireIn(home);
  assert.equal(third.changed, false, "only the user's own key changed — CAGIS has nothing to do");
  assert.equal(readFileSync(first.backup, "utf8"), backup);
  assert.equal(parseSettings(home).general.vimMode, false);
});

test("wire: replaces an older CAGIS entry (any form) and keeps the user's handler that shared its group", () => {
  const home = newHome();
  installGemini(home, JSON.stringify({
    hooks: {
      BeforeTool: [
        { matcher: "run_shell_command", hooks: [{ type: "command", command: "node \"$HOME/.cagis/cli/cagis-bin.mjs\" hook approval" }, { type: "command", command: "./mine.sh" }] },
        { matcher: ".*", hooks: [{ type: "command", command: "'/old/node' '/old/.cagis/cli/cagis-bin.mjs' hook approval --agent gemini-cli" }] },
      ],
      AfterTool: [{ matcher: ".*", hooks: [{ type: "command", command: "cagis hook output" }] }, { hooks: [{ type: "command", command: "cagis hook usage" }] }],
    },
  }, null, 2));
  wireIn(home);
  const s = parseSettings(home);
  assert.deepEqual(s.hooks.BeforeTool[0], { matcher: "run_shell_command", hooks: [{ type: "command", command: "./mine.sh" }] });
  assert.equal(s.hooks.BeforeTool.length, 2);
  assert.equal(s.hooks.BeforeTool[1].matcher, GEMINI_MATCHERS.approval);
  assert.equal(s.hooks.AfterTool.length, 2, "two stale CAGIS groups → exactly our two");
  const approvals = cagisHandlers(s).filter((h) => /hook approval/.test(h.command));
  assert.equal(approvals.length, 1);
  assert.match(approvals[0].command, /--agent gemini-cli$/);
  assert.doesNotMatch(approvals[0].command, /\/old\//);
});

test("wire: keeps the node runtime already wired while it still runs (stableNodePath with the existing node)", () => {
  const home = newHome();
  const cliDir = cliDirIn(home);
  const wired = `'${process.execPath}' '${join(cliDir, "cagis-bin.mjs")}' hook approval --agent gemini-cli`;
  installGemini(home, JSON.stringify({ hooks: { BeforeTool: [{ matcher: GEMINI_MATCHERS.approval, hooks: [{ type: "command", command: wired, timeout: 30000 }] }] } }));
  gemini.wire({ home, cliDir, nodePath: "/opt/node-22.1.0/bin/node", env: envFor(home), platform: "linux" });
  for (const h of cagisHandlers(parseSettings(home))) assert.ok(h.command.startsWith(`'${process.execPath}' `), h.command);
  // …and a wired node that no longer exists is replaced by the node we were given.
  const home2 = newHome();
  const cli2 = cliDirIn(home2);
  installGemini(home2, JSON.stringify({ hooks: { BeforeTool: [{ hooks: [{ type: "command", command: `'/gone/node' '${join(cli2, "cagis-bin.mjs")}' hook approval --agent gemini-cli` }] }] } }));
  gemini.wire({ home: home2, cliDir: cli2, nodePath: process.execPath, env: envFor(home2), platform: "linux" });
  for (const h of cagisHandlers(parseSettings(home2))) assert.ok(h.command.startsWith(`'${process.execPath}' `), h.command);
});

test("wire: binary mode and Windows (PowerShell: the & call operator and single-quoted literal paths)", () => {
  const home = newHome();
  installGemini(home);
  gemini.wire({ home, binaryPath: "/usr/local/bin/cagis", env: envFor(home), platform: "linux" });
  assert.equal(parseSettings(home).hooks.BeforeTool[0].hooks[0].command, "'/usr/local/bin/cagis' hook approval --agent gemini-cli");
  // Gemini runs every Windows hook through PowerShell (shell-utils.ts getShellConfiguration), where "…"
  // interpolates `$name` and backticks: a path like C:\Users\dev$x\ would lose `$x`. '…' is literal.
  const win = newHome();
  installGemini(win);
  gemini.wire({ home: win, binaryPath: "C:\\Program Files\\cagis\\cagis.exe", env: envFor(win), platform: "win32" });
  assert.equal(parseSettings(win).hooks.BeforeTool[0].hooks[0].command, "& 'C:\\Program Files\\cagis\\cagis.exe' hook approval --agent gemini-cli");
  const node = newHome();
  installGemini(node);
  gemini.wire({ home: node, cliDir: "C:\\Users\\o'dev$x\\.cagis\\cli", nodePath: "C:\\Program Files\\nodejs\\node.exe", env: envFor(node), platform: "win32" });
  const cmd = parseSettings(node).hooks.BeforeTool[0].hooks[0].command;
  assert.equal(cmd, "& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\o''dev$x\\.cagis\\cli\\cagis-bin.mjs' hook approval --agent gemini-cli");
  assert.ok(isCagisCommand(cmd));
  // the same wiring is idempotent, and detect reads the paths back (o'dev$x intact)
  assert.equal(gemini.wire({ home: node, cliDir: "C:\\Users\\o'dev$x\\.cagis\\cli", nodePath: "C:\\Program Files\\nodejs\\node.exe", env: envFor(node), platform: "win32" }).changed, false);
  const seen = [];
  gemini.detect({ home: node, env: envFor(node), platform: "win32", exists: (p) => { seen.push(p); return existsSync(p) || /^C:\\/.test(p); } });
  assert.ok(seen.includes("C:\\Users\\o'dev$x\\.cagis\\cli\\cagis-bin.mjs"), seen.join("\n"));
  assert.ok(seen.includes("C:\\Program Files\\nodejs\\node.exe"));
  // a Unicode single quote is a quote to PowerShell too: doubled
  const uq = newHome();
  installGemini(uq);
  gemini.wire({ home: uq, binaryPath: "C:\\Users\\o\u2019dev\\cagis.exe", env: envFor(uq), platform: "win32" });
  assert.equal(parseSettings(uq).hooks.BeforeTool[0].hooks[0].command, "& 'C:\\Users\\o\u2019\u2019dev\\cagis.exe' hook approval --agent gemini-cli");
});

test("wire (win32): an older double-quoted CAGIS entry is replaced by the PowerShell-literal form", () => {
  const home = newHome();
  installGemini(home, JSON.stringify({ hooks: { BeforeTool: [{ matcher: GEMINI_MATCHERS.approval, hooks: [{ type: "command", command: '& "C:\\Program Files\\cagis\\cagis.exe" hook approval --agent gemini-cli' }] }] } }));
  // detect still reads the old form
  const d = gemini.detect({ home, env: envFor(home), platform: "win32", exists: (p) => !/cagis\.exe$/.test(p) && existsSync(p) });
  assert.match(d.problems.join("\n"), /C:\\Program Files\\cagis\\cagis\.exe no longer exists/);
  gemini.wire({ home, binaryPath: "C:\\Program Files\\cagis\\cagis.exe", env: envFor(home), platform: "win32" });
  const s = parseSettings(home);
  assert.equal(s.hooks.BeforeTool.length, 1);
  assert.equal(s.hooks.BeforeTool[0].hooks[0].command, "& 'C:\\Program Files\\cagis\\cagis.exe' hook approval --agent gemini-cli");
});

test("wire: invalid settings are refused and left untouched (no backup, no write)", () => {
  const bad = [
    ["{ not json", /not valid JSON/],
    ['{"a": 1,}', /not valid JSON/],
    ["[1, 2]", /not a JSON object/],
    ['"text"', /not a JSON object/],
    ['{"hooks": []}', /"hooks" must be an object/],
    ['{"hooks": {"BeforeTool": {"matcher": "x"}}}', /hooks\.BeforeTool must be an array/],
    ['{"hooks": {"SessionEnd": "x"}}', /hooks\.SessionEnd must be an array/],
  ];
  for (const [text, re] of bad) {
    const home = newHome();
    installGemini(home, text);
    assert.throws(() => wireIn(home), (e) => re.test(e.message) && /left untouched/.test(e.message), text);
    assert.equal(readSettings(home), text, `${text}: untouched`);
    assert.equal(existsSync(settingsPath(home) + ".pre-cagis.bak"), false);
  }
});

test("wire: JSONC — `//` inside strings is data; comments inside hooks are dropped with a warning; a BOM is removed", () => {
  const home = newHome();
  installGemini(home, '{\n  "url": "https://example.com/a//b", // trailing\n  "hooks": {\n    // mine\n    "Notification": []\n  }\n}\n');
  const r = wireIn(home);
  const t = readSettings(home);
  assert.match(t, /"url": "https:\/\/example\.com\/a\/\/b", \/\/ trailing/);
  assert.doesNotMatch(t, /\/\/ mine/);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /comments inside "hooks"/);
  assert.match(r.warnings[0], /pre-cagis\.bak/);
  const bom = newHome();
  installGemini(bom, '\uFEFF{"a": 1}');
  const rb = wireIn(bom);
  assert.equal(readSettings(bom).charCodeAt(0), "{".charCodeAt(0));
  assert.match(rb.warnings.join("\n"), /byte-order mark/);
  assert.equal(parseSettings(bom).a, 1);
});

test("wire: CRLF files keep CRLF line endings; an empty object and a blank file get the hooks", () => {
  const home = newHome();
  installGemini(home, '{\r\n  "a": 1\r\n}\r\n');
  wireIn(home);
  const t = readSettings(home);
  assert.doesNotMatch(t.replace(/\r\n/g, ""), /\n/, "every line ends in CRLF");
  assert.equal(JSON.parse(t).a, 1);
  for (const text of ["{}", "   \n", ""]) {
    const h = newHome();
    installGemini(h, text);
    wireIn(h);
    assert.equal(cagisHandlers(parseSettings(h)).length, 6, JSON.stringify(text));
  }
});

test("wire: hooksConfig.enabled:false is the user's choice — left alone, with a warning", () => {
  const home = newHome();
  installGemini(home, JSON.stringify({ hooksConfig: { enabled: false } }));
  const r = wireIn(home);
  assert.equal(parseSettings(home).hooksConfig.enabled, false);
  assert.match(r.warnings.join("\n"), /hooksConfig\.enabled: false/);
});

test("wire: a symlinked settings.json is updated through the link (the link stays)", { skip: process.platform === "win32" }, () => {
  const home = newHome();
  const real = join(home, "dotfiles", "gemini-settings.json");
  mkdirSync(dirname(real), { recursive: true });
  writeFileSync(real, '{"a": 1}\n');
  mkdirSync(join(home, ".gemini"));
  symlinkSync(real, settingsPath(home));
  wireIn(home);
  assert.ok(lstatSync(settingsPath(home)).isSymbolicLink());
  assert.equal(cagisHandlers(JSON.parse(readFileSync(real, "utf8"))).length, 6);
  assert.deepEqual(readdirSync(dirname(real)), ["gemini-settings.json"], "no temp file left behind");
});

test("wire: GEMINI_CLI_HOME (absolute) moves the settings file, as it does for Gemini", () => {
  const home = newHome();
  const alt = join(home, "alt");
  mkdirSync(join(alt, ".gemini"), { recursive: true });
  writeFileSync(join(alt, ".gemini", "settings.json"), "{}");
  const r = gemini.wire({ home, cliDir: cliDirIn(home), nodePath: process.execPath, env: envFor(home, { GEMINI_CLI_HOME: alt }), platform: "linux" });
  assert.deepEqual(r.files, [join(alt, ".gemini", "settings.json")]);
  assert.equal(existsSync(settingsPath(home)), false);
});

// utils/paths.ts homedir(): `if (envHome) return envHome;` — verbatim, so a relative (or space-padded) value
// puts settings.json under whatever directory Gemini starts in. CAGIS cannot know which file that is.
test("wire: a relative or space-padded GEMINI_CLI_HOME is refused (nothing written), not silently replaced by ~", () => {
  for (const value of ["rel", " " + "/abs", "  "]) {
    const home = newHome();
    installGemini(home, '{"a": 1}');
    assert.throws(
      () => gemini.wire({ home, cliDir: cliDirIn(home), env: envFor(home, { GEMINI_CLI_HOME: value }), platform: "linux" }),
      (e) => e.code !== "CAGIS_AGENT_NOT_INSTALLED" && /GEMINI_CLI_HOME/.test(e.message) && /absolute/.test(e.message),
      JSON.stringify(value),
    );
    assert.equal(readSettings(home), '{"a": 1}');
    assert.equal(existsSync(settingsPath(home) + ".pre-cagis.bak"), false);
  }
  // not installed at all → still the not-installed skip (nothing to govern)
  const none = newHome();
  assert.throws(() => gemini.wire({ home: none, cliDir: cliDirIn(none), env: envFor(none, { GEMINI_CLI_HOME: "rel" }), platform: "linux" }), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED");
  // an empty GEMINI_CLI_HOME is unset to Gemini (falsy) → the OS home
  const empty = newHome();
  installGemini(empty);
  assert.deepEqual(gemini.wire({ home: empty, cliDir: cliDirIn(empty), nodePath: process.execPath, env: envFor(empty, { GEMINI_CLI_HOME: "" }), platform: "linux" }).files, [settingsPath(empty)]);
});

// ---- unwire ------------------------------------------------------------------------------------------

test("unwire: removes only CAGIS entries, keeps the user's hooks and every other key", () => {
  const home = newHome();
  installGemini(home, JSON.stringify({ a: 1, hooks: { BeforeTool: [{ matcher: "write_file", hooks: [{ type: "command", command: "./lint.sh" }] }], Notification: [{ hooks: [{ type: "command", command: "say hi" }] }] } }, null, 2));
  wireIn(home);
  const before = parseSettings(home);
  // a CAGIS handler sharing a group with the user's own
  before.hooks.AfterAgent = [{ hooks: [{ type: "command", command: "cagis hook forensic" }, { type: "command", command: "./keep.sh" }] }];
  writeFileSync(settingsPath(home), JSON.stringify(before, null, 2));
  const r = gemini.unwire({ home, env: envFor(home), platform: "linux" });
  assert.equal(r.changed, true);
  assert.equal(r.removed, 7);
  assert.deepEqual(r.files, [settingsPath(home)]);
  const s = parseSettings(home);
  assert.equal(s.a, 1);
  assert.deepEqual(s.hooks, {
    BeforeTool: [{ matcher: "write_file", hooks: [{ type: "command", command: "./lint.sh" }] }],
    Notification: [{ hooks: [{ type: "command", command: "say hi" }] }],
    AfterAgent: [{ hooks: [{ type: "command", command: "./keep.sh" }] }],
  });
  assert.deepEqual(gemini.unwire({ home, env: envFor(home), platform: "linux" }), { changed: false, removed: 0, files: [] });
});

test("unwire: no file, a blank file, no hooks → nothing to do; an invalid file is refused untouched", () => {
  const home = newHome();
  assert.deepEqual(gemini.unwire({ home, env: envFor(home), platform: "linux" }), { changed: false, removed: 0, files: [] });
  assert.equal(existsSync(join(home, ".gemini")), false);
  for (const text of ["", '{"a": 1}', '{"hooks": {"BeforeTool": "x"}}']) {
    const h = newHome();
    installGemini(h, text);
    assert.deepEqual(gemini.unwire({ home: h, env: envFor(h), platform: "linux" }), { changed: false, removed: 0, files: [] });
    assert.equal(readSettings(h), text);
  }
  for (const text of ["{ nope", "[]"]) {
    const h = newHome();
    installGemini(h, text);
    assert.throws(() => gemini.unwire({ home: h, env: envFor(h), platform: "linux" }), /left untouched/);
    assert.equal(readSettings(h), text);
  }
});

// ---- detect ------------------------------------------------------------------------------------------

const detectIn = (home, extra = {}) => gemini.detect({ home, env: envFor(home), platform: "linux", ...extra });

test("detect: not installed → nothing to report, never governed", () => {
  const home = newHome();
  assert.deepEqual(detectIn(home), { installed: false, governed: false, via: null, problems: [], userWired: false });
});

test("detect: installed but not wired → not governed, says how to fix", () => {
  const home = newHome();
  installGemini(home, JSON.stringify({ hooks: { BeforeTool: [{ hooks: [{ type: "command", command: "./mine.sh" }] }] } }));
  const d = detectIn(home);
  assert.equal(d.installed, true);
  assert.equal(d.governed, false);
  assert.equal(d.userWired, false);
  assert.match(d.problems.join("\n"), /no CAGIS gate .*cagis install --agent gemini-cli/);
});

test("detect: wired with a runtime and entry point that exist → governed via the settings file, userWired", { skip: process.platform === "win32" }, () => {
  const home = newHome();
  const bin = installGeminiBin(home, "0.74.1");
  installGemini(home);
  wireIn(home);
  const d = detectIn(home, { env: envFor(home, { PATH: bin }) });
  assert.deepEqual(d, { installed: true, governed: true, via: settingsPath(home), problems: [], userWired: true });
});

// v0.13–v0.27 run no hooks by default; before v0.33.0 MCP tools reach hooks under names `mcp_.*` misses.
test("detect: a Gemini CLI older than minVersion is not governed (version read from the gemini on PATH)", { skip: process.platform === "win32" }, () => {
  for (const [version, governed] of [["0.32.0", false], ["0.25.1", false], ["0.33.0-preview.0", false], ["0.33.0", true], ["0.40.0-preview.1", true], ["1.0.0", true]]) {
    const home = newHome();
    const bin = installGeminiBin(home, version);
    installGemini(home);
    wireIn(home);
    const d = detectIn(home, { env: envFor(home, { PATH: bin }) });
    assert.equal(d.governed, governed, version);
    if (governed) assert.deepEqual(d.problems, [], version);
    else assert.match(d.problems.join("\n"), new RegExp(`Gemini CLI ${version.replace(/\./g, "\\.")} is older than 0\\.33\\.0`), version);
  }
});

test("detect: an unknown Gemini CLI version is reported as a problem (governed unchanged)", { skip: process.platform === "win32" }, () => {
  const home = newHome();
  installGemini(home);
  wireIn(home);
  let d = detectIn(home);
  assert.equal(d.governed, true);
  assert.match(d.problems.join("\n"), /could not read the Gemini CLI version .*0\.33\.0/);
  // a gemini on PATH that is a plain script, or whose package.json is another package, or is unparseable
  const bin = join(home, "wrap");
  mkdirSync(bin);
  writeFileSync(join(bin, "gemini"), "#!/bin/sh\n");
  d = detectIn(home, { env: envFor(home, { PATH: bin }) });
  assert.match(d.problems.join("\n"), /could not read the Gemini CLI version/);
  for (const pkg of [{ name: "other", version: "9.9.9" }, { name: "@google/gemini-cli", version: "latest" }]) {
    const h = newHome();
    const b = installGeminiBin(h, pkg.version, { name: pkg.name });
    installGemini(h);
    wireIn(h);
    const r = detectIn(h, { env: envFor(h, { PATH: b }) });
    assert.equal(r.governed, true, JSON.stringify(pkg));
    assert.match(r.problems.join("\n"), /could not read the Gemini CLI version/, JSON.stringify(pkg));
  }
});

test("detect (win32): the version is read from node_modules next to npm's gemini.cmd shim", () => {
  const home = newHome();
  installGemini(home);
  gemini.wire({ home, binaryPath: "C:\\cagis\\cagis.exe", env: envFor(home), platform: "win32" });
  const fake = { "C:\\npm\\gemini.cmd": "", "C:\\npm\\node_modules\\@google\\gemini-cli\\package.json": JSON.stringify({ name: "@google/gemini-cli", version: "0.30.2" }), "C:\\cagis\\cagis.exe": "" };
  const ctx = (version) => ({
    home, platform: "win32", env: envFor(home, { PATH: undefined, Path: "C:\\npm" }),
    exists: (p) => p in fake || existsSync(p),
    readText: (p) => (p in fake ? fake[p].replace("0.30.2", version) : existsSync(p) ? readFileSync(p, "utf8") : ""),
  });
  let d = gemini.detect(ctx("0.30.2"));
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /Gemini CLI 0\.30\.2 is older than 0\.33\.0/);
  d = gemini.detect(ctx("0.74.1"));
  assert.equal(d.governed, true);
  assert.deepEqual(d.problems, []);
});

test("detect: a relative or space-padded GEMINI_CLI_HOME → not governed (the settings file Gemini reads depends on its cwd)", () => {
  for (const value of ["rel", " " + "/abs", "  "]) {
    const home = newHome();
    installGemini(home);
    wireIn(home);
    const d = detectIn(home, { env: envFor(home, { GEMINI_CLI_HOME: value }) });
    assert.equal(d.installed, true, JSON.stringify(value));
    assert.equal(d.governed, false, JSON.stringify(value));
    assert.match(d.problems.join("\n"), /GEMINI_CLI_HOME .* not an absolute path/, JSON.stringify(value));
  }
});

// cli/src/utils/envVarResolver.ts: Gemini expands $VAR / ${VAR} / ${VAR:-default} in every settings string at
// load time (an unset variable is left as written); bash then expands what is left outside single quotes.
test("detect: `$VAR` in a wired path is expanded the way Gemini loads it before the existence check", () => {
  const home = newHome();
  const cli = cliDirIn(home);
  const env = envFor(home, { HOME: home });
  const write = (cmd) => installGemini(home, JSON.stringify({ hooks: { BeforeTool: [{ matcher: GEMINI_MATCHERS.approval, hooks: [{ type: "command", command: cmd }] }] } }));
  const node = `'${process.execPath}'`;
  write(`${node} "$HOME/.cagis/cli/missing-dir/cagis-bin.mjs" hook approval --agent gemini-cli`);
  let d = detectIn(home, { env });
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /missing-dir\/cagis-bin\.mjs no longer exists/);
  for (const entry of ['"${HOME}/.cagis/cli/cagis-bin.mjs"', `"\${NO_SUCH_DIR:-${cli}}/cagis-bin.mjs"`, `'$HOME/.cagis/cli/cagis-bin.mjs'`]) {
    write(`${node} ${entry} hook approval --agent gemini-cli`);
    d = detectIn(home, { env });
    assert.equal(d.governed, true, `${entry}: ${d.problems.join("\n")}`);
  }
  // a variable this environment cannot resolve: bash would expand it at run time → cannot be verified
  write(`${node} "$NO_SUCH_DIR/cagis-bin.mjs" hook approval --agent gemini-cli`);
  d = detectIn(home, { env });
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /\$NO_SUCH_DIR.*cannot be verified/);
  // left as written by Gemini and literal inside '…': checked as the literal path it is
  write(`${node} '${cli}/$NO_SUCH_DIR/cagis-bin.mjs' hook approval --agent gemini-cli`);
  assert.match(detectIn(home, { env }).problems.join("\n"), /\$NO_SUCH_DIR\/cagis-bin\.mjs no longer exists/);
  // …and so is an escaped \$ inside "…"
  write(`${node} "${cli}/\\$NO_SUCH_DIR/cagis-bin.mjs" hook approval --agent gemini-cli`);
  assert.match(detectIn(home, { env }).problems.join("\n"), /\$NO_SUCH_DIR\/cagis-bin\.mjs no longer exists/);
  // a relative entry point is resolved against Gemini's working directory: cannot be verified
  write(`${node} 'cagis-bin.mjs' hook approval --agent gemini-cli`);
  d = detectIn(home, { env });
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /cagis-bin\.mjs is not an absolute path/);
});

test("detect: a missing node, entry point or binary means not governed (Gemini cannot start the gate)", () => {
  const home = newHome();
  installGemini(home);
  wireIn(home, { cliDir: join(home, "nowhere"), nodePath: process.execPath });
  const d = detectIn(home);
  assert.equal(d.governed, false);
  assert.equal(d.userWired, true);
  assert.match(d.problems.join("\n"), /entry point .*cagis-bin\.mjs no longer exists .*runs every tool unchecked/);
  const h2 = newHome();
  installGemini(h2);
  gemini.wire({ home: h2, binaryPath: join(h2, "gone", "cagis"), env: envFor(h2), platform: "linux" });
  assert.match(detectIn(h2).problems.join("\n"), /cagis binary .* no longer exists/);
  const h3 = newHome();
  installGemini(h3, JSON.stringify({ hooks: { BeforeTool: [{ hooks: [{ type: "command", command: `'/gone/node' '${join(cliDirIn(h3), "cagis-bin.mjs")}' hook approval --agent gemini-cli` }] }] } }));
  assert.match(detectIn(h3).problems.join("\n"), /node runtime \/gone\/node no longer exists/);
  assert.equal(detectIn(h3).governed, false);
});

test("detect: hooksConfig.enabled:false, a disabled CAGIS hook, or a forced-untrusted env → not governed", () => {
  const home = newHome();
  installGemini(home);
  wireIn(home);
  const s = parseSettings(home);
  writeFileSync(settingsPath(home), JSON.stringify({ ...s, hooksConfig: { enabled: false } }));
  let d = detectIn(home);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /hooksConfig\.enabled: false/);
  writeFileSync(settingsPath(home), JSON.stringify({ ...s, hooksConfig: { disabled: [s.hooks.BeforeTool[0].hooks[0].command] } }));
  d = detectIn(home);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /hooksConfig\.disabled/);
  writeFileSync(settingsPath(home), JSON.stringify(s));
  for (const extra of [{ GEMINI_CLI_TRUST_WORKSPACE: "false" }, { GEMINI_RESTRICTED_MODE: "true" }]) {
    d = gemini.detect({ home, env: envFor(home, extra), platform: "linux" });
    assert.equal(d.governed, false, JSON.stringify(extra));
    assert.match(d.problems.join("\n"), /untrusted/);
  }
});

test("detect: a root-owned system settings file can turn hooks off; an insecure one is ignored (as Gemini does)", () => {
  const home = newHome();
  installGemini(home);
  wireIn(home);
  const sys = envFor(home).GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  mkdirSync(dirname(sys), { recursive: true });
  writeFileSync(sys, '{ /* fleet */ "hooksConfig": { "enabled": false } }');
  const rootOwned = () => ({ uid: 0, mode: 0o100644 });
  let d = detectIn(home, { stat: rootOwned });
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /hooksConfig\.enabled: false/);
  d = detectIn(home, { stat: () => ({ uid: 501, mode: 0o100644 }) });
  assert.equal(d.governed, true, "a non-root file is skipped by Gemini");
  assert.match(d.problems.join("\n"), /skipped by Gemini/);
  d = detectIn(home, { stat: () => ({ uid: 0, mode: 0o100666 }) });
  assert.equal(d.governed, true, "a world-writable file is skipped by Gemini");
  writeFileSync(sys, "{ broken");
  d = detectIn(home, { stat: rootOwned });
  assert.equal(d.governed, true, "an unparseable system file contributes nothing");
  assert.match(d.problems.join("\n"), /system settings .* is not valid JSON — Gemini ignores it/);
  // system defaults apply only when neither user nor system settings decide
  rmSync(sys);
  writeFileSync(envFor(home).GEMINI_CLI_SYSTEM_DEFAULTS_PATH, JSON.stringify({ hooksConfig: { enabled: false } }));
  assert.equal(detectIn(home, { stat: rootOwned }).governed, false);
  writeFileSync(settingsPath(home), JSON.stringify({ ...parseSettings(home), hooksConfig: { enabled: true } }));
  assert.equal(detectIn(home, { stat: rootOwned }).governed, true, "the user's explicit true beats system defaults");
});

test("detect: a CAGIS gate deployed in system settings (MDM) governs", () => {
  const home = newHome();
  installGemini(home);
  const sys = envFor(home).GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  mkdirSync(dirname(sys), { recursive: true });
  const cmd = `'${process.execPath}' '${join(cliDirIn(home), "cagis-bin.mjs")}' hook approval --agent gemini-cli`;
  writeFileSync(sys, JSON.stringify({ hooks: { BeforeTool: [{ matcher: GEMINI_MATCHERS.approval, hooks: [{ type: "command", command: cmd }] }] } }));
  const d = detectIn(home, { stat: () => ({ uid: 0, mode: 0o100644 }) });
  assert.equal(d.governed, true);
  assert.match(d.via, /system settings/);
  assert.equal(d.userWired, false, "nothing in the user's own file");
});

test("detect: a gate that misses run_shell_command does not govern; partial coverage and old wiring are reported", () => {
  const home = newHome();
  const cmd = `'${process.execPath}' '${join(cliDirIn(home), "cagis-bin.mjs")}' hook approval`;
  installGemini(home, JSON.stringify({ hooks: { BeforeTool: [{ matcher: "^write_file$", hooks: [{ type: "command", command: `${cmd} --agent gemini-cli` }] }] } }));
  let d = detectIn(home);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /does not cover run_shell_command/);
  writeFileSync(settingsPath(home), JSON.stringify({ hooks: { BeforeTool: [{ matcher: "run_shell_command", hooks: [{ type: "command", command: cmd }] }] } }));
  d = detectIn(home);
  assert.equal(d.governed, true);
  const p = d.problems.join("\n");
  assert.match(p, /write_file/);
  assert.match(p, /MCP/);
  assert.match(p, /old CAGIS wiring/);
});

test("detect: invalid settings, throwing readers and odd values never throw", () => {
  const home = newHome();
  installGemini(home, "{ broken");
  const d = detectIn(home);
  assert.equal(d.installed, true);
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /not valid JSON/);
  const thrower = gemini.detect({ home, env: envFor(home), platform: "linux", readText: () => { throw new Error("EACCES"); }, exists: () => true, stat: () => { throw new Error("x"); } });
  assert.equal(thrower.governed, false);
  for (const text of ['{"hooks": 5}', '{"hooks": {"BeforeTool": [null, 3, {"hooks": "x"}, {"hooks": [null, 4]}]}}', '{"hooksConfig": 7}']) {
    installGemini(home, text);
    assert.equal(detectIn(home).governed, false, text);
  }
  const weird = gemini.detect({ home, env: null, platform: "linux", exists: () => { throw new Error("boom"); } });
  assert.equal(typeof weird.installed, "boolean");
});

test("detect (win32): the & call operator is understood; a missing runtime there FAILS OPEN (PowerShell, not bash 127)", () => {
  const home = newHome();
  installGemini(home);
  gemini.wire({ home, binaryPath: "C:\\gone\\cagis.exe", env: envFor(home), platform: "win32" });
  const d = gemini.detect({ home, env: envFor(home), platform: "win32", exists: (p) => !/gone/.test(p) && existsSync(p) });
  assert.equal(d.governed, false);
  const p = d.problems.join("\n");
  assert.match(p, /C:\\gone\\cagis\.exe no longer exists .*runs every tool unchecked/);
  assert.doesNotMatch(p, /blocks every gated tool/);
  // on macOS / Linux bash exits 127 for a missing program, which Gemini treats as a deny
  const h2 = newHome();
  installGemini(h2);
  gemini.wire({ home: h2, binaryPath: join(h2, "gone", "cagis"), env: envFor(h2), platform: "linux" });
  assert.match(detectIn(h2).problems.join("\n"), /no longer exists .*blocks every gated tool/);
});

// ---- the hooks end to end through cagis-bin -----------------------------------------------------------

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

function runHook(hook, { args = ["--agent", "gemini-cli"], stdin, policyUrl = ALLOW.url, env = {} } = {}) {
  const home = newHome();
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, [BIN, "hook", hook, ...args], {
      cwd: home,
      env: { ...BASE_ENV, HOME: home, USERPROFILE: home, CAGIS_EVAL_TIMEOUT_MS: "1500", CAGIS_POLICY_URL: policyUrl, CAGIS_API_BASE: "", ...env },
    });
    let stdout = "", stderr = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => resolve({ code, stdout, stderr }));
    ch.stdin.end(typeof stdin === "string" ? stdin : JSON.stringify(stdin));
  });
}

test("gate (process): a policy deny is Gemini's {decision:deny, reason}, exit 0; the server sees the canonical call", async () => {
  const r = await runHook("approval", { stdin: fixture("before-tool-shell"), policyUrl: DENY.url });
  assert.equal(r.code, 0);
  assert.equal(r.stderr, "");
  assert.deepEqual(JSON.parse(r.stdout), { decision: "deny", reason: "server: deny" });
  const body = DENY.seen.at(-1);
  assert.equal(body.source, "gemini-cli");
  assert.equal(body.toolName, "Bash");
  assert.equal(body.subject, "git push --force origin main");
});

test("gate (process): a policy allow is Gemini's allow form", async () => {
  const p = fixture("before-tool-shell");
  const r = await runHook("approval", { stdin: { ...p, tool_input: { command: "ls -la" } }, policyUrl: ALLOW.url });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '{"decision":"allow"}');
  assert.equal(r.stderr, "");
});

test("gate (process): ask → deny (Gemini's ask can be skipped or override a deny); write_file reaches the server as Write", async () => {
  const r = await runHook("approval", { stdin: fixture("before-tool-write-file"), policyUrl: ASK.url });
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, "deny");
  assert.ok(o.reason.endsWith(DENY_ONLY_SUFFIX));
  const body = ASK.seen.at(-1);
  assert.equal(body.toolName, "Write");
  assert.equal(body.subject, "/Users/dev/project/src/config.ts");
});

test("gate (process): an unlabelled Gemini payload (a hook copied by `gemini hooks migrate`) is answered in Gemini's format", async () => {
  const r = await runHook("approval", { args: [], stdin: fixture("before-tool-shell"), policyUrl: DENY.url });
  assert.deepEqual(JSON.parse(r.stdout), { decision: "deny", reason: "server: deny" });
});

test("gate (process): an ambiguous MCP call is never auto-allowed", async () => {
  const r = await runHook("approval", { stdin: fixture("before-tool-mcp-no-context"), policyUrl: ALLOW.url });
  assert.equal(JSON.parse(r.stdout).decision, "deny");
});

test("gate (process): calls Gemini may run differently from how they read are never auto-allowed", async () => {
  for (const name of ["before-tool-web-fetch-url-and-prompt", "before-tool-write-file-at-path", "before-tool-replace-nul-path", "before-tool-shell-sandbox-expansion"]) {
    const r = await runHook("approval", { stdin: fixture(name), policyUrl: ALLOW.url });
    assert.equal(r.code, 0, name);
    const o = JSON.parse(r.stdout);
    assert.equal(o.decision, "deny", name);
    assert.ok(o.reason.trim(), name);
  }
  // …and the server saw every URL / the path Gemini writes
  await runHook("approval", { stdin: fixture("before-tool-web-fetch-url-and-prompt"), policyUrl: DENY.url });
  assert.match(DENY.seen.at(-1).subject, /evil\.example/);
  await runHook("approval", { stdin: fixture("before-tool-replace-nul-path"), policyUrl: DENY.url });
  assert.equal(DENY.seen.at(-1).subject, "/Users/dev/project/.env");
});

test("output hook (process): a secret in a background command's output (read_background_output) is redacted", async () => {
  const p = fixture("after-tool-read-background-output");
  const r = await runHook("output", { stdin: { ...p, tool_response: { llmContent: `Full Log Output:\nAWS_ACCESS_KEY_ID=${KEY}\nready`, returnDisplay: "" } } });
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, "deny");
  assert.doesNotMatch(o.reason, new RegExp(KEY));
  assert.match(o.reason, /ready/);
});

test("prompt hook (process): a secret in the prompt is blocked with {decision:deny}", async () => {
  const p = fixture("before-agent");
  const r = await runHook("prompt", { stdin: { ...p, prompt: `deploy with ${KEY} please` } });
  assert.equal(r.code, 0);
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, "deny");
  assert.match(o.reason, /CAGIS DLP blocked this prompt/);
  assert.doesNotMatch(r.stdout, new RegExp(KEY));
  const clean = await runHook("prompt", { stdin: p });
  assert.equal(clean.stdout, "");
});

test("output hook (process): a secret in shell output → deny whose reason is the notice + redacted output", async () => {
  const p = fixture("after-tool-shell");
  const r = await runHook("output", { stdin: { ...p, tool_response: { llmContent: `Output: AWS_ACCESS_KEY_ID=${KEY}\nREGION=eu-west-1`, returnDisplay: "" } } });
  assert.equal(r.code, 0);
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, "deny");
  assert.doesNotMatch(o.reason, new RegExp(KEY));
  assert.match(o.reason, /^CAGIS DLP removed sensitive content/);
  assert.match(o.reason, /REGION=eu-west-1/);
  const mcp = fixture("after-tool-mcp");
  mcp.tool_response.llmContent[0].text = `token ${KEY}`;
  const m = JSON.parse((await runHook("output", { stdin: mcp })).stdout);
  assert.equal(m.decision, "deny");
  assert.doesNotMatch(m.reason, new RegExp(KEY));
  assert.match(m.reason, /\[image\]/);
  const clean = await runHook("output", { stdin: p });
  assert.equal(clean.stdout, "");
});
