// `cagis install` / `cagis unwire` across agents (DESIGN §2.5), driven exactly as shipped: through cagis-bin's
// dispatch in a child process with a throwaway HOME (never the real ~/.claude, ~/.codex or ~/.cagis), no
// CODEX_HOME from the developer's shell and an empty PATH (so no real `codex` binary is found).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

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

test("install: an unknown, empty or planned --agent fails loudly (exit 1) and names the known ids; Claude is still wired", () => withHome((home) => {
  const unknown = cli(["install", "--agent", "bogus", "--no-config"], home);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /unknown agent 'bogus' \(known: claude-code, codex, /);
  assert.ok(existsSync(settingsPath(home)));
  const empty = cli(["install", "--agent", "--no-config"], home);
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /--agent needs an agent id/);
  const emptyEq = cli(["install", "--agent=", "--no-config"], home);
  assert.equal(emptyEq.code, 1);
  mkdirSync(join(home, ".cursor"), { recursive: true });
  const planned = cli(["install", "--agent", "cursor", "--no-config"], home);
  assert.equal(planned.code, 1);
  assert.match(planned.stderr, /Cursor \(cursor\) is not supported by this CAGIS version yet/);
  assert.equal(existsSync(configPath(home)), false);
}));

test("install --agent claude-code is accepted (Claude Code is always wired) and not remembered as an extra agent", () => withHome((home) => {
  const r = cli(["install", "--agent", "claude-code", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(existsSync(settingsPath(home)));
  assert.equal(existsSync(configPath(home)), false);
}));

test("install --all-agents: wires every supported agent that is installed, never a planned one", () => withHome((home) => {
  mkdirSync(join(home, ".cursor"), { recursive: true }); // a planned agent that is installed
  const none = cli(["install", "--all-agents", "--no-config"], home);
  assert.equal(none.code, 0, none.stderr);
  assert.doesNotMatch(none.stdout, /Codex|Cursor/);
  assert.match(none.stdout, /--all-agents: no other supported agent is installed/);
  installCodex(home);
  const r = cli(["install", "--all-agents", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Wired Codex governance/);
  assert.doesNotMatch(r.stdout + r.stderr, /Cursor/);
  assert.deepEqual(readJson(configPath(home)).agents, ["codex"]);
}));

test("install: a hand-edited config.json `agents` is read defensively (junk ignored, planned skipped with a note)", () => withHome((home) => {
  installCodex(home);
  mkdirSync(join(home, ".cagis"), { recursive: true });
  writeFileSync(configPath(home), JSON.stringify({ agents: [5, "bogus", "cursor", "codex", null] }));
  const r = cli(["install", "--no-config"], home);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Wired Codex governance/);
  assert.match(r.stdout, /ignoring unknown agent 'bogus'/);
  assert.match(r.stdout, /Cursor is not supported by this CAGIS version yet — skipped/);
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

test("unwire: usage errors, unknown ids and failures exit 1; a planned agent has nothing to remove", () => withHome((home) => {
  const none = cli(["unwire"], home);
  assert.equal(none.code, 1);
  assert.match(none.stderr, /usage: cagis unwire <agent>/);
  const bogus = cli(["unwire", "bogus"], home);
  assert.equal(bogus.code, 1);
  assert.match(bogus.stderr, /unknown agent 'bogus'/);
  const planned = cli(["uninstall-agent", "cursor"], home);
  assert.equal(planned.code, 0, planned.stderr);
  assert.match(planned.stdout, /Cursor: no CAGIS hooks to remove/);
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
