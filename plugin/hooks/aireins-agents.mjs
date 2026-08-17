#!/usr/bin/env node
// aireins agents — READ-ONLY discovery of the AI coding agents installed on this machine and
// whether Reins governs each. Answers the CISO's "which agents run here, and are they under
// control?" (Numbat's `numbat agents`). No configuration required; reads only local config files
// and changes nothing.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { codexHooksEnabledInToml } from "./codex-wire.mjs";

const loadJson = (p, dflt) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return dflt; } };
const readText = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

// Pure: given the detected local config, classify each known agent. Testable without the FS.
// env: { claudeInstalled, claudeSettings, claudePluginEnabled, codexInstalled, codexHooks, codexHooksEnabled }
export function discoverAgents(env = {}) {
  const out = [];
  // Claude Code — governed when settings.json hooks reference the Reins approval hook (which
  // `aireins install` writes), or the aireins plugin is enabled.
  {
    const hooksStr = JSON.stringify((env.claudeSettings && env.claudeSettings.hooks) || {});
    const viaHooks = /aireins|claude-approval-hook/i.test(hooksStr);
    const gov = !!env.claudeInstalled && (viaHooks || !!env.claudePluginEnabled);
    out.push({ agent: "claude-code", installed: !!env.claudeInstalled, governed: gov, via: gov ? (viaHooks ? "settings.json hooks" : "plugin") : null });
  }
  // Codex — governed only when config.toml enables the hooks feature AND hooks.json routes a
  // PreToolUse hook to the Reins adapter.
  {
    const hooksStr = JSON.stringify(env.codexHooks || {});
    const viaHooks = /aireins|AIREINS_SOURCE=codex|claude-approval-hook/i.test(hooksStr);
    const gov = !!env.codexInstalled && !!env.codexHooksEnabled && viaHooks;
    out.push({ agent: "codex", installed: !!env.codexInstalled, governed: gov, via: gov ? "hooks.json" : null });
  }
  return out;
}

// --- CLI ---
function detect() {
  const home = homedir();
  const claudeSettings = loadJson(join(home, ".claude", "settings.json"), {});
  const installed = loadJson(join(home, ".claude", "plugins", "installed_plugins.json"), {});
  const pluginPresent = Object.keys(installed.plugins || {}).some((k) => /aireins/i.test(k));
  return {
    claudeInstalled: existsSync(join(home, ".claude")),
    claudeSettings,
    claudePluginEnabled: pluginPresent && (claudeSettings.enabledPlugins || {})["aireins@aireins"] !== false,
    codexInstalled: existsSync(join(home, ".codex")),
    codexHooks: loadJson(join(home, ".codex", "hooks.json"), {}),
    codexHooksEnabled: codexHooksEnabledInToml(readText(join(home, ".codex", "config.toml"))), // table-aware (matches wireCodex)
  };
}

function main() {
  const agents = discoverAgents(detect());
  console.log("Reins — AI coding agents on this machine\n");
  console.log("  agent          installed   governed by Reins");
  for (const a of agents) {
    const g = a.installed ? (a.governed ? `yes (${a.via})` : "NO — not gated") : "—";
    console.log(`  ${a.agent.padEnd(13)}  ${(a.installed ? "yes" : "no").padEnd(9)}  ${g}`);
  }
  const ungoverned = agents.filter((a) => a.installed && !a.governed);
  if (ungoverned.length) {
    console.log(`\n⚠ ${ungoverned.length} installed agent(s) NOT governed: ${ungoverned.map((a) => a.agent).join(", ")}.`);
    console.log("  Claude Code → run 'aireins install'.  Codex → see plugin/adapters/codex/.");
  }
  console.log("\nRead-only: only local config was inspected; nothing was changed.");
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href)) main();
