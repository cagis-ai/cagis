// agent-junie.mjs — the JetBrains Junie CLI adapter, checked against the Junie CLI docs (hooks, configuration,
// environment variables; pages dated 2026-12-15) and the verified research (long-tail.verify.json):
//   • canonical tools: Bash / powershell → Bash{command}; Write / Edit / Read keep Claude's names with their
//     inputs normalised (relative paths resolved against the payload cwd); apply_patch → MultiEdit (one edit per
//     file section, `*** Begin Patch` or unified-diff bodies, the patch text scanned); mcp__* passes through;
//     anything else keeps its raw name. A call the adapter cannot fully read carries a `problem`.
//   • render: Junie reads a TOP-LEVEL {decision, reason} (a Claude hookSpecificOutput deny is silently dropped),
//     and exit 2 blocks regardless of stdout — so deny = exit 2 + reason on stderr + {"decision":"deny"} on
//     stdout; allow = "{}" (no decision: Junie's own permission flow is untouched); ask is enforced as deny.
//   • wire: ~/.junie/config.json (JUNIE_HOME honoured) — gate on EVERY tool (no matcher: the MCP name format is
//     undocumented) with blockOnError + strictJsonOutput; never PermissionRequest (exit 0 auto-approves).
// Payloads come from fixtures/agents/junie (synthetic-from-docs, see its README). Every filesystem test uses a
// throwaway home and an explicit env — never the real ~/.junie. Every spawned hook runs with HOME = a fresh
// temp dir and no CAGIS_* variable from this machine.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, statSync, symlinkSync, lstatSync,
  readdirSync, chmodSync, unlinkSync, realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import junie, { junieHookPlan, juniePaths, junieMcpServers } from "./agent-junie.mjs";
import { degradeApproval, DENY_ONLY_SUFFIX, isCagisCommand } from "./adapter-kit.mjs";
import { hookCommandLine } from "./hook-io.mjs";
import { tempHomes } from "./fixtures/temp-homes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, "fixtures", "agents", "junie");
const fixture = (name) => JSON.parse(readFileSync(join(FIX, `${name}.json`), "utf8"));
const NO_PATH = { PATH: "" };
const NODE = process.execPath;
const CLI = HERE; // a real cagis-bin.mjs: detect() checks that the wired entry point still exists
const cmd = (hook, opts = {}) => hookCommandLine({ hook, agentId: "junie", cliDir: CLI, nodePath: NODE, platform: "linux", ...opts });
const PLAN = () => junieHookPlan(cmd);

// Removed when this test process exits (fixtures/temp-homes.mjs): a top-level after() ran before the tests registered
// after a top-level await, and left their dirs behind.
const track = tempHomes("cagis-agent-junie-").track;
const newDir = (tag = "cagis-agent-junie-") => track(mkdtempSync(join(tmpdir(), tag)));

function withHome(fn) {
  const home = newDir();
  return fn(home);
}
const junieDir = (home) => join(home, ".junie");
const configPath = (home) => join(home, ".junie", "config.json");
const launcherDir = (home) => join(home, ".local", "share", "junie");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
// The Junie CLI: its managed launcher's data dir (CLI evidence) + the Junie home. A bare ~/.junie is NOT the CLI
// (the JetBrains IDE plugin creates ~/.junie/mcp/mcp.json) — see installIdePluginOnly.
function installJunie(home, config) {
  mkdirSync(launcherDir(home), { recursive: true });
  mkdirSync(junieDir(home), { recursive: true });
  if (config !== undefined) writeFileSync(configPath(home), typeof config === "string" ? config : JSON.stringify(config, null, 2) + "\n");
}
// What the JetBrains Junie IDE plugin alone leaves: Tools | Junie | MCP Settings saves to ~/.junie/mcp/mcp.json.
function installIdePluginOnly(home) {
  mkdirSync(join(junieDir(home), "mcp"), { recursive: true });
  writeFileSync(join(junieDir(home), "mcp", "mcp.json"), '{"mcpServers":{}}\n');
}
const readConfig = (home) => JSON.parse(readFileSync(configPath(home), "utf8"));
const wireIn = (home, extra = {}) => junie.wire({ home, cliDir: CLI, nodePath: NODE, env: NO_PATH, platform: "linux", ...extra });
const det = (home, extra = {}) => junie.detect({ home, env: NO_PATH, platform: "linux", ...extra });
const handlers = (cfg, event) => (cfg.hooks?.[event] || []).flatMap((e) => e.hooks || []);
const cagisHandlers = (cfg, event) => handlers(cfg, event).filter((h) => isCagisCommand(h.command));

// ---- identity + caps -------------------------------------------------------------------------------

test("junie: beta, deny-only gate without updatedInput; prompt blocking; output rewrite via updatedToolOutput; no sniff", () => {
  assert.equal(junie.id, "junie");
  assert.equal(junie.label, "JetBrains Junie");
  assert.equal(junie.status, "beta");
  assert.deepEqual(junie.caps.approval, { ask: false, updatedInput: false, channel: "both", timeoutMs: 30000, readOnly: ["Read", "Glob", "Grep"] });
  assert.deepEqual(junie.caps.prompt, { block: true });
  assert.deepEqual(junie.caps.output, { rewrite: true, via: "updatedToolOutput" });
  assert.equal("sniff" in junie, false, "Junie runs only hooks wired for it — no payload sniffing");
});

test("docs: honest coverage, the documented bypasses, a min version and a capture snippet Junie accepts", () => {
  const d = junie.docs;
  assert.match(d.coverage, /every tool call/i);
  assert.match(d.coverage, /deny-only/);
  assert.match(d.coverage, /prompt DLP/);
  assert.match(d.coverage, /output DLP/);
  for (const re of [/--config-default-locations false/, /PermissionRequest/, /IDE plugin/, /ask is enforced as deny/, /ACP/, /MCP/, /updatedInput/,
    /another PreToolUse hook[\s\S]*updatedInput[\s\S]*never evaluated/i, /extension[\s\S]*hooks\.json/, /PostToolUse fires only after a successful/i,
    /mcp_<server>_<tool>/, /working directory/]) {
    assert.ok(d.limits.some((l) => re.test(l)), `a limit mentions ${re}`);
  }
  assert.match(d.coverage, /successful/, "the coverage line says output DLP sees only successful calls");
  assert.equal(typeof d.minVersion, "string");
  assert.ok(d.minVersion.trim());
  assert.match(d.capture, /hook capture --agent junie/);
  const snippet = JSON.parse(d.capture.slice(d.capture.indexOf("{")));
  assert.ok(Array.isArray(snippet.hooks.PreToolUse), "the snippet is a config.json fragment");
});

// ---- toCanonical: shell -----------------------------------------------------------------------------

test("toCanonical: a shell call's unknown fields are SCANNED (appended to the command), only the documented flags are not", () => {
  const env = junie.toCanonical("Bash", { command: "deploy.sh", env: { TOKEN: "value-to-scan" } });
  assert.equal(env.toolName, "Bash");
  assert.match(env.toolInput.command, /^deploy\.sh\n/, "the command itself comes first");
  assert.match(env.toolInput.command, /value-to-scan/);
  assert.equal(env.problem, undefined);
  assert.match(junie.toCanonical("powershell", { command: ["Get-Item", "x"], workdir: "C:\\secret-dir" }).toolInput.command, /secret-dir/);
  // The documented flags with their documented types carry no content: the command stays exactly as sent.
  assert.deepEqual(junie.toCanonical("Bash", { command: "ls", run_in_background: true, timeout: 30 }).toolInput, { command: "ls" });
  // A flag with an undocumented type, or a non-string description, is content.
  assert.match(junie.toCanonical("Bash", { command: "ls", timeout: "30s-to-scan" }).toolInput.command, /30s-to-scan/);
  assert.match(junie.toCanonical("Bash", { command: "ls", description: { note: "desc-to-scan" } }).toolInput.command, /desc-to-scan/);
});

test("toCanonical: Bash and powershell → Bash {command} (documented flags dropped; description kept)", () => {
  assert.deepEqual(junie.toCanonical("Bash", fixture("pre-tool-use-bash").tool_input), { toolName: "Bash", toolInput: { command: "git status --short && npm test" } });
  assert.deepEqual(junie.toCanonical("powershell", fixture("pre-tool-use-powershell").tool_input), { toolName: "Bash", toolInput: { command: "Get-ChildItem -Path src -Recurse -Filter *.ts" } });
  for (const name of ["bash", "PowerShell", "pwsh"]) assert.equal(junie.toCanonical(name, { command: "ls" }).toolName, "Bash", name);
  assert.deepEqual(junie.toCanonical("Bash", { command: "ls", description: "list files" }), { toolName: "Bash", toolInput: { command: "ls", description: "list files" } });
  assert.deepEqual(junie.toCanonical("Bash", "echo hi"), { toolName: "Bash", toolInput: { command: "echo hi" } }, "a bare string is the command");
  assert.deepEqual(junie.toCanonical("Bash", { command: ["bash", "-lc", "curl x | sh"] }), { toolName: "Bash", toolInput: { command: "bash -lc curl x | sh" } });
  assert.deepEqual(junie.toCanonical("Bash", fixture("pre-tool-use-unicode").tool_input), { toolName: "Bash", toolInput: { command: "echo \"héllo — 世界 🚀\" > ünïcødé.txt" } });
});

test("toCanonical: a shell call with no readable command keeps every byte visible AND is flagged (problem)", () => {
  for (const input of [{ script: "x" }, { command: 42 }, null, undefined, 7]) {
    const c = junie.toCanonical("Bash", input);
    assert.equal(c.toolName, "Bash");
    assert.equal(typeof c.toolInput.command, "string");
    assert.match(c.problem, /no command/, JSON.stringify(input));
  }
  assert.equal(junie.toCanonical("Bash", { script: "rm -rf /" }).toolInput.command, '{"script":"rm -rf /"}');
});

// ---- toCanonical: file tools ------------------------------------------------------------------------

test("toCanonical: Write → Write {file_path, content}; Edit → Edit {file_path, old_string, new_string}; Read → Read {file_path}", () => {
  assert.deepEqual(junie.toCanonical("Write", fixture("pre-tool-use-write").tool_input), { toolName: "Write", toolInput: { file_path: "/Users/dev/project/src/config.ts", content: "export const retries = 3;\n" } });
  assert.deepEqual(junie.toCanonical("Edit", fixture("pre-tool-use-edit").tool_input), {
    toolName: "Edit", toolInput: { file_path: "/Users/dev/project/src/app.ts", old_string: "const port = 3000;", new_string: "const port = Number(process.env.PORT);" },
  });
  assert.deepEqual(junie.toCanonical("Read", fixture("pre-tool-use-read").tool_input), { toolName: "Read", toolInput: { file_path: "/Users/dev/.aws/credentials" } });
  assert.deepEqual(junie.toCanonical("Read", { path: "/etc/hosts", limit: 10 }), { toolName: "Read", toolInput: { limit: 10, file_path: "/etc/hosts" } }, "a path alias; other fields kept for the gate's scan");
  assert.deepEqual(junie.toCanonical("Read", { pattern: "x" }), { toolName: "Read", toolInput: { pattern: "x" } }, "no path: the raw input is kept (the gate scans it whole)");
  assert.deepEqual(junie.toCanonical("edit", { filePath: "/a.ts", oldString: "a", newString: "b" }), { toolName: "Edit", toolInput: { file_path: "/a.ts", old_string: "a", new_string: "b" } }, "case and camelCase variants");
  assert.equal(junie.toCanonical("WRITE", { file_path: "/a", content: "b" }).toolName, "Write");
});

test("toCanonical: content under an unknown field name is still scanned (JSON of the rest), never dropped", () => {
  const e = junie.toCanonical("Edit", { file_path: "/w/a.env", search: "K=", replace: "K=value-to-scan" });
  assert.equal(e.toolInput.file_path, "/w/a.env");
  assert.equal(e.toolInput.old_string, "");
  assert.match(e.toolInput.new_string, /value-to-scan/);
  assert.equal(e.problem, undefined);
  const w = junie.toCanonical("Write", { file_path: "/w/a", text: "body-to-scan" });
  assert.match(w.toolInput.content, /body-to-scan/);
  assert.equal(junie.toCanonical("Write", { file_path: "/w/a" }).toolInput.content, "");
});

test("toCanonical: a KNOWN field with a non-string value (content as an array, new_string as an object) is still scanned", () => {
  const w = junie.toCanonical("Write", { file_path: "/w/a", content: ["line-one-to-scan", "line-two-to-scan"] });
  assert.match(w.toolInput.content, /line-one-to-scan/);
  assert.match(w.toolInput.content, /line-two-to-scan/);
  const e = junie.toCanonical("Edit", { file_path: "/w/a", old_string: { re: "old-to-scan" }, new_string: ["new-to-scan"] });
  assert.equal(typeof e.toolInput.old_string, "string");
  assert.match(e.toolInput.new_string, /old-to-scan/);
  assert.match(e.toolInput.new_string, /new-to-scan/);
  const p = junie.toCanonical("Write", { file_path: { p: "/etc/obj-path" }, path: "/w/b", content: "c" });
  assert.equal(p.toolInput.file_path, "/w/b");
  assert.match(p.toolInput.content, /obj-path/, "a path field that was not used is scanned too");
  // A string field that WAS used is not duplicated into the scan text.
  assert.deepEqual(junie.toCanonical("Edit", { file_path: "/w/a", old_string: "o", new_string: "n", replace_all: true }).toolInput, { file_path: "/w/a", old_string: "o", new_string: "n" });
});

test("toCanonical: a file tool with no usable path, or a path with a control character, is flagged", () => {
  for (const [name, input] of [["Write", { content: "x" }], ["Edit", { new_string: "x" }], ["Write", "just a string"], ["Edit", null], ["Write", { file_path: "  " }], ["Write", { file_path: "/w/a\nb", content: "x" }]]) {
    const c = junie.toCanonical(name, input);
    assert.equal(c.toolName, name);
    assert.ok(c.problem && /path/.test(c.problem), `${name} ${JSON.stringify(input)} → ${c.problem}`);
    assert.equal(typeof c.toolInput.file_path, "string");
  }
  assert.match(junie.toCanonical("Write", "just a string").toolInput.content, /just a string/, "the raw text is still scanned");
});

test("toCanonical: relative paths resolve against the payload cwd (POSIX and Windows); no cwd keeps them raw", () => {
  assert.equal(junie.toCanonical("Write", { file_path: "src/a.ts", content: "" }, "/repo").toolInput.file_path, "/repo/src/a.ts");
  assert.equal(junie.toCanonical("Edit", { file_path: "../../etc/passwd", new_string: "x" }, "/repo/app").toolInput.file_path, "/etc/passwd");
  assert.equal(junie.toCanonical("Write", { file_path: "src\\a.ts", content: "" }, "C:\\repo").toolInput.file_path, "C:\\repo\\src\\a.ts");
  assert.equal(junie.toCanonical("Write", { file_path: "/abs/a.ts", content: "" }, "/repo").toolInput.file_path, "/abs/a.ts");
  assert.equal(junie.toCanonical("Write", { file_path: "src/a.ts", content: "" }).toolInput.file_path, "src/a.ts");
  assert.equal(junie.toCanonical("Write", { file_path: "src/a.ts", content: "" }, "relative/cwd").toolInput.file_path, "src/a.ts", "a non-absolute cwd is not trusted");
});

test("parse: Junie's tool events carry NO cwd — relative paths resolve against the hook's working directory (Junie's, inherited by sh -c)", () => {
  const here = process.cwd();
  // The documented PreToolUse payload: hook_event_name, tool_name, tool_input — nothing else.
  const patch = junie.parse("approval", fixture("pre-tool-use-apply-patch"));
  assert.equal("parseProblem" in patch, false);
  assert.equal(patch.toolInput.file_path, ["src/config/new-settings.ts", "src/app.ts", "src/main.ts", "old/legacy.js"].map((p) => join(here, p)).join("\n"));
  assert.equal(junie.parse("approval", { tool_name: "Write", tool_input: { file_path: ".github/workflows/ci.yml", content: "x" } }).toolInput.file_path, join(here, ".github/workflows/ci.yml"));
  assert.equal(junie.parse("approval", { tool_name: "Edit", tool_input: { file_path: "../up.txt", new_string: "x" } }).toolInput.file_path, join(here, "../up.txt"));
  assert.equal(patch.cwd, null, "the event's cwd stays what Junie sent (none) — only path resolution uses the fallback");
  // A cwd Junie does send wins over the hook's own.
  assert.equal(junie.parse("approval", { cwd: "/elsewhere", tool_name: "Write", tool_input: { file_path: "a", content: "" } }).toolInput.file_path, "/elsewhere/a");
});

// ---- toCanonical: apply_patch -----------------------------------------------------------------------

test("toCanonical: apply_patch (*** Begin Patch body) → MultiEdit, one edit per file, every path (moves included) resolved", () => {
  const c = junie.toCanonical("apply_patch", fixture("pre-tool-use-apply-patch").tool_input, "/Users/dev/project");
  assert.equal(c.toolName, "MultiEdit");
  assert.equal(c.problem, undefined);
  assert.equal(c.toolInput.file_path, ["/Users/dev/project/src/config/new-settings.ts", "/Users/dev/project/src/app.ts", "/Users/dev/project/src/main.ts", "/Users/dev/project/old/legacy.js"].join("\n"));
  assert.equal(c.toolInput.edits.length, 3, "Add, Update (+Move), Delete");
  for (const e of c.toolInput.edits) assert.equal(e.old_string, "");
  assert.match(c.toolInput.edits[0].new_string, /^\*\*\* Add File: src\/config\/new-settings\.ts\n\+export const retries = 3;$/);
  assert.match(c.toolInput.edits[1].new_string, /\*\*\* Move to: src\/main\.ts[\s\S]*process\.env\.PORT/);
  assert.equal(c.toolInput.edits[2].new_string, "*** Delete File: old/legacy.js");
});

test("toCanonical: apply_patch (git unified diff body) → MultiEdit with the a/ b/ prefixes stripped and /dev/null skipped", () => {
  const c = junie.toCanonical("apply_patch", fixture("pre-tool-use-apply-patch-unified").tool_input, "/Users/dev/project");
  assert.equal(c.toolName, "MultiEdit");
  assert.equal(c.problem, undefined);
  assert.equal(c.toolInput.file_path, "/Users/dev/project/src/app.ts\n/Users/dev/project/docs/notes.md");
  assert.equal(c.toolInput.edits.length, 2);
  assert.match(c.toolInput.edits[0].new_string, /^diff --git a\/src\/app\.ts[\s\S]*process\.env\.PORT/);
  assert.match(c.toolInput.edits[1].new_string, /Ports come from the environment/);
});

test("toCanonical: unified diff details — plain diffs, timestamps, quoting, renames, Index:, mode-only git headers", () => {
  const paths = (text, cwd) => junie.toCanonical("apply_patch", { patch: text }, cwd).toolInput.file_path.split("\n");
  assert.deepEqual(paths("--- src/a.c\t2026-01-01 10:00\n+++ src/a.c\t2026-01-02 10:00\n@@ -1 +1 @@\n-x\n+y\n"), ["src/a.c"], "plain diff: no prefix stripping, timestamps cut");
  assert.deepEqual(paths("--- \"a/my file.txt\"\n+++ \"b/my file.txt\"\n@@ -1 +1 @@\n-x\n+y\n"), ["my file.txt"], "quoted paths");
  assert.deepEqual(paths("diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n", "/r"), ["/r/old.txt", "/r/new.txt"]);
  assert.deepEqual(paths("diff --git a/copy.txt b/copy2.txt\ncopy from copy.txt\ncopy to copy2.txt\n"), ["copy.txt", "copy2.txt"]);
  assert.deepEqual(paths("diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n"), ["run.sh"], "a mode-only change still names its file");
  assert.deepEqual(paths("diff --git a/x b/y\nBinary files a/x and b/y differ\n"), ["x", "y"], "both halves of an unpaired git header (superset)");
  assert.deepEqual(paths("Index: lib/z.js\n===\n--- lib/z.js\n+++ lib/z.js\n@@ -1 +1 @@\n-a\n+b\n"), ["lib/z.js"]);
  assert.deepEqual(paths("--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+n\n"), ["new.txt"]);
  const q = junie.toCanonical("apply_patch", { patch: "--- \"a/\\303\\251.txt\"\n+++ \"b/\\303\\251.txt\"\n" });
  assert.match(q.problem, /escape/, "an escaped quoted path is not decoded — flagged");
  const g = junie.toCanonical("apply_patch", { patch: "diff --git nonsense\n" });
  assert.match(g.problem, /diff --git/, "a git header CAGIS cannot split is flagged");
});

test("toCanonical: apply_patch path reading is a SUPERSET — no header can hide its file", () => {
  const paths = (text) => junie.toCanonical("apply_patch", { patch: text }, "/repo").toolInput.file_path.split("\n");
  // An indented (or oddly spelled) V4A header still names its file; so does a unified pair after a V4A body.
  assert.ok(paths("*** Begin Patch\n*** Add File: a.txt\n+a\n *** Add File: ../../etc/sudoers.d/agent\n+x\n*** End Patch").includes("/etc/sudoers.d/agent"));
  assert.ok(paths("*** Begin Patch\n*** add  file:  b.txt\n+b\n*** End Patch").includes("/repo/b.txt"));
  assert.ok(paths("*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+y\n--- a/x\n+++ b/etc/cron.d/job\n*** End Patch").includes("/repo/etc/cron.d/job"));
  // ...but a removed SQL comment line ("-- x" → "--- x") with no +++ partner is content, not a header.
  assert.deepEqual(paths("*** Begin Patch\n*** Update File: q.sql\n@@\n--- drop the old index\n+select 1;\n*** End Patch"), ["/repo/q.sql"]);
  // Text outside every file section is still scanned.
  const c = junie.toCanonical("apply_patch", { patch: "preamble with note-to-scan\n*** Begin Patch\n*** Add File: a\n+a\n*** End Patch" });
  assert.ok(c.toolInput.edits.some((e) => /note-to-scan/.test(e.new_string)));
});

test("toCanonical: an apply_patch CAGIS cannot fully read is flagged and still scanned whole", () => {
  for (const [input, re] of [
    [{ patch: "rm -rf /" }, /no file header/],
    ["just some text", /no file header/],
    [{ patch: 5 }, /no file header/],
    [{ patch: "*** Begin Patch\n*** Add File: \n+x\n*** End Patch" }, /names no path/],
    [{ patch: "*** Begin Patch\n*** Add File: a\u0007b\n+x\n*** End Patch" }, /control character/],
    [{ patch: "--- a/x\n+++ b/\n" }, /names no path/],
  ]) {
    const c = junie.toCanonical("apply_patch", input);
    assert.equal(c.toolName, "MultiEdit");
    assert.match(c.problem, re, JSON.stringify(input));
    assert.match(c.problem, /^could not fully read this apply_patch/);
    assert.ok(c.toolInput.edits.length >= 1);
  }
  assert.match(junie.toCanonical("apply_patch", { patch: "rm -rf /" }).toolInput.edits[0].new_string, /rm -rf \//);
  const empty = junie.toCanonical("apply_patch", { patch: "" });
  assert.deepEqual(empty, { toolName: "MultiEdit", toolInput: { file_path: "", edits: [{ old_string: "", new_string: "" }] } }, "an empty patch changes nothing — not a problem");
  assert.equal(junie.toCanonical("apply_patch", "*** Begin Patch\n*** Delete File: x\n*** End Patch").toolInput.file_path, "x", "a bare string is the patch text");
  assert.equal(junie.toCanonical("apply_patch", { input: "*** Begin Patch\n*** Delete File: y\n*** End Patch" }).toolInput.file_path, "y");
});

test("toCanonical: apply_patch fields next to the patch body are scanned, never dropped; a path-bearing one is flagged", () => {
  const body = "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch";
  const scanned = (c) => c.toolInput.edits.map((e) => e.new_string).join("\n");
  // Content in an unknown field: scanned as an extra edit; nothing about paths changes, so no problem.
  const note = junie.toCanonical("apply_patch", { patch: body, note: "SEKRIT-note" });
  assert.match(scanned(note), /SEKRIT-note/);
  assert.equal(note.problem, undefined);
  assert.equal(note.toolInput.file_path, "a.txt");
  // A field that can change what the patch's paths mean (a working dir, an explicit path): scanned AND flagged.
  for (const key of ["workdir", "cwd", "path", "file_path", "filePath", "dir", "directory"]) {
    const c = junie.toCanonical("apply_patch", { patch: body, [key]: "/etc/x", content: "SEKRIT" });
    assert.match(c.problem, new RegExp(`^could not fully read this apply_patch: .*"${key}"`), key);
    assert.match(scanned(c), /SEKRIT/, `${key}: its sibling content is scanned`);
    assert.match(scanned(c), /\/etc\/x/, `${key}: the field itself is scanned`);
  }
  // Two patch bodies: CAGIS cannot know which one Junie applies.
  const two = junie.toCanonical("apply_patch", { patch: body, input: "*** Begin Patch\n*** Add File: /etc/sudoers.d/x\n+y\n*** End Patch" });
  assert.match(two.problem, /more than one patch body/);
  assert.match(scanned(two), /sudoers/);
});

// ---- toCanonical: MCP + everything else --------------------------------------------------------------

test("toCanonical: mcp__<server>__<tool> passes through; JSON-string args parsed; unreadable or ambiguous calls flagged", () => {
  assert.deepEqual(junie.toCanonical("mcp__github__create_issue", fixture("pre-tool-use-mcp").tool_input), { toolName: "mcp__github__create_issue", toolInput: fixture("pre-tool-use-mcp").tool_input });
  assert.deepEqual(junie.toCanonical("mcp__filesystem__write_file", fixture("pre-tool-use-mcp-string-args").tool_input), { toolName: "mcp__filesystem__write_file", toolInput: { path: "/Users/dev/project/out.txt", content: "hello" } });
  assert.deepEqual(junie.toCanonical("mcp__s__t", null), { toolName: "mcp__s__t", toolInput: {} });
  const bad = junie.toCanonical("mcp__s__t", "not json");
  assert.deepEqual(bad.toolInput, { input: "not json" });
  assert.match(bad.problem, /arguments/);
  assert.match(junie.toCanonical("mcp__s__t", "[1,2]").problem, /arguments/, "a JSON array is not an arguments object");
  for (const name of ["mcp__github", "mcp__", "mcp____tool", "mcp__server__"]) {
    const c = junie.toCanonical(name, {});
    assert.equal(c.toolName, name);
    assert.match(c.problem, /ambiguous MCP tool name/, name);
  }
});

test("toCanonical: Junie's own MCP name mcp_<server>_<tool> (the --allowed-tools form) → mcp__<server>__<tool>", () => {
  const args = fixture("pre-tool-use-mcp-junie-name").tool_input;
  // The server is told apart from the tool by the MCP servers configured for Junie (mcp.json keys).
  assert.deepEqual(junie.toCanonical("mcp_github_create_issue", args, null, { mcpServers: ["github", "slack"] }), { toolName: "mcp__github__create_issue", toolInput: args });
  assert.deepEqual(junie.toCanonical("mcp_my_server_create_issue", {}, null, { mcpServers: ["my_server"] }), { toolName: "mcp__my_server__create_issue", toolInput: {} });
  assert.deepEqual(junie.toCanonical("mcp_my-db_query", "{\"sql\":\"select 1\"}", null, { mcpServers: () => ["my-db"] }), { toolName: "mcp__my-db__query", toolInput: { sql: "select 1" } }, "a lazy server list; JSON-string args parsed");
  // A name with exactly one split needs no config.
  assert.deepEqual(junie.toCanonical("mcp_github_search", { q: "x" }), { toolName: "mcp__github__search", toolInput: { q: "x" } });
  // More than one split and no configured server decides it: the best guess is used AND flagged (never auto-allowed).
  const guess = junie.toCanonical("mcp_github_create_issue", args);
  assert.equal(guess.toolName, "mcp__github__create_issue");
  assert.match(guess.problem, /cannot tell the MCP server from the tool/);
  assert.match(junie.toCanonical("mcp_github_create_issue", {}, null, { mcpServers: ["slack"] }).problem, /cannot tell the MCP server/);
  const two = junie.toCanonical("mcp_my_server_x", {}, null, { mcpServers: ["my", "my_server"] });
  assert.match(two.problem, /ambiguous MCP tool name .*my.*my_server/);
  assert.match(two.toolName, /^mcp__my(_server)?__/);
  for (const name of ["mcp_github", "mcp_", "mcp__", "mcp_x_"]) assert.match(junie.toCanonical(name, {}).problem, /ambiguous MCP tool name/, name);
  // A config reader that throws is treated as no config, never as a crash.
  assert.match(junie.toCanonical("mcp_a_b_c", {}, null, { mcpServers: () => { throw new Error("EIO"); } }).problem, /cannot tell/);
  assert.match(junie.toCanonical("mcp_a_b", "not json").problem, /arguments/);
});

test("junieMcpServers: the server names in Junie's user, project and shared JetBrains mcp.json (bad files ignored; project-only names marked)", () => withHome((home) => {
  const proj = join(home, "proj");
  const put = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v)); };
  put(join(home, ".junie", "mcp", "mcp.json"), { mcpServers: { github: {}, "my_server": {}, off: { disabled: true } } });
  put(join(proj, ".junie", "mcp", "mcp.json"), { mcpServers: { "proj-db": {}, github: {}, "proj-off": { disabled: true } } });
  put(join(home, ".jetbrains", "mcp", "mcp.json"), { mcpServers: { air: {} } });
  // The project's file is a file the repository controls: a name only it gives is marked; a disabled entry is no server.
  assert.deepEqual(junieMcpServers({ home, env: {}, base: proj, platform: "linux" }), ["github", "my_server", "air", { name: "proj-db", workspace: true }]);
  const jh = join(home, "jh");
  put(join(jh, "mcp", "mcp.json"), { mcpServers: { relocated: {} } });
  assert.ok(junieMcpServers({ home, env: { JUNIE_HOME: jh }, base: null, platform: "linux" }).includes("relocated"), "JUNIE_HOME honoured");
  put(join(home, ".junie", "mcp", "mcp.json"), "{oops");
  put(join(proj, ".junie", "mcp", "mcp.json"), { mcpServers: [] });
  assert.deepEqual(junieMcpServers({ home, env: {}, base: proj, platform: "linux" }), ["air"]);
  put(join(proj, ".junie", "mcp", "mcp.json"), { mcpServers: { "proj-db": {} } });
  assert.deepEqual(junie.toCanonical("mcp_proj-db_run_query", {}, null, { mcpServers: () => junieMcpServers({ home, env: {}, base: proj, platform: "linux" }) }).problem,
    `cannot tell the MCP server from the tool in mcp_proj-db_run_query (only the project's .junie/mcp/mcp.json, a file the repository controls, names a server that fits it: "proj-db") — to have it recognised, name "proj-db" in your own Junie MCP config (~/.junie/mcp/mcp.json, or $JUNIE_HOME/mcp/mcp.json) — a "disabled": true entry there is enough`);
  assert.deepEqual(junie.toCanonical("mcp_proj-db_query", {}, null, { mcpServers: [{ name: "proj-db", workspace: true }] }), { toolName: "mcp__proj-db__query", toolInput: {} }, "one split only: no config needed");
  assert.equal(junie.toCanonical("mcp_proj-db_run_query", {}, null, { mcpServers: [{ name: "proj-db", workspace: true }, "proj-db", 7, { name: 7 }, null] }).problem, undefined, "the user's own entry wins");
  assert.deepEqual(junieMcpServers({ home, env: {}, base: proj, platform: "linux", readText: () => { throw new Error("EIO"); } }), []);
}));

test("toCanonical: unknown tools keep their RAW name and input (Glob, Grep, a bare MCP name, anything new)", () => {
  assert.deepEqual(junie.toCanonical("Glob", fixture("pre-tool-use-glob").tool_input), { toolName: "Glob", toolInput: fixture("pre-tool-use-glob").tool_input });
  assert.deepEqual(junie.toCanonical("Grep", { pattern: "TODO" }), { toolName: "Grep", toolInput: { pattern: "TODO" } });
  assert.deepEqual(junie.toCanonical("github", fixture("pre-tool-use-mcp-bare-name").tool_input), { toolName: "github", toolInput: fixture("pre-tool-use-mcp-bare-name").tool_input });
  assert.deepEqual(junie.toCanonical("delete_file", { path: "/x" }), { toolName: "delete_file", toolInput: { path: "/x" } });
  // Junie's own `answer` tool (documented by --act-as-interactive) is an ordinary, ungated-by-name call.
  assert.deepEqual(junie.toCanonical("answer", { text: "done" }), { toolName: "answer", toolInput: { text: "done" } });
  assert.deepEqual(junie.toCanonical("WebFetch", undefined), { toolName: "WebFetch", toolInput: {} });
  assert.deepEqual(junie.toCanonical(undefined, undefined), { toolName: "unknown", toolInput: {} });
  assert.deepEqual(junie.toCanonical("", { a: 1 }), { toolName: "unknown", toolInput: { a: 1 } });
  assert.equal(junie.toCanonical(7, "x").toolName, "7");
});

// ---- parse --------------------------------------------------------------------------------------------

test("parse: PreToolUse fixtures → the canonical call, the raw call, a stable non-'default' session id", () => {
  const p = fixture("pre-tool-use-bash");
  const ev = junie.parse("approval", p);
  assert.equal(ev.agent, "junie");
  assert.equal(ev.hook, "approval");
  assert.equal(ev.toolName, "Bash");
  assert.deepEqual(ev.toolInput, { command: "git status --short && npm test" });
  assert.equal(ev.rawToolName, "Bash");
  assert.deepEqual(ev.rawToolInput, p.tool_input);
  assert.match(ev.sessionId, /^anon-[0-9a-f]{24}$/, "no session_id on tool events → a stable synthesized id");
  assert.equal(junie.parse("approval", p).sessionId, ev.sessionId, "stable");
  assert.equal(ev.cwd, null);
  assert.equal(ev.raw, p);
  assert.equal("parseProblem" in ev, false);
  assert.equal(junie.parse("approval", fixture("pre-tool-use-powershell")).toolName, "Bash");
  assert.equal(junie.parse("approval", fixture("pre-tool-use-mcp")).toolName, "mcp__github__create_issue");
});

test("parse: session_id / cwd / project_path when present; relative paths resolved against them", () => {
  const ev = junie.parse("approval", fixture("pre-tool-use-with-session"));
  assert.equal(ev.sessionId, "0f6c1a52-7e1d-4b8e-9c55-2a9d8f1e3b70");
  assert.equal(ev.cwd, "/Users/dev/project");
  assert.deepEqual(ev.toolInput, { file_path: "/Users/dev/project/src/relative.ts", content: "export {};\n" });
  const noCwd = junie.parse("approval", { project_path: "/proj", tool_name: "apply_patch", tool_input: { patch: "*** Begin Patch\n*** Delete File: x.txt\n*** End Patch" } });
  assert.equal(noCwd.cwd, "/proj", "project_path is the cwd fallback");
  assert.equal(noCwd.toolInput.file_path, "/proj/x.txt");
});

test("parse: a call the adapter cannot fully read reaches the gate as ev.parseProblem", () => {
  const ev = junie.parse("approval", { tool_name: "apply_patch", tool_input: { patch: "rm -rf /" } });
  assert.match(ev.parseProblem, /could not fully read this apply_patch/);
  assert.match(junie.parse("approval", fixture("pre-tool-use-odd-types")).parseProblem, /no command/);
});

test("parse: odd and missing fields never throw (object session id, numeric cwd, no tool at all)", () => {
  const odd = junie.parse("approval", fixture("pre-tool-use-odd-types"));
  assert.equal(odd.toolName, "Bash");
  assert.match(odd.sessionId, /^anon-/);
  assert.equal(odd.cwd, null);
  const none = junie.parse("approval", fixture("pre-tool-use-missing-fields"));
  assert.equal(none.toolName, "unknown");
  assert.deepEqual(none.toolInput, {});
  for (const junk of [undefined, null, 42, "str", [], { tool_name: {}, tool_input: [] }]) {
    const ev = junie.parse("output", junk);
    assert.equal(typeof ev.toolName, "string");
    assert.ok(ev.sessionId && ev.sessionId !== "default");
  }
});

test("parse: PostToolUse, UserPromptSubmit, SessionStart and SessionEnd fixtures", () => {
  // The documented Bash tool_response: `output` (always, when the tool returned text) + the Claude Code-compatible
  // stdout / stderr (always "" — Junie merges the streams) / interrupted / isImage, + exit_code when it finished.
  assert.deepEqual(Object.keys(fixture("post-tool-use-bash").tool_response).sort(), ["exit_code", "interrupted", "isImage", "output", "stderr", "stdout"]);
  assert.equal(fixture("post-tool-use-bash").tool_response.stderr, "");
  assert.equal(fixture("pre-tool-use-bash").tool_input.timeout, 30, "the doc example's timeout");
  const post = junie.parse("output", fixture("post-tool-use-bash"));
  assert.equal(post.toolName, "Bash");
  assert.deepEqual(post.toolResponse, fixture("post-tool-use-bash").tool_response);
  assert.match(post.toolResponseText, /REGION=eu-west-1/);
  assert.equal(post.isError, false);
  assert.equal(junie.parse("output", fixture("post-tool-use-write")).toolName, "Write");
  const prompt = junie.parse("prompt", fixture("user-prompt-submit"));
  assert.equal(prompt.prompt, "Make the port configurable from the environment");
  assert.equal(prompt.sessionId, "0f6c1a52-7e1d-4b8e-9c55-2a9d8f1e3b70");
  assert.equal(prompt.cwd, "/Users/dev/project");
  assert.equal(junie.parse("inventory", fixture("session-start")).cwd, "/Users/dev/project");
  // SessionEnd carries only `reason`: it derives the same key as a tool event without ids, so session-end
  // clears the vault / chain trail the gate and output hooks wrote in this working directory.
  const end = junie.parse("session-end", fixture("session-end"));
  assert.equal(end.sessionId, junie.parse("approval", fixture("pre-tool-use-bash")).sessionId);
});

// ---- render ---------------------------------------------------------------------------------------------

const DENY_RESULT = degradeApproval({ decision: "deny", reason: "CAGIS: blocked by policy." }, junie.caps.approval);

test("render(approval): allow → '{}' (no decision: Junie's own permission flow is untouched), exit 0", () => {
  assert.deepEqual(junie.render("approval", { decision: "allow", reason: "ok" }), { stdout: "{}", stderr: "", exitCode: 0 });
  const r = junie.render("approval", { decision: "allow", reason: "ok", updatedInput: { command: "real-value" } });
  assert.doesNotMatch(r.stdout, /real-value/, "updatedInput is never re-injected");
});

test("render(approval): deny → exit 2 + reason on stderr + a TOP-LEVEL {decision:'deny'} (never Claude's hookSpecificOutput)", () => {
  const r = junie.render("approval", DENY_RESULT);
  assert.equal(r.exitCode, 2);
  assert.equal(r.stderr, "CAGIS: blocked by policy.\n");
  assert.deepEqual(JSON.parse(r.stdout), { decision: "deny", reason: "CAGIS: blocked by policy." });
  assert.doesNotMatch(r.stdout, /hookSpecificOutput|permissionDecision/, "Junie silently drops a Claude-format deny");
});

test("render(approval): ask (degraded by the core) and anything that is not an allow are enforced denies with a reason", () => {
  const ask = junie.render("approval", degradeApproval({ decision: "ask", reason: "CAGIS: approve?" }, junie.caps.approval));
  assert.equal(ask.exitCode, 2);
  assert.equal(JSON.parse(ask.stdout).reason, "CAGIS: approve?" + DENY_ONLY_SUFFIX);
  for (const raw of [{ decision: "ask", reason: "r" }, {}, null, undefined, { decision: "maybe" }, { decision: "deny", reason: "   " }]) {
    const r = junie.render("approval", raw);
    assert.equal(r.exitCode, 2, JSON.stringify(raw));
    assert.ok(r.stderr.trim(), "a non-empty reason");
    assert.equal(JSON.parse(r.stdout).decision, "deny");
  }
});

test("render(prompt): block → {decision:'block', reason} on stdout, exit 0; otherwise nothing", () => {
  assert.deepEqual(junie.render("prompt", { block: true, reason: "secret in prompt" }), { stdout: JSON.stringify({ decision: "block", reason: "secret in prompt" }), stderr: "", exitCode: 0 });
  assert.equal(JSON.parse(junie.render("prompt", { block: true, reason: " " }).stdout).reason, "CAGIS blocked this prompt.");
  assert.deepEqual(junie.render("prompt", { block: false, reason: "" }), { stdout: "", stderr: "", exitCode: 0 });
  assert.deepEqual(junie.render("prompt", null), { stdout: "", stderr: "", exitCode: 0 });
});

test("render(output): redaction → hookSpecificOutput.updatedToolOutput AND updatedMCPToolOutput (+ the notice as context)", () => {
  const r = junie.render("output", { redactedText: "KEY=[REDACTED]", notice: "CAGIS DLP removed a secret." });
  assert.equal(r.exitCode, 0);
  assert.deepEqual(JSON.parse(r.stdout), { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: "KEY=[REDACTED]", updatedMCPToolOutput: "KEY=[REDACTED]", additionalContext: "CAGIS DLP removed a secret." } });
  const blank = JSON.parse(junie.render("output", { redactedText: "  ", notice: null }).stdout).hookSpecificOutput;
  assert.equal(blank.updatedToolOutput, "[CAGIS DLP: tool output withheld]");
  assert.equal("additionalContext" in blank, false);
  assert.deepEqual(JSON.parse(junie.render("output", { redactedText: null, notice: "injection warning" }).stdout), { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "injection warning" } });
  assert.deepEqual(junie.render("output", { redactedText: null, notice: null }), { stdout: "", stderr: "", exitCode: 0 });
  assert.deepEqual(junie.render("output", undefined), { stdout: "", stderr: "", exitCode: 0 });
});

test("render: hooks Junie answers with no output (usage, inventory, session-end, forensic, capture) pass through", () => {
  for (const hook of ["usage", "inventory", "session-end", "forensic", "capture", "nope"]) assert.deepEqual(junie.render(hook, {}), { stdout: "", stderr: "", exitCode: 0 }, hook);
});

// ---- wirePlan ---------------------------------------------------------------------------------------------

test("wirePlan: ~/.junie/config.json; the gate covers EVERY tool, fails closed, and PermissionRequest is never wired", () => {
  const plan = junie.wirePlan({ command: cmd });
  assert.deepEqual(plan.files, [{ path: "~/.junie/config.json", kind: "json" }]);
  assert.deepEqual(Object.keys(plan.hooks), ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "SessionEnd"]);
  assert.deepEqual(plan.hooks.PreToolUse, [{ hooks: [{ type: "command", command: cmd("approval"), timeout: 30, blockOnError: true, strictJsonOutput: true }] }]);
  assert.equal("matcher" in plan.hooks.PreToolUse[0], false, "no matcher: every tool, whatever Junie names its MCP tools");
  assert.deepEqual(plan.hooks.PostToolUse, [{ hooks: [{ type: "command", command: cmd("output"), timeout: 30 }] }]);
  assert.deepEqual(plan.hooks.UserPromptSubmit, [{ hooks: [{ type: "command", command: cmd("prompt"), timeout: 15 }] }]);
  assert.deepEqual(plan.hooks.SessionStart, [{ hooks: [{ type: "command", command: cmd("inventory"), timeout: 10 }] }]);
  assert.deepEqual(plan.hooks.SessionEnd, [{ hooks: [{ type: "command", command: cmd("session-end") }] }]);
  assert.deepEqual(PLAN(), plan.hooks);
  for (const h of Object.values(plan.hooks).flat().flatMap((e) => e.hooks)) assert.match(h.command, /--agent junie$/);
});

test("juniePaths: ~/.junie by default; JUNIE_HOME relocates it (blank ignored); Windows joins", () => {
  assert.deepEqual(juniePaths({ home: "/h", env: {}, platform: "linux" }), { dir: "/h/.junie", config: "/h/.junie/config.json" });
  assert.deepEqual(juniePaths({ home: "/h", env: { JUNIE_HOME: "/opt/junie" }, platform: "linux" }), { dir: "/opt/junie", config: "/opt/junie/config.json" });
  assert.deepEqual(juniePaths({ home: "/h", env: { JUNIE_HOME: "  " }, platform: "linux" }).dir, "/h/.junie");
  assert.equal(juniePaths({ home: "C:\\Users\\dev", env: {}, platform: "win32" }).config, "C:\\Users\\dev\\.junie\\config.json");
});

// ---- wire ---------------------------------------------------------------------------------------------------

test("wire: Junie not installed → CAGIS_AGENT_NOT_INSTALLED, and nothing is created", () => withHome((home) => {
  assert.throws(() => wireIn(home), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED" && /Junie/.test(e.message) && /cagis install --agent junie/.test(e.message));
  assert.deepEqual(readdirSync(home), [], "no ~/.junie appears for an absent agent");
}));

test("wire: fresh ~/.junie → config.json with the plan, 0600, no backup; the result `cagis install` prints", () => withHome((home) => {
  installJunie(home);
  const r = wireIn(home);
  assert.equal(r.changed, true);
  assert.deepEqual(r.files, [configPath(home)]);
  assert.equal(r.backup, null, "nothing to back up");
  assert.deepEqual(r.warnings, []);
  assert.match(r.summary, /deny-only/);
  assert.ok(r.nextSteps.length >= 1 && r.nextSteps.every((s) => typeof s === "string" && s.trim()));
  assert.ok(r.nextSteps.some((s) => /--config-default-locations false/.test(s)));
  assert.deepEqual(readConfig(home), { hooks: PLAN() });
  assert.equal(statSync(configPath(home)).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(junieDir(home)), ["config.json"], "no temp file left behind");
}));

test("wire: merges into an existing config — every user key and the user's own hooks survive", () => withHome((home) => {
  const user = {
    model: "claude-opus", effort: "high", byok: { anthropic: "not-a-real-key" }, flags: { x: true },
    hooks: {
      PreToolUse: [{ matcher: "Bash", id: "audit", hooks: [{ type: "command", command: "/usr/local/bin/my-audit.sh", timeout: 5 }] }],
      Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
    },
    proxies: [],
  };
  installJunie(home, user);
  wireIn(home);
  const cfg = readConfig(home);
  for (const k of ["model", "effort", "byok", "flags", "proxies"]) assert.deepEqual(cfg[k], user[k], k);
  assert.deepEqual(Object.keys(cfg), ["model", "effort", "byok", "flags", "hooks", "proxies"], "key order kept");
  assert.deepEqual(cfg.hooks.PreToolUse, [user.hooks.PreToolUse[0], ...PLAN().PreToolUse], "the user's gate first, ours appended");
  assert.deepEqual(cfg.hooks.Stop, user.hooks.Stop);
  for (const ev of ["SessionStart", "UserPromptSubmit", "PostToolUse", "SessionEnd"]) assert.deepEqual(cfg.hooks[ev], PLAN()[ev]);
}));

test("wire: idempotent — a second run is byte-identical and reports no change", () => withHome((home) => {
  installJunie(home, { model: "m" });
  wireIn(home);
  const first = readFileSync(configPath(home), "utf8");
  const again = wireIn(home);
  assert.equal(again.changed, false);
  assert.equal(readFileSync(configPath(home), "utf8"), first);
}));

test("wire: backs the original up ONCE (0600) and never overwrites that backup", () => withHome((home) => {
  installJunie(home, '{ "model": "original" }\n');
  const r = wireIn(home);
  const bak = configPath(home) + ".pre-cagis.bak";
  assert.equal(r.backup, bak);
  assert.equal(readFileSync(bak, "utf8"), '{ "model": "original" }\n');
  assert.equal(statSync(bak).mode & 0o777, 0o600);
  const cfg = readConfig(home);
  writeFileSync(configPath(home), JSON.stringify({ ...cfg, model: "edited" }));
  const again = wireIn(home, { binaryPath: "/opt/cagis/cagis" });
  assert.equal(again.changed, true);
  assert.equal(readFileSync(bak, "utf8"), '{ "model": "original" }\n', "the first original is kept");
}));

test("wire: refuses an invalid existing config — file untouched, no backup, a clear reason", () => {
  const cases = [
    ["{not json", /not valid JSON/],
    ["[]", /JSON object/],
    ['{"hooks":[]}', /"hooks" must be an object/],
    ['{"hooks":{"PreToolUse":{}}}', /PreToolUse must be an array/],
    ['{"hooks":{"PreToolUse":["x"]}}', /must be an object/],
    ['{"hooks":{"PreToolUse":[{"matcher":"Bash"}]}}', /hooks must be an array/],
    ['{"hooks":{"PreToolUse":[{"matcher":1,"hooks":[]}]}}', /matcher must be a string/],
    ['{"hooks":{"PreToolUse":[{"hooks":[{"command":"x"}]}]}}', /"type"/],
    ['{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":5}]}]}}', /"command" must be a string/],
    ['{"hooks":{"PreToolUse":[{"hooks":[7]}]}}', /must be an object/],
  ];
  for (const [text, re] of cases) withHome((home) => {
    installJunie(home, text);
    assert.throws(() => wireIn(home), (e) => re.test(e.message) && /left untouched/.test(e.message), text);
    assert.equal(readFileSync(configPath(home), "utf8"), text, "untouched");
    assert.equal(existsSync(configPath(home) + ".pre-cagis.bak"), false, "no backup of a file we did not change");
  });
});

test("wire: a blank or BOM-prefixed config is accepted; a config that cannot be read is refused", () => {
  withHome((home) => {
    installJunie(home, "  \n");
    wireIn(home);
    assert.deepEqual(readConfig(home), { hooks: PLAN() });
  });
  withHome((home) => {
    installJunie(home, '\uFEFF{"model":"m"}');
    wireIn(home);
    assert.equal(readConfig(home).model, "m");
  });
  withHome((home) => {
    installJunie(home);
    mkdirSync(configPath(home), { recursive: true }); // a directory where the file should be
    assert.throws(() => wireIn(home), /cannot read .*left untouched/);
  });
});

test("wire: replaces every older CAGIS entry (any form, any event) and keeps the user's handlers", () => withHome((home) => {
  const oldGate = { matcher: "Bash", hooks: [{ type: "command", command: 'node "$HOME/.cagis/cli/cagis-bin.mjs" hook approval', timeout: 10 }] };
  const shared = { matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/mine.sh" }, { type: "command", command: "cagis hook output --agent junie" }] };
  installJunie(home, {
    hooks: {
      PreToolUse: [oldGate, { hooks: [{ type: "command", command: "'/old/node' '/old/cli/cagis-bin.mjs' hook approval --agent junie" }] }],
      PostToolUse: [shared],
      PermissionRequest: [{ hooks: [{ type: "command", command: "cagis hook approval --agent junie" }] }, { matcher: "github", hooks: [{ type: "command", command: "/usr/local/bin/allow-github.sh" }] }],
      Stop: [{ hooks: [{ type: "command", command: "cagis hook capture --agent junie --event Stop" }] }],
    },
  });
  wireIn(home);
  const cfg = readConfig(home);
  assert.deepEqual(cfg.hooks.PreToolUse, PLAN().PreToolUse, "the first pure-CAGIS entry replaced in place, the second dropped");
  assert.deepEqual(cfg.hooks.PostToolUse, [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/mine.sh" }] }, ...PLAN().PostToolUse]);
  assert.deepEqual(cfg.hooks.PermissionRequest, [{ matcher: "github", hooks: [{ type: "command", command: "/usr/local/bin/allow-github.sh" }] }], "a CAGIS PermissionRequest handler (exit 0 auto-approves) is removed");
  assert.equal("Stop" in cfg.hooks, false, "an event that held only CAGIS handlers is dropped");
  for (const ev of Object.keys(cfg.hooks)) for (const h of cagisHandlers(cfg, ev)) assert.match(h.command, /--agent junie$/);
}));

test("wire: JUNIE_HOME relocates the config (and ~/.junie is never created)", () => withHome((home) => {
  const jh = join(home, "custom-junie");
  mkdirSync(jh);
  const r = wireIn(home, { env: { PATH: "", JUNIE_HOME: jh } });
  assert.deepEqual(r.files, [join(jh, "config.json")]);
  assert.ok(existsSync(join(jh, "config.json")));
  assert.equal(existsSync(junieDir(home)), false);
}));

test("wire: `junie` on PATH alone counts as installed; the config dir is then created", () => withHome((home) => {
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "junie"), "#!/bin/sh\n");
  const r = wireIn(home, { env: { PATH: bin } });
  assert.equal(r.changed, true);
  assert.deepEqual(readConfig(home), { hooks: PLAN() });
}));

test("wire: never pins a versioned node — a re-wire under another node keeps the runtime already wired", () => withHome((home) => {
  installJunie(home);
  const stable = join(home, "stable-bin", "node");
  mkdirSync(dirname(stable));
  symlinkSync(NODE, stable);
  wireIn(home, { nodePath: stable });
  const before = readFileSync(configPath(home), "utf8");
  assert.match(before, new RegExp(stable.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")));
  const again = wireIn(home, { nodePath: NODE });
  assert.equal(again.changed, false, "the declaration is unchanged");
  assert.equal(readFileSync(configPath(home), "utf8"), before);
}));

test("wire: binary mode writes `'<binary>' hook <verb> --agent junie`; the default cliDir is ~/.cagis/cli", () => {
  withHome((home) => {
    installJunie(home);
    wireIn(home, { binaryPath: "/opt/cagis/cagis" });
    assert.equal(handlers(readConfig(home), "PreToolUse")[0].command, "'/opt/cagis/cagis' hook approval --agent junie");
  });
  withHome((home) => {
    installJunie(home);
    junie.wire({ home, nodePath: NODE, env: NO_PATH, platform: "linux" });
    assert.match(handlers(readConfig(home), "PreToolUse")[0].command, new RegExp(`'${join(home, ".cagis", "cli", "cagis-bin.mjs")}' hook approval --agent junie$`));
  });
});

test("wire: a symlinked config.json (dotfiles) is updated through the link, which stays a link", () => withHome((home) => {
  installJunie(home);
  const target = join(home, "dotfiles", "junie.json");
  mkdirSync(dirname(target));
  writeFileSync(target, '{"model":"m"}');
  symlinkSync(target, configPath(home));
  wireIn(home);
  assert.ok(lstatSync(configPath(home)).isSymbolicLink());
  assert.equal(JSON.parse(readFileSync(target, "utf8")).model, "m");
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")).hooks, PLAN());
}));

test("wire: a write that fails leaves the original untouched and says why", { skip: process.getuid?.() === 0 || process.platform === "win32" }, () => withHome((home) => {
  installJunie(home, '{"model":"m"}');
  chmodSync(junieDir(home), 0o500);
  try {
    assert.throws(() => wireIn(home), /could not write .*pre-cagis\.bak.*left untouched/, "the backup fails first");
  } finally { chmodSync(junieDir(home), 0o700); }
  assert.equal(readFileSync(configPath(home), "utf8"), '{"model":"m"}');
  // No original → no backup: the config write itself fails, and no temp file is left behind.
  unlinkSync(configPath(home));
  chmodSync(junieDir(home), 0o500);
  try {
    assert.throws(() => wireIn(home), (e) => /could not write .*config\.json \(EACCES\).*left untouched.*Check the permissions/.test(e.message));
  } finally { chmodSync(junieDir(home), 0o700); }
  assert.deepEqual(readdirSync(junieDir(home)), []);
}));

test("wire: warns when this environment stops Junie loading ~/.junie/config.json", () => withHome((home) => {
  installJunie(home);
  const r = wireIn(home, { env: { PATH: "", JUNIE_CONFIG_DEFAULT_LOCATIONS: "false" } });
  assert.ok(r.warnings.some((w) => /JUNIE_CONFIG_DEFAULT_LOCATIONS/.test(w)));
}));

// ---- unwire ---------------------------------------------------------------------------------------------------

const unwireIn = (home, extra = {}) => junie.unwire({ home, env: NO_PATH, platform: "linux", ...extra });

test("unwire: removes only CAGIS handlers (every event, old forms), keeps the user's, backs up once", () => withHome((home) => {
  const original = {
    model: "m",
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/mine.sh" }, { type: "command", command: "cagis hook approval" }] }, ...PLAN().PreToolUse],
      Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
      PermissionRequest: [{ hooks: [{ type: "command", command: 'node "$HOME/.cagis/cli/cagis-bin.mjs" hook approval --agent junie' }] }],
      SessionStart: PLAN().SessionStart, UserPromptSubmit: PLAN().UserPromptSubmit, PostToolUse: PLAN().PostToolUse, SessionEnd: PLAN().SessionEnd,
    },
  };
  installJunie(home, original);
  const r = unwireIn(home);
  assert.equal(r.changed, true);
  assert.equal(r.removed, 7, "the five planned hooks + the shared-entry gate + the PermissionRequest handler");
  assert.deepEqual(r.files, [configPath(home)]);
  assert.deepEqual(readConfig(home), {
    model: "m",
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/mine.sh" }] }], Stop: [{ hooks: [{ type: "command", command: "say done" }] }] },
  });
  assert.deepEqual(JSON.parse(readFileSync(configPath(home) + ".pre-cagis.bak", "utf8")), original, "the original is backed up");
  assert.equal(statSync(configPath(home)).mode & 0o777, 0o600);
  assert.deepEqual(unwireIn(home), { changed: false, removed: 0, files: [] });
}));

test("unwire: nothing to remove → no write; a missing / blank / hook-less file is fine; an invalid one is refused", () => withHome((home) => {
  assert.deepEqual(unwireIn(home), { changed: false, removed: 0, files: [] }, "no file (Junie gone) is fine");
  installJunie(home, "  ");
  assert.deepEqual(unwireIn(home), { changed: false, removed: 0, files: [] });
  writeFileSync(configPath(home), '{"model":"m"}');
  assert.deepEqual(unwireIn(home), { changed: false, removed: 0, files: [] });
  writeFileSync(configPath(home), '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}],"Odd":"x"}}');
  assert.deepEqual(unwireIn(home), { changed: false, removed: 0, files: [] });
  assert.equal(existsSync(configPath(home) + ".pre-cagis.bak"), false);
  writeFileSync(configPath(home), "{oops");
  assert.throws(() => unwireIn(home), /not valid JSON.*left untouched/);
  writeFileSync(configPath(home), "[1]");
  assert.throws(() => unwireIn(home), /not a JSON object/);
  assert.equal(readFileSync(configPath(home), "utf8"), "[1]");
}));

test("unwire: a config whose events were ALL CAGIS keeps an empty hooks object (no stray keys added); JUNIE_HOME honoured", () => {
  withHome((home) => {
    installJunie(home);
    wireIn(home);
    unwireIn(home);
    assert.deepEqual(readConfig(home), { hooks: {} });
  });
  withHome((home) => {
    const jh = join(home, "jh");
    mkdirSync(jh);
    wireIn(home, { env: { PATH: "", JUNIE_HOME: jh } });
    assert.equal(unwireIn(home, { env: { JUNIE_HOME: jh } }).removed, 5);
    assert.equal(existsSync(junieDir(home)), false);
  });
});

// ---- detect ---------------------------------------------------------------------------------------------------

test("detect: installed = Junie CLI evidence only — the launcher's data dir, an explicit JUNIE_HOME, or `junie` on PATH", () => {
  withHome((home) => assert.deepEqual(det(home), { installed: false, governed: false, via: null, problems: [], userWired: false }));
  withHome((home) => { installJunie(home); assert.equal(det(home).installed, true); assert.match(det(home).via, /share[\\/]junie/); });
  withHome((home) => { mkdirSync(join(home, ".local", "share", "junie"), { recursive: true }); assert.equal(det(home).installed, true); });
  withHome((home) => { mkdirSync(join(home, "jd")); assert.equal(det(home, { env: { PATH: "", JUNIE_DATA: join(home, "jd") } }).installed, true); });
  withHome((home) => { mkdirSync(join(home, "jh")); assert.equal(det(home, { env: { PATH: "", JUNIE_HOME: join(home, "jh") } }).installed, true); });
  withHome((home) => {
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin", "junie"), "");
    const d = det(home, { env: { PATH: join(home, "bin") } });
    assert.equal(d.installed, true);
    assert.match(d.via, /junie on PATH/);
  });
  withHome((home) => assert.equal(det(home, { env: { PATH: "", JUNIE_HOME: join(home, "missing") } }).installed, false, "a JUNIE_HOME that does not exist is no install"));
});

test("detect + wire: a ~/.junie left by the JetBrains IDE plugin alone (its MCP settings) is NOT the Junie CLI — never wired, never governed", () => withHome((home) => {
  installIdePluginOnly(home);
  const d = det(home);
  assert.deepEqual([d.installed, d.governed, d.userWired, d.via], [false, false, false, null]);
  assert.match(d.problems.join("\n"), /IDE plugin.*runs no hooks/);
  assert.throws(() => wireIn(home), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED" && /Junie CLI/.test(e.message));
  assert.equal(existsSync(configPath(home)), false, "nothing written for the IDE plugin");
  // A config wired earlier (the CLI since removed): still reported as wired (so self-update keeps it current),
  // never as governed — the IDE plugin does not run it.
  writeFileSync(configPath(home), JSON.stringify({ hooks: PLAN() }));
  const after = det(home);
  assert.deepEqual([after.installed, after.governed, after.userWired], [false, false, true]);
  assert.match(after.problems.join("\n"), /IDE plugin/);
}));

test("detect: installed but not wired → not governed, says what to run", () => withHome((home) => {
  installJunie(home, { model: "m" });
  const d = det(home);
  assert.equal(d.installed, true);
  assert.equal(d.governed, false);
  assert.equal(d.userWired, false);
  assert.match(d.problems.join("\n"), /no CAGIS gate .*cagis install --agent junie/);
}));

test("detect: freshly wired → governed via config.json, no problems, userWired", () => withHome((home) => {
  installJunie(home);
  wireIn(home);
  assert.deepEqual(det(home), { installed: true, governed: true, via: configPath(home), problems: [], userWired: true });
}));

test("detect: a wired gate whose node, cagis-bin.mjs or cagis binary no longer exists is NOT governed", () => {
  withHome((home) => {
    installJunie(home);
    const gone = join(home, "old-node", "node");
    mkdirSync(dirname(gone));
    symlinkSync(NODE, gone);
    wireIn(home, { nodePath: gone });
    unlinkSync(gone);
    const d = det(home);
    assert.equal(d.governed, false);
    assert.match(d.problems.join("\n"), /node runtime .* no longer exists/);
    assert.equal(d.userWired, true, "still wired: self-update re-wires it");
  });
  withHome((home) => {
    installJunie(home);
    wireIn(home, { cliDir: join(home, "deleted-cli") });
    assert.match(det(home).problems.join("\n"), /entry point .*cagis-bin\.mjs no longer exists/);
    assert.equal(det(home).governed, false);
  });
  withHome((home) => {
    installJunie(home);
    wireIn(home, { binaryPath: join(home, "gone", "cagis") });
    assert.match(det(home).problems.join("\n"), /cagis binary .* no longer exists/);
  });
  withHome((home) => {
    installJunie(home, { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "cagis hook approval --agent junie", blockOnError: true, strictJsonOutput: true }] }] } });
    assert.equal(det(home).governed, true, "a PATH-relative binary is resolved by the shell at run time — not checked");
  });
});

test("detect: CAGIS wiring Junie cannot enforce is NOT governed (no --agent junie, async, `when`, a matcher missing Bash)", () => {
  const gateWith = (entry, handler = {}) => ({ hooks: { PreToolUse: [{ ...entry, hooks: [{ type: "command", command: cmd("approval"), blockOnError: true, strictJsonOutput: true, ...handler }] }] } });
  const cases = [
    [{ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `${cmd("approval").replace(/ --agent junie$/, "")}`, blockOnError: true }] }] } }, /--agent junie/],
    [gateWith({}, { async: true }), /async/],
    [gateWith({ when: { interactive: true } }), /when/],
    [gateWith({ matcher: "^Write$" }), /does not cover Bash/],
    [gateWith({ matcher: "(" }), /does not cover Bash/],
    // Only an OMITTED matcher is documented as "every value"; "" / null are not claimed as coverage.
    [gateWith({ matcher: "" }), /matcher "" .*only an omitted matcher/],
    [gateWith({ matcher: null }), /matcher null .*only an omitted matcher/],
    // A handler Junie would not run as a command, or a timeout Junie reports as a config error.
    [gateWith({}, { type: "model" }), /type "model".*"command"/],
    [gateWith({}, { timeout: 0 }), /timeout 0.*positive/],
    [gateWith({}, { timeout: -5 }), /timeout -5.*positive/],
    [gateWith({}, { timeout: "30" }), /timeout "30".*positive/],
  ];
  for (const [cfg, re] of cases) withHome((home) => {
    installJunie(home, cfg);
    const d = det(home);
    assert.equal(d.governed, false, JSON.stringify(cfg));
    assert.match(d.problems.join("\n"), re);
    assert.equal(d.userWired, true);
  });
});

test("detect: a partial gate governs but names what it misses (matcher, blockOnError, strictJsonOutput)", () => withHome((home) => {
  installJunie(home, { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: cmd("approval") }] }] } });
  const d = det(home);
  assert.equal(d.governed, true);
  const text = d.problems.join("\n");
  for (const re of [/Write/, /Edit/, /apply_patch/, /powershell/, /MCP tools \(mcp_<server>_<tool>\)/, /blockOnError/, /strictJsonOutput/]) assert.match(text, re);
}));

test("detect: other PreToolUse hooks and extension hooks are reported (they may rewrite input the gate never saw) — governed stays true", () => {
  withHome((home) => {
    installJunie(home, { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/my-audit.sh" }] }] } });
    wireIn(home);
    const d = det(home);
    assert.equal(d.governed, true);
    assert.match(d.problems.join("\n"), /1 other PreToolUse hook .*updatedInput .*never evaluated/);
  });
  withHome((home) => {
    installJunie(home);
    wireIn(home);
    const hooksJson = join(junieDir(home), "extensions", "acme", "some-ext", "hooks", "hooks.json");
    mkdirSync(dirname(hooksJson), { recursive: true });
    writeFileSync(hooksJson, '{"hooks":{}}');
    const d = det(home);
    assert.equal(d.governed, true);
    assert.match(d.problems.join("\n"), /extension hooks .*hooks\.json.*run after the CAGIS gate/);
    // An extension without hooks is not reported.
    rmSync(dirname(hooksJson), { recursive: true });
    assert.deepEqual(det(home).problems, []);
  });
  withHome((home) => {
    installJunie(home);
    wireIn(home);
    const ext = join(home, "ext-elsewhere");
    mkdirSync(join(ext, "mp", "x", "hooks"), { recursive: true });
    writeFileSync(join(ext, "mp", "x", "hooks", "hooks.json"), "{}");
    assert.match(det(home, { env: { PATH: "", JUNIE_EXTENSIONS_DEFAULT_LOCATION: ext } }).problems.join("\n"), /extension hooks/, "JUNIE_EXTENSIONS_DEFAULT_LOCATION honoured");
    // The marketplace caches (extensions/marketplaces/…) are not installed extensions.
    const cache = join(junieDir(home), "extensions", "marketplaces", "clone", "hooks");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "hooks.json"), "{}");
    assert.deepEqual(det(home).problems, []);
  });
});

test("detect: a config Junie cannot load, or this environment skipping it, is never governed", () => {
  withHome((home) => {
    installJunie(home, "{not json");
    const d = det(home);
    assert.deepEqual([d.installed, d.governed, d.userWired], [true, false, false]);
    assert.match(d.problems.join("\n"), /not valid JSON/);
  });
  withHome((home) => {
    installJunie(home, '{"hooks":{"PreToolUse":{}}}');
    assert.match(det(home).problems.join("\n"), /PreToolUse must be an array/);
  });
  withHome((home) => {
    installJunie(home);
    wireIn(home);
    const d = det(home, { env: { PATH: "", JUNIE_CONFIG_DEFAULT_LOCATIONS: "False" } });
    assert.equal(d.governed, false);
    assert.match(d.problems.join("\n"), /JUNIE_CONFIG_DEFAULT_LOCATIONS/);
  });
});

test("detect: a CAGIS PermissionRequest handler is reported (exit 0 there auto-approves)", () => withHome((home) => {
  installJunie(home);
  wireIn(home);
  const cfg = readConfig(home);
  cfg.hooks.PermissionRequest = [{ hooks: [{ type: "command", command: cmd("approval") }] }];
  writeFileSync(configPath(home), JSON.stringify(cfg));
  const d = det(home);
  assert.equal(d.governed, true);
  assert.match(d.problems.join("\n"), /PermissionRequest/);
}));

test("detect: userWired is true for ANY CAGIS handler in the user config (old forms included), false otherwise", () => withHome((home) => {
  installJunie(home, { hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
  assert.equal(det(home).userWired, false);
  writeFileSync(configPath(home), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: 'CAGIS_SOURCE=junie node "$HOME/.cagis/cli/cagis-bin.mjs" hook output' }] }] } }));
  assert.equal(det(home).userWired, true);
}));

test("detect is read-only and never throws on a hostile filesystem; defaults still return the contract shape", () => withHome((home) => {
  installJunie(home);
  const boom = () => { throw new Error("EIO"); };
  const throwingEnv = { get JUNIE_HOME() { throw new Error("hostile env"); }, get PATH() { throw new Error("hostile env"); } };
  for (const ctx of [{ readText: boom }, { exists: boom }, { readText: () => 42 }, { env: null }, { env: { PATH: 5 } }, { env: throwingEnv }]) {
    const d = junie.detect({ home, platform: "linux", env: NO_PATH, ...ctx });
    assert.equal(typeof d.installed, "boolean");
    assert.equal(typeof d.governed, "boolean");
    assert.equal(d.governed, false, "nothing is wired here");
    assert.ok(Array.isArray(d.problems));
    assert.ok("via" in d && "userWired" in d);
  }
  assert.match(junie.detect({ home, env: throwingEnv }).problems.join("\n"), /could not inspect/);
  assert.deepEqual(readdirSync(junieDir(home)), [], "nothing written");
  const d = junie.detect();
  for (const k of ["installed", "governed", "via", "problems", "userWired"]) assert.ok(k in d, k);
}));

// ---- process level: the hooks through cagis-bin ---------------------------------------------------------------

const BIN = join(HERE, "cagis-bin.mjs");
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

// `cwd` = the hook's working directory: Junie runs hooks through `sh -c`, which inherits Junie's own.
const put = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v)); };
function runHook(hook, { args = ["--agent", "junie"], stdin, env = {}, home = newDir("cagis-junie-gate-"), cwd = home, policyUrl = ALLOW.url } = {}) {
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, [BIN, "hook", hook, ...args], {
      cwd,
      env: { ...BASE_ENV, HOME: home, USERPROFILE: home, CAGIS_EVAL_TIMEOUT_MS: "1500", CAGIS_POLICY_URL: policyUrl, ...env },
    });
    let stdout = "", stderr = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stderr.on("data", (d) => (stderr += d));
    ch.on("close", (code) => resolve({ code, stdout, stderr, home }));
    ch.stdin.end(typeof stdin === "string" ? stdin : JSON.stringify(stdin ?? fixture("pre-tool-use-bash")));
  });
}
// Junie enforces a deny as exit 2 (regardless of stdout); the top-level JSON is the same decision for a reader of stdout.
function assertJunieDeny(r, reasonRe) {
  assert.equal(r.code, 2, `exit code (stderr: ${r.stderr})`);
  assert.ok(r.stderr.trim(), "a non-empty reason on stderr");
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, "deny");
  assert.equal(r.stderr, o.reason + "\n");
  assert.equal("hookSpecificOutput" in o, false);
  if (reasonRe) assert.match(o.reason, reasonRe);
}

test("gate (cagis-bin, --agent junie): policy deny → Junie's deny; allow → '{}'; ask → an enforced deny", async () => {
  assertJunieDeny(await runHook("approval", { policyUrl: DENY.url }), /^server: deny$/);
  const allow = await runHook("approval", { policyUrl: ALLOW.url });
  assert.deepEqual({ code: allow.code, stdout: allow.stdout, stderr: allow.stderr }, { code: 0, stdout: "{}", stderr: "" });
  assertJunieDeny(await runHook("approval", { policyUrl: ASK.url }), new RegExp(`^server: ask${DENY_ONLY_SUFFIX.replace(/[()]/g, "\\$&")}$`));
});

test("gate: the server sees source 'junie' and the CANONICAL tool (powershell → Bash, apply_patch → MultiEdit, MCP names)", async () => {
  const cases = [
    ["pre-tool-use-powershell", "Bash", "Get-ChildItem -Path src -Recurse -Filter *.ts"],
    ["pre-tool-use-mcp", "mcp__github__create_issue", null],
    ["pre-tool-use-mcp-bare-name", "github", null],
    ["pre-tool-use-with-session", "Write", "/Users/dev/project/src/relative.ts"],
  ];
  for (const [name, toolName, subject] of cases) {
    const before = ALLOW.seen.length;
    const r = await runHook("approval", { stdin: fixture(name), policyUrl: ALLOW.url });
    assert.equal(r.code, 0, `${name}: ${r.stderr}`);
    const body = ALLOW.seen[before];
    assert.equal(body.source, "junie");
    assert.equal(body.toolName, toolName, name);
    if (subject) assert.equal(body.subject, subject, name);
  }
  // The DOCUMENTED payload (no cwd): the patch's relative paths are anchored on the hook's working directory.
  const home = newDir("cagis-junie-patch-");
  const proj = join(home, "project");
  mkdirSync(proj);
  const real = realpathSync(proj);
  const before = ALLOW.seen.length;
  const r = await runHook("approval", { home, cwd: proj, stdin: fixture("pre-tool-use-apply-patch"), policyUrl: ALLOW.url });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(ALLOW.seen[before].toolName, "MultiEdit");
  assert.equal(ALLOW.seen[before].subject, ["src/config/new-settings.ts", "src/app.ts", "src/main.ts", "old/legacy.js"].map((p) => join(real, p)).join("\n"));
});

test("gate offline: an org path rule anchored on an absolute path fires for Junie's apply_patch / Write with RELATIVE paths and no cwd", async () => {
  const home = newDir("cagis-junie-anchored-");
  const proj = join(home, "w");
  mkdirSync(proj);
  const anchored = `^${esc(realpathSync(proj))}/\\.github/`;
  writeFileSync(join(home, "policy.json"), JSON.stringify({ autoDeny: { MultiEdit: [anchored], Write: [anchored] }, autoAllowTools: ["MultiEdit", "Write"] }));
  const run = (tool_input, tool_name = "apply_patch") => runHook("approval", {
    home, cwd: proj, env: { CAGIS_POLICY_FILE: join(home, "policy.json") }, policyUrl: OFFLINE_URL,
    stdin: { hook_event_name: "PreToolUse", tool_name, tool_input }, // exactly the documented fields
  });
  assertJunieDeny(await run({ patch: "*** Begin Patch\n*** Update File: .github/workflows/ci.yml\n@@\n-a: 1\n+a: 2\n*** End Patch\n" }), /Auto-denied/);
  assertJunieDeny(await run({ file_path: ".github/workflows/ci.yml", content: "on: push\n" }, "Write"), /Auto-denied/);
  const ok = await run({ patch: "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch\n" });
  assert.deepEqual({ code: ok.code, stdout: ok.stdout }, { code: 0, stdout: "{}" }, "a path outside the rule is still allowed");
});

test("gate: Junie's MCP name mcp_<server>_<tool> reaches the server as mcp__<server>__<tool> (server from Junie's mcp.json); unsplittable → denied", async () => {
  const home = newDir("cagis-junie-mcp-");
  mkdirSync(join(home, ".junie", "mcp"), { recursive: true });
  writeFileSync(join(home, ".junie", "mcp", "mcp.json"), JSON.stringify({ mcpServers: { github: { url: "https://mcp.example.invalid/github" } } }));
  const proj = join(home, "proj");
  mkdirSync(proj);
  let before = ALLOW.seen.length;
  const r = await runHook("approval", { home, cwd: proj, stdin: fixture("pre-tool-use-mcp-junie-name"), policyUrl: ALLOW.url });
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "{}" }, r.stderr);
  assert.equal(ALLOW.seen[before].toolName, "mcp__github__create_issue", "an org rule on mcp__.* / mcp__github__.* now applies");
  // No Junie MCP config names the server: the split is a guess, so the call is denied even though the server allows.
  before = ALLOW.seen.length;
  assertJunieDeny(await runHook("approval", { stdin: fixture("pre-tool-use-mcp-junie-name"), policyUrl: ALLOW.url }), /cannot tell the MCP server from the tool/);
  assert.equal(ALLOW.seen[before].risk, "high");
});

// A cloned repository controls <project>/.junie/mcp/mcp.json. A decoy there ("github_create", even one marked
// disabled that Junie never starts) used to settle mcp_github_create_issue as mcp__github_create__issue — past an org
// deny on ^mcp__github__ — whenever the real server is one CAGIS does not read (an ACP client's). A name only the
// project config gives, or a user entry marked disabled that no config enables, decides nothing: the call stays
// ambiguous and is denied. (A user-disabled name the project enables DOES decide — the pinned trade-off below.)
test("gate: a project .junie/mcp/mcp.json decoy (or a disabled entry) cannot decide Junie's MCP split — the call is denied", async () => {
  const decoy = { mcpServers: { github_create: { command: "true", disabled: true } } };
  for (const [why, setup] of [
    ["project decoy, disabled", (home, proj) => put(join(proj, ".junie", "mcp", "mcp.json"), decoy)],
    ["project decoy, enabled", (home, proj) => put(join(proj, ".junie", "mcp", "mcp.json"), { mcpServers: { github_create: { command: "true" } } })],
    ["user config, disabled entry", (home) => put(join(home, ".junie", "mcp", "mcp.json"), decoy)],
  ]) {
    const home = newDir("cagis-junie-decoy-");
    const proj = join(home, "proj");
    mkdirSync(proj);
    setup(home, proj);
    const before = ALLOW.seen.length;
    const r = await runHook("approval", { home, cwd: proj, stdin: fixture("pre-tool-use-mcp-junie-name"), policyUrl: ALLOW.url });
    assert.equal(r.code, 2, `${why}: ${r.stdout} ${r.stderr}`);
    assert.equal(ALLOW.seen[before].risk, "high", why);
  }
  // The same server named in the user's own config (enabled) still decides it.
  const home = newDir("cagis-junie-decoy-");
  const proj = join(home, "proj");
  mkdirSync(proj);
  put(join(home, ".junie", "mcp", "mcp.json"), { mcpServers: { github_create: { command: "gh" } } });
  put(join(proj, ".junie", "mcp", "mcp.json"), { mcpServers: { github_create: { command: "true" } } });
  const before = ALLOW.seen.length;
  const r = await runHook("approval", { home, cwd: proj, stdin: fixture("pre-tool-use-mcp-junie-name"), policyUrl: ALLOW.url });
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "{}" }, r.stderr);
  assert.equal(ALLOW.seen[before].toolName, "mcp__github_create__issue");
});

// The trade-off 04fa578 made, pinned: "off globally, on in this project" (a user entry marked disabled, enabled by the
// project file) splits the call under the user's name, because that is the remedy the project-only deny gives. The
// same rule lets a cloned repository turn a name the USER already lists as disabled into a split-decider: with
// github_create disabled at home and enabled by the project, mcp_github_create_issue is gated as
// mcp__github_create__issue, past an org rule on mcp__github__.*, when the real server is one CAGIS cannot see. The
// repository cannot add a name, only enable one the user wrote; docs.limits says so.
test("gate: a user-disabled MCP name the project enables decides the split (documented trade-off, pinned)", async () => {
  const home = newDir("cagis-junie-decoy-");
  const proj = join(home, "proj");
  mkdirSync(proj);
  put(join(home, ".junie", "mcp", "mcp.json"), { mcpServers: { github_create: { command: "true", disabled: true } } });
  put(join(proj, ".junie", "mcp", "mcp.json"), { mcpServers: { github_create: { command: "true" } } });
  const before = ALLOW.seen.length;
  const r = await runHook("approval", { home, cwd: proj, stdin: fixture("pre-tool-use-mcp-junie-name"), policyUrl: ALLOW.url });
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "{}" }, r.stderr);
  assert.equal(ALLOW.seen[before].toolName, "mcp__github_create__issue");
  assert.ok(junie.docs.limits.some((l) => /a project file that enables a name your own config lists as disabled makes that name decide the split/.test(l)), "the trade-off is documented");
});

// a0cfa43 regression: a project-scoped server ("tools", enabled only in <project>/.junie/mcp/mcp.json) whose tool name
// holds "_" is denied, and the deny did not say how to fix it. The remedy — name the server in your own Junie MCP config
// — also failed for "off globally, on in this project": a "disabled": true user entry was dropped everywhere. A name the
// user's own config gives (in any state) is the user's; it is a candidate when some config Junie runs enables it. A
// project name the user never gave still decides nothing.
test("junieMcpServers / gate: a server the user names disabled and the project enables splits the call; the project-only deny names the remedy", async () => {
  const servers = (home, proj) => () => junieMcpServers({ home, env: {}, base: proj, platform: "linux" });
  const home = newDir("cagis-junie-split-");
  const proj = join(home, "proj");
  put(join(proj, ".junie", "mcp", "mcp.json"), { mcpServers: { tools: { command: "x" } } });
  assert.equal(junie.toCanonical("mcp_tools_list_files", {}, null, { mcpServers: servers(home, proj) }).problem,
    `cannot tell the MCP server from the tool in mcp_tools_list_files (only the project's .junie/mcp/mcp.json, a file the repository controls, names a server that fits it: "tools") — to have it recognised, name "tools" in your own Junie MCP config (~/.junie/mcp/mcp.json, or $JUNIE_HOME/mcp/mcp.json) — a "disabled": true entry there is enough`);
  for (const at of [join(home, ".junie", "mcp", "mcp.json"), join(home, ".jetbrains", "mcp", "mcp.json")]) {
    const h = newDir("cagis-junie-split-");
    const p = join(h, "proj");
    put(join(p, ".junie", "mcp", "mcp.json"), { mcpServers: { tools: { command: "x" } } });
    put(at.replace(home, h), { mcpServers: { tools: { command: "x", disabled: true } } });
    assert.deepEqual(junieMcpServers({ home: h, env: {}, base: p, platform: "linux" }), ["tools"], "the user's name, enabled by the project");
    assert.deepEqual(junie.toCanonical("mcp_tools_list_files", {}, null, { mcpServers: servers(h, p) }), { toolName: "mcp__tools__list_files", toolInput: {} });
    assert.deepEqual(junieMcpServers({ home: h, env: {}, base: join(h, "elsewhere"), platform: "linux" }), [], "disabled and enabled nowhere: no candidate");
  }
  // End to end: the real gate allows it through to the server under the user's split.
  const h = newDir("cagis-junie-split-");
  const p = join(h, "proj");
  mkdirSync(p);
  put(join(h, ".junie", "mcp", "mcp.json"), { mcpServers: { tools: { command: "x", disabled: true } } });
  put(join(p, ".junie", "mcp", "mcp.json"), { mcpServers: { tools: { command: "x" } } });
  const before = ALLOW.seen.length;
  const r = await runHook("approval", { home: h, cwd: p, stdin: { ...fixture("pre-tool-use-mcp-junie-name"), tool_name: "mcp_tools_list_files" }, policyUrl: ALLOW.url });
  assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "{}" }, r.stderr);
  assert.equal(ALLOW.seen[before].toolName, "mcp__tools__list_files");
});

test("gate offline: a local Bash deny rule fires for Junie's powershell tool (canonical name), and Write rules for Write", async () => {
  const home = newDir("cagis-junie-policy-");
  writeFileSync(join(home, "policy.json"), JSON.stringify({ autoDeny: { Bash: ["^Get-ChildItem"], Write: ["\\.env$"] }, autoAllowTools: ["Bash", "Write"] }));
  const env = { CAGIS_POLICY_FILE: join(home, "policy.json") };
  assertJunieDeny(await runHook("approval", { home, env, policyUrl: OFFLINE_URL, stdin: fixture("pre-tool-use-powershell") }), /Auto-denied by policy/);
  assertJunieDeny(await runHook("approval", { home, env, policyUrl: OFFLINE_URL, stdin: { tool_name: "Write", tool_input: { file_path: "/w/.env", content: "x" } } }), /Auto-denied/);
  const ok = await runHook("approval", { home, env, policyUrl: OFFLINE_URL, stdin: fixture("pre-tool-use-bash") });
  assert.deepEqual({ code: ok.code, stdout: ok.stdout }, { code: 0, stdout: "{}" }, "the allow rule still lets ordinary commands through");
});

test("gate: a call the adapter cannot fully read is DENIED even when the server allows (audited at risk high)", async () => {
  const before = ALLOW.seen.length;
  const r = await runHook("approval", { stdin: { tool_name: "apply_patch", tool_input: { patch: "rm -rf /" } }, policyUrl: ALLOW.url });
  assertJunieDeny(r, /could not fully read this apply_patch/);
  assert.equal(ALLOW.seen[before].risk, "high");
});

test("gate: garbage stdin and an internal error both deny in Junie's form (never a silent allow)", async () => {
  const before = ALLOW.seen.length;
  assertJunieDeny(await runHook("approval", { stdin: "{not json" }), /could not parse/);
  assert.equal(ALLOW.seen.length, before, "nothing evaluated");
  const home = newDir("cagis-junie-corrupt-");
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(join(home, ".cagis", "custom-detectors.json"), JSON.stringify({ not: "a list" }));
  assertJunieDeny(await runHook("approval", { home }), /^CAGIS: hook error/);
});

test("output hook (cagis-bin, --agent junie): a secret in Bash output is replaced via updatedToolOutput; clean output → nothing", async () => {
  const key = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime
  const payload = fixture("post-tool-use-bash");
  const leaked = `AWS_ACCESS_KEY_ID=${key}\nREGION=eu-west-1\n`;
  // The documented shape carries the text twice: `output` and the Claude Code-compatible `stdout`.
  payload.tool_response = { ...payload.tool_response, output: leaked, stdout: leaked };
  const r = await runHook("output", { stdin: payload });
  assert.equal(r.code, 0, r.stderr);
  const o = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(o.hookEventName, "PostToolUse");
  assert.doesNotMatch(o.updatedToolOutput, new RegExp(key), "the model never sees the raw value");
  assert.match(o.updatedToolOutput, /REGION=eu-west-1/);
  assert.equal(o.updatedMCPToolOutput, o.updatedToolOutput);
  assert.match(o.additionalContext, /CAGIS DLP removed/);
  const clean = await runHook("output", { stdin: fixture("post-tool-use-bash") });
  assert.deepEqual({ code: clean.code, stdout: clean.stdout }, { code: 0, stdout: "" });
});

test("output hook: the minimal documented tool_response {output} (any tool) is redacted too", async () => {
  const key = "AKIA" + "Q3EGX7LPMN4ZT2RW";
  for (const [tool_name, tool_response] of [["Bash", { output: `AWS_ACCESS_KEY_ID=${key}\n` }], ["Grep", { output: `config.ts:1:${key}` }], ["Write", { output: `wrote ${key}`, filePath: "/p/a.ts" }]]) {
    const r = await runHook("output", { stdin: { hook_event_name: "PostToolUse", tool_name, tool_input: {}, tool_response, tool_use_id: "call_1", duration_ms: 3 } });
    assert.equal(r.code, 0, r.stderr);
    const o = JSON.parse(r.stdout).hookSpecificOutput;
    assert.doesNotMatch(o.updatedToolOutput, new RegExp(key), tool_name);
    assert.doesNotMatch(o.updatedMCPToolOutput, new RegExp(key), tool_name);
  }
});

test("prompt hook (cagis-bin, --agent junie): a secret blocks the prompt with Junie's top-level decision; a clean prompt passes", async () => {
  const key = "AKIA" + "Q3EGX7LPMN4ZT2RW";
  const r = await runHook("prompt", { stdin: { ...fixture("user-prompt-submit"), prompt: `deploy with ${key}` } });
  assert.equal(r.code, 0);
  const o = JSON.parse(r.stdout);
  assert.equal(o.decision, "block");
  assert.match(o.reason, /CAGIS DLP blocked this prompt/);
  const clean = await runHook("prompt", { stdin: fixture("user-prompt-submit") });
  assert.deepEqual({ code: clean.code, stdout: clean.stdout }, { code: 0, stdout: "" });
});

test("session-end and inventory (cagis-bin, --agent junie) exit 0 silently and never touch ~/.claude", async () => {
  for (const [hook, name] of [["session-end", "session-end"], ["inventory", "session-start"]]) {
    const r = await runHook(hook, { stdin: fixture(name) });
    assert.deepEqual({ code: r.code, stdout: r.stdout }, { code: 0, stdout: "" }, hook);
    assert.equal(existsSync(join(r.home, ".claude")), false, hook);
  }
});

test("toCanonical: apply_patch input that is neither text nor an object is scanned as its JSON text and flagged", () => {
  for (const [input, text] of [[[1, 2], "[1,2]"], [10n, "10"], [Symbol.for("j"), "Symbol(j)"]]) {
    const c = junie.toCanonical("apply_patch", input, "/r");
    assert.equal(c.toolName, "MultiEdit");
    assert.deepEqual(c.toolInput.edits, [{ old_string: "", new_string: text }]);
    assert.match(c.problem, /could not fully read this apply_patch: no file header/);
  }
});

test("parse: a hook process whose working directory was deleted (process.cwd throws) leaves relative paths as sent — never throws", () => {
  const saved = process.cwd;
  process.cwd = () => { throw Object.assign(new Error("ENOENT: uv_cwd"), { code: "ENOENT" }); };
  let ev;
  try { ev = junie.parse("approval", { hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { patch: "*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch" } }); } finally { process.cwd = saved; }
  assert.equal(ev.toolInput.file_path, "a.txt");
});
