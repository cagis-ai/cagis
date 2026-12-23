// agent-claude.mjs — today's Claude Code behaviour behind the adapter interface. These pin the gate's
// output byte-for-byte and keep the adapter's hook plan in lock-step with buildHooksConfig (cagis.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync, chmodSync, symlinkSync } from "node:fs";
import claude, { CLAUDE_HOOK_PLAN, claudeHookCommand, classifyClaude, isCagisClaudeHandler, mergeClaudeHooks, stripClaudeHooks, claudeMatcherCovers } from "./agent-claude.mjs";
import { buildHooksConfig } from "./cagis.mjs";
import { hookCommandPaths, shellQuote } from "./hook-io.mjs";
import { spawnSync } from "node:child_process";

test("claude-code: stable, supports ask + updatedInput (Claude Code's native permission prompt + input rewrite)", () => {
  assert.equal(claude.id, "claude-code");
  assert.equal(claude.status, "stable");
  assert.deepEqual(claude.caps.approval, { ask: true, updatedInput: true, channel: "both", timeoutMs: 30000 });
  assert.deepEqual(claude.caps.prompt, { block: true });
  assert.ok(claude.caps.output);
});

test("claude-code: parse keeps Claude's own tool names and input (they ARE the canonical form)", () => {
  const raw = { session_id: "abc", transcript_path: "/t.jsonl", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status", description: "d" } };
  const ev = claude.parse("approval", raw);
  assert.equal(ev.agent, "claude-code");
  assert.equal(ev.sessionId, "abc");
  assert.equal(ev.cwd, "/w");
  assert.equal(ev.toolName, "Bash");
  assert.deepEqual(ev.toolInput, { command: "git status", description: "d" });
  assert.equal(ev.raw, raw);
  for (const name of ["Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "Task", "mcp__github__create_issue", "SomeNewTool"]) {
    assert.deepEqual(claude.toCanonical(name, { x: 1 }), { toolName: name, toolInput: { x: 1 } });
  }
});

test("claude-code: a missing tool_name / tool_input is today's 'unknown' / {}", () => {
  const ev = claude.parse("approval", {});
  assert.equal(ev.toolName, "unknown");
  assert.deepEqual(ev.toolInput, {});
});

test("claude-code: render(approval) is byte-for-byte today's PreToolUse JSON, exit 0, no stderr", () => {
  const exp = (d, r, extra = "") => `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"${d}","permissionDecisionReason":"${r}"${extra}}}`;
  assert.deepEqual(claude.render("approval", { decision: "allow", reason: "Auto-approved by policy." }), { stdout: exp("allow", "Auto-approved by policy."), stderr: "", exitCode: 0 });
  assert.deepEqual(claude.render("approval", { decision: "deny", reason: "Auto-denied by policy." }), { stdout: exp("deny", "Auto-denied by policy."), stderr: "", exitCode: 0 });
  assert.deepEqual(claude.render("approval", { decision: "ask", reason: "x" }), { stdout: exp("ask", "x"), stderr: "", exitCode: 0 });
  assert.equal(claude.render("approval", { decision: "allow", reason: "ok", updatedInput: { command: "v" } }).stdout, exp("allow", "ok", ',"updatedInput":{"command":"v"}'));
});

test("claude-code: render(prompt) — block is today's top-level {decision:block, reason} JSON, exit 0; otherwise nothing", () => {
  assert.deepEqual(claude.render("prompt", { block: true, reason: "CAGIS DLP blocked this prompt — it contains aws_key." }),
    { stdout: '{"decision":"block","reason":"CAGIS DLP blocked this prompt — it contains aws_key."}', stderr: "", exitCode: 0 });
  assert.match(JSON.parse(claude.render("prompt", { block: true, reason: "  " }).stdout).reason, /\S/, "a block always carries a reason");
  for (const r of [{ block: false, reason: "x" }, { block: "yes", reason: "x" }, {}, null, undefined]) {
    assert.deepEqual(claude.render("prompt", r), { stdout: "", stderr: "", exitCode: 0 }, JSON.stringify(r));
  }
});

test("claude-code: output / usage / inventory / session-end / forensic render nothing (output keeps its own shape-preserving rewrite)", () => {
  for (const hook of ["output", "usage", "inventory", "session-end", "forensic"]) {
    assert.deepEqual(claude.render(hook, { block: true, reason: "x", redactedText: "r", notice: "n" }), { stdout: "", stderr: "", exitCode: 0 });
  }
});

test("claude-code: wirePlan is EXACTLY buildHooksConfig (events, matchers, timeouts, hook names) — no drift", () => {
  const command = (h) => `node ${JSON.stringify("/c/cagis-bin.mjs")} hook ${h}`;
  const plan = claude.wirePlan({ command });
  assert.deepEqual(plan.hooks, buildHooksConfig({ cliDir: "/c" }).hooks);
  assert.deepEqual(plan.files, [{ path: "~/.claude/settings.json", kind: "json" }]);
  assert.ok(Object.isFrozen(CLAUDE_HOOK_PLAN));
});

// ---- wiring: merge into settings.json, never replace the user's own hooks (map §0.7) ----------------
// (Was: "wire/unwire are not routed through the adapter yet" — the install slice routes them through here.)

const CLI = "/home/u/.cagis/cli";
const ours = (hook) => claudeHookCommand(hook, { cliDir: CLI });
const PLAN = () => buildHooksConfig({ cliDir: CLI }).hooks;
const USER_PRE = { matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/my-audit.sh" }] };
const USER_NOTIFY = { hooks: [{ type: "command", command: "say done" }] };

test("claudeHookCommand: exactly the command buildHooksConfig writes (node + staged cagis-bin, or the binary)", () => {
  assert.equal(ours("approval"), `node ${JSON.stringify(join(CLI, "cagis-bin.mjs"))} hook approval`);
  assert.equal(claudeHookCommand("inventory", { cliDir: CLI, binaryPath: "/usr/local/bin/cagis" }), '"/usr/local/bin/cagis" hook inventory');
  assert.deepEqual(buildHooksConfig({ cliDir: CLI, binaryPath: "/b/cagis" }).hooks.Stop[0].hooks[0].command, '"/b/cagis" hook forensic');
});

// Claude Code runs a hook command through a shell (Git Bash on Windows). Inside the JSON double quotes the shell
// still expands $ and `…`: from a HOME such as /Users/a$b the gate's path breaks, node exits 1 (a NON-blocking
// error) and every tool runs unchecked. A path the double quotes do not protect is single-quoted instead; any
// other path keeps the exact bytes every existing install has (no churn in settings.json).
test("claudeHookCommand: a path with $, ` or a control character is single-quoted, so the shell runs the real file", () => withHome((home) => {
  for (const weird of ["a$HOME", "a$(echo x)b", "a`echo x`b", "it's $x"]) {
    const cli = join(home, weird, ".cagis", "cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "cagis-bin.mjs"), "process.stdout.write(process.argv.slice(2).join(' '));\n");
    const cmd = claudeHookCommand("approval", { cliDir: cli });
    const r = spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } });
    assert.deepEqual([r.status, r.stdout], [0, "hook approval"], `${cmd}\n${r.stderr}`);
    assert.ok(isCagisClaudeHandler({ type: "command", command: cmd }), cmd);
    assert.deepEqual(hookCommandPaths(cmd, "linux"), { runtime: "node", entry: join(cli, "cagis-bin.mjs") });
    const bin = join(home, weird, "cagis");
    assert.equal(claudeHookCommand("output", { binaryPath: bin }), `${shellQuote(bin, "linux")} hook output`);
  }
  assert.equal(claudeHookCommand("approval", { cliDir: "/a\tb" }), `node '/a\tb/cagis-bin.mjs' hook approval`);
  assert.throws(() => claudeHookCommand("approval", { cliDir: "/a\nb" }), /control character/);
  // Every other path — spaces, quotes, Windows backslashes, non-ASCII — keeps the double-quoted form, byte for byte.
  for (const cli of [CLI, "/Users/Jane Doe/.cagis/cli", '/x/"q"/.cagis/cli', "C:\\Users\\u\\.cagis\\cli", "/home/zoë/.cagis/cli"]) {
    assert.equal(claudeHookCommand("approval", { cliDir: cli }), `node ${JSON.stringify(join(cli, "cagis-bin.mjs"))} hook approval`, cli);
  }
}));

test("isCagisClaudeHandler: every command form CAGIS has written to settings.json, and nothing else", () => {
  for (const command of [
    ours("approval"),
    '"/usr/local/bin/cagis" hook output',
    "node ~/.cagis/cli/claude-approval-hook-v2.mjs",
    'node "/Users/x/.cagis/cli/cagis-prompt-hook.mjs"',
    'node "${CLAUDE_PLUGIN_ROOT}/hooks/cagis-bin.mjs" hook approval',
    "'/opt/node' '/h/.cagis/cli/cagis-bin.mjs' hook approval --agent claude-code",
  ]) assert.equal(isCagisClaudeHandler({ type: "command", command }), true, command);
  for (const h of [{ type: "command", command: "node /some/other-tool.mjs run" }, { type: "command", command: "echo cagis" }, { command: 5 }, null, "x", []]) {
    assert.equal(isCagisClaudeHandler(h), false, JSON.stringify(h));
  }
});

test("mergeClaudeHooks: a fresh settings.json gets exactly the plan, in plan order", () => {
  const out = mergeClaudeHooks(undefined, PLAN());
  assert.equal(JSON.stringify(out), JSON.stringify(PLAN()));
  assert.equal(JSON.stringify(mergeClaudeHooks("not-an-object", PLAN())), JSON.stringify(PLAN()));
});

test("mergeClaudeHooks: the user's own hooks survive (same event and other events); ours are replaced in place", () => {
  const stale = { matcher: "Bash", hooks: [{ type: "command", command: "node ~/.cagis/cli/claude-approval-hook-v2.mjs", timeout: 600 }] };
  const existing = { PreToolUse: [USER_PRE, stale], Notification: [USER_NOTIFY], Stop: [{ hooks: [{ type: "command", command: '"/old/cagis" hook notify' }] }] };
  const frozen = JSON.stringify(existing);
  const out = mergeClaudeHooks(existing, PLAN());
  assert.equal(JSON.stringify(existing), frozen, "input not mutated");
  assert.deepEqual(out.PreToolUse, [USER_PRE, ...PLAN().PreToolUse], "user group first, ours where the stale CAGIS group was");
  assert.deepEqual(out.Notification, [USER_NOTIFY], "an event CAGIS does not wire is kept");
  assert.deepEqual(out.Stop, PLAN().Stop, "a stale CAGIS hook on a planned event is replaced, not stacked");
  for (const ev of Object.keys(PLAN())) assert.ok(out[ev], `${ev} wired`);
  assert.equal(JSON.stringify(mergeClaudeHooks(out, PLAN())), JSON.stringify(out), "idempotent");
});

test("mergeClaudeHooks: a group shared with the user keeps only the user's handlers; ours is added once", () => {
  const mixed = { matcher: "Bash", hooks: [{ type: "command", command: "my-lint" }, { type: "command", command: ours("approval") }] };
  const out = mergeClaudeHooks({ PreToolUse: [mixed] }, PLAN());
  assert.deepEqual(out.PreToolUse, [{ matcher: "Bash", hooks: [{ type: "command", command: "my-lint" }] }, ...PLAN().PreToolUse]);
});

// A foreign tool that merely shares CAGIS's `<tool> hook <verb> --agent <x>` command shape is the user's hook.
const LOOKALIKE = { matcher: "Bash", hooks: [{ type: "command", command: "acme-guard hook pretool --agent claude-code" }] };

test("mergeClaudeHooks / stripClaudeHooks: a `<tool> hook <verb> --agent <x>` look-alike is the user's — kept on wire and unwire", () => {
  assert.equal(isCagisClaudeHandler(LOOKALIKE.hooks[0]), false);
  const merged = mergeClaudeHooks({ PreToolUse: [LOOKALIKE] }, PLAN());
  assert.deepEqual(merged.PreToolUse, [LOOKALIKE, ...PLAN().PreToolUse]);
  const { hooks, removed } = stripClaudeHooks(merged);
  assert.deepEqual(hooks.PreToolUse, [LOOKALIKE]);
  assert.equal(removed, Object.values(PLAN()).flat().reduce((n, g) => n + g.hooks.length, 0));
});

test("stripClaudeHooks: removes only CAGIS handlers, drops events it emptied, keeps the user's (even empty) events", () => {
  const existing = { ...PLAN(), PreToolUse: [USER_PRE, ...PLAN().PreToolUse], Notification: [USER_NOTIFY], PreCompact: [], Weird: "x" };
  const { hooks, removed } = stripClaudeHooks(existing);
  assert.equal(removed, 7);
  assert.deepEqual(hooks, { PreToolUse: [USER_PRE], Notification: [USER_NOTIFY], PreCompact: [], Weird: "x" });
  assert.deepEqual(stripClaudeHooks(undefined), { hooks: {}, removed: 0 });
});

test("claudeMatcherCovers: empty/'*' = all; plain names = exact |-list; anything else = regex", () => {
  for (const m of [undefined, null, "", "*", "Bash", "Bash|Write", "Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|Task|mcp__.*", "^Ba.*", ".*"]) assert.equal(claudeMatcherCovers(m, "Bash"), true, String(m));
  for (const m of ["Write|Edit", "Bas", "bash", "^Write$", "([", 7]) assert.equal(claudeMatcherCovers(m, "Bash"), false, String(m));
});

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "cagis-agent-claude-"));
  try { return fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
}
const settingsPath = (home) => join(home, ".claude", "settings.json");
const writeSettings = (home, obj) => { mkdirSync(join(home, ".claude"), { recursive: true }); writeFileSync(settingsPath(home), typeof obj === "string" ? obj : JSON.stringify(obj, null, 2)); };
const readSettings = (home) => JSON.parse(readFileSync(settingsPath(home), "utf8"));

test("wire: merges the plan into settings.json, keeps the user's hooks + keys, disables the plugin, backs up once", () => withHome((home) => {
  writeSettings(home, { theme: "dark", hooks: { PreToolUse: [USER_PRE], Notification: [USER_NOTIFY] }, mcpServers: { cagis: { command: "old" }, mine: { command: "m" } } });
  const original = readFileSync(settingsPath(home), "utf8");
  const r = claude.wire({ home, cliDir: join(home, ".cagis", "cli") });
  assert.equal(r.changed, true);
  assert.deepEqual(r.files, [settingsPath(home)]);
  const s = readSettings(home);
  assert.equal(s.theme, "dark");
  assert.deepEqual(s.hooks.PreToolUse[0], USER_PRE, "the user's own PreToolUse hook is NOT deleted");
  assert.deepEqual(s.hooks.Notification, [USER_NOTIFY]);
  assert.equal(s.hooks.PreToolUse.length, 2);
  assert.match(s.hooks.PreToolUse[1].hooks[0].command, /hook approval$/);
  assert.deepEqual(s.mcpServers, { mine: { command: "m" } }, "only the stale cagis MCP server is removed");
  assert.equal(s.enabledPlugins["cagis@cagis"], false);
  assert.equal(s.disableAllHooks, false);
  assert.equal(statSync(settingsPath(home)).mode & 0o777, 0o600);
  assert.equal(readFileSync(settingsPath(home) + ".pre-cagis.bak", "utf8"), original, "pristine copy backed up");
  const again = claude.wire({ home, cliDir: join(home, ".cagis", "cli") });
  assert.equal(again.changed, false, "idempotent");
  assert.equal(readFileSync(settingsPath(home) + ".pre-cagis.bak", "utf8"), original, "backup taken once");
}));

test("wire: a fresh home gets a settings.json with exactly the plan; binary mode wires the binary", () => withHome((home) => {
  const r = claude.wire({ home, binaryPath: "/usr/local/bin/cagis" });
  assert.equal(r.changed, true);
  const s = readSettings(home);
  assert.equal(JSON.stringify(s.hooks), JSON.stringify(buildHooksConfig({ cliDir: join(home, ".cagis", "cli"), binaryPath: "/usr/local/bin/cagis" }).hooks));
  assert.equal(existsSync(settingsPath(home) + ".pre-cagis.bak"), false, "nothing to back up");
}));

test("wire: a corrupt settings.json is left untouched and the reason is actionable", () => withHome((home) => {
  writeSettings(home, "{ not json");
  assert.throws(() => claude.wire({ home }), /settings\.json is not valid JSON — left untouched/);
  assert.equal(readFileSync(settingsPath(home), "utf8"), "{ not json");
  writeSettings(home, "[1,2]");
  assert.throws(() => claude.wire({ home }), /not a JSON object/);
}));

test("unwire: removes only the CAGIS hooks; the user's hooks and other keys stay; idempotent", () => withHome((home) => {
  claude.wire({ home });
  const s = readSettings(home);
  s.hooks.PreToolUse.unshift(USER_PRE);
  s.hooks.Notification = [USER_NOTIFY];
  writeSettings(home, s);
  const r = claude.unwire({ home });
  assert.equal(r.changed, true);
  assert.equal(r.removed, 7);
  assert.deepEqual(r.files, [settingsPath(home)]);
  const after = readSettings(home);
  assert.deepEqual(after.hooks, { PreToolUse: [USER_PRE], Notification: [USER_NOTIFY] });
  assert.equal(after.enabledPlugins["cagis@cagis"], false, "unwire does not re-enable the plugin's own hooks");
  assert.deepEqual(claude.unwire({ home }), { changed: false, files: [], removed: 0 });
}));

test("unwire: nothing to do without a settings.json; a corrupt one is refused untouched", () => withHome((home) => {
  assert.deepEqual(claude.unwire({ home }), { changed: false, files: [], removed: 0 });
  assert.equal(existsSync(join(home, ".claude")), false, "never creates ~/.claude");
  writeSettings(home, "{ nope");
  assert.throws(() => claude.unwire({ home }), /not valid JSON — left untouched/);
}));

// detect — today's `cagis agents` semantics, against an injected fs.
function fs(files) {
  return { readText: (p) => (p in files ? files[p] : ""), exists: (p) => p in files || Object.keys(files).some((f) => f.startsWith(p + "/")) };
}
const H = "/home/u";
const SETTINGS = join(H, ".claude", "settings.json");
const PLUGINS = join(H, ".claude", "plugins", "installed_plugins.json");

test("claude-code detect: not installed without ~/.claude", () => {
  assert.deepEqual(claude.detect({ home: H, ...fs({}) }), { installed: false, governed: false, via: null, problems: [] });
});

test("claude-code detect: governed via settings.json hooks that reference CAGIS", () => {
  // (the wired entry point must exist: a gate that cannot start does not govern — see below)
  const files = { [SETTINGS]: JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: 'node "/x/.cagis/cli/cagis-bin.mjs" hook approval' }] }] } }), "/x/.cagis/cli/cagis-bin.mjs": "" };
  assert.deepEqual(claude.detect({ home: H, ...fs(files) }), { installed: true, governed: true, via: "settings.json hooks", problems: [] });
});

test("claude-code detect: governed via the enabled cagis plugin; a disabled plugin and no hooks is NOT governed", () => {
  const plugin = { [PLUGINS]: JSON.stringify({ plugins: { "cagis@cagis": [{ version: "2" }] } }) };
  const on = claude.detect({ home: H, ...fs({ ...plugin, [SETTINGS]: "{}" }) });
  assert.equal(on.governed, true);
  assert.equal(on.via, "plugin");
  const off = claude.detect({ home: H, ...fs({ ...plugin, [SETTINGS]: JSON.stringify({ enabledPlugins: { "cagis@cagis": false } }) }) });
  assert.equal(off.installed, true);
  assert.equal(off.governed, false);
  assert.equal(off.via, null);
});

test("claude-code detect: an unreadable / corrupt settings.json is 'installed, not governed', never a throw", () => {
  const d = claude.detect({ home: H, ...fs({ [SETTINGS]: "{corrupt" }) });
  assert.equal(d.installed, true);
  assert.equal(d.governed, false);
});

// ---- honest "governed": a CAGIS PreToolUse gate that covers Bash and that Claude Code will run --------

const gateGroup = (matcher, extra = {}) => ({ ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: "command", command: ours("approval"), timeout: 30, ...extra }] });

test("claude-code detect: CAGIS hooks without a PreToolUse gate are NOT governed (was: any 'cagis' text counted)", () => {
  const files = { [SETTINGS]: JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: ours("inventory") }] }] } }) };
  const d = claude.detect({ home: H, ...fs(files) });
  assert.equal(d.installed, true);
  assert.equal(d.governed, false);
  assert.equal(d.via, null);
  assert.match(d.problems.join("\n"), /approval gate is not wired.*cagis install/);
});

test("claude-code detect: a gate whose matcher misses Bash, or an async gate, does not govern", () => {
  for (const group of [gateGroup("Write|Edit"), gateGroup("Bash", { async: true })]) {
    const d = claude.detect({ home: H, ...fs({ [SETTINGS]: JSON.stringify({ hooks: { PreToolUse: [group] } }) }) });
    assert.equal(d.governed, false, JSON.stringify(group));
    assert.match(d.problems.join("\n"), /does not cover Bash|async/);
  }
  const full = claude.detect({ home: H, ...fs({ [SETTINGS]: JSON.stringify({ hooks: buildHooksConfig({ cliDir: CLI }).hooks }), [join(CLI, "cagis-bin.mjs")]: "" }) });
  assert.deepEqual(full, { installed: true, governed: true, via: "settings.json hooks", problems: [] });
});

test("claude-code detect: disableAllHooks:true turns every hook off — not governed, even with the plugin enabled", () => {
  const plugin = { [PLUGINS]: JSON.stringify({ plugins: { "cagis@cagis": [{ version: "2" }] } }) };
  const d = claude.detect({ home: H, ...fs({ ...plugin, [SETTINGS]: JSON.stringify({ disableAllHooks: true, hooks: buildHooksConfig({ cliDir: CLI }).hooks }) }) });
  assert.equal(d.governed, false);
  assert.match(d.problems.join("\n"), /disableAllHooks/);
});

// A wired gate whose entry point (or cagis binary) is gone exits 1 (MODULE_NOT_FOUND / ENOENT) on every
// PreToolUse, and Claude Code treats exit 1 as a NON-blocking hook error: every tool then runs unchecked.
// detect must say so, as every other adapter does, instead of reporting the agent governed.
test("claude-code detect: a gate whose cagis-bin.mjs (or cagis binary) no longer exists does NOT govern", () => {
  const hooks = buildHooksConfig({ cliDir: CLI }).hooks;
  const entry = join(CLI, "cagis-bin.mjs");
  const settings = { [SETTINGS]: JSON.stringify({ hooks }) };
  const ok = claude.detect({ home: H, ...fs({ ...settings, [entry]: "// staged" }) });
  assert.deepEqual(ok, { installed: true, governed: true, via: "settings.json hooks", problems: [] });
  const gone = claude.detect({ home: H, ...fs(settings) });
  assert.equal(gone.installed, true);
  assert.equal(gone.governed, false, "an entry point that is gone cannot gate anything");
  assert.equal(gone.via, null);
  assert.match(gone.problems.join("\n"), /CAGIS approval gate cannot run — its entry point .*cagis-bin\.mjs no longer exists.*cagis install/);

  const bin = "/opt/cagis/bin/cagis";
  const binHooks = buildHooksConfig({ cliDir: CLI, binaryPath: bin }).hooks;
  const binSettings = { [SETTINGS]: JSON.stringify({ hooks: binHooks }) };
  assert.equal(claude.detect({ home: H, ...fs({ ...binSettings, [bin]: "ELF" }) }).governed, true);
  const binGone = claude.detect({ home: H, ...fs(binSettings) });
  assert.equal(binGone.governed, false);
  assert.match(binGone.problems.join("\n"), /cannot run — the cagis binary \/opt\/cagis\/bin\/cagis no longer exists/);

  // One runnable gate is enough; a PATH- or $HOME-relative word is resolved by the shell at run time, so it is
  // never reported as missing; the enabled plugin still governs on its own.
  const both = { hooks: { PreToolUse: [...hooks.PreToolUse, { matcher: "Bash", hooks: [{ type: "command", command: 'node "/elsewhere/cagis-bin.mjs" hook approval' }] }] } };
  assert.equal(claude.detect({ home: H, ...fs({ [SETTINGS]: JSON.stringify(both), "/elsewhere/cagis-bin.mjs": "" }) }).governed, true);
  const rel = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "$HOME/.cagis/cli/cagis-bin.mjs" hook approval' }] }] } };
  assert.equal(claude.detect({ home: H, ...fs({ [SETTINGS]: JSON.stringify(rel) }) }).governed, true);
  const plugin = { [PLUGINS]: JSON.stringify({ plugins: { "cagis@cagis": [{ version: "2" }] } }) };
  const viaPlugin = claude.detect({ home: H, ...fs({ ...plugin, ...settings }) });
  assert.equal(viaPlugin.governed, true);
  assert.equal(viaPlugin.via, "plugin");
  // An exists() that throws is not proof the file is gone (never a false alarm, never a throw).
  const throwing = claude.detect({ home: H, readText: fs(settings).readText, exists: (p) => { if (p.endsWith("cagis-bin.mjs")) throw new Error("EACCES"); return true; } });
  assert.equal(throwing.governed, true);
});

// Existence alone is not "can start": node exits 1 (a NON-blocking error in Claude Code: the tool runs unchecked) when
// the entry point is a directory or a module it imports is missing, and exits 0 — an allow — when the entry is an
// empty (truncated) file. A half-updated ~/.cagis/cli is exactly that. On the real filesystem detect checks the
// entry is a non-empty file and walks its relative static imports; each must be a non-empty file too.
test("claude-code detect (real fs): an entry point that is a directory or empty, or a module it imports that is missing or empty, does NOT govern", () => withHome((home) => {
  const cli = join(home, ".cagis", "cli");
  const stage = () => {
    mkdirSync(join(cli, "lib"), { recursive: true });
    writeFileSync(join(cli, "cagis-bin.mjs"), 'import { main } from "./claude-approval-hook-v2.mjs";\nimport {\n  x,\n  y,\n} from "./lib/util.mjs";\nawait main();\n');
    writeFileSync(join(cli, "claude-approval-hook-v2.mjs"), 'export * from "./hook-io.mjs";\nimport "./side-effect.mjs";\nexport const main = async () => {};\n// import { gone } from "./commented-out.mjs";\nconst s = `import x from "./in-a-template.mjs"`;\n');
    writeFileSync(join(cli, "lib", "util.mjs"), 'import { a } from "../hook-io.mjs";\nexport const x = 1, y = 2;\n');
    writeFileSync(join(cli, "hook-io.mjs"), "export const a = 1;\n");
    writeFileSync(join(cli, "side-effect.mjs"), "globalThis.z = 1;\n");
  };
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: buildHooksConfig({ cliDir: cli }).hooks }));
  stage();
  assert.deepEqual(claude.detect({ home }), { installed: true, governed: true, via: "settings.json hooks", problems: [] }, "a complete cli governs");
  const broken = (why, re) => {
    const d = claude.detect({ home });
    assert.equal(d.governed, false, why);
    assert.match(d.problems.join("\n"), re, why);
    rmSync(cli, { recursive: true, force: true });
    stage();
  };
  rmSync(join(cli, "cagis-bin.mjs")); mkdirSync(join(cli, "cagis-bin.mjs"));
  broken("entry is a directory", /cannot run — its entry point .*cagis-bin\.mjs is not a file/);
  writeFileSync(join(cli, "cagis-bin.mjs"), "");
  broken("entry truncated", /cannot run — its entry point .*cagis-bin\.mjs is empty/);
  rmSync(join(cli, "claude-approval-hook-v2.mjs"));
  broken("a directly imported module is gone", /cannot run — .*claude-approval-hook-v2\.mjs, a module it loads, no longer exists/);
  rmSync(join(cli, "hook-io.mjs"));
  broken("a module two levels down (and via ../) is gone", /cannot run — .*hook-io\.mjs, a module it loads, no longer exists/);
  rmSync(join(cli, "side-effect.mjs"));
  broken("a side-effect import is gone", /side-effect\.mjs, a module it loads, no longer exists/);
  writeFileSync(join(cli, "lib", "util.mjs"), "");
  broken("an imported module is truncated", /util\.mjs, a module it loads, is empty/);
  // Text that only looks like an import (a comment, a template string) is not followed: never a false alarm.
  assert.equal(claude.detect({ home }).governed, true);
  // The cagis binary form: a directory or an empty file where the binary should be cannot start either.
  const bin = join(home, "bin", "cagis");
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: buildHooksConfig({ cliDir: cli, binaryPath: bin }).hooks }));
  mkdirSync(bin, { recursive: true });
  assert.match(claude.detect({ home }).problems.join("\n"), /cannot run — the cagis binary .*cagis is not a file/);
  rmSync(bin, { recursive: true }); writeFileSync(bin, "");
  assert.match(claude.detect({ home }).problems.join("\n"), /the cagis binary .*cagis is empty/);
  writeFileSync(bin, "ELF");
  chmodSync(bin, 0o755); // a binary the shell can start (a 0644 one is "not executable")
  assert.equal(claude.detect({ home }).governed, true);
  // An injected fs without a stat() is checked for existence only (the unit tests' fs() stubs).
  assert.equal(claude.detect({ home, exists: () => true, readText: (p) => readFileSync(p, "utf8") }).governed, true);
  assert.equal(classifyClaude({ installed: true, settings: { hooks: buildHooksConfig({ cliDir: "/nowhere" }).hooks }, exists: () => true, stat: () => { throw new Error("EIO"); }, readText: () => "" }).governed, true, "a stat() that throws proves nothing");
}));

// Existence is not readability, and a symlink is not where node looks. node opens the entry and every module it
// imports, so one this user cannot read (mode 000, root-owned) fails the load: exit 1, the tool runs unchecked. And
// node resolves an ES module's imports from its REAL path: an entry symlinked into a directory that lacks its modules
// cannot load (while one linked into a complete directory can). A binary that is not executable cannot start either.
const NOT_ROOT = typeof process.getuid !== "function" || process.getuid() !== 0; // root reads a mode-000 file
test("claude-code detect (real fs): an unreadable entry or module, an entry symlinked away from its modules, or a non-executable binary does NOT govern", { skip: process.platform === "win32" }, () => withHome((home) => {
  const cli = join(home, ".cagis", "cli");
  const stage = (dir, { modules = true } = {}) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "cagis-bin.mjs"), 'import { main } from "./claude-approval-hook-v2.mjs";\nawait main();\n');
    if (!modules) return;
    writeFileSync(join(dir, "claude-approval-hook-v2.mjs"), 'export { a } from "./hook-io.mjs";\nexport const main = async () => {};\n');
    writeFileSync(join(dir, "hook-io.mjs"), "export const a = 1;\n");
  };
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: buildHooksConfig({ cliDir: cli }).hooks }));
  stage(cli);
  assert.equal(claude.detect({ home }).governed, true, "a complete, readable cli governs");
  if (NOT_ROOT) {
    chmodSync(join(cli, "hook-io.mjs"), 0o000);
    let d = claude.detect({ home });
    assert.equal(d.governed, false, JSON.stringify(d));
    assert.match(d.problems.join("\n"), /cannot run — .*hook-io\.mjs, a module it loads, cannot be read/);
    chmodSync(join(cli, "hook-io.mjs"), 0o644);
    chmodSync(join(cli, "cagis-bin.mjs"), 0o000);
    d = claude.detect({ home });
    assert.equal(d.governed, false, JSON.stringify(d));
    assert.match(d.problems.join("\n"), /cannot run — its entry point .*cagis-bin\.mjs cannot be read/);
    chmodSync(join(cli, "cagis-bin.mjs"), 0o644);
    assert.equal(claude.detect({ home }).governed, true);
  }
  // The entry is a symlink into a directory that lacks its modules: node looks for them there.
  const elsewhere = join(home, "elsewhere");
  stage(elsewhere, { modules: false });
  rmSync(join(cli, "cagis-bin.mjs"));
  symlinkSync(join(elsewhere, "cagis-bin.mjs"), join(cli, "cagis-bin.mjs"));
  let d = claude.detect({ home });
  assert.equal(d.governed, false, JSON.stringify(d));
  assert.ok(d.problems.join("\n").includes(`${join(elsewhere, "claude-approval-hook-v2.mjs")}, a module it loads, no longer exists`), JSON.stringify(d.problems));
  // …and into a complete directory, while the cli beside the link lacks them: node loads it, so no false alarm.
  const complete = join(home, "complete");
  stage(complete);
  rmSync(join(cli, "cagis-bin.mjs"));
  rmSync(join(cli, "claude-approval-hook-v2.mjs"));
  symlinkSync(join(complete, "cagis-bin.mjs"), join(cli, "cagis-bin.mjs"));
  d = claude.detect({ home });
  assert.deepEqual([d.governed, d.problems], [true, []]);
  // A module that is itself a link into another directory: its own imports resolve from where it really is.
  rmSync(join(complete, "claude-approval-hook-v2.mjs"));
  const lib = join(home, "lib");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, "claude-approval-hook-v2.mjs"), 'export { a } from "./hook-io.mjs";\nexport const main = async () => {};\n');
  symlinkSync(join(lib, "claude-approval-hook-v2.mjs"), join(complete, "claude-approval-hook-v2.mjs"));
  d = claude.detect({ home });
  assert.equal(d.governed, false, "lib/ has no hook-io.mjs, though complete/ does");
  assert.ok(d.problems.join("\n").includes(`${join(lib, "hook-io.mjs")}, a module it loads, no longer exists`), JSON.stringify(d.problems));
  writeFileSync(join(lib, "hook-io.mjs"), "export const a = 1;\n");
  assert.equal(claude.detect({ home }).governed, true);
  // The cagis binary form: a binary that is not executable cannot start (the shell says "Permission denied").
  const bin = join(home, "bin", "cagis");
  mkdirSync(join(home, "bin"), { recursive: true });
  writeFileSync(bin, "ELF");
  chmodSync(bin, 0o644);
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: buildHooksConfig({ cliDir: cli, binaryPath: bin }).hooks }));
  if (NOT_ROOT) assert.match(claude.detect({ home }).problems.join("\n"), /cannot run — the cagis binary .*cagis is not executable/);
  chmodSync(bin, 0o755);
  assert.equal(claude.detect({ home }).governed, true);
}));

test("classifyClaude: only a gate command it can read is checked; a bare `cagis`, a shell or env-prefixed form, or no exists() is taken as runnable", () => {
  const gate = (command) => ({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] } });
  const nothingExists = () => false;
  // A form hookCommandPaths cannot split into runtime + entry (env prefix, sh -c) is resolved by the shell at run
  // time: never reported missing, even when no file exists at all.
  for (const command of ['CAGIS_X=1 node "/gone/cagis-bin.mjs" hook approval', `sh -c 'node /gone/cagis-bin.mjs hook approval'`]) {
    const c = classifyClaude({ installed: true, settings: gate(command), exists: nothingExists, platform: "linux" });
    assert.deepEqual([c.governed, c.problems], [true, []], command);
  }
  // A PATH-relative binary is found by the shell; an absolute one that is gone is not.
  assert.equal(classifyClaude({ installed: true, settings: gate("cagis hook approval"), exists: nothingExists, platform: "linux" }).governed, true);
  const binGone = classifyClaude({ installed: true, settings: gate('"/opt/cagis/bin/cagis" hook approval'), exists: nothingExists });
  assert.equal(binGone.governed, false, "platform defaults to this machine's: a POSIX absolute path is absolute everywhere");
  assert.match(binGone.problems.join("\n"), /the cagis binary \/opt\/cagis\/bin\/cagis no longer exists/);
  // An absolute node runtime that is gone is named before the entry point.
  const nodeGone = classifyClaude({ installed: true, settings: gate('"/opt/node/bin/node" "/x/cagis-bin.mjs" hook approval'), exists: (p) => p === "/x/cagis-bin.mjs", platform: "linux" });
  assert.equal(nodeGone.governed, false);
  assert.match(nodeGone.problems.join("\n"), /its node runtime \/opt\/node\/bin\/node no longer exists/);
  // The pure path (no exists()) checks nothing.
  assert.equal(classifyClaude({ installed: true, settings: gate('node "/gone/cagis-bin.mjs" hook approval') }).governed, true);
  // Settings that are not an object (missing, an array) wire nothing.
  for (const settings of [undefined, null, [], "x"]) {
    const c = classifyClaude({ installed: true, settings });
    assert.equal(c.governed, false);
    assert.match(c.problems.join("\n"), /approval gate is not wired/);
  }
});

test("claude-code detect: on Windows the JSON-quoted entry point is checked as a Windows path", () => {
  const cli = "C:\\Users\\u\\.cagis\\cli";
  const cmd = `node ${JSON.stringify(cli + "\\cagis-bin.mjs")} hook approval`;
  const settings = { [SETTINGS]: JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: cmd }] }] } }) };
  const seen = [];
  const d = claude.detect({ home: H, platform: "win32", readText: fs(settings).readText, exists: (p) => { seen.push(p); return p !== cli + "\\cagis-bin.mjs" && fs(settings).exists(p); } });
  assert.ok(seen.includes(cli + "\\cagis-bin.mjs"), JSON.stringify(seen));
  assert.equal(d.governed, false);
  assert.equal(claude.detect({ home: H, platform: "win32", ...fs(settings), exists: () => true }).governed, true);
});

// The module walk resolves imports with the platform's own path rules (a Windows entry's "./lib/x.mjs" is
// C:\…\lib\x.mjs), and a module it cannot read (unreadable, or no text) is simply not followed — never a false alarm.
test("classifyClaude: on Windows the gate's imports are followed as Windows paths; an unreadable module is not followed", () => {
  const cli = "C:\\cagis\\cli";
  const entry = `${cli}\\cagis-bin.mjs`;
  const settings = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `node ${JSON.stringify(entry)} hook approval` }] }] } };
  const files = {
    [entry]: 'import { a } from "./lib/a.mjs";\nimport "./lib/locked.mjs";\nimport "./lib/blank.mjs";\n',
    [`${cli}\\lib\\a.mjs`]: 'export { b } from "./b.mjs";\n',
    [`${cli}\\lib\\locked.mjs`]: 'import "./never-followed.mjs";\n',
    [`${cli}\\lib\\blank.mjs`]: undefined, // readText() gave no text
  };
  const stat = (p) => (p in files || p === `${cli}\\lib\\b.mjs` ? { isFile: true, size: 1 } : null);
  const readText = (p) => { if (p.endsWith("locked.mjs")) throw new Error("EACCES"); return files[p]; };
  const c = classifyClaude({ installed: true, settings, exists: () => true, stat, readText, platform: "win32" });
  assert.deepEqual([c.governed, c.problems], [true, []], "every module present; the unreadable one is not followed");
  const gone = classifyClaude({ installed: true, settings, exists: () => true, stat: (p) => (p.endsWith("\\b.mjs") ? null : stat(p)), readText, platform: "win32" });
  assert.equal(gone.governed, false);
  assert.match(gone.problems.join("\n"), /C:\\cagis\\cli\\lib\\b\.mjs, a module it loads, no longer exists/);
});

// realpath() is a hint: one that throws, or answers nothing usable, keeps the path as written (never a false alarm).
test("classifyClaude: a realpath() that throws or returns no path keeps the module path as written", () => {
  const entry = "/cagis/cli/cagis-bin.mjs";
  const settings = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `node ${entry} hook approval` }] }] } };
  const files = { [entry]: 'import "./lib/a.mjs";\n', "/cagis/cli/lib/a.mjs": "export {};\n" };
  const stat = (p) => (p in files ? { isFile: true, size: 1, readable: true } : null);
  const readText = (p) => files[p];
  for (const realpath of [() => { throw new Error("ELOOP"); }, () => "", () => 7, () => null]) {
    const c = classifyClaude({ installed: true, settings, exists: () => true, stat, readText, realpath, platform: "linux" });
    assert.deepEqual([c.governed, c.problems], [true, []], String(realpath));
  }
  const gone = classifyClaude({ installed: true, settings, exists: () => true, stat: (p) => (p.endsWith("a.mjs") ? null : stat(p)), readText, realpath: () => "", platform: "linux" });
  assert.match(gone.problems.join("\n"), /\/cagis\/cli\/lib\/a\.mjs, a module it loads, no longer exists/);
});

test("claude-code detect: a corrupt settings.json is reported as a problem", () => {
  const d = claude.detect({ home: H, ...fs({ [SETTINGS]: "{corrupt" }) });
  assert.match(d.problems.join("\n"), /settings\.json is not valid JSON/);
  const throwing = claude.detect({ home: H, readText: () => { throw new Error("EACCES"); }, exists: () => true });
  assert.equal(throwing.installed, true);
  assert.equal(throwing.governed, false);
});
