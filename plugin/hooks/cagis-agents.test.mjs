import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverAgents, formatAgents, main as agentsMain } from "./cagis-agents.mjs";
import { ADAPTERS, AGENT_IDS } from "./agent-registry.mjs";
import { plannedAdapter } from "./adapter-kit.mjs";

const byAgent = (list) => Object.fromEntries(list.map((a) => [a.agent, a]));
// The real registry ships no planned adapter today; the planned rows ("not supported yet", the capture hint)
// stay for future agents and are exercised through a synthetic stub injected as the adapter table.
const PLANNED = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent" });
const WITH_PLANNED = { ...ADAPTERS, [PLANNED.id]: PLANNED };

test("claude-code: governed when settings.json hooks reference the CAGIS hook", () => {
  const a = byAgent(discoverAgents({ claudeInstalled: true, claudeSettings: { hooks: { PreToolUse: [{ hooks: [{ command: "node ~/.cagis/cli/claude-approval-hook-v2.mjs" }] }] } } }));
  assert.equal(a["claude-code"].installed, true);
  assert.equal(a["claude-code"].governed, true);
  assert.equal(a["claude-code"].via, "settings.json hooks");
});

test("claude-code: installed but NOT governed when no CAGIS hook", () => {
  const a = byAgent(discoverAgents({ claudeInstalled: true, claudeSettings: { hooks: { PreToolUse: [{ hooks: [{ command: "node other.mjs" }] }] } } }));
  assert.equal(a["claude-code"].governed, false);
  assert.equal(a["claude-code"].via, null);
});

test("claude-code: governed via an enabled plugin (no settings hooks)", () => {
  const a = byAgent(discoverAgents({ claudeInstalled: true, claudeSettings: {}, claudePluginEnabled: true }));
  assert.equal(a["claude-code"].governed, true);
  assert.equal(a["claude-code"].via, "plugin");
});

// The Codex row is the Codex adapter's detect() result (agent-codex.mjs owns what "governed" means: hooks on,
// a valid hooks.json, a CAGIS gate covering Bash, trusted or managed). Was: a loose regex over hooks.json.
test("codex: the row is the adapter's detect() result — governed, via, needsTrust and problems carried through", () => {
  const governed = byAgent(discoverAgents({ codex: { installed: true, governed: true, via: "hooks.json", needsTrust: false, problems: [] } }))["codex"];
  assert.deepEqual(governed, { agent: "codex", installed: true, governed: true, via: "hooks.json", needsTrust: false, problems: [] });
  const untrusted = byAgent(discoverAgents({ codex: { installed: true, governed: false, via: "hooks.json", needsTrust: true, problems: ["hooks.json: wired — needs trust in Codex (/hooks)"] } }))["codex"];
  assert.equal(untrusted.governed, false);
  assert.equal(untrusted.via, null, "via is only reported for a governed agent");
  assert.equal(untrusted.needsTrust, true);
  assert.deepEqual(untrusted.problems, ["hooks.json: wired — needs trust in Codex (/hooks)"]);
});

test("codex: a malformed detect result is read defensively (never governed unless installed AND governed are true)", () => {
  for (const codex of [null, "x", { governed: true }, { installed: true, governed: "yes", problems: "nope" }]) {
    const row = byAgent(discoverAgents({ codex }))["codex"];
    assert.equal(row.governed, false, JSON.stringify(codex));
    assert.ok(Array.isArray(row.problems));
  }
});

test("CLI (temp HOME, no CODEX_HOME, empty PATH): a wired-but-untrusted Codex is NOT governed and says why", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { codexHookPlan, codexCommand } = await import("./codex-wire.mjs");
  const home = mkdtempSync(join(tmpdir(), "cagis-agents-"));
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), "");
    mkdirSync(join(home, ".cagis", "cli"), { recursive: true }); // staged by install (detect checks the entry exists)
    writeFileSync(join(home, ".cagis", "cli", "cagis-bin.mjs"), "");
    const plan = codexHookPlan((h) => codexCommand(h, { cliDir: join(home, ".cagis", "cli"), platform: "linux" }));
    writeFileSync(join(home, ".codex", "hooks.json"), JSON.stringify({ hooks: plan }));
    const script = join(dirname(fileURLToPath(import.meta.url)), "cagis-bin.mjs"); // `cagis agents`, as a user runs it
    const r = spawnSync(process.execPath, [script, "agents"], { env: { HOME: home, USERPROFILE: home, CODEX_HOME: "", PATH: "", CAGIS_CODEX_MANAGED_DIR: join(home, "no-managed-policy") }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    // Was /codex\s+yes\s+NO — not gated/: the governed column now distinguishes "wired, waiting for trust".
    assert.match(r.stdout, /codex\s+yes\s+needs trust\s+stable/);
    assert.match(r.stdout, /needs trust in Codex \(\/hooks\)/);
    assert.match(r.stdout, /Codex → run 'cagis install --codex'/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("not installed → not governed, via null; empty env is null-safe", () => {
  const a = byAgent(discoverAgents({}));
  assert.equal(a["claude-code"].installed, false);
  assert.equal(a["claude-code"].governed, false);
  assert.equal(a["claude-code"].via, null);
  assert.equal(a["codex"].installed, false);
  assert.equal(a["codex"].governed, false);
});

// ---- over the registry (DESIGN §2.5): every adapter, honest "governed" ----------------------------------

test("one row per registry adapter, in registry order, each with the same shape", () => {
  const rows = discoverAgents({});
  assert.deepEqual(rows.map((r) => r.agent), [...AGENT_IDS]);
  for (const r of rows) assert.deepEqual(Object.keys(r), ["agent", "installed", "governed", "via", "needsTrust", "problems"]);
});

test("detected[id] feeds each row; a planned agent is never governed, whatever its detect says", () => {
  const rows = discoverAgents({ detected: {
    "zz-planned": { installed: true, governed: true, via: "x", problems: ["CAGIS does not support Planned Test Agent yet"] },
    cursor: { installed: true, governed: true, via: "~/.cursor/hooks.json", problems: [] },
    "gemini-cli": { installed: true },
    codex: { installed: true, governed: true, via: "hooks.json", needsTrust: false, problems: [] },
  } }, { adapters: WITH_PLANNED });
  assert.deepEqual(rows.map((r) => r.agent), Object.keys(WITH_PLANNED), "one row per adapter of the table, in its order");
  const a = byAgent(rows);
  assert.equal(a["zz-planned"].installed, true);
  assert.equal(a["zz-planned"].governed, false);
  assert.equal(a["zz-planned"].via, null);
  assert.deepEqual(a["zz-planned"].problems, ["CAGIS does not support Planned Test Agent yet"]);
  assert.equal(a.cursor.governed, true, "a beta adapter's detect() decides");
  assert.equal(a.cursor.via, "~/.cursor/hooks.json");
  assert.equal(a["gemini-cli"].governed, false);
  assert.equal(a.codex.governed, true, "detected.codex is used when there is no legacy `codex` key");
});

test("claude-code is honest: a CAGIS hook that is not a Bash-covering gate does not count as governed", () => {
  const onlyInventory = byAgent(discoverAgents({ claudeInstalled: true, claudeSettings: { hooks: { SessionStart: [{ hooks: [{ command: 'node "/h/.cagis/cli/cagis-bin.mjs" hook inventory' }] }] } } }));
  assert.equal(onlyInventory["claude-code"].governed, false, "was governed: any hook mentioning cagis counted");
  assert.match(onlyInventory["claude-code"].problems.join("\n"), /approval gate is not wired/);
  const off = byAgent(discoverAgents({ claudeInstalled: true, claudePluginEnabled: true, claudeSettings: { disableAllHooks: true } }));
  assert.equal(off["claude-code"].governed, false);
  const viaDetect = byAgent(discoverAgents({ claudeInstalled: false, detected: { "claude-code": { installed: true, governed: true, via: "plugin", problems: [] } } }));
  assert.equal(viaDetect["claude-code"].governed, true, "detected['claude-code'] wins over the legacy fields");
});

test("formatAgents: columns agent · installed · governed · status, problems under the row, advice per ungoverned agent", () => {
  const opts = { adapters: WITH_PLANNED };
  const rows = discoverAgents({ detected: {
    "claude-code": { installed: true, governed: true, via: "settings.json hooks", problems: [] },
    codex: { installed: true, governed: false, needsTrust: false, problems: ["no CAGIS gate in hooks.json"] },
    cursor: { installed: true, governed: false, problems: ["no CAGIS gate on Cursor's shell commands"] },
    "zz-planned": { installed: true, governed: false, problems: ["CAGIS does not support Planned Test Agent yet (adapter planned) — not governed"] },
  } }, opts);
  const out = formatAgents(rows, opts);
  assert.match(out, /agent\s+installed\s+governed by CAGIS\s+status/);
  assert.match(out, /claude-code\s+yes\s+yes \(settings\.json hooks\)\s+stable/);
  assert.match(out, /codex\s+yes\s+NO — not gated\s+stable\n\s+· no CAGIS gate in hooks\.json/);
  assert.match(out, /cursor\s+yes\s+NO — not gated\s+beta\n\s+· no CAGIS gate on Cursor's shell commands/);
  assert.match(out, /zz-planned\s+yes\s+NO — not supported yet\s+planned/);
  assert.match(out, /copilot\s+no\s+—\s+beta/);
  assert.match(out, /3 installed agent\(s\) NOT governed: codex, cursor, zz-planned/);
  assert.match(out, /Codex → run 'cagis install --codex'/);
  assert.match(out, /Cursor → run 'cagis install --agent cursor'\./);
  assert.match(out, /Planned Test Agent → not supported by this CAGIS version yet .*cagis hook capture --agent zz-planned/);
  assert.doesNotMatch(out, /Claude Code →/);
  assert.match(out, /Read-only/);
  const allGood = formatAgents(discoverAgents({ detected: { "claude-code": { installed: true, governed: true, via: "plugin", problems: [] } } }));
  assert.doesNotMatch(allGood, /NOT governed/);
  assert.doesNotMatch(allGood, /zz-planned/, "the real registry is the default table");
});

test("formatAgents: an ungoverned Claude Code, an untrusted Codex and a non-planned agent each get their own advice", () => {
  const rows = discoverAgents({ detected: {
    "claude-code": { installed: true, governed: false, problems: [] },
    codex: { installed: true, governed: false, needsTrust: true, problems: [] },
  } });
  rows.push({ agent: "future-agent", installed: true, governed: false, via: null, needsTrust: false, problems: [] });
  const out = formatAgents(rows);
  assert.match(out, /Claude Code → run 'cagis install'/);
  assert.match(out, /codex\s+yes\s+needs trust/);
  assert.match(out, /future-agent → run 'cagis install --agent future-agent'/);
});

// A managed (MDM) hooks.json governs without any user trust; requirements.toml can force hooks off. The CLI
// reads them from CAGIS_CODEX_MANAGED_DIR here, so the machine's real /etc/codex never leaks into the result.
test("CLI: a managed hooks.json governs Codex; requirements.toml turning hooks off un-governs it", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { codexHookPlan, codexCommand } = await import("./codex-wire.mjs");
  const hooksDir = dirname(fileURLToPath(import.meta.url));
  const home = mkdtempSync(join(tmpdir(), "cagis-agents-"));
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), "");
    const managed = join(home, "etc-codex");
    mkdirSync(managed);
    writeFileSync(join(managed, "hooks.json"), JSON.stringify({ hooks: codexHookPlan((h) => codexCommand(h, { cliDir: hooksDir, platform: "linux" })) }));
    const run = () => spawnSync(process.execPath, [join(hooksDir, "cagis-bin.mjs"), "agents"], { env: { HOME: home, USERPROFILE: home, CODEX_HOME: "", PATH: "", CAGIS_CODEX_MANAGED_DIR: managed }, encoding: "utf8" });
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /codex\s+yes\s+yes \(managed hooks\.json/);
    writeFileSync(join(managed, "requirements.toml"), "[features]\nhooks = false\n");
    const off = run();
    assert.match(off.stdout, /codex\s+yes\s+NO/);
    assert.match(off.stdout, /turned off by .*etc-codex.*requirements\.toml/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Was "a planned agent that is installed … with the capture hint" (cursor was a planned stub). Cursor is a beta
// adapter now; the planned row and its capture hint are pinned in-process above with a synthetic stub.
test("CLI: an installed beta agent with no CAGIS gate is listed as NOT governed, with its install advice", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const home = mkdtempSync(join(tmpdir(), "cagis-agents-"));
  try {
    mkdirSync(join(home, ".cursor"), { recursive: true });
    const script = join(dirname(fileURLToPath(import.meta.url)), "cagis-bin.mjs"); // `cagis agents`, as a user runs it
    const r = spawnSync(process.execPath, [script, "agents"], { env: { HOME: home, USERPROFILE: home, CODEX_HOME: "", PATH: "", CAGIS_CODEX_MANAGED_DIR: join(home, "no-managed-policy") }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /cursor\s+yes\s+NO — not gated\s+beta\n\s+· no CAGIS gate on Cursor's shell commands/);
    assert.match(r.stdout, /claude-code\s+no\s+—\s+stable/);
    assert.match(r.stdout, /Cursor → run 'cagis install --agent cursor'\./);
    assert.doesNotMatch(r.stdout, /not supported yet|cagis hook capture/, "no planned wording for a supported agent");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// `cagis agents` runs in-process (main is exported; the module never runs itself), so the compiled binary — where
// no .mjs file can be spawned — has it too. Importing the module prints nothing.
test("cagis-agents: main() prints the table; importing the module runs nothing", async () => {
  const lines = [];
  const saved = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try { agentsMain({ home: "/nonexistent-home-for-cagis-agents" }); } finally { console.log = saved; }
  assert.match(lines.join("\n"), /claude-code\s+no\s+—\s+stable/);
});
