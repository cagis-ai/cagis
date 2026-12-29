import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHooksConfig, expectedHookNames, wiredHookNames, missingManagedHooks, hookSkewNotice } from "./cagis.mjs";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const BIN = join(HOOKS_DIR, "cagis-bin.mjs");

// Drive the CLI (cagis.mjs) exactly as it ships: through cagis-bin's dispatch, in a child process
// under an ISOLATED, throwaway HOME so config/settings land in a temp dir and NEVER the real home.
// os.homedir() reads $HOME on POSIX (same pattern the existing cagis-bin.test.mjs relies on), so a
// fresh HOME fully sandboxes ~/.cagis and ~/.claude. Offline by construction: any URL we pass points
// at a dead port so no real network call escapes.
function makeHome() {
  return mkdtempSync(join(tmpdir(), "cagis-main-"));
}
function cli(argv, home, extraEnv = {}, input = "") {
  const r = spawnSync(process.execPath, [BIN, ...argv], {
    input, // "" → stdin closes immediately (non-interactive); pass answers to drive a forced prompt
    env: { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv },
    encoding: "utf8",
  });
  return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

// ASYNC child runner (merged from cagis-main-cov2.test.mjs) — required for the tests that stand up an
// in-process loopback server: with the synchronous spawnSync the parent's event loop is blocked while
// the child runs, so the server could never answer the child's fetch (deadlock). spawn keeps the parent
// loop live to serve the request. Kept alongside the sync cli() above because its behavior differs.
function cliAsync(argv, home, extraEnv = {}, input = "") {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...argv], {
      env: { ...process.env, HOME: home, USERPROFILE: home, ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end(input); // live pipe → readline sees the lines (a forced prompt reads them), then EOF
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// A loopback HTTP server that records every request and answers with a fixed status. Lets the
// child's real fetch() reach a live endpoint so the verified-OK / non-OK branches execute — no
// fetch stubbing needed and nothing leaves 127.0.0.1.
function startServer({ status = 200 } = {}) {
  return new Promise((resolve) => {
    const seen = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || "", body });
        res.writeHead(status, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, seen }));
  });
}
const stop = (server) => new Promise((res) => server.close(res));

// ---------------------------------------------------------------------------
// buildHooksConfig — shape + PARITY with plugin.json (the two must stay in sync)
// ---------------------------------------------------------------------------

test("buildHooksConfig registers exactly the plugin.json events, matchers and timeouts", () => {
  const { hooks } = buildHooksConfig({ cliDir: "/c" });
  const plugin = readJson(join(HOOKS_DIR, "..", ".claude-plugin", "plugin.json")).hooks;

  // Same set of hook events as the shipped plugin manifest.
  assert.deepEqual(Object.keys(hooks).sort(), Object.keys(plugin).sort());

  // Each event: same matcher(s) and same per-hook timeout as plugin.json (only the command binary
  // path differs — plugin uses ${CLAUDE_PLUGIN_ROOT}, settings.json uses the staged cli dir).
  for (const ev of Object.keys(plugin)) {
    assert.equal(hooks[ev].length, plugin[ev].length, `${ev}: entry count parity`);
    hooks[ev].forEach((entry, i) => {
      assert.equal(entry.matcher, plugin[ev][i].matcher, `${ev}[${i}] matcher parity`);
      assert.equal(entry.hooks[0].timeout, plugin[ev][i].hooks[0].timeout, `${ev}[${i}] timeout parity`);
      // command must dispatch through cagis-bin's `hook <name>` verb, same name as plugin.json
      const name = plugin[ev][i].hooks[0].command.match(/hook (\S+)$/)[1];
      assert.match(entry.hooks[0].command, new RegExp(`hook ${name}$`), `${ev}[${i}] hook name parity`);
    });
  }
});

test("buildHooksConfig: PostToolUse carries the two independent DLP + usage hooks", () => {
  const { hooks } = buildHooksConfig({ cliDir: "/c" });
  assert.equal(hooks.PostToolUse.length, 2);
  assert.equal(hooks.PostToolUse[0].hooks[0].command, 'node "/c/cagis-bin.mjs" hook output');
  assert.equal(hooks.PostToolUse[1].hooks[0].command, 'node "/c/cagis-bin.mjs" hook usage');
  assert.equal(hooks.PostToolUse[1].matcher, "Task|Skill|mcp__.*");
});

// ---------------------------------------------------------------------------
// help / dispatch default
// ---------------------------------------------------------------------------

test("`cagis help` and an unknown verb both print the help banner", () => {
  const home = makeHome();
  try {
    for (const argv of [["help"], ["totally-unknown-verb"], []]) {
      const r = cli(argv, home);
      assert.equal(r.code, 0);
      assert.match(r.stdout, /CAGIS CLI/);
      assert.match(r.stdout, /cagis install/);
      assert.match(r.stdout, /cagis config/);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// install — stages the CLI + writes settings.json hooks, offline (--no-config)
// ---------------------------------------------------------------------------

test("install --no-config: stages the cli, writes settings.json hooks pointing at the staged path", () => {
  const home = makeHome();
  try {
    const r = cli(["install", "--no-config"], home);
    assert.equal(r.code, 0, r.stderr);

    // CLI staged into ~/.cagis/cli (node mode copies the .mjs bundle there).
    const stagedBin = join(home, ".cagis", "cli", "cagis-bin.mjs");
    assert.ok(existsSync(stagedBin), "cagis-bin.mjs staged");
    assert.ok(existsSync(join(home, ".cagis", "cli", "cagis.mjs")), "cagis.mjs staged");

    // settings.json written with the full hook set, commands routed through the STAGED cagis-bin.
    const sp = join(home, ".claude", "settings.json");
    assert.ok(existsSync(sp), "settings.json written");
    const s = readJson(sp);
    assert.equal(s.hooks.PreToolUse[0].hooks[0].command, `node ${JSON.stringify(stagedBin)} hook approval`);
    assert.equal(s.hooks.SessionStart[0].hooks[0].command, `node ${JSON.stringify(stagedBin)} hook inventory`);
    assert.match(s.hooks.UserPromptSubmit[0].hooks[0].command, /hook prompt$/);

    // Single hook source: the plugin's own hooks are turned OFF, and no leftover MCP server.
    assert.equal(s.enabledPlugins["cagis@cagis"], false);
    assert.equal(s.disableAllHooks, false);
    assert.equal(s.mcpServers, undefined);

    // Non-interactive, no creds → it defers config with a clear next step (never blocks on a prompt).
    assert.match(r.stdout, /run 'cagis config'/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install is idempotent — running twice yields identical settings and never duplicates hooks", () => {
  const home = makeHome();
  try {
    const first = cli(["install", "--no-config"], home);
    assert.equal(first.code, 0, first.stderr);
    const sp = join(home, ".claude", "settings.json");
    const after1 = readFileSync(sp, "utf8");

    const second = cli(["install", "--no-config"], home);
    assert.equal(second.code, 0, second.stderr);
    const after2 = readFileSync(sp, "utf8");

    assert.equal(after2, after1, "settings.json byte-identical on re-run (idempotent)");

    const s = readJson(sp);
    assert.equal(s.hooks.PreToolUse.length, 1, "no duplicate PreToolUse entry");
    assert.equal(s.hooks.PostToolUse.length, 2, "PostToolUse still the two intended hooks");
    // enabledPlugins merged, not stacked
    assert.equal(Object.keys(s.enabledPlugins).filter((k) => k === "cagis@cagis").length, 1);

    // The pristine settings.json is backed up exactly once (created on the 2nd run, when a prior
    // settings.json existed and no backup did yet).
    assert.ok(existsSync(sp + ".pre-cagis.bak"), "backup created");
    assert.equal(readFileSync(sp + ".pre-cagis.bak", "utf8"), after1, "backup == the pre-existing settings");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install merges into an EXISTING settings.json — preserving unrelated keys", () => {
  const home = makeHome();
  try {
    const cdir = join(home, ".claude");
    mkdirSync(cdir, { recursive: true });
    const sp = join(cdir, "settings.json");
    writeFileSync(sp, JSON.stringify({ theme: "dark", env: { FOO: "bar" }, enabledPlugins: { "other@x": true } }, null, 2));

    const r = cli(["install", "--no-config"], home);
    assert.equal(r.code, 0, r.stderr);

    const s = readJson(sp);
    assert.equal(s.theme, "dark", "unrelated key preserved");
    assert.equal(s.env.FOO, "bar", "unrelated env preserved");
    assert.equal(s.enabledPlugins["other@x"], true, "other plugin flag preserved");
    assert.equal(s.enabledPlugins["cagis@cagis"], false, "cagis plugin disabled");
    assert.ok(s.hooks && s.hooks.PreToolUse, "hooks installed alongside existing config");
    // The user's original file was backed up before the first overwrite.
    assert.ok(existsSync(sp + ".pre-cagis.bak"), "pre-existing settings backed up");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install strips a stale wired MCP server so settings.json is the single source", () => {
  const home = makeHome();
  try {
    const cdir = join(home, ".claude");
    mkdirSync(cdir, { recursive: true });
    const sp = join(cdir, "settings.json");
    writeFileSync(sp, JSON.stringify({ mcpServers: { cagis: { command: "old" } } }));

    const r = cli(["install", "--no-config"], home);
    assert.equal(r.code, 0, r.stderr);
    const s = readJson(sp);
    // the only server was cagis → whole mcpServers key removed
    assert.equal(s.mcpServers, undefined, "stale cagis MCP server removed");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// install / config — token + apiBase persistence to ~/.cagis/config.json
// ---------------------------------------------------------------------------

test("install --url only saves apiBase (trailing slashes stripped), no token, exit 0", () => {
  const home = makeHome();
  try {
    const r = cli(["install", "--no-config", "--url", "http://127.0.0.1:1/cagis/api///"], home);
    assert.equal(r.code, 0, r.stderr);
    const cfg = readJson(join(home, ".cagis", "config.json"));
    assert.equal(cfg.apiBase, "http://127.0.0.1:1/cagis/api", "trailing slashes trimmed");
    assert.equal(cfg.token, undefined, "no token persisted from a url-only install");
    assert.match(r.stdout, /Server URL saved/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("config --url --token persists both (600), merges existing keys; dead server → verify fails, exit 1", () => {
  const home = makeHome();
  try {
    // Pre-seed a config with an unrelated key that must survive the merge.
    const cdir = join(home, ".cagis");
    mkdirSync(cdir, { recursive: true });
    const cfgPath = join(cdir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ keepMe: 42 }));

    const r = cli(["config", "--url", "http://127.0.0.1:1/x/", "--token", "cagis_secrettoken123"], home);
    // Non-interactive + unreachable server ⇒ verify fails ⇒ exit 1 (caller must know it's ungoverned).
    assert.equal(r.code, 1, r.stderr);

    const cfg = readJson(cfgPath);
    assert.equal(cfg.apiBase, "http://127.0.0.1:1/x", "apiBase stored, trailing slash trimmed");
    assert.equal(cfg.token, "cagis_secrettoken123", "token persisted verbatim");
    assert.equal(cfg.keepMe, 42, "existing config key merged, not clobbered");

    // Written private — never a world-readable window on the token.
    assert.equal(statSync(cfgPath).mode & 0o777, 0o600, "config.json is chmod 600");
    // Token value is not echoed in full to stdout (only a truncated prefix).
    assert.doesNotMatch(r.stdout, /cagis_secrettoken123/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install --url --token bridges into config and persists both (offline verify → exit 1)", () => {
  const home = makeHome();
  try {
    const r = cli(["install", "--url", "http://127.0.0.1:1/api/", "--token", "cagis_inlineTok"], home);
    assert.equal(r.code, 1, r.stderr); // offline verify fails, non-interactive → non-zero
    const cfg = readJson(join(home, ".cagis", "config.json"));
    assert.equal(cfg.apiBase, "http://127.0.0.1:1/api");
    assert.equal(cfg.token, "cagis_inlineTok");
    // still staged the cli + wrote settings hooks on the way through
    assert.ok(existsSync(join(home, ".claude", "settings.json")), "settings written before config bridge");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("config with NO token (non-interactive) refuses and leaves config unchanged", () => {
  const home = makeHome();
  try {
    const cdir = join(home, ".cagis");
    mkdirSync(cdir, { recursive: true });
    const cfgPath = join(cdir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ apiBase: "http://preexisting", token: "cagis_old" }));

    const r = cli(["config", "--url", "http://127.0.0.1:1/x"], home);
    assert.equal(r.code, 1, "non-interactive with no token → exit 1");
    assert.match(r.stderr, /No token provided/);
    // config file untouched (the error is raised BEFORE any write).
    assert.deepEqual(readJson(cfgPath), { apiBase: "http://preexisting", token: "cagis_old" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install with an already-configured token skips reconfig (keeps existing creds)", () => {
  const home = makeHome();
  try {
    const cdir = join(home, ".cagis");
    mkdirSync(cdir, { recursive: true });
    writeFileSync(join(cdir, "config.json"), JSON.stringify({ apiBase: "http://already", token: "cagis_present" }));

    const r = cli(["install"], home); // no --no-config, but a token already exists
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Already configured/);
    // creds untouched
    assert.deepEqual(readJson(join(cdir, "config.json")), { apiBase: "http://already", token: "cagis_present" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// status — reads config/settings/vault under the temp HOME
// ---------------------------------------------------------------------------

test("status reports server + token 'set' from config.json, and vault token counts", () => {
  const home = makeHome();
  try {
    const cdir = join(home, ".cagis");
    mkdirSync(join(cdir, "vault"), { recursive: true });
    writeFileSync(join(cdir, "config.json"), JSON.stringify({ apiBase: "http://server.example", token: "cagis_abcdefgh1234" }));
    // two tokenized secrets across a vault file → counted
    writeFileSync(join(cdir, "vault", "sess.json"), JSON.stringify({ "CGS_a": "x", "CGS_b": "y" }));

    const r = cli(["status"], home);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /CAGIS status/);
    assert.match(r.stdout, /server\s+: http:\/\/server\.example/);
    assert.match(r.stdout, /agent token\s+: set/);
    assert.match(r.stdout, /vault tokens\s+: 2/);
    assert.match(r.stdout, /telemetry\s+: off/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("status on a pristine machine reports '(not set)' server + token, all caps on", () => {
  const home = makeHome();
  try {
    const r = cli(["status"], home);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /server\s+: \(not set\)/);
    assert.match(r.stdout, /agent token\s+: \(not set\)/);
    assert.match(r.stdout, /vault tokens\s+: 0/);
    assert.match(r.stdout, /capabilities\s+: all on/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("status: a disabled capability is surfaced as 'off: <name>'", () => {
  const home = makeHome();
  try {
    const cdir = join(home, ".cagis");
    mkdirSync(cdir, { recursive: true });
    writeFileSync(join(cdir, "capabilities.json"), JSON.stringify({ dlp: true, approvals: false }));
    const r = cli(["status"], home);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /capabilities\s+: off: approvals/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ===========================================================================
// Second coverage pass (merged from cagis-main-cov2.test.mjs). Adds the branches the tests above
// missed: pluginVersion() resolution from installed_plugins.json (object + array shapes + corrupt
// fallback), install --codex (wireCodex success + its best-effort catch), and the config verified-OK
// path + registerEndpoint plus the non-OK (5xx) verify — the last two using the loopback startServer
// via the async cliAsync runner defined above.
// ---------------------------------------------------------------------------
// pluginVersion() — resolve the installed version from installed_plugins.json
// ---------------------------------------------------------------------------

test("status: plugin version resolves from installed_plugins.json (object entry)", () => {
  const home = makeHome();
  try {
    const pdir = join(home, ".claude", "plugins");
    mkdirSync(pdir, { recursive: true });
    writeFileSync(join(pdir, "installed_plugins.json"), JSON.stringify({ plugins: { "cagis@cagis": { version: "9.9.9" } } }));

    const r = cli(["status"], home);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /plugin version\s+: 9\.9\.9/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("status: plugin version resolves from installed_plugins.json (array entry → first element)", () => {
  const home = makeHome();
  try {
    const pdir = join(home, ".claude", "plugins");
    mkdirSync(pdir, { recursive: true });
    // Array shape (Array.isArray(v) branch) + a non-cagis key that must be skipped by the /cagis/i test.
    writeFileSync(
      join(pdir, "installed_plugins.json"),
      JSON.stringify({ plugins: { "other@x": [{ version: "1.0.0" }], "cagis@cagis": [{ version: "7.7.7" }] } }),
    );

    const r = cli(["status"], home);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /plugin version\s+: 7\.7\.7/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("status: a corrupt installed_plugins.json falls through to the bundled plugin.json version", () => {
  const home = makeHome();
  try {
    const pdir = join(home, ".claude", "plugins");
    mkdirSync(pdir, { recursive: true });
    writeFileSync(join(pdir, "installed_plugins.json"), "{ this is : not json ]");

    const r = cli(["status"], home);
    assert.equal(r.code, 0, r.stderr);
    // Falls back to the real bundled plugin.json (currently 2.0.0) — not "?" and not a crash.
    assert.match(r.stdout, /plugin version\s+: \d+\.\d+\.\d+/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// install --codex — wires ~/.codex/hooks.json only (never config.toml), skips an absent Codex, and its catch
// ---------------------------------------------------------------------------

// The child must not see a CODEX_HOME from the developer's shell, and must not find a real `codex` binary.
const NO_CODEX_ENV = { CODEX_HOME: "", PATH: "", CAGIS_CODEX_MANAGED_DIR: join(tmpdir(), "cagis-no-managed-codex-policy") };

test("install --codex --no-config: wires ~/.codex/hooks.json (gate + prompt + output), leaves config.toml alone, idempotent", () => {
  const home = makeHome();
  try {
    const cfgPath = join(home, ".codex", "config.toml");
    const hooksPath = join(home, ".codex", "hooks.json");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(cfgPath, 'model = "o4"\n'); // Codex is installed (its own config file exists)

    const r = cli(["install", "--codex", "--no-config"], home, NO_CODEX_ENV);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Wired Codex governance/);
    assert.match(r.stdout, /\/hooks/, "tells the user to trust the hooks in Codex");
    assert.doesNotMatch(r.stdout, /codex_hooks/);
    assert.equal(readFileSync(cfgPath, "utf8"), 'model = "o4"\n', "config.toml is never written");

    const hooks = readJson(hooksPath);
    assert.deepEqual(Object.keys(hooks), ["hooks"]);
    const pre = hooks.hooks.PreToolUse;
    assert.equal(pre.length, 1, "exactly one CAGIS Codex PreToolUse entry");
    assert.equal(pre[0].matcher, "^(Bash|apply_patch|mcp__.*)$");
    assert.equal(pre[0].hooks[0].onFailure, "block");
    assert.match(pre[0].hooks[0].command, /^'[^']*node[^']*' '[^']*cagis-bin\.mjs' hook approval --agent codex$/);
    assert.match(hooks.hooks.UserPromptSubmit[0].hooks[0].command, /hook prompt --agent codex$/);
    assert.match(hooks.hooks.PostToolUse[0].hooks[0].command, /hook output --agent codex$/);

    // Re-run → byte-identical (no stacking), and it says so.
    const before = readFileSync(hooksPath, "utf8");
    const r2 = cli(["install", "--codex", "--no-config"], home, NO_CODEX_ENV);
    assert.equal(r2.code, 0, r2.stderr);
    assert.match(r2.stdout, /already up to date/);
    assert.equal(readFileSync(hooksPath, "utf8"), before);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("install --codex: Codex not installed → a one-line skip, nothing created under ~/.codex, exit 0", () => {
  const home = makeHome();
  try {
    const r = cli(["install", "--codex", "--no-config"], home, NO_CODEX_ENV);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Codex was not found .*skipped/);
    assert.doesNotMatch(r.stdout, /Could not wire Codex/);
    assert.equal(existsSync(join(home, ".codex")), false);
    assert.ok(existsSync(join(home, ".claude", "settings.json")), "Claude Code is still wired");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Was "…with a warning (best-effort, not a failure)" and exit 0: a requested wiring that fails now makes the
// install exit non-zero with the reason on stderr (DESIGN §2.5) — the file is still left untouched.
test("install --codex: a hooks.json Codex cannot use is left untouched and the install FAILS (exit 1, reason on stderr)", () => {
  const home = makeHome();
  try {
    const cdir = join(home, ".codex");
    mkdirSync(cdir, { recursive: true });
    writeFileSync(join(cdir, "config.toml"), "");
    writeFileSync(join(cdir, "hooks.json"), "{ not json");

    const r = cli(["install", "--codex", "--no-config"], home, NO_CODEX_ENV);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /Could not wire Codex: .*not valid JSON/);
    assert.equal(readFileSync(join(cdir, "hooks.json"), "utf8"), "{ not json");
    assert.ok(existsSync(join(home, ".claude", "settings.json")), "settings.json still written");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// A wiring failure already set exit 1; the verified-config banner must not then claim the machine is governed.
test("install --codex --token: a FAILED wiring never prints 'CAGIS is governing this machine', even when the server verifies", async () => {
  const home = makeHome();
  const { server, port } = await startServer({ status: 200 });
  try {
    const cdir = join(home, ".codex");
    mkdirSync(cdir, { recursive: true });
    writeFileSync(join(cdir, "config.toml"), "");
    writeFileSync(join(cdir, "hooks.json"), "{ not json");
    const r = await cliAsync(["install", "--codex", "--no-otel", "--url", `http://127.0.0.1:${port}`, "--token", "cagis_wirefail_tok"], home, NO_CODEX_ENV);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stdout, /verified against the server/);
    assert.doesNotMatch(r.stdout, /CAGIS is governing this machine/);
    assert.match(r.stderr, /Could not wire Codex/);
    assert.match(r.stderr, /CAGIS is NOT governing everything on this machine — fix the wiring error\(s\) above, then re-run `cagis install`/);
  } finally {
    await stop(server);
    rmSync(home, { recursive: true, force: true });
  }
});

// A wiring that SUCCEEDED can still leave an agent ungoverned: Codex does not run new hooks until the user trusts
// them in /hooks. The banner must then say what is true — set up, not yet governing everything — and name the agent;
// it is a next step for the user, not a failed install (exit 0).
test("install --codex --token: an agent left needing trust qualifies the banner (named), never 'CAGIS is governing this machine'; exit 0", async () => {
  const home = makeHome();
  const { server, port } = await startServer({ status: 200 });
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), "");
    const r = await cliAsync(["install", "--codex", "--no-otel", "--url", `http://127.0.0.1:${port}`, "--token", "cagis_trust_tok"], home, NO_CODEX_ENV);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /verified against the server/);
    assert.doesNotMatch(r.stdout, /CAGIS is governing this machine/);
    assert.match(r.stdout, /CAGIS is set up, but not every agent is governed yet/);
    assert.match(r.stdout, /Codex: .*needs trust in Codex \(\/hooks\)/);
    assert.match(r.stdout, /`cagis agents`/);
  } finally {
    await stop(server);
    rmSync(home, { recursive: true, force: true });
  }
});

test("install --codex: warnings from wiring (an explicit hooks=false) are printed, the setting is not flipped", () => {
  const home = makeHome();
  try {
    const cdir = join(home, ".codex");
    mkdirSync(cdir, { recursive: true });
    writeFileSync(join(cdir, "config.toml"), "[features]\nhooks = false\n");
    const r = cli(["install", "--codex", "--no-config"], home, NO_CODEX_ENV);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /⚠ Codex hooks are turned off/);
    assert.equal(readFileSync(join(cdir, "config.toml"), "utf8"), "[features]\nhooks = false\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// config — verified-OK path + registerEndpoint (needs a reachable server)
// ---------------------------------------------------------------------------

test("config against a reachable server verifies, registers the endpoint, exits 0", async () => {
  const home = makeHome();
  const { server, port, seen } = await startServer({ status: 200 });
  try {
    const url = `http://127.0.0.1:${port}`;
    const r = await cliAsync(["config", "--url", url, "--token", "cagis_verifytok123"], home);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /verified against the server/);
    assert.match(r.stdout, /CAGIS is governing this machine/);
    assert.match(r.stdout, /Restart Claude Code/);

    // Verify hit /v1/capabilities, and the verified branch then registered via /v1/inventory.
    const paths = seen.map((s) => s.url);
    assert.ok(paths.includes("/v1/capabilities"), "capabilities verify call made");
    assert.ok(paths.includes("/v1/inventory"), "registerEndpoint inventory call made");
    // Both carried the bearer token.
    for (const s of seen) assert.equal(s.auth, "Bearer cagis_verifytok123", `${s.url} bearer`);
    // The inventory beacon posts device metadata only (no assets).
    const inv = JSON.parse(seen.find((s) => s.url === "/v1/inventory").body);
    assert.ok(inv.device && typeof inv.device.hostname === "string", "device metadata sent");
    assert.deepEqual(inv.assets, [], "no assets in the endpoint registration");

    // Config persisted with the verified creds.
    const cfg = readJson(join(home, ".cagis", "config.json"));
    assert.equal(cfg.apiBase, url);
    assert.equal(cfg.token, "cagis_verifytok123");
  } finally {
    await stop(server);
    rmSync(home, { recursive: true, force: true });
  }
});

test("config against a server that returns 5xx warns and exits 1 (non-interactive)", async () => {
  const home = makeHome();
  const { server, port, seen } = await startServer({ status: 503 });
  try {
    const url = `http://127.0.0.1:${port}`;
    const r = await cliAsync(["config", "--url", url, "--token", "cagis_badtok"], home);
    // Non-OK verify + non-interactive ⇒ the caller must learn the endpoint is NOT governed → exit 1.
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stdout, /server returned HTTP 503/);
    // It did NOT reach the verified branch, so no endpoint registration was attempted.
    assert.ok(!seen.some((s) => s.url === "/v1/inventory"), "no registration on a failed verify");
    // But the config was still written to disk before verification (server/token saved for retry).
    const cfg = readJson(join(home, ".cagis", "config.json"));
    assert.equal(cfg.token, "cagis_badtok");
  } finally {
    await stop(server);
    rmSync(home, { recursive: true, force: true });
  }
});

// ---- version-skew guard: SessionStart flags a stale install missing a managed hook ----------------
// Simulate a settings.json `hooks` block that wires only the given hook NAMES (a stale install drops the
// newer ones), built from the real buildHooksConfig so it mirrors production shape.
function wiredHooksFor(names) {
  const { hooks } = buildHooksConfig({ cliDir: "/x/.cagis/cli" });
  const out = {};
  for (const [ev, groups] of Object.entries(hooks)) {
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => { const m = h.command.match(/hook\s+([a-z-]+)/); return m && names.includes(m[1]); }) }))
      .filter((g) => g.hooks.length);
    if (kept.length) out[ev] = kept;
  }
  return out;
}

test("skew: expectedHookNames reflects the current managed hooks (incl. forensic/Stop)", () => {
  const names = expectedHookNames();
  for (const n of ["prompt", "approval", "output", "usage", "inventory", "session-end", "forensic"]) assert.ok(names.includes(n), `expected ${n}`);
});

test("skew: no drift when every managed hook is wired", () => {
  assert.deepEqual(missingManagedHooks(wiredHooksFor(expectedHookNames())), []);
});

test("skew: detects a stale install missing the Stop->forensic hook, with an actionable notice", () => {
  const stale = wiredHooksFor(["prompt", "approval", "output", "usage", "inventory", "session-end"]);
  assert.deepEqual(missingManagedHooks(stale), ["forensic"]);
  const notice = hookSkewNotice(missingManagedHooks(stale));
  assert.match(notice, /forensic/i);
  assert.match(notice, /cagis install/);
});

test("skew: wiredHookNames counts only CAGIS commands — a foreign hook can't mask a missing one", () => {
  const foreign = { Stop: [{ hooks: [{ type: "command", command: "node /some/other-tool.mjs run" }] }] };
  assert.deepEqual(wiredHookNames(foreign), []);
  assert.ok(missingManagedHooks(foreign).includes("forensic"));
});

test("skew: empty hooks → every managed hook missing; notice empty when nothing is missing", () => {
  assert.deepEqual(missingManagedHooks({}), expectedHookNames());
  assert.equal(hookSkewNotice([]), "");
});

// ---- binary-mode install + the interactive config prompt --------------------------------------------
// These exercise paths a plain node / non-TTY harness can't reach on its own: RUNNING_AS_BINARY (the Bun
// build) and the isTTY config prompt. Two small production seams make them testable without a compiled
// binary or a PTY: globalThis.Bun (faked via a --require preload) flips binary mode; CAGIS_SELF_EXE +
// CAGIS_BIN_DIRS redirect the binary/self path into a sandbox (never the real /usr/local/bin); and
// CAGIS_FORCE_TTY lets piped stdin drive the prompt.

test("install (interactive): CAGIS_FORCE_TTY drives the config prompt, answering each question as it appears", async () => {
  const home = makeHome();
  const child = spawn(process.execPath, [BIN, "install"], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CAGIS_FORCE_TTY: "1", CAGIS_BIN_DIRS: join(home, ".local", "bin") },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  // Answer each prompt only once it has printed — sidesteps the readline race where two piped lines
  // arrive together and the second question misses its line.
  const waitFor = (re) => new Promise((res) => { const t = () => (re.test(out) ? res() : setTimeout(t, 15)); t(); });
  try {
    await waitFor(/server URL/);
    child.stdin.write("http://127.0.0.1:1/api\n");
    await waitFor(/agent token/);
    child.stdin.write("cagis_interactive_token_0001\n");
    child.stdin.end();
    const code = await new Promise((res) => child.on("close", res));
    assert.equal(code, 0, out);
    const cfg = readJson(join(home, ".cagis", "config.json"));
    assert.equal(cfg.apiBase, "http://127.0.0.1:1/api", "answered URL saved");
    assert.equal(cfg.token, "cagis_interactive_token_0001", "answered token saved");
    assert.match(out, /couldn.t reach the server|HTTP/i); // dead port → verify catch, config still saved
  } finally { try { child.kill(); } catch { /* already gone */ } rmSync(home, { recursive: true, force: true }); }
});

// A --require preload that flips on binary mode (globalThis.Bun) before cagis.mjs loads.
function bunPreload(home) {
  const p = join(home, "fake-bun.cjs");
  writeFileSync(p, "globalThis.Bun = { version: 'test' };\n");
  return p;
}

test("install (binary mode): stabilizes the binary into a PATH dir and wires binary-mode commands", () => {
  const home = makeHome();
  try {
    const fakeBin = join(home, "cagis-fake-binary");
    writeFileSync(fakeBin, "#!/bin/sh\necho fake\n", { mode: 0o755 });
    const binDir = join(home, ".local", "bin"); // includes ".local" → also covers the PATH-hint branch
    const r = cli(["install", "--no-config"], home, {
      NODE_OPTIONS: `--require ${bunPreload(home)}`, CAGIS_SELF_EXE: fakeBin, CAGIS_BIN_DIRS: binDir,
    });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(existsSync(join(binDir, "cagis")), "binary staged on PATH");
    assert.match(r.stdout, /CAGIS binary:/);
    const cmd = readJson(join(home, ".claude", "settings.json")).hooks.SessionStart[0].hooks[0].command;
    assert.match(cmd, /cagis" hook inventory$/); // binary-mode command form
    assert.doesNotMatch(cmd, /^node /);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("install (binary mode): un-writable PATH dirs + a permanent self path → wire the current binary with a note", () => {
  const home = makeHome();
  try {
    const r = cli(["install", "--no-config"], home, {
      NODE_OPTIONS: `--require ${bunPreload(home)}`,
      CAGIS_SELF_EXE: "/opt/cagis/bin/cagis", // permanent (non-temp) → wire it, with a note
      CAGIS_BIN_DIRS: "/dev/null/nope",        // mkdir under a device → always fails
    });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr + r.stdout, /leaving the binary at \/opt\/cagis\/bin\/cagis/);
    assert.match(readJson(join(home, ".claude", "settings.json")).hooks.SessionStart[0].hooks[0].command, /^"\/opt\/cagis\/bin\/cagis" hook inventory$/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("install (binary mode): running from a temp dir with no writable PATH dir → refuses to wire (fails closed)", () => {
  const home = makeHome();
  try {
    const r = cli(["install", "--no-config"], home, {
      NODE_OPTIONS: `--require ${bunPreload(home)}`,
      CAGIS_SELF_EXE: "/tmp/cagis-install.abcd/cagis", // looks like the installer's temp dir
      CAGIS_BIN_DIRS: "/dev/null/nope",
    });
    assert.equal(r.code, 1, "aborts rather than wire a temp path");
    assert.match(r.stderr, /could not place the 'cagis' binary|Governance was NOT wired/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// ---- signed self-update: install pins the verifier key (bootstraps trust) --------------------------
import { generateKeyPairSync } from "node:crypto";

test("install pins the self-update key when a real ed25519 public key ships (via CAGIS_UPDATE_PUBKEY)", () => {
  const home = makeHome();
  try {
    const pub = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
    const r = cli(["install", "--no-config"], home, { CAGIS_UPDATE_PUBKEY: pub });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(join(home, ".cagis", "update-key.pub"), "utf8"), pub, "public key pinned outside the CLI bundle");
    assert.match(r.stdout, /pinned the self-update verification key/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("install pins the SHIPPED real key by default (no env) → self-update active out of the box", () => {
  const home = makeHome();
  try {
    const shipped = readFileSync(join(HOOKS_DIR, "update-key.pub"), "utf8"); // the real ed25519 key we now ship
    const r = cli(["install", "--no-config"], home); // no env → pinUpdateKey reads the shipped update-key.pub
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(join(home, ".cagis", "update-key.pub"), "utf8"), shipped, "shipped real key pinned outside the CLI bundle");
    assert.match(r.stdout, /pinned the self-update verification key/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("install pins NOTHING when the key is unparseable → auto-update stays inactive (fail-closed)", () => {
  const home = makeHome();
  try {
    // A comment-only / non-key value (the old placeholder shape) → pinUpdateKey's createPublicKey() throws,
    // so it refuses to pin and ~/.cagis/update-key.pub is never written — self-update stays inactive.
    const r = cli(["install", "--no-config"], home, { CAGIS_UPDATE_PUBKEY: "# not a public key\n" });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!existsSync(join(home, ".cagis", "update-key.pub")), "nothing pinned from an unparseable key");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// ---- zero-touch enrollment: selfHeal() from the marketplace-delivered plugin ------------------------
// selfHeal() reads module-scope HOME/CAGIS/DIR fixed at import time, so drive it in a CHILD process with
// HOME=temp (the module loads fresh there, DIR = the real plugin/hooks → "running from the plugin").
function runSelfHeal(home) {
  // writeSettingsHooks/pinUpdateKey console.log to stdout, so marker-delimit the result JSON and slice it out.
  const code = `import(${JSON.stringify(join(HOOKS_DIR, "cagis.mjs"))}).then((m) => process.stdout.write("@@R@@" + JSON.stringify(m.selfHeal())))`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8" });
  const out = r.stdout || "";
  const i = out.indexOf("@@R@@");
  return { code: r.status, res: i >= 0 ? JSON.parse(out.slice(i + 5)) : null, err: r.stderr || "", raw: out };
}

test("selfHeal() from the plugin auto-wires settings.json + pins the key (idempotent)", () => {
  const home = makeHome();
  try {
    const r = runSelfHeal(home);
    assert.equal(r.code, 0, r.err);
    assert.ok(r.res, `no result parsed; raw=${r.raw} err=${r.err}`);
    assert.equal(r.res.ranFromPlugin, true);
    assert.equal(r.res.enrolled, true, "wired settings.json on first run");
    assert.equal(r.res.keyPinned, true, "pinned the verifier key");
    const s = readJson(join(home, ".claude", "settings.json"));
    assert.ok(s.hooks && s.hooks.PreToolUse, "governance hooks auto-wired (CLI + desktop)");
    assert.equal(s.enabledPlugins["cagis@cagis"], false, "plugin disabled → single hook source");
    assert.ok(existsSync(join(home, ".cagis", "update-key.pub")), "verifier key pinned outside the bundle");
    // idempotent: a second run finds it already wired + pinned → no re-enroll
    const r2 = runSelfHeal(home).res;
    assert.equal(r2.enrolled, false, "already wired → no-op");
    assert.equal(r2.keyPinned, true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("SessionStart hook auto-enrolls when CAGIS_AUTO_ENROLL=1 (no manual `cagis install`)", () => {
  const home = makeHome();
  try {
    // Drive the real SessionStart hook via cagis-bin dispatch with a token + auto-enroll on. The API base
    // points at a dead port so the fire-and-forget network calls fail fast (best-effort; never block the hook).
    cli(["hook", "inventory"], home, { CAGIS_AUTO_ENROLL: "1", CAGIS_TOKEN: "cagis_x", CAGIS_API_BASE: "http://127.0.0.1:1/api" });
    const s = readJson(join(home, ".claude", "settings.json"));
    assert.ok(s.hooks && s.hooks.PreToolUse, "governance hooks auto-wired by the SessionStart hook");
    assert.equal(s.enabledPlugins["cagis@cagis"], false);
    assert.ok(existsSync(join(home, ".cagis", "update-key.pub")), "verifier key auto-pinned");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("SessionStart hook does NOT auto-modify settings when auto-enroll is off (opt-in only)", () => {
  const home = makeHome();
  try {
    cli(["hook", "inventory"], home, { CAGIS_TOKEN: "cagis_x", CAGIS_API_BASE: "http://127.0.0.1:1/api" }); // no CAGIS_AUTO_ENROLL
    const sp = join(home, ".claude", "settings.json");
    const s = existsSync(sp) ? readJson(sp) : {};
    assert.ok(!s.hooks || !s.hooks.PreToolUse, "no governance hooks auto-wired when auto-enroll is off");
    assert.ok(!existsSync(join(home, ".cagis", "update-key.pub")), "no key pinned when auto-enroll is off");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
