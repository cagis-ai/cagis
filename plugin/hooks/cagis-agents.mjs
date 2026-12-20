#!/usr/bin/env node
// cagis agents — READ-ONLY discovery of the AI coding agents installed on this machine and whether CAGIS
// governs each. Answers the CISO's "which agents run here, and are they under control?". One row per agent
// in the registry (agent-registry.mjs): installed · governed by CAGIS · adapter status · problems. Needs no
// configuration; reads only local config files and changes nothing.
//
// "governed" is honest: a CAGIS pre-tool gate that the agent will actually run is wired (each adapter's
// detect() decides — e.g. Claude Code needs a sync PreToolUse gate covering Bash, Codex additionally needs the
// hooks trusted). A planned adapter never counts as governed.
//
// Dispatched by `cagis agents` as a CHILD PROCESS (never statically imported into the cagis-bin graph — a
// compiled binary would self-execute this file's main()).
import { homedir } from "node:os";
import { ADAPTERS, getAdapter } from "./agent-registry.mjs";
import { classifyClaude } from "./agent-claude.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// One adapter's detect() result → a row. Read defensively: only an explicit installed AND governed counts.
function toRow(id, d) {
  const c = isObj(d) ? d : {};
  const installed = c.installed === true;
  const governed = installed && c.governed === true && getAdapter(id)?.status !== "planned";
  const problems = Array.isArray(c.problems) ? c.problems.filter((p) => typeof p === "string") : [];
  return { agent: id, installed, governed, via: governed && typeof c.via === "string" ? c.via : null, needsTrust: c.needsTrust === true, problems };
}

// Pure: a row per registry adapter, in registry order. env.detected maps id → that adapter's detect() result.
// Legacy inputs are still accepted (and tested): claudeInstalled/claudeSettings/claudePluginEnabled are
// classified by the Claude Code adapter's rules; `codex` is the Codex adapter's detect() result.
export function discoverAgents(env = {}) {
  const detected = isObj(env.detected) ? env.detected : {};
  return Object.keys(ADAPTERS).map((id) => {
    let d = detected[id];
    if (d === undefined && id === "claude-code") {
      d = classifyClaude({ installed: env.claudeInstalled === true, settings: env.claudeSettings, pluginEnabled: env.claudePluginEnabled === true });
    }
    if (id === "codex" && env.codex !== undefined) d = env.codex;
    return toRow(id, d);
  });
}

function governedCell(r) {
  if (!r.installed) return "—";
  if (r.governed) return `yes (${r.via})`;
  if (getAdapter(r.agent)?.status === "planned") return "NO — not supported yet";
  if (r.needsTrust) return "needs trust";
  return "NO — not gated";
}

function advice(r) {
  const a = getAdapter(r.agent);
  const label = a?.label || r.agent;
  if (r.agent === "claude-code") return "Claude Code → run 'cagis install'.";
  if (r.agent === "codex") return "Codex → run 'cagis install --codex', then trust the hooks in Codex (/hooks); see plugin/adapters/codex/.";
  if (a?.status === "planned") return `${label} → not supported by this CAGIS version yet (adapter planned). To help build it, capture its hook payloads: cagis hook capture --agent ${r.agent} --event <event>.`;
  return `${label} → run 'cagis install --agent ${r.agent}'.`;
}

// Pure: the report printed by `cagis agents`.
export function formatAgents(rows) {
  const lines = ["CAGIS — AI coding agents on this machine", "", `  ${"agent".padEnd(13)}  ${"installed".padEnd(9)}  ${"governed by CAGIS".padEnd(28)}  status`];
  for (const r of rows) {
    const status = getAdapter(r.agent)?.status || "?";
    lines.push(`  ${r.agent.padEnd(13)}  ${(r.installed ? "yes" : "no").padEnd(9)}  ${governedCell(r).padEnd(28)}  ${status}`);
    for (const p of r.problems) lines.push(`      · ${p}`);
  }
  const ungoverned = rows.filter((r) => r.installed && !r.governed);
  if (ungoverned.length) {
    lines.push("", `⚠ ${ungoverned.length} installed agent(s) NOT governed: ${ungoverned.map((r) => r.agent).join(", ")}.`);
    for (const r of ungoverned) lines.push(`  ${advice(r)}`);
  }
  lines.push("", "Read-only: only local config was inspected; nothing was changed.");
  return lines.join("\n");
}

// --- CLI ---
function detectAll(home) {
  const detected = {};
  for (const a of Object.values(ADAPTERS)) {
    try { detected[a.id] = a.detect({ home }); } catch { detected[a.id] = { installed: false }; } // detect never throws; belt and braces
  }
  return detected;
}

function main() {
  const home = homedir();
  console.log(formatAgents(discoverAgents({ detected: detectAll(home) })));
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href)) main();
