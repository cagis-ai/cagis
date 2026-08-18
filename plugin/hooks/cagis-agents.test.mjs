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

test("codex: governed only when the hooks feature is ON and hooks.json routes to CAGIS", () => {
  const cagis = { hooks: { PreToolUse: [{ command: "node ~/.cagis/cli/claude-approval-hook-v2.mjs", env: { CAGIS_SOURCE: "codex" } }] } };
  assert.equal(byAgent(discoverAgents({ codexInstalled: true, codexHooksEnabled: true, codexHooks: cagis }))["codex"].governed, true);
  assert.equal(byAgent(discoverAgents({ codexInstalled: true, codexHooksEnabled: false, codexHooks: cagis }))["codex"].governed, false); // feature off
  assert.equal(byAgent(discoverAgents({ codexInstalled: true, codexHooksEnabled: true, codexHooks: { hooks: { PreToolUse: [{ command: "node other.mjs" }] } } }))["codex"].governed, false); // not CAGIS
});

test("not installed → not governed, via null; empty env is null-safe", () => {
  const a = byAgent(discoverAgents({}));
  assert.equal(a["claude-code"].installed, false);
  assert.equal(a["claude-code"].governed, false);
  assert.equal(a["claude-code"].via, null);
  assert.equal(a["codex"].installed, false);
  assert.equal(a["codex"].governed, false);
});
