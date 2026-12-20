import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverAgents } from "./cagis-agents.mjs";

const byAgent = (list) => Object.fromEntries(list.map((a) => [a.agent, a]));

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
    const plan = codexHookPlan((h) => codexCommand(h, { cliDir: join(home, ".cagis", "cli"), platform: "linux" }));
    writeFileSync(join(home, ".codex", "hooks.json"), JSON.stringify({ hooks: plan }));
    const script = join(dirname(fileURLToPath(import.meta.url)), "cagis-agents.mjs");
    const r = spawnSync(process.execPath, [script], { env: { HOME: home, USERPROFILE: home, CODEX_HOME: "", PATH: "" }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /codex\s+yes\s+NO — not gated/);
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
