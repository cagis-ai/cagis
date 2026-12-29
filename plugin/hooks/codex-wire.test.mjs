// codex-wire.mjs — reading and writing Codex's own config files, checked against openai/codex rust-v0.179.0:
//   • hooks are ON by default (feature `hooks`, legacy alias `codex_hooks`); only an explicit false turns
//     them off, and CAGIS never flips a user's explicit choice (it reports it);
//   • hooks.json may hold ONLY `description` and `hooks` at the top level (HooksFile is deny_unknown_fields:
//     any other key makes Codex ignore the whole file), and every handler must deserialize, or the whole
//     file is dropped;
//   • CAGIS wires PreToolUse (Bash / apply_patch / MCP), UserPromptSubmit and PostToolUse (Bash / MCP) with
//     the absolute runtime + `--agent codex`, and never writes config.toml.
// Every filesystem test uses a throwaway home and an explicit env (never the real ~/.codex).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import {
  CODEX_EVENTS, CODEX_MATCHERS, codexHome, codexPaths, codexHooksFeature, codexHooksEnabledInToml, codexCommand,
  codexHookCommand, codexHookPlan, codexMatcherCovers, codexHooksFileProblems, isCagisHandler, mergeCodexHooks,
  codexHookKey, codexHookStates, readStaleTrust, wireCodex, unwireCodex,
} from "./codex-wire.mjs";
import { isCagisCommand } from "./adapter-kit.mjs";

const NO_PATH = { PATH: "" };
const CLI = "/home/u/.cagis/cli";
const NODE = "/usr/bin/node";
const cmd = (hook) => codexCommand(hook, { cliDir: CLI, nodePath: NODE, platform: "linux" });
const PLAN = codexHookPlan(cmd);
const OLD_CMD = 'CAGIS_SOURCE=codex node "$HOME/.cagis/cli/cagis-bin.mjs" hook approval';
const OLD_GROUP = { matcher: "^Bash$", hooks: [{ type: "command", command: OLD_CMD, timeout: 30 }] };
const USER_GROUP = { matcher: "^Bash$", hooks: [{ type: "command", command: "node /my/own.mjs" }] };

function tmpHome() { return mkdtempSync(join(tmpdir(), "cagis-codex-wire-")); }
function withHome(fn) {
  const home = tmpHome();
  try { return fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
}
// An installed Codex: ~/.codex/config.toml exists (the cheapest signal codexInstalled() accepts).
function installCodex(home, toml = "") {
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "config.toml"), toml);
  return join(home, ".codex");
}
const wire = (home, extra = {}) => wireCodex({ home, env: NO_PATH, cliDir: CLI, nodePath: NODE, platform: "linux", ...extra });
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

// ---- paths -----------------------------------------------------------------------------------------

test("codexHome: <home>/.codex by default; a non-empty CODEX_HOME wins (resolved to an absolute path)", () => {
  assert.equal(codexHome({ home: "/h", env: {}, platform: "linux" }), "/h/.codex");
  assert.equal(codexHome({ home: "C:\\Users\\u", env: {}, platform: "win32" }), "C:\\Users\\u\\.codex");
  assert.equal(codexHome({ home: "/h", env: { CODEX_HOME: "/srv/codex" }, platform: "linux" }), "/srv/codex");
  assert.equal(codexHome({ home: "/h", env: { CODEX_HOME: "   " }, platform: "linux" }), "/h/.codex", "blank CODEX_HOME = unset");
  assert.equal(codexHome({ home: "/h", env: { CODEX_HOME: "rel/dir" }, platform: "linux" }), resolve("rel/dir"));
  const p = codexPaths({ home: "/h", env: {}, platform: "linux" });
  assert.deepEqual(p, { dir: "/h/.codex", config: "/h/.codex/config.toml", hooks: "/h/.codex/hooks.json", auth: "/h/.codex/auth.json" });
});

// ---- the hooks feature flag ------------------------------------------------------------------------

test("hooks feature: absent ⇒ enabled (on by default since 0.124); any explicit false under [features] ⇒ disabled", () => {
  for (const t of ["", "model = \"o4\"\n", "[features]\nhooks = true\n", "[features]\ncodex_hooks = true\n", "[other]\nhooks = false\ncodex_hooks = false\n", "hooks = false\n"]) {
    assert.deepEqual(codexHooksFeature(t), { enabled: true, disabledBy: [] }, JSON.stringify(t));
    assert.equal(codexHooksEnabledInToml(t), true);
  }
  assert.deepEqual(codexHooksFeature("[features]\nhooks = false\n"), { enabled: false, disabledBy: ["[features] hooks = false"] });
  assert.deepEqual(codexHooksFeature("[features]\ncodex_hooks = false\n"), { enabled: false, disabledBy: ["[features] codex_hooks = false"] });
  assert.deepEqual(codexHooksFeature("features.hooks = false\n"), { enabled: false, disabledBy: ["[features] hooks = false"] });
  assert.deepEqual(codexHooksFeature("features = { codex_hooks = false }\n"), { enabled: false, disabledBy: ["[features] codex_hooks = false"] });
  // Which of the two keys wins on a conflict is not verified against Codex: report EITHER explicit false.
  assert.equal(codexHooksFeature("[features]\nhooks = true\ncodex_hooks = false\n").enabled, false);
  assert.equal(codexHooksEnabledInToml("[features]\nhooks = false\n"), false);
});

test("hooks feature: unreadable TOML never throws (the readable lines still count)", () => {
  assert.equal(codexHooksFeature("[features\nhooks = false\n").enabled, true, "a broken header detaches its keys");
  assert.equal(codexHooksFeature("garbage line\n[features]\nhooks = false\n").enabled, false);
  assert.equal(codexHooksFeature(null).enabled, true);
  assert.equal(codexHooksFeature("[[features]]\nhooks = false\n").enabled, true, "an array-of-tables is not the [features] table");
});

// ---- commands + plan -------------------------------------------------------------------------------

test("codexCommand: absolute runtime + `hook <name> --agent codex`, POSIX/Windows quoted, binary mode", () => {
  assert.equal(cmd("approval"), "'/usr/bin/node' '/home/u/.cagis/cli/cagis-bin.mjs' hook approval --agent codex");
  assert.equal(codexCommand("prompt", { binaryPath: "/usr/local/bin/cagis", platform: "darwin" }), "'/usr/local/bin/cagis' hook prompt --agent codex");
  assert.equal(codexCommand("output", { cliDir: "C:\\c", nodePath: "C:\\n\\node.exe", platform: "win32" }), '"C:\\n\\node.exe" "C:\\c\\cagis-bin.mjs" hook output --agent codex');
  assert.equal(codexHookCommand(CLI, null, { nodePath: NODE, platform: "linux" }), cmd("approval"));
  assert.equal(codexHookCommand(CLI, "/b/cagis", { platform: "linux" }), "'/b/cagis' hook approval --agent codex");
  for (const h of ["approval", "prompt", "output"]) assert.equal(isCagisCommand(cmd(h)), true);
  assert.doesNotMatch(cmd("approval"), /CAGIS_SOURCE=/, "no env prefix (does not run in cmd.exe / PowerShell)");
});

test("plan: PreToolUse gates Bash + apply_patch + MCP (fail-closed on hook failure); prompt + output hooks; nothing else", () => {
  assert.deepEqual(Object.keys(PLAN), ["PreToolUse", "UserPromptSubmit", "PostToolUse"]);
  assert.deepEqual(PLAN.PreToolUse, [{ matcher: CODEX_MATCHERS.approval, hooks: [{ type: "command", command: cmd("approval"), timeout: 30, onFailure: "block" }] }]);
  assert.deepEqual(PLAN.UserPromptSubmit, [{ hooks: [{ type: "command", command: cmd("prompt"), timeout: 15 }] }]);
  assert.deepEqual(PLAN.PostToolUse, [{ matcher: CODEX_MATCHERS.output, hooks: [{ type: "command", command: cmd("output"), timeout: 30 }] }]);
  for (const e of Object.keys(PLAN)) assert.ok(CODEX_EVENTS.includes(e), e);
  // Codex matcher semantics (hooks/src/engine/matcher.rs): the approval matcher covers what Claude's mutating set covers.
  for (const name of ["Bash", "apply_patch", "mcp__fs__write_file", "mcp__a__b"]) assert.equal(codexMatcherCovers(CODEX_MATCHERS.approval, name), true, name);
  for (const name of ["Read", "view_image", "BashX", "xBash", "web_search"]) assert.equal(codexMatcherCovers(CODEX_MATCHERS.approval, name), false, name);
  assert.equal(codexMatcherCovers(CODEX_MATCHERS.output, "apply_patch"), false);
  assert.equal(codexMatcherCovers(CODEX_MATCHERS.output, "mcp__s__t"), true);
});

test("codexMatcherCovers mirrors Codex: empty / * = all; [A-Za-z0-9_|] only = exact names; else unanchored regex", () => {
  for (const m of [undefined, null, "", "*"]) assert.equal(codexMatcherCovers(m, "Bash"), true, String(m));
  assert.equal(codexMatcherCovers("Bash|Edit", "Bash"), true);
  assert.equal(codexMatcherCovers("Ba", "Bash"), false, "a bare word is an EXACT match, not a prefix");
  assert.equal(codexMatcherCovers("^Bash$", "Bash"), true);
  assert.equal(codexMatcherCovers("as", "Bash"), false);
  assert.equal(codexMatcherCovers("as.", "Bash"), true, "a regex is unanchored");
  assert.equal(codexMatcherCovers("(", "Bash"), false, "an invalid regex matches nothing");
  assert.equal(codexMatcherCovers(42, "Bash"), false);
  // apply_patch is also matched under its aliases Write / Edit.
  assert.equal(codexMatcherCovers("Edit|Write", "apply_patch"), true);
});

// ---- hooks.json validation -------------------------------------------------------------------------

test("hooks.json problems: a valid file has none; extra top-level keys are reported separately (Codex ignores the file)", () => {
  assert.deepEqual(codexHooksFileProblems({}), { fatal: [], unknownKeys: [] });
  assert.deepEqual(codexHooksFileProblems({ description: "d", hooks: PLAN }), { fatal: [], unknownKeys: [] });
  assert.deepEqual(codexHooksFileProblems({ _comment: "x", hooks: {}, extra: 1 }), { fatal: [], unknownKeys: ["_comment", "extra"] });
  // Unknown event names are ignored by Codex (HookEventsToml is not deny_unknown_fields) — not a problem.
  assert.deepEqual(codexHooksFileProblems({ hooks: { BeforeTool: "anything", PreToolUse: [] } }).fatal, []);
  // Unknown keys INSIDE a handler or group are ignored by Codex too.
  assert.deepEqual(codexHooksFileProblems({ hooks: { PreToolUse: [{ matcher: "x", extra: 1, hooks: [{ type: "command", command: "c", whatever: true, timeout: null, statusMessage: null, commandWindows: "w", async: false, onFailure: "continue" }] }] } }).fatal, []);
  assert.deepEqual(codexHooksFileProblems({ hooks: { Stop: [{ hooks: [{ type: "mcp_tool", server: "s", tool: "t" }, { type: "prompt" }, { type: "agent" }] }, {}] } }).fatal, []);
});

test("hooks.json problems: everything Codex would refuse to deserialize is fatal", () => {
  const bad = (hooks) => codexHooksFileProblems({ hooks }).fatal;
  assert.match(codexHooksFileProblems([]).fatal[0], /top level must be a JSON object/);
  assert.match(codexHooksFileProblems(null).fatal[0], /top level must be a JSON object/);
  assert.match(codexHooksFileProblems({ description: 5 }).fatal[0], /description/);
  assert.match(codexHooksFileProblems({ hooks: [] }).fatal[0], /"hooks" must be an object/);
  assert.match(bad({ PreToolUse: {} })[0], /PreToolUse must be an array/);
  assert.match(bad({ PreToolUse: [null] })[0], /PreToolUse\[0\] must be an object/);
  assert.match(bad({ PreToolUse: [{ matcher: 5, hooks: [] }] })[0], /matcher must be a string/);
  assert.match(bad({ PreToolUse: [{ hooks: {} }] })[0], /hooks must be an array/);
  assert.match(bad({ PreToolUse: [{ hooks: [{ command: "x" }] }] })[0], /PreToolUse\[0\]\.hooks\[0\]: "type" must be one of/);
  assert.match(bad({ PreToolUse: [{ hooks: ["x"] }] })[0], /must be an object/);
  assert.match(bad({ PreToolUse: [{ hooks: [{ type: "shell", command: "x" }] }] })[0], /"type" must be one of/);
  assert.match(bad({ PreToolUse: [{ hooks: [{ type: "command" }] }] })[0], /"command" must be a string/);
  for (const t of [-1, 1.5, "30", true]) assert.match(bad({ PreToolUse: [{ hooks: [{ type: "command", command: "c", timeout: t }] }] })[0], /timeout/, String(t));
  assert.match(bad({ PreToolUse: [{ hooks: [{ type: "command", command: "c", async: "yes" }] }] })[0], /async/);
  assert.match(bad({ PreToolUse: [{ hooks: [{ type: "command", command: "c", async: null }] }] })[0], /async/);
  assert.match(bad({ PreToolUse: [{ hooks: [{ type: "command", command: "c", onFailure: "explode" }] }] })[0], /onFailure/);
  assert.match(bad({ PreToolUse: [{ hooks: [{ type: "command", command: "c", statusMessage: 3 }] }] })[0], /statusMessage/);
  assert.match(bad({ PreToolUse: [{ hooks: [{ type: "command", command: "c", commandWindows: 3 }] }] })[0], /commandWindows/);
  assert.match(bad({ PreToolUse: [{ hooks: [{ type: "mcp_tool", server: "s" }] }] })[0], /"tool" must be a string/);
  assert.equal(bad({ PreToolUse: [{ hooks: [{}, {}] }], Stop: "x" }).length, 3, "every problem is listed");
});

// ---- merge -----------------------------------------------------------------------------------------

test("isCagisHandler: a command handler whose command (or commandWindows) is CAGIS-authored", () => {
  assert.equal(isCagisHandler({ type: "command", command: OLD_CMD }), true);
  assert.equal(isCagisHandler({ type: "command", command: cmd("output") }), true);
  assert.equal(isCagisHandler({ type: "command", command: "x", commandWindows: cmd("approval") }), true);
  assert.equal(isCagisHandler({ type: "command", command: "node /my/own.mjs" }), false);
  assert.equal(isCagisHandler({ type: "mcp_tool", server: "cagis", tool: "t" }), false);
  assert.equal(isCagisHandler(null), false);
});

test("merge into an empty file adds the three CAGIS groups; the input object is not mutated", () => {
  const input = {};
  const { file, droppedKeys } = mergeCodexHooks(input, PLAN);
  assert.deepEqual(file, { hooks: PLAN });
  assert.deepEqual(droppedKeys, []);
  assert.deepEqual(input, {});
});

test("merge keeps every user entry, the description and unknown events; drops top-level keys Codex rejects", () => {
  const src = {
    _comment: "old template", description: "mine",
    hooks: { PreToolUse: [USER_GROUP], Stop: [{ hooks: [{ type: "command", command: "say done" }] }], BeforeTool: [{ x: 1 }] },
  };
  const before = JSON.stringify(src);
  const { file, droppedKeys } = mergeCodexHooks(src, PLAN);
  assert.equal(JSON.stringify(src), before, "input untouched");
  assert.deepEqual(droppedKeys, ["_comment"]);
  assert.deepEqual(Object.keys(file), ["description", "hooks"]);
  assert.equal(file.description, "mine");
  assert.deepEqual(file.hooks.PreToolUse, [USER_GROUP, PLAN.PreToolUse[0]], "ours appended after the user's group");
  assert.deepEqual(file.hooks.Stop, src.hooks.Stop);
  assert.deepEqual(file.hooks.BeforeTool, src.hooks.BeforeTool);
  assert.deepEqual(file.hooks.UserPromptSubmit, PLAN.UserPromptSubmit);
});

test("merge replaces the old CAGIS_SOURCE=codex group IN PLACE (its trust index survives) and drops duplicates", () => {
  const src = { hooks: { PreToolUse: [OLD_GROUP, USER_GROUP, OLD_GROUP] } };
  const { file } = mergeCodexHooks(src, PLAN);
  assert.deepEqual(file.hooks.PreToolUse, [PLAN.PreToolUse[0], USER_GROUP]);
});

test("merge strips CAGIS handlers from a group the user shares with them, keeping the user's handler", () => {
  const mixed = { matcher: "^Bash$", hooks: [{ type: "command", command: "node /my/own.mjs" }, { type: "command", command: OLD_CMD }] };
  const { file } = mergeCodexHooks({ hooks: { PreToolUse: [mixed] } }, PLAN);
  assert.deepEqual(file.hooks.PreToolUse, [{ matcher: "^Bash$", hooks: [{ type: "command", command: "node /my/own.mjs" }] }, PLAN.PreToolUse[0]]);
});

test("merge is idempotent", () => {
  const once = mergeCodexHooks({ hooks: { PreToolUse: [USER_GROUP, OLD_GROUP] } }, PLAN).file;
  assert.deepEqual(mergeCodexHooks(once, PLAN).file, once);
});

// Codex keys trust by <group>:<handler>. When the user added their own handler to CAGIS's group and CAGIS's handler
// is already what it would write, splitting the group would move both handlers to new keys (both stop running
// until re-trusted) for no change at all. Such a group is kept exactly where and as it is.
test("merge keeps a group the user shares with an UP-TO-DATE CAGIS handler exactly as it is (no trust key moves)", () => {
  const mine = { type: "command", command: "/usr/local/bin/my-audit-hook", timeout: 5 };
  const ours = PLAN.PreToolUse[0];
  for (const hooks of [[ours.hooks[0], mine], [mine, ours.hooks[0]]]) {
    const shared = { matcher: ours.matcher, hooks };
    const src = { hooks: { PreToolUse: [shared], UserPromptSubmit: PLAN.UserPromptSubmit, PostToolUse: PLAN.PostToolUse } };
    const { file } = mergeCodexHooks(src, PLAN);
    assert.deepEqual(file.hooks.PreToolUse, [shared], "kept in place, CAGIS's handler not duplicated");
    assert.deepEqual(mergeCodexHooks(file, PLAN).file, file, "idempotent");
  }
  // Key order inside the handler does not matter (Codex hashes the value, not the text).
  const reordered = { matcher: ours.matcher, hooks: [Object.fromEntries(Object.entries(ours.hooks[0]).reverse()), mine] };
  assert.deepEqual(mergeCodexHooks({ hooks: { PreToolUse: [reordered] } }, PLAN).file.hooks.PreToolUse, [reordered]);
  // An outdated CAGIS handler, another matcher, or two CAGIS handlers in the group: split as before.
  const stale = { matcher: ours.matcher, hooks: [{ ...ours.hooks[0], timeout: 5 }, mine] };
  assert.deepEqual(mergeCodexHooks({ hooks: { PreToolUse: [stale] } }, PLAN).file.hooks.PreToolUse, [{ matcher: ours.matcher, hooks: [mine] }, ours]);
  const otherMatcher = { matcher: "^Bash$", hooks: [ours.hooks[0], mine] };
  assert.deepEqual(mergeCodexHooks({ hooks: { PreToolUse: [otherMatcher] } }, PLAN).file.hooks.PreToolUse, [{ matcher: "^Bash$", hooks: [mine] }, ours]);
  const twice = { matcher: ours.matcher, hooks: [ours.hooks[0], mine, ours.hooks[0]] };
  assert.deepEqual(mergeCodexHooks({ hooks: { PreToolUse: [twice] } }, PLAN).file.hooks.PreToolUse, [{ matcher: ours.matcher, hooks: [mine] }, ours]);
  // A later pure-CAGIS duplicate of a kept shared group is still dropped.
  const shared = { matcher: ours.matcher, hooks: [ours.hooks[0], mine] };
  assert.deepEqual(mergeCodexHooks({ hooks: { PreToolUse: [shared, ours] } }, PLAN).file.hooks.PreToolUse, [shared]);
  // An event whose plan group has no matcher (UserPromptSubmit): a shared group with none is kept too; one that
  // adds a matcher is not the plan's declaration, so it is split.
  const prompt = PLAN.UserPromptSubmit[0];
  assert.equal(prompt.matcher, undefined);
  const sharedPrompt = { hooks: [prompt.hooks[0], mine] };
  assert.deepEqual(mergeCodexHooks({ hooks: { UserPromptSubmit: [sharedPrompt] } }, PLAN).file.hooks.UserPromptSubmit, [sharedPrompt]);
  assert.deepEqual(mergeCodexHooks({ hooks: { UserPromptSubmit: [{ matcher: "*", hooks: [prompt.hooks[0], mine] }] } }, PLAN).file.hooks.UserPromptSubmit, [{ matcher: "*", hooks: [mine] }, prompt]);
});

// ---- trust state (read-only) -----------------------------------------------------------------------

test("hook trust keys and states: `<hooks.json>:<event_label>:<group>:<handler>` under [hooks.state] in config.toml", () => {
  const key = codexHookKey("/h/.codex/hooks.json", "PreToolUse", 0, 0);
  assert.equal(key, "/h/.codex/hooks.json:pre_tool_use:0:0");
  assert.equal(codexHookKey("/p", "UserPromptSubmit", 1, 2), "/p:user_prompt_submit:1:2");
  assert.equal(codexHookKey("/p", "PostToolUse", 0, 0), "/p:post_tool_use:0:0");
  const toml = `[hooks.state."${key}"]\ntrusted_hash = "sha:1"\n\n[hooks.state."/p:post_tool_use:0:0"]\nenabled = false\n`;
  assert.deepEqual(codexHookStates(toml), { [key]: { trusted_hash: "sha:1" }, "/p:post_tool_use:0:0": { enabled: false } });
  assert.deepEqual(codexHookStates(""), {});
  assert.deepEqual(codexHookStates("[hooks]\nstate = 5\n"), {});
  assert.deepEqual(codexHookStates('[hooks.state]\n"k" = 5\n'), {}, "a non-table state entry is ignored");
});

// ---- wireCodex (filesystem) ------------------------------------------------------------------------

test("wireCodex refuses an ABSENT Codex (no binary on PATH, no config.toml/auth.json) and creates nothing", () => withHome((home) => {
  assert.throws(() => wire(home), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED" && /Codex was not found/.test(e.message));
  assert.equal(existsSync(join(home, ".codex")), false, "never creates ~/.codex for an absent Codex");
  mkdirSync(join(home, ".codex"));
  assert.throws(() => wire(home), (e) => e.code === "CAGIS_AGENT_NOT_INSTALLED", "an empty ~/.codex dir is not an installation");
  assert.deepEqual(readdirSync(join(home, ".codex")), []);
}));

test("wireCodex writes hooks.json only (config.toml byte-identical), and a re-run changes nothing", () => withHome((home) => {
  const toml = "# mine\nmodel = \"o4\"\n";
  const dir = installCodex(home, toml);
  const r = wire(home);
  assert.equal(r.changed, true);
  assert.equal(r.hooksPath, join(dir, "hooks.json"));
  assert.equal(r.configPath, join(dir, "config.toml"));
  assert.deepEqual(r.files, [r.hooksPath]);
  assert.equal(r.command, cmd("approval"));
  assert.deepEqual(r.commands, { approval: cmd("approval"), prompt: cmd("prompt"), output: cmd("output") });
  assert.equal(r.backup, null, "nothing to back up");
  assert.deepEqual(r.warnings, []);
  assert.equal(r.needsTrust, true, "a new user hook needs Codex's one-time trust review");
  assert.equal(readFileSync(join(dir, "config.toml"), "utf8"), toml, "config.toml never written");
  const text = readFileSync(r.hooksPath, "utf8");
  assert.equal(text, JSON.stringify({ hooks: PLAN }, null, 2) + "\n");
  const r2 = wire(home);
  assert.equal(r2.changed, false);
  assert.equal(readFileSync(r.hooksPath, "utf8"), text, "byte-identical on re-run");
  assert.equal(existsSync(r.hooksPath + ".pre-cagis.bak"), false);
}));

test("wireCodex: Codex installed only as a binary on PATH → creates the Codex home and wires it", () => withHome((home) => {
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), "#!/bin/sh\n");
  chmodSync(join(bin, "codex"), 0o755);
  const r = wire(home, { env: { PATH: bin } });
  assert.equal(r.changed, true);
  assert.ok(existsSync(join(home, ".codex", "hooks.json")));
  assert.equal(existsSync(join(home, ".codex", "config.toml")), false);
}));

test("wireCodex: auth.json alone counts as installed; CODEX_HOME is honoured", () => withHome((home) => {
  const ch = join(home, "elsewhere");
  mkdirSync(ch);
  writeFileSync(join(ch, "auth.json"), "{}");
  const r = wire(home, { env: { PATH: "", CODEX_HOME: ch } });
  assert.equal(r.hooksPath, join(ch, "hooks.json"));
  assert.ok(existsSync(join(ch, "hooks.json")));
  assert.equal(existsSync(join(home, ".codex")), false);
}));

test("wireCodex keeps the user's hooks, backs up the original ONCE, and replaces old CAGIS entries", () => withHome((home) => {
  const dir = installCodex(home);
  const original = JSON.stringify({ hooks: { PreToolUse: [OLD_GROUP, USER_GROUP] } }, null, 2);
  writeFileSync(join(dir, "hooks.json"), original);
  const r = wire(home);
  assert.equal(r.backup, join(dir, "hooks.json.pre-cagis.bak"));
  assert.equal(readFileSync(r.backup, "utf8"), original);
  const pre = readJson(r.hooksPath).hooks.PreToolUse;
  assert.deepEqual(pre, [PLAN.PreToolUse[0], USER_GROUP]);
  // A second wire with a different runtime path rewrites the file but never overwrites the pristine backup.
  const r2 = wire(home, { cliDir: "/other/cli" });
  assert.equal(r2.changed, true);
  assert.equal(readFileSync(r.backup, "utf8"), original);
  assert.match(readJson(r.hooksPath).hooks.PreToolUse[0].hooks[0].command, /\/other\/cli\/cagis-bin\.mjs/);
}));

test("wireCodex drops a top-level `_comment` (Codex ignores the whole file because of it) and says so", () => withHome((home) => {
  const dir = installCodex(home);
  const original = JSON.stringify({ _comment: "CAGIS template", hooks: { PreToolUse: [OLD_GROUP] } });
  writeFileSync(join(dir, "hooks.json"), original);
  const r = wire(home);
  assert.deepEqual(Object.keys(readJson(r.hooksPath)), ["hooks"]);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /_comment/);
  assert.match(r.warnings[0], /pre-cagis\.bak/);
  assert.equal(readFileSync(r.backup, "utf8"), original);
}));

test("wireCodex leaves an invalid or Codex-rejected hooks.json untouched and says how to fix it", () => withHome((home) => {
  const dir = installCodex(home);
  const hp = join(dir, "hooks.json");
  writeFileSync(hp, "{ not json,, ");
  assert.throws(() => wire(home), /hooks\.json is not valid JSON — left untouched/);
  assert.equal(readFileSync(hp, "utf8"), "{ not json,, ");
  const rejected = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: "no type" }] }] } });
  writeFileSync(hp, rejected);
  assert.throws(() => wire(home), /would be rejected by Codex .*"type" must be one of.*left untouched/);
  assert.equal(readFileSync(hp, "utf8"), rejected);
  assert.equal(existsSync(hp + ".pre-cagis.bak"), false);
  const many = JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{}, {}] }] } });
  writeFileSync(hp, many);
  assert.throws(() => wire(home), /and 1 more/);
}));

test("wireCodex reads a BOM-prefixed or empty hooks.json", () => withHome((home) => {
  const dir = installCodex(home);
  writeFileSync(join(dir, "hooks.json"), "\uFEFF" + JSON.stringify({ hooks: { Stop: [] } }));
  assert.deepEqual(Object.keys(readJson(wire(home).hooksPath).hooks), ["Stop", "PreToolUse", "UserPromptSubmit", "PostToolUse"]);
  writeFileSync(join(dir, "hooks.json"), "  \n");
  assert.deepEqual(readJson(wire(home).hooksPath), { hooks: PLAN });
}));

test("wireCodex reports (and never flips) an explicit hooks=false / codex_hooks=false", () => withHome((home) => {
  const toml = "[features]\ncodex_hooks = false\n";
  installCodex(home, toml);
  const r = wire(home);
  assert.equal(r.hooksDisabled, true);
  assert.match(r.warnings.join("\n"), /turned off .*codex_hooks = false.*left that setting alone/);
  assert.equal(readFileSync(r.configPath, "utf8"), toml);
}));

test("wireCodex binary mode wires `<binary> hook <name> --agent codex`", () => withHome((home) => {
  installCodex(home);
  const r = wire(home, { binaryPath: "/usr/local/bin/cagis" });
  assert.equal(r.commands.output, "'/usr/local/bin/cagis' hook output --agent codex");
}));

test("wireCodex: a trusted CAGIS hook whose declaration changes is recorded as stale (Codex shows it as modified)", () => withHome((home) => {
  const dir = installCodex(home);
  const hp = join(dir, "hooks.json");
  writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [OLD_GROUP] } }));
  const key = codexHookKey(hp, "PreToolUse", 0, 0);
  writeFileSync(join(dir, "config.toml"), `[hooks.state."${key}"]\ntrusted_hash = "sha256:old"\n`);
  const r = wire(home);
  assert.equal(r.needsTrust, true);
  assert.deepEqual(readStaleTrust(home), { [key]: "sha256:old" });
  assert.equal(readFileSync(join(dir, "config.toml"), "utf8").includes("sha256:old"), true, "never touches Codex's trust state");
  // Re-wiring the same declaration records nothing new and keeps the record.
  wire(home);
  assert.deepEqual(readStaleTrust(home), { [key]: "sha256:old" });
}));

test("wireCodex: a declaration that did not change keeps its trust (nothing recorded)", () => withHome((home) => {
  const dir = installCodex(home);
  const hp = join(dir, "hooks.json");
  writeFileSync(hp, JSON.stringify({ hooks: PLAN }));
  const key = codexHookKey(hp, "PreToolUse", 0, 0);
  writeFileSync(join(dir, "config.toml"), `[hooks.state."${key}"]\ntrusted_hash = "sha256:current"\n` +
    `[hooks.state."${codexHookKey(hp, "UserPromptSubmit", 0, 0)}"]\ntrusted_hash = "a"\n[hooks.state."${codexHookKey(hp, "PostToolUse", 0, 0)}"]\ntrusted_hash = "b"\n`);
  const r = wire(home);
  assert.equal(r.needsTrust, false);
  assert.deepEqual(readStaleTrust(home), {});
}));

// A user handler sharing the group with an OLD CAGIS handler (main's CAGIS_SOURCE form) forces a split: CAGIS's
// handler moves to a new group, the user's slides into a trusted slot. Every trusted key whose declaration a re-wire
// changes is a hook Codex stops running — that is invalidatesTrust, whatever slot CAGIS's new handler lands in.
test("wireCodex: splitting a TRUSTED shared group invalidates trust (CAGIS first or user first); a dry run writes nothing", () => withHome((home) => {
  const dir = installCodex(home);
  const hp = join(dir, "hooks.json");
  const mine = { type: "command", command: "/usr/local/bin/my-audit-hook", timeout: 5 };
  const old = OLD_GROUP.hooks[0];
  const trusted = `[hooks.state."${codexHookKey(hp, "PreToolUse", 0, 0)}"]\ntrusted_hash = "sha256:a"\n[hooks.state."${codexHookKey(hp, "PreToolUse", 0, 1)}"]\ntrusted_hash = "sha256:b"\n`;
  for (const hooks of [[old, mine], [mine, old]]) {
    const text = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks }] } });
    writeFileSync(hp, text);
    writeFileSync(join(dir, "config.toml"), trusted);
    const r = wire(home, { dryRun: true });
    assert.equal(r.invalidatesTrust, true, JSON.stringify(hooks));
    assert.equal(r.needsTrust, true, "CAGIS's gate lands at a key the user never trusted");
    assert.equal(readFileSync(hp, "utf8"), text, "dry run");
    assert.equal(existsSync(join(home, ".cagis", "codex-trust.json")), false);
  }
  // Untrusted, the same split invalidates nothing.
  writeFileSync(join(dir, "config.toml"), "");
  assert.equal(wire(home, { dryRun: true }).invalidatesTrust, false);
}));

test("wireCodex: an up-to-date CAGIS handler sharing its TRUSTED group with the user's is left alone — byte-identical, trust holds", () => withHome((home) => {
  const dir = installCodex(home);
  const hp = join(dir, "hooks.json");
  wire(home);
  const f = readJson(hp);
  f.hooks.PreToolUse[0].hooks.push({ type: "command", command: "/usr/local/bin/my-audit-hook", timeout: 5 });
  writeFileSync(hp, JSON.stringify(f, null, 2) + "\n");
  const text = readFileSync(hp, "utf8");
  writeFileSync(join(dir, "config.toml"), [["PreToolUse", 0, 0], ["PreToolUse", 0, 1], ["UserPromptSubmit", 0, 0], ["PostToolUse", 0, 0]]
    .map(([e, g, h]) => `[hooks.state."${codexHookKey(hp, e, g, h)}"]\ntrusted_hash = "sha256:${e}${g}${h}"\n`).join(""));
  const r = wire(home);
  assert.equal(r.changed, false);
  assert.equal(readFileSync(hp, "utf8"), text);
  assert.equal(r.needsTrust, false);
  assert.equal(r.invalidatesTrust, false);
  assert.deepEqual(readStaleTrust(home), {});
  // The user's handler FIRST and CAGIS's second: its trust key is <group>:1 — found there, still trusted.
  f.hooks.PreToolUse[0].hooks.reverse();
  writeFileSync(hp, JSON.stringify(f, null, 2) + "\n");
  const r2 = wire(home);
  assert.equal(r2.changed, false);
  assert.equal(r2.needsTrust, false, "the trust at pre_tool_use:0:1 is CAGIS's");
}));

// A group with no "hooks" list (Codex accepts it: it runs nothing) is kept where it is and skipped: CAGIS's trusted
// slot is still found after it.
test("wireCodex: a group with no hooks list before CAGIS's trusted shared group is skipped — trust holds, nothing changes", () => withHome((home) => {
  const dir = installCodex(home);
  const hp = join(dir, "hooks.json");
  wire(home);
  const f = readJson(hp);
  f.hooks.PreToolUse[0].hooks.push({ type: "command", command: "/usr/local/bin/my-audit-hook", timeout: 5 });
  f.hooks.PreToolUse.unshift({ matcher: "^x$" });
  writeFileSync(hp, JSON.stringify(f, null, 2) + "\n");
  const text = readFileSync(hp, "utf8");
  writeFileSync(join(dir, "config.toml"), [["PreToolUse", 1, 0], ["PreToolUse", 1, 1], ["UserPromptSubmit", 0, 0], ["PostToolUse", 0, 0]]
    .map(([e, g, h]) => `[hooks.state."${codexHookKey(hp, e, g, h)}"]\ntrusted_hash = "sha256:${e}${g}${h}"\n`).join(""));
  const r = wire(home);
  assert.deepEqual([r.changed, r.needsTrust, r.invalidatesTrust], [false, false, false]);
  assert.equal(readFileSync(hp, "utf8"), text);
}));

test("readStaleTrust tolerates a missing or corrupt record", () => withHome((home) => {
  assert.deepEqual(readStaleTrust(home), {});
  mkdirSync(join(home, ".cagis"));
  writeFileSync(join(home, ".cagis", "codex-trust.json"), "[1,2]");
  assert.deepEqual(readStaleTrust(home), {});
  writeFileSync(join(home, ".cagis", "codex-trust.json"), '{"k":"v","n":5}');
  assert.deepEqual(readStaleTrust(home), { k: "v" });
}));

// ---- the node runtime in the command: never a path the next node upgrade deletes ---------------------

function exe(path) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "#!/bin/sh\n"); chmodSync(path, 0o755); return path; }
const gateCommand = (hp) => readJson(hp).hooks.PreToolUse.at(-1).hooks[0].command;

test("wireCodex: a node reached through a PATH symlink (Homebrew) is written as the symlink, not the Cellar path", { skip: process.platform === "win32" }, () => withHome((home) => {
  installCodex(home);
  const real = exe(join(home, "Cellar", "node", "22.1.0", "bin", "node"));
  mkdirSync(join(home, "brew-bin"));
  symlinkSync(real, join(home, "brew-bin", "node"));
  const r = wireCodex({ home, env: { PATH: join(home, "brew-bin") }, cliDir: CLI, nodePath: real, platform: "linux" });
  const expected = codexCommand("approval", { cliDir: CLI, nodePath: join(home, "brew-bin", "node"), platform: "linux" });
  assert.equal(r.command, expected);
  assert.equal(gateCommand(r.hooksPath), expected);
  assert.equal(r.commands.output, codexCommand("output", { cliDir: CLI, nodePath: join(home, "brew-bin", "node"), platform: "linux" }));
}));

test("wireCodex: a re-wire from a different node keeps the still-valid wired runtime (declaration + trust unchanged)", { skip: process.platform === "win32" }, () => withHome((home) => {
  installCodex(home);
  const first = exe(join(home, "node-a", "node"));
  const second = exe(join(home, "node-b", "node"));
  const r1 = wire(home, { nodePath: first });
  assert.equal(r1.command, codexCommand("approval", { cliDir: CLI, nodePath: first, platform: "linux" }));
  const text = readFileSync(r1.hooksPath, "utf8");
  const r2 = wire(home, { nodePath: second }); // e.g. self-update running under another node
  assert.equal(r2.changed, false);
  assert.equal(readFileSync(r1.hooksPath, "utf8"), text);
  assert.equal(r2.needsTrust, r1.needsTrust);
  rmSync(first); // the wired node is gone → the re-wire repairs the command with the running node
  const r3 = wire(home, { nodePath: second });
  assert.equal(r3.changed, true);
  assert.equal(gateCommand(r3.hooksPath), codexCommand("approval", { cliDir: CLI, nodePath: second, platform: "linux" }));
}));

test("wireCodex: binary mode ignores the node runtime entirely", () => withHome((home) => {
  installCodex(home);
  const r = wire(home, { binaryPath: "/usr/local/bin/cagis" });
  assert.equal(r.command, "'/usr/local/bin/cagis' hook approval --agent codex");
}));

// ---- unwireCodex: remove only what CAGIS wrote -------------------------------------------------------

test("unwireCodex: strips CAGIS handlers from every event (old CAGIS_SOURCE form too), keeps the user's and the description", () => withHome((home) => {
  const dir = installCodex(home);
  const hp = join(dir, "hooks.json");
  const mixed = { matcher: "*", hooks: [{ type: "command", command: "node /audit.mjs" }, { type: "command", command: cmd("output") }] };
  const original = { description: "mine", hooks: { ...PLAN, PreToolUse: [USER_GROUP, OLD_GROUP, ...PLAN.PreToolUse], Stop: [mixed], SessionEnd: [] } };
  writeFileSync(hp, JSON.stringify(original));
  const r = unwireCodex({ home, env: NO_PATH, platform: "linux" });
  assert.equal(r.changed, true);
  assert.equal(r.removed, 5);
  assert.deepEqual(r.files, [hp]);
  assert.deepEqual(readJson(hp), { description: "mine", hooks: { PreToolUse: [USER_GROUP], Stop: [{ matcher: "*", hooks: [{ type: "command", command: "node /audit.mjs" }] }], SessionEnd: [] } });
  assert.equal(readFileSync(hp + ".pre-cagis.bak", "utf8"), JSON.stringify(original), "original backed up once");
  assert.deepEqual(unwireCodex({ home, env: NO_PATH, platform: "linux" }), { changed: false, files: [], removed: 0, hooksPath: hp });
}));

// A foreign tool that merely shares CAGIS's `<tool> hook <verb> --agent <x>` command shape is the user's hook.
test("wireCodex / unwireCodex: a `<tool> hook <verb> --agent <x>` look-alike is the user's — kept on wire and unwire", () => withHome((home) => {
  const dir = installCodex(home);
  const hp = join(dir, "hooks.json");
  const lookalike = { matcher: "^Bash$", hooks: [{ type: "command", command: "acme-guard hook pretool --agent codex" }] };
  assert.equal(isCagisHandler(lookalike.hooks[0]), false);
  writeFileSync(hp, JSON.stringify({ hooks: { PreToolUse: [lookalike] } }));
  wire(home);
  assert.deepEqual(readJson(hp).hooks.PreToolUse[0], lookalike, "wiring keeps it");
  unwireCodex({ home, env: NO_PATH, platform: "linux" });
  assert.deepEqual(readJson(hp).hooks, { PreToolUse: [lookalike] }, "unwire leaves only it");
}));

test("unwireCodex: no hooks.json (or an empty one) is a no-op that creates nothing", () => withHome((home) => {
  assert.deepEqual(unwireCodex({ home, env: NO_PATH, platform: "linux" }), { changed: false, files: [], removed: 0, hooksPath: join(home, ".codex", "hooks.json") });
  assert.equal(existsSync(join(home, ".codex")), false);
  const dir = installCodex(home);
  writeFileSync(join(dir, "hooks.json"), " \n");
  assert.equal(unwireCodex({ home, env: NO_PATH, platform: "linux" }).changed, false);
}));

test("unwireCodex: an invalid hooks.json is refused untouched", () => withHome((home) => {
  const dir = installCodex(home);
  writeFileSync(join(dir, "hooks.json"), "{ nope");
  assert.throws(() => unwireCodex({ home, env: NO_PATH, platform: "linux" }), /not valid JSON — left untouched/);
  writeFileSync(join(dir, "hooks.json"), "[]");
  assert.throws(() => unwireCodex({ home, env: NO_PATH, platform: "linux" }), /not a JSON object — left untouched/);
  assert.equal(readFileSync(join(dir, "hooks.json"), "utf8"), "[]");
}));
