#!/usr/bin/env node
// cagis agents — READ-ONLY discovery of the AI coding agents installed on this machine and
// whether CAGIS governs each. Answers the CISO's "which agents run here, and are they under
// control?" (Numbat's `numbat agents`). No configuration required; reads only local config files
// and changes nothing.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import codexAdapter from "./agent-codex.mjs";

const loadJson = (p, dflt) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return dflt; } };

// Pure: given the detected local config, classify each known agent. Testable without the FS.
// env: { claudeInstalled, claudeSettings, claudePluginEnabled, codex } — `codex` is the Codex adapter's
// detect() result ({installed, governed, via, needsTrust, problems}); the adapter owns what "governed" means.
export function discoverAgents(env = {}) {
  const out = [];
  // Claude Code — governed when settings.json hooks reference the CAGIS approval hook (which
  // `cagis install` writes), or the cagis plugin is enabled.
  {
    const hooksStr = JSON.stringify((env.claudeSettings && env.claudeSettings.hooks) || {});
    const viaHooks = /cagis|claude-approval-hook/i.test(hooksStr);
    const gov = !!env.claudeInstalled && (viaHooks || !!env.claudePluginEnabled);
    out.push({ agent: "claude-code", installed: !!env.claudeInstalled, governed: gov, via: gov ? (viaHooks ? "settings.json hooks" : "plugin") : null });
  }
  // Codex — read defensively: only an explicit installed AND governed counts.
  {
    const c = env.codex && typeof env.codex === "object" ? env.codex : {};
    const installed = c.installed === true;
    const gov = installed && c.governed === true;
    const problems = Array.isArray(c.problems) ? c.problems.filter((p) => typeof p === "string") : [];
    out.push({ agent: "codex", installed, governed: gov, via: gov && typeof c.via === "string" ? c.via : null, needsTrust: c.needsTrust === true, problems });
  }
  return out;
}

// --- CLI ---
function detect() {
  const home = homedir();
  const claudeSettings = loadJson(join(home, ".claude", "settings.json"), {});
  const installed = loadJson(join(home, ".claude", "plugins", "installed_plugins.json"), {});
  const pluginPresent = Object.keys(installed.plugins || {}).some((k) => /cagis/i.test(k));
  return {
    claudeInstalled: existsSync(join(home, ".claude")),
    claudeSettings,
    claudePluginEnabled: pluginPresent && (claudeSettings.enabledPlugins || {})["cagis@cagis"] !== false,
    codex: codexAdapter.detect({ home }), // read-only; never throws
  };
}

function main() {
  const agents = discoverAgents(detect());
  console.log("CAGIS — AI coding agents on this machine\n");
  console.log("  agent          installed   governed by CAGIS");
  for (const a of agents) {
    const g = a.installed ? (a.governed ? `yes (${a.via})` : "NO — not gated") : "—";
    console.log(`  ${a.agent.padEnd(13)}  ${(a.installed ? "yes" : "no").padEnd(9)}  ${g}`);
    for (const p of a.problems || []) console.log(`      · ${p}`);
  }
  const ungoverned = agents.filter((a) => a.installed && !a.governed);
  if (ungoverned.length) {
    console.log(`\n⚠ ${ungoverned.length} installed agent(s) NOT governed: ${ungoverned.map((a) => a.agent).join(", ")}.`);
    console.log("  Claude Code → run 'cagis install'.  Codex → run 'cagis install --codex', then trust the hooks in Codex (/hooks); see plugin/adapters/codex/.");
  }
  console.log("\nRead-only: only local config was inspected; nothing was changed.");
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href)) main();
