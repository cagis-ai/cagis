// `cagis install` / `cagis unwire` across agents (DESIGN §2.5), driven exactly as shipped: through cagis-bin's
// dispatch in a child process with a throwaway HOME (never the real ~/.claude, ~/.codex or ~/.cagis), no
// CODEX_HOME from the developer's shell and an empty PATH (so no real `codex` binary is found).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ADAPTERS, AGENT_IDS } from "./agent-registry.mjs";
import { plannedAdapter } from "./adapter-kit.mjs";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const BIN = join(HOOKS_DIR, "cagis-bin.mjs");
// CAGIS_CODEX_MANAGED_DIR: a folder that never exists, so the machine's real /etc/codex policy cannot leak in.
const ISOLATED = { CODEX_HOME: "", PATH: "", CAGIS_INSTALL_TOKEN: "", CAGIS_TOKEN: "", CAGIS_UPDATE_PUBKEY: "# none\n", CAGIS_CODEX_MANAGED_DIR: join(tmpdir(), "cagis-no-managed-codex-policy") };

function cli(argv, home, extraEnv = {}) {
  const r = spawnSync(process.execPath, [BIN, ...argv], {
    input: "",
    env: { ...process.env, HOME: home, USERPROFILE: home, CAGIS_BIN_DIRS: join(home, ".local", "bin"), ...ISOLATED, ...extraEnv },
    encoding: "utf8",
  });
  return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}
function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "cagis-install-agents-"));
  try { return fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
}
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const settingsPath = (home) => join(home, ".claude", "settings.json");
const USER_PRE = { matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/my-audit.sh" }] };

// ---- Claude Code: merge, never replace ------------------------------------------------------------------

test("install keeps the user's own Claude Code hooks (was: settings.json `hooks` replaced wholesale)", () => withHome((home) => {
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(settingsPath(home), JSON.stringify({ hooks: { PreToolUse: [USER_PRE], Notification: [{ hooks: [{ type: "command", command: "say done" }] }] } }));
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  const s = readJson(settingsPath(home));
  assert.deepEqual(s.hooks.PreToolUse[0], USER_PRE);
  assert.match(s.hooks.PreToolUse[1].hooks[0].command, /cagis-bin\.mjs" hook approval$/);
  assert.equal(s.hooks.Notification[0].hooks[0].command, "say done");
}));

test("install refuses to overwrite a corrupt settings.json: exit 1, reason on stderr, file untouched", () => withHome((home) => {
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(settingsPath(home), "{ not json");
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Could not wire Claude Code: .*settings\.json is not valid JSON — left untouched/);
  assert.equal(readFileSync(settingsPath(home), "utf8"), "{ not json");
}));

// ---- other agents: --agent <id> (repeatable), --codex, --all-agents ------------------------------------

const configPath = (home) => join(home, ".cagis", "config.json");
const hooksJson = (home) => join(home, ".codex", "hooks.json");
function installCodex(home) {
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "config.toml"), 'model = "o4"\n');
}

test("install --agent codex: wires an installed Codex and remembers it in ~/.cagis/config.json (0600)", () => withHome((home) => {
  installCodex(home);
  const r = cli(["install", "--agent", "codex", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Wired Codex governance → .*hooks\.json/);
  assert.match(r.stdout, /deny-only/);
  assert.match(r.stdout, /run \/hooks/);
  assert.match(readFileSync(hooksJson(home), "utf8"), /hook approval --agent codex/);
  assert.deepEqual(readJson(configPath(home)).agents, ["codex"]);
  assert.equal(statSync(configPath(home)).mode & 0o777, 0o600);
}));

test("install: --codex and --agent=codex are the same request; a repeat is not stacked", () => withHome((home) => {
  installCodex(home);
  const r = cli(["install", "--codex", "--agent=codex", "--agent", "codex", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.match(/Wired Codex governance/g).length, 1);
  assert.deepEqual(readJson(configPath(home)).agents, ["codex"]);
}));

test("install --no-config (what self-update runs) re-wires every remembered agent, keeping the other config keys", () => withHome((home) => {
  installCodex(home);
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(configPath(home), JSON.stringify({ apiBase: "http://x", token: "cagis_t", agents: ["codex"] }));
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Wired Codex governance/);
  assert.match(readFileSync(hooksJson(home), "utf8"), /--agent codex/);
  assert.deepEqual(readJson(configPath(home)), { apiBase: "http://x", token: "cagis_t", agents: ["codex"] });
}));

// A machine that main wired for Codex (`CAGIS_SOURCE=codex …` gate, no `agents` in config.json): the self-update
// re-wire must migrate it — otherwise the old Bash-only gate stays forever (apply_patch and MCP never gated).
test("install --no-config migrates main-style Codex wiring found in hooks.json, and remembers codex", () => withHome((home) => {
  installCodex(home);
  const user = { matcher: "^Bash$", hooks: [{ type: "command", command: "node /my/own.mjs" }] };
  const old = { matcher: "^Bash$", hooks: [{ type: "command", command: 'CAGIS_SOURCE=codex node "$HOME/.cagis/cli/cagis-bin.mjs" hook approval', timeout: 30 }] };
  writeFileSync(hooksJson(home), JSON.stringify({ hooks: { PreToolUse: [user, old] } }));
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(configPath(home), JSON.stringify({ apiBase: "http://x", token: "cagis_t" }));
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Wired Codex governance/);
  const hooks = readJson(hooksJson(home)).hooks;
  assert.deepEqual(hooks.PreToolUse[0], user, "the user's own hook is kept");
  assert.equal(hooks.PreToolUse.length, 2, "the old gate is replaced, not stacked");
  assert.match(hooks.PreToolUse[1].hooks[0].command, /hook approval --agent codex$/);
  assert.doesNotMatch(JSON.stringify(hooks), /CAGIS_SOURCE=/);
  assert.ok(hooks.UserPromptSubmit && hooks.PostToolUse, "prompt + output DLP wired too");
  assert.deepEqual(readJson(configPath(home)), { apiBase: "http://x", token: "cagis_t", agents: ["codex"] });
}));

// Signed self-update re-wires with `install --no-config`, detached, its output discarded. Codex runs a changed user
// hook only after the user re-trusts it in /hooks, so migrating main's TRUSTED gate there would silently switch
// the CAGIS gate off. The legacy CAGIS_SOURCE=codex gate still works with this CLI: it is left as it is.
const trustedLegacy = (home) => {
  installCodex(home);
  const cmd = `CAGIS_SOURCE=codex node ${JSON.stringify(join(home, ".cagis", "cli", "cagis-bin.mjs"))} hook approval`;
  writeFileSync(hooksJson(home), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: cmd, timeout: 30 }] }] } }, null, 2) + "\n");
  writeFileSync(join(home, ".codex", "config.toml"), `model = "o4"\n\n[hooks.state."${hooksJson(home)}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:trusted-by-user"\n`);
  return readFileSync(hooksJson(home), "utf8");
};
const codexDetect = (home) => ADAPTERS.codex.detect({ home, env: { PATH: "" }, platform: process.platform, managedDir: ISOLATED.CAGIS_CODEX_MANAGED_DIR });

test("install --no-config (self-update) leaves main's TRUSTED Codex gate as it is — Codex stays governed", () => withHome((home) => {
  const before = trustedLegacy(home);
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(hooksJson(home), "utf8"), before, "hooks.json untouched: Codex keeps running the trusted gate");
  assert.equal(codexDetect(home).governed, true, JSON.stringify(codexDetect(home)));
  assert.equal(existsSync(join(home, ".cagis", "codex-trust.json")), false, "no trust was made stale");
  assert.doesNotMatch(r.stdout, /Wired Codex governance/);
  assert.match(r.stdout, /Codex: left the CAGIS hooks you trusted as they are[\s\S]*cagis install --agent codex/);
  assert.equal(existsSync(configPath(home)), false, "not remembered: nothing was wired");
  // Remembered (config.json `agents`) is just as silent on self-update: still left alone.
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(configPath(home), JSON.stringify({ agents: ["codex"] }));
  const again = cli(["install", "--no-config"], home);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(readFileSync(hooksJson(home), "utf8"), before);
  assert.deepEqual(readJson(configPath(home)).agents, ["codex"], "still remembered");
}));

// The user's own handler sharing CAGIS's TRUSTED PreToolUse group — main's legacy gate (CAGIS first or user first)
// or this CLI's own wiring. A re-wire that split the group would move CAGIS's gate to an untrusted key and the
// user's handler onto CAGIS's trusted one: both would stop running. The silent self-update path leaves it alone.
test("install --no-config (self-update) leaves a TRUSTED Codex group the user shares with the CAGIS gate as it is", () => withHome((home) => {
  installCodex(home);
  // A working legacy gate: its entry point is staged (detect checks it exists; install re-stages it anyway).
  mkdirSync(join(home, ".cagis", "cli"), { recursive: true });
  writeFileSync(join(home, ".cagis", "cli", "cagis-bin.mjs"), "");
  const legacy = { type: "command", command: `CAGIS_SOURCE=codex node ${JSON.stringify(join(home, ".cagis", "cli", "cagis-bin.mjs"))} hook approval`, timeout: 30 };
  const mine = { type: "command", command: "/usr/local/bin/my-audit-hook", timeout: 5 };
  // A fresh hash per call: the user trusting the declaration they see NOW (an older hash would read as stale).
  let n = 0;
  const trust = (keys) => { n++; writeFileSync(join(home, ".codex", "config.toml"), `model = "o4"\n` + keys.map(([e, g, h]) => `\n[hooks.state."${hooksJson(home)}:${e}:${g}:${h}"]\ntrusted_hash = "sha256:${n}${e}${g}${h}"\n`).join("")); };
  const cases = [["main, CAGIS first", [legacy, mine]], ["main, user first", [mine, legacy]]];
  for (const [why, hooks] of cases) {
    writeFileSync(hooksJson(home), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks }] } }, null, 2) + "\n");
    trust([["pre_tool_use", 0, 0], ["pre_tool_use", 0, 1]]);
    const before = readFileSync(hooksJson(home), "utf8");
    assert.equal(codexDetect(home).governed, true, why);
    const r = cli(["install", "--no-config"], home);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(hooksJson(home), "utf8"), before, `${why}: hooks.json untouched`);
    assert.equal(codexDetect(home).governed, true, `${why}: ${JSON.stringify(codexDetect(home))}`);
    assert.match(r.stdout, /Codex: left the CAGIS hooks you trusted as they are/, why);
    assert.doesNotMatch(r.stderr, /does not run the CAGIS hooks/, why);
  }
  // This CLI's own wiring (remembered), the user's handler appended to CAGIS's group, everything trusted.
  rmSync(hooksJson(home));
  const first = cli(["install", "--agent", "codex", "--no-config"], home);
  assert.equal(first.code, 0, first.stderr);
  const f = readJson(hooksJson(home));
  f.hooks.PreToolUse[0].hooks.push(mine);
  writeFileSync(hooksJson(home), JSON.stringify(f, null, 2) + "\n");
  trust([["pre_tool_use", 0, 0], ["pre_tool_use", 0, 1], ["user_prompt_submit", 0, 0], ["post_tool_use", 0, 0]]);
  const before = readFileSync(hooksJson(home), "utf8");
  assert.equal(codexDetect(home).governed, true, JSON.stringify(codexDetect(home)));
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(hooksJson(home), "utf8"), before, "native shared group: hooks.json untouched");
  assert.equal(codexDetect(home).governed, true, JSON.stringify(codexDetect(home)));
}));

// Main's binary-form gate, trusted, but the binary has since moved: Codex runs nothing (exit 127, on_failure
// Continue), so keeping it would leave Codex ungated for good. The silent re-wire replaces it and says to trust.
test("install --no-config (self-update) re-wires main's TRUSTED binary-form Codex gate whose binary is gone", () => withHome((home) => {
  installCodex(home);
  const gone = join(home, "moved-away", "cagis");
  const cmd = `CAGIS_SOURCE=codex ${JSON.stringify(gone)} hook approval`;
  writeFileSync(hooksJson(home), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: cmd, timeout: 30 }] }] } }, null, 2) + "\n");
  writeFileSync(join(home, ".codex", "config.toml"), `model = "o4"\n\n[hooks.state."${hooksJson(home)}:pre_tool_use:0:0"]\ntrusted_hash = "sha256:trusted-by-user"\n`);
  const before = codexDetect(home);
  assert.equal(before.governed, false, JSON.stringify(before));
  assert.ok(before.problems.some((p) => p.includes(`the cagis binary ${gone} no longer exists`)), JSON.stringify(before.problems));
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  const after = readFileSync(hooksJson(home), "utf8");
  assert.doesNotMatch(after, /CAGIS_SOURCE=codex/, "the dead gate was replaced");
  assert.match(after, /hook approval --agent codex/);
  assert.doesNotMatch(r.stdout, /left the CAGIS hooks you trusted as they are/);
  assert.equal(codexDetect(home).needsTrust, true, JSON.stringify(codexDetect(home)));
  assert.deepEqual(readJson(configPath(home)).agents, ["codex"], "remembered");
}));

test("install --codex (explicit, the user is there) does update main's trusted gate, and says to re-trust it", () => withHome((home) => {
  trustedLegacy(home);
  const r = cli(["install", "--codex", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(readFileSync(hooksJson(home), "utf8"), /hook approval --agent codex/);
  assert.match(r.stdout, /run \/hooks/);
  const d = codexDetect(home);
  assert.equal(d.needsTrust, true, JSON.stringify(d));
}));

test("install --no-config never adopts a hand-made CAGIS_SOURCE gate (another agent's, or a Codex shim): the user's entry stays", () => withHome((home) => {
  mkdirSync(join(home, ".cursor"), { recursive: true });
  const cursorFile = JSON.stringify({ version: 1, hooks: { beforeShellExecution: [{ command: "CAGIS_SOURCE=cursor CAGIS_DENY_ONLY=1 /usr/local/bin/my-cursor-shim hook approval" }] } }, null, 2);
  writeFileSync(join(home, ".cursor", "hooks.json"), cursorFile);
  installCodex(home);
  const codexFile = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: "CAGIS_SOURCE=codex /usr/local/bin/my-codex-shim hook approval" }] }] } }, null, 2);
  writeFileSync(hooksJson(home), codexFile);
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(join(home, ".cursor", "hooks.json"), "utf8"), cursorFile, "the user's Cursor shim is not replaced");
  assert.equal(readFileSync(hooksJson(home), "utf8"), codexFile, "the user's Codex shim is not replaced");
  assert.doesNotMatch(r.stdout, /Cursor|Codex/);
  assert.equal(existsSync(configPath(home)) && readJson(configPath(home)).agents !== undefined, false, "nothing remembered");
}));

test("install --no-config does NOT start wiring an installed Codex that holds no CAGIS hooks", () => withHome((home) => {
  installCodex(home);
  const user = { matcher: "^Bash$", hooks: [{ type: "command", command: "acme-guard hook pretool --agent codex" }] };
  writeFileSync(hooksJson(home), JSON.stringify({ hooks: { PreToolUse: [user] } }));
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /Codex/);
  assert.deepEqual(readJson(hooksJson(home)), { hooks: { PreToolUse: [user] } });
  assert.equal(existsSync(configPath(home)) ? readJson(configPath(home)).agents : undefined, undefined);
}));

test("install --agent codex with Codex absent: one-line skip, nothing created, not remembered, exit 0", () => withHome((home) => {
  const r = cli(["install", "--agent", "codex", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Codex was not found on this machine — skipped/);
  assert.equal(existsSync(join(home, ".codex")), false);
  assert.equal(existsSync(configPath(home)), false, "no config.json written just to remember nothing");
}));

test("install: a requested wiring that FAILS exits 1 with the reason (was: a warning and exit 0); still remembered", () => withHome((home) => {
  installCodex(home);
  writeFileSync(hooksJson(home), "{ not json");
  const r = cli(["install", "--agent", "codex", "--no-config"], home);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Could not wire Codex: .*not valid JSON — left untouched/);
  assert.match(r.stderr, /NOT governed/);
  assert.equal(readFileSync(hooksJson(home), "utf8"), "{ not json");
  assert.ok(existsSync(settingsPath(home)), "Claude Code is still wired");
  assert.deepEqual(readJson(configPath(home)).agents, ["codex"], "remembered, so the next install retries it");
}));

test("install: an unknown or empty --agent fails loudly (exit 1) and names the known ids; Claude is still wired", () => withHome((home) => {
  const unknown = cli(["install", "--agent", "bogus", "--no-config"], home);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /unknown agent 'bogus' \(known: claude-code, codex, /);
  assert.ok(existsSync(settingsPath(home)));
  const empty = cli(["install", "--agent", "--no-config"], home);
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /--agent needs an agent id/);
  const emptyEq = cli(["install", "--agent=", "--no-config"], home);
  assert.equal(emptyEq.code, 1);
  assert.equal(existsSync(configPath(home)), false);
}));

// Was part of the test above (cursor was a planned stub, so `--agent cursor` exited 1). Cursor is a beta
// adapter now and is wired like any supported agent; the planned refusal is pinned in-process below.
test("install --agent cursor: a BETA agent that is installed is wired into its own hooks.json and remembered", () => withHome((home) => {
  mkdirSync(join(home, ".cursor"), { recursive: true });
  const r = cli(["install", "--agent", "cursor", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Wired Cursor governance → .*\.cursor[\\/]hooks\.json/);
  assert.doesNotMatch(r.stdout + r.stderr, /not supported/);
  assert.match(readFileSync(join(home, ".cursor", "hooks.json"), "utf8"), /hook approval --agent cursor/);
  assert.deepEqual(readJson(configPath(home)).agents, ["cursor"]);
}));

test("install --agent claude-code is accepted (Claude Code is always wired) and not remembered as an extra agent", () => withHome((home) => {
  const r = cli(["install", "--agent", "claude-code", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(existsSync(settingsPath(home)));
  assert.equal(existsSync(configPath(home)), false);
}));

// Was: a bare ~/.cursor stood for "a planned agent that is installed" and --all-agents had to skip it. Cursor
// is beta now, so it IS wired. Which other agents count as installed also depends on machine-wide markers this
// test cannot isolate (e.g. /Applications/Kiro.app), so the exact list — and "never a planned one", "nothing
// installed" — are pinned in-process below with an injected adapter table.
test("install --all-agents: wires every supported (stable or beta) agent that is installed", () => withHome((home) => {
  mkdirSync(join(home, ".cursor"), { recursive: true }); // a beta agent that is installed
  installCodex(home);
  const r = cli(["install", "--all-agents", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Wired Codex governance/);
  assert.match(r.stdout, /Wired Cursor governance/);
  const agents = readJson(configPath(home)).agents;
  assert.ok(agents.includes("codex") && agents.includes("cursor"), JSON.stringify(agents));
  assert.deepEqual(agents, AGENT_IDS.filter((id) => agents.includes(id)), "remembered in registry order");
  assert.ok(agents.every((id) => id !== "claude-code" && ADAPTERS[id].status !== "planned"), JSON.stringify(agents));
}));

test("install: a hand-edited config.json `agents` is read defensively (junk ignored, every known agent re-wired)", () => withHome((home) => {
  installCodex(home);
  mkdirSync(join(home, ".cursor"), { recursive: true });
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(configPath(home), JSON.stringify({ agents: [5, "bogus", "cursor", "codex", null] }));
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Wired Codex governance/);
  assert.match(r.stdout, /Wired Cursor governance/);
  assert.match(r.stdout, /ignoring unknown agent 'bogus'/);
  assert.deepEqual(readJson(configPath(home)).agents, ["codex", "cursor"], "known ids kept in registry order, junk dropped");
  writeFileSync(configPath(home), JSON.stringify({ agents: "codex" }));
  rmSync(hooksJson(home)); // no CAGIS hooks left in Codex, so only `agents` could ask for a re-wire
  const r2 = cli(["install", "--no-config"], home);
  assert.equal(r2.code, 0, r2.stderr);
  assert.doesNotMatch(r2.stdout, /Codex/, "a non-array `agents` is ignored");
}));

// ---- cagis unwire <id> -------------------------------------------------------------------------------

test("unwire codex: removes only the CAGIS entries and forgets the agent (self-update will not re-wire it)", () => withHome((home) => {
  installCodex(home);
  const user = { matcher: "^Bash$", hooks: [{ type: "command", command: "node /my/own.mjs" }] };
  writeFileSync(hooksJson(home), JSON.stringify({ hooks: { PreToolUse: [user] } }));
  assert.equal(cli(["install", "--agent", "codex", "--no-config"], home).code, 0);
  const r = cli(["unwire", "codex"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Removed 3 CAGIS hook\(s\) from Codex → .*hooks\.json/);
  assert.deepEqual(readJson(hooksJson(home)), { hooks: { PreToolUse: [user] } });
  assert.deepEqual(readJson(configPath(home)).agents, []);
  const again = cli(["unwire", "codex"], home);
  assert.equal(again.code, 0);
  assert.match(again.stdout, /Codex: no CAGIS hooks to remove/);
  const rewire = cli(["install", "--no-config"], home);
  assert.doesNotMatch(rewire.stdout, /Codex/, "forgotten agents are not re-wired by install --no-config");
}));

test("unwire claude-code strips the CAGIS hooks from settings.json and says a later install re-adds them", () => withHome((home) => {
  assert.equal(cli(["install", "--no-config"], home).code, 0);
  const r = cli(["unwire", "claude-code"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Removed 7 CAGIS hook\(s\) from Claude Code/);
  assert.match(r.stdout, /cagis install/);
  assert.deepEqual(readJson(settingsPath(home)).hooks, {});
}));

test("unwire: usage errors, unknown ids and failures exit 1; an agent with nothing wired has nothing to remove", () => withHome((home) => {
  const none = cli(["unwire"], home);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /usage: cagis unwire <agent>/);
  const bogus = cli(["unwire", "bogus"], home);
  assert.equal(bogus.code, 1);
  assert.match(bogus.stderr, /unknown agent 'bogus'/);
  const nothing = cli(["uninstall-agent", "cursor"], home);
  assert.equal(nothing.code, 0, nothing.stderr);
  assert.match(nothing.stdout, /Cursor: no CAGIS hooks to remove/);
  installCodex(home);
  writeFileSync(hooksJson(home), "{ broken");
  const broken = cli(["unwire", "codex"], home);
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /Could not unwire Codex: .*not valid JSON/);
}));

test("help lists the multi-agent install flags and unwire", () => withHome((home) => {
  const r = cli(["help"], home);
  assert.match(r.stdout, /--agent <id>/);
  assert.match(r.stdout, /--all-agents/);
  assert.match(r.stdout, /cagis unwire <agent>/);
}));

test("install never overwrites a corrupt ~/.cagis/config.json to remember agents (warns; the wiring itself succeeded)", () => withHome((home) => {
  installCodex(home);
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(configPath(home), '{ "token": "cagis_t", oops');
  const r = cli(["install", "--agent", "codex", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Wired Codex governance/);
  assert.match(r.stderr, /config\.json is not valid JSON — not updated/);
  assert.equal(readFileSync(configPath(home), "utf8"), '{ "token": "cagis_t", oops');
}));

// ---- notices a re-wire nobody watched (self-update's detached `install --no-config`) -------------------------
// Self-update re-runs `install --no-config` detached, with its output discarded: "Codex does not run the CAGIS hooks
// until you trust them" went nowhere. An install whose output no terminal showed keeps those notices in
// ~/.cagis/pending-notices.json; the next SessionStart (Claude Code, or Codex) shows the ones still true — as a
// systemMessage, the user-facing field — and clears them.
const NOTICES = (home) => join(home, ".cagis", "pending-notices.json");
const trustAllCodex = (home) => {
  const hooks = readJson(hooksJson(home)).hooks;
  const keys = [];
  for (const [event, groups] of Object.entries(hooks)) {
    const label = event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
    groups.forEach((g, gi) => g.hooks.forEach((_h, hi) => keys.push(`${hooksJson(home)}:${label}:${gi}:${hi}`)));
  }
  writeFileSync(join(home, ".codex", "config.toml"), 'model = "o4"\n' + keys.map((k, i) => `\n[hooks.state."${k}"]\ntrusted_hash = "sha256:t${i}"\n`).join(""));
};
test("a needs-trust notice from an unwatched install is shown at the next SessionStart (Claude Code, then Codex) while it is true, once", () => withHome((home) => {
  installCodex(home);
  const r = cli(["install", "--codex", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  const saved = readJson(NOTICES(home));
  assert.deepEqual(saved.map((n) => [n.agent, n.kind]), [["codex", "needs-trust"]]);
  assert.match(saved[0].text, /Codex does not run the CAGIS hooks until you trust them in Codex \(\/hooks\)/);
  // Claude Code's SessionStart: one JSON object; the user-facing systemMessage names the agent and the step.
  const claude = cli(["hook", "inventory"], home);
  assert.equal(claude.code, 0, claude.stderr);
  const msg = JSON.parse(claude.stdout).systemMessage;
  assert.match(msg, /^CAGIS: .*Codex does not run the CAGIS hooks until you trust them in Codex \(\/hooks\)/);
  assert.equal(existsSync(NOTICES(home)), false, "shown once");
  assert.equal(JSON.parse(cli(["hook", "inventory"], home).stdout).systemMessage, undefined, "nothing pending: no message");
  // Codex's own SessionStart shows it too (systemMessage: a warning Codex shows the user).
  cli(["install", "--codex", "--no-config"], home);
  const codex = cli(["hook", "inventory", "--agent", "codex"], home);
  assert.match(JSON.parse(codex.stdout).systemMessage, /trust them in Codex \(\/hooks\)/);
  assert.equal(existsSync(NOTICES(home)), false);
  // A notice that is no longer true (the user trusted the hooks since) is dropped, not shown.
  cli(["install", "--codex", "--no-config"], home);
  assert.equal(existsSync(NOTICES(home)), true);
  trustAllCodex(home);
  assert.equal(codexDetect(home).governed, true, JSON.stringify(codexDetect(home)));
  assert.equal(cli(["hook", "inventory", "--agent", "codex"], home).stdout, "");
  assert.equal(existsSync(NOTICES(home)), false);
  // An install with nothing to report clears what an earlier one left.
  writeFileSync(NOTICES(home), JSON.stringify([{ agent: "codex", kind: "needs-trust", text: "old" }]));
  cli(["install", "--no-config"], home);
  assert.equal(existsSync(NOTICES(home)), false);
}));

// ---- planned adapters, in-process -----------------------------------------------------------------------
// The real registry ships no planned adapter today, but the install paths for one stay (future agents): a
// synthetic plannedAdapter is injected into wireAgents / agentsWiredOnMachine (cagis.mjs), never a real id.
// HOME is a throwaway dir set BEFORE cagis.mjs (which freezes it at import) is loaded.

const IN_PROCESS_HOME = mkdtempSync(join(tmpdir(), "cagis-install-planned-"));
process.env.HOME = IN_PROCESS_HOME;
process.env.USERPROFILE = IN_PROCESS_HOME;
after(() => rmSync(IN_PROCESS_HOME, { recursive: true, force: true }));
const { wireAgents, agentsWiredOnMachine, governanceGaps } = await import("./cagis.mjs");
const PLANNED = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent", paths: [".zz-planned"] });
mkdirSync(join(IN_PROCESS_HOME, ".zz-planned")); // the planned agent IS installed: it must still never be wired

// Run fn with console.log / console.error captured and process.exitCode restored afterwards.
function captured(fn) {
  const saved = { log: console.log, error: console.error, exitCode: process.exitCode };
  const out = [];
  const err = [];
  console.log = (...a) => out.push(a.join(" "));
  console.error = (...a) => err.push(a.join(" "));
  process.exitCode = undefined;
  try {
    const result = fn();
    return { result, out: out.join("\n"), err: err.join("\n"), exitCode: process.exitCode };
  } finally {
    console.log = saved.log;
    console.error = saved.error;
    process.exitCode = saved.exitCode;
  }
}
// A supported adapter that records its wiring, so a planned one beside it is provably never wired.
const fakeSupported = (calls) => ({
  id: "zz-fake", label: "Fake Agent", status: "beta",
  detect: () => ({ installed: true, governed: false, userWired: true, problems: [] }),
  wire: (ctx) => { calls.push(ctx); return { files: ["/fake/hooks.json"], changed: true }; },
});

test("wireAgents: a requested PLANNED agent fails loudly (exit 1), is not wired and not reported as wired", () => {
  const adapters = { "claude-code": ADAPTERS["claude-code"], "zz-planned": PLANNED };
  const r = captured(() => wireAgents({ requested: ["zz-planned"], adapters, home: IN_PROCESS_HOME, cliDir: "/c" }));
  assert.deepEqual(r.result, []);
  assert.equal(r.exitCode, 1);
  assert.match(r.err, /cagis install: Planned Test Agent \(zz-planned\) is not supported by this CAGIS version yet \(adapter planned\) — not wired\. See `cagis agents`\./);
  assert.doesNotMatch(r.out, /Wired/);
});

test("wireAgents: a remembered PLANNED agent is skipped with a note (no failure)", () => {
  const adapters = { "claude-code": ADAPTERS["claude-code"], "zz-planned": PLANNED };
  const r = captured(() => wireAgents({ persisted: ["zz-planned"], adapters, home: IN_PROCESS_HOME, cliDir: "/c" }));
  assert.deepEqual(r.result, []);
  assert.equal(r.exitCode, undefined);
  assert.match(r.out, /Note: Planned Test Agent is not supported by this CAGIS version yet — skipped\./);
  assert.equal(r.err, "");
});

test("wireAgents --all-agents: never wires an installed PLANNED agent; with nothing else installed it says so", () => {
  assert.equal(PLANNED.detect({ home: IN_PROCESS_HOME }).installed, true);
  const onlyPlanned = { "claude-code": ADAPTERS["claude-code"], "zz-planned": PLANNED };
  const none = captured(() => wireAgents({ all: true, adapters: onlyPlanned, home: IN_PROCESS_HOME, cliDir: "/c" }));
  assert.deepEqual(none.result, []);
  assert.equal(none.exitCode, undefined);
  assert.match(none.out, /--all-agents: no other supported agent is installed on this machine\./);
  assert.doesNotMatch(none.out + none.err, /Planned Test Agent/);
  // PLANNED.wire throws if called (that would be a loud wiring failure, exit 1): only the supported one is wired.
  const calls = [];
  const mixed = { ...onlyPlanned, "zz-fake": fakeSupported(calls) };
  const r = captured(() => wireAgents({ all: true, adapters: mixed, home: IN_PROCESS_HOME, cliDir: "/c" }));
  assert.deepEqual(r.result, ["zz-fake"]);
  assert.equal(r.exitCode, undefined, r.err);
  assert.match(r.out, /Wired Fake Agent governance → \/fake\/hooks\.json/);
  assert.deepEqual(calls.map((c) => [c.home, c.cliDir]), [[IN_PROCESS_HOME, "/c"]]);
});

// Was: any supported adapter whose detect().userWired was true — which adopted hand-made wiring (the README's DIY
// CAGIS_SOURCE recipe) on a detached self-update. Now only what a pre-adapter CAGIS installer wrote
// (adapter.legacyWiring) is discovered.
test("agentsWiredOnMachine: only an earlier CAGIS installer's wiring (legacyWiring) is discovered; never a PLANNED adapter, never hand-made wiring", () => {
  let consulted = 0;
  const planned = { ...PLANNED, detect: () => { consulted++; return { installed: true, userWired: true }; }, legacyWiring: () => { consulted++; return true; } };
  const legacy = { ...fakeSupported([]), id: "zz-legacy", legacyWiring: ({ home }) => home === IN_PROCESS_HOME };
  const throwing = { ...fakeSupported([]), id: "zz-throws", legacyWiring: () => { throw new Error("EIO"); } };
  const adapters = { "claude-code": ADAPTERS["claude-code"], "zz-planned": planned, "zz-fake": fakeSupported([]), "zz-legacy": legacy, "zz-throws": throwing };
  assert.deepEqual(agentsWiredOnMachine({ adapters, home: IN_PROCESS_HOME }), ["zz-legacy"], "zz-fake only has userWired (hand-made) wiring");
  assert.equal(consulted, 0);
});

test("wireAgents: a governed agent whose silent re-wire would need re-trust is left alone (remembered or discovered); an explicit request re-wires it", () => {
  const calls = [];
  const trusting = (governed, needs) => ({ ...fakeSupported(calls), id: "zz-trust", label: "Trusty", detect: () => ({ installed: true, governed, problems: [] }), rewireNeedsTrust: () => needs });
  for (const why of ["persisted", "discovered"]) {
    calls.length = 0;
    const r = captured(() => wireAgents({ [why]: ["zz-trust"], adapters: { "zz-trust": trusting(true, true) }, home: IN_PROCESS_HOME, cliDir: "/c" }));
    assert.deepEqual(r.result, [], why);
    assert.equal(calls.length, 0, `${why}: never wired`);
    assert.match(r.out, /Trusty: left the CAGIS hooks you trusted as they are[\s\S]*cagis install --agent zz-trust/);
  }
  for (const [adapter, why] of [[trusting(true, false), "a byte-identical re-wire keeps the trust"], [trusting(false, true), "not governed now: nothing to lose"]]) {
    calls.length = 0;
    const r = captured(() => wireAgents({ persisted: ["zz-trust"], adapters: { "zz-trust": adapter }, home: IN_PROCESS_HOME, cliDir: "/c" }));
    assert.deepEqual(r.result, ["zz-trust"], why);
    assert.equal(calls.length, 1, why);
  }
  for (const req of [{ requested: ["zz-trust"] }, { all: true }]) {
    calls.length = 0;
    const r = captured(() => wireAgents({ ...req, adapters: { "zz-trust": trusting(true, true) }, home: IN_PROCESS_HOME, cliDir: "/c" }));
    assert.deepEqual(r.result, ["zz-trust"], JSON.stringify(req));
  }
  const boom = { ...trusting(true, true), rewireNeedsTrust: () => { throw new Error("EIO"); } };
  calls.length = 0;
  assert.deepEqual(captured(() => wireAgents({ discovered: ["zz-trust"], adapters: { "zz-trust": boom }, home: IN_PROCESS_HOME, cliDir: "/c" })).result, ["zz-trust"], "a failing check does not block the re-wire");
  const planned = captured(() => wireAgents({ discovered: ["zz-planned"], adapters: { "zz-planned": PLANNED }, home: IN_PROCESS_HOME, cliDir: "/c" }));
  assert.match(planned.out, /Note: Planned Test Agent is not supported by this CAGIS version yet — skipped\./);
});

test("wireAgents: a re-wire that leaves the agent needing trust says so on stderr too (a governance gap)", () => {
  const needing = { ...fakeSupported([]), id: "zz-needs", label: "Needy", wire: () => ({ files: ["/f"], changed: true, needsTrust: true, nextSteps: ["Next: trust it"] }) };
  const r = captured(() => wireAgents({ requested: ["zz-needs"], adapters: { "zz-needs": needing }, home: IN_PROCESS_HOME, cliDir: "/c" }));
  assert.match(r.out, /Next: trust it/);
  assert.match(r.err, /Needy does not run the CAGIS hooks until you trust them in Needy \(\/hooks\) — until then it is NOT governed\./);
});

test("wireAgents: a wire that throws a non-Error still names the agent, says why, and fails the command (exit 1)", () => {
  const throwsText = { ...fakeSupported([]), id: "zz-text", label: "Texty", wire: () => { throw "hooks dir is read-only"; } }; // eslint-disable-line no-throw-literal
  const r = captured(() => wireAgents({ requested: ["zz-text"], adapters: { "zz-text": throwsText }, home: IN_PROCESS_HOME, cliDir: "/c" }));
  assert.deepEqual(r.result, ["zz-text"]);
  assert.equal(r.exitCode, 1);
  assert.match(r.err, /✖ Could not wire Texty: hooks dir is read-only\n {2}Texty is NOT governed by CAGIS until this is fixed/);
});

test("wireAgents: a wire result without a file list or warnings prints the wiring without crashing", () => {
  const bare = { ...fakeSupported([]), id: "zz-bare", label: "Bare", wire: () => ({ changed: false }) };
  const r = captured(() => wireAgents({ requested: ["zz-bare"], adapters: { "zz-bare": bare }, home: IN_PROCESS_HOME, cliDir: "/c" }));
  assert.deepEqual(r.result, ["zz-bare"]);
  assert.equal(r.exitCode, undefined);
  assert.match(r.out, /Wired Bare governance → {2}\(already up to date\)/);
});

// The install banner's qualifier: what keeps an agent CAGIS wired from being fully governed, named per agent.
test("governanceGaps: Claude Code + remembered agents that are installed but ungoverned, or governed with a problem", () => {
  const agent = (id, label, d) => ({ id, label, status: "beta", detect: typeof d === "function" ? d : () => d });
  const adapters = {
    "claude-code": agent("claude-code", "Claude Code", { installed: true, governed: true, problems: [] }),
    "zz-trust": agent("zz-trust", "Trusty", { installed: true, governed: false, problems: ["wired — needs trust (/hooks)"] }),
    "zz-open": agent("zz-open", "Opener", { installed: true, governed: true, problems: [null, " ", "the gate has no fail_closed:true"] }),
    "zz-bare": agent("zz-bare", "Bare", { installed: true, governed: false }),
    "zz-absent": agent("zz-absent", "Absent", { installed: false, governed: false, problems: ["not here"] }),
    "zz-throws": agent("zz-throws", "Thrower", () => { throw new Error("boom"); }),
    "zz-planned": PLANNED,
  };
  const cfg = { agents: ["zz-trust", "zz-open", "zz-bare", "zz-absent", "zz-throws", "zz-planned", "zz-unknown", "claude-code"] };
  assert.deepEqual(governanceGaps({ adapters, home: IN_PROCESS_HOME, cfg }), [
    "Trusty: wired — needs trust (/hooks)",
    "Opener: the gate has no fail_closed:true",
    "Bare: not governed — run `cagis agents` for details",
  ]);
  // Nothing remembered and Claude Code governed: no gap. Claude Code itself is always looked at.
  assert.deepEqual(governanceGaps({ adapters, home: IN_PROCESS_HOME, cfg: {} }), []);
  const claudeGone = { ...adapters, "claude-code": agent("claude-code", "Claude Code", { installed: true, governed: false, problems: ["the CAGIS approval gate cannot run"] }) };
  assert.deepEqual(governanceGaps({ adapters: claudeGone, home: IN_PROCESS_HOME, cfg: null }), ["Claude Code: the CAGIS approval gate cannot run"]);
});
