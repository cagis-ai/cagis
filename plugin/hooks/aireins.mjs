#!/usr/bin/env node
// Reins CLI — one entrypoint for the local helpers.
//
//   aireins reveal RNS_xxxx            resolve DLP tokens to real values (--list, or stdin blob)
//   aireins otel on [--collector]      enable raw-body telemetry  (off to disable)
//   aireins sync                       re-run the SessionStart sync (inventory / policy / caps)
//   aireins status                     server, plugin version, telemetry, vault, capabilities
//   aireins install                    full setup: stage CLI + write hooks/MCP into settings.json + config
//   aireins help
//
// Subcommands delegate to the sibling scripts; `status`/`install` are handled here.

import { spawn, execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, chmodSync, mkdirSync, copyFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";

const SELF = fileURLToPath(import.meta.url);
const DIR = dirname(SELF);
const HOME = homedir();
const AIREINS = join(HOME, ".aireins");
const [cmd, ...rest] = process.argv.slice(2);

const loadJson = (p, dflt) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return dflt; } };

// Delegate to a sibling script, inheriting stdio so stdin pipes and TTY output pass through.
function run(script, args) {
  const child = spawn(process.execPath, [join(DIR, script), ...args], { stdio: "inherit" });
  child.on("close", (code) => process.exit(code || 0));
}

// The ACTUAL installed plugin version (authoritative — from Claude Code's registry), so a stale
// staged CLI snapshot doesn't misreport. Falls back to the bundled/staged plugin.json.
function pluginVersion() {
  try {
    const ip = loadJson(join(HOME, ".claude", "plugins", "installed_plugins.json"), {});
    for (const [k, v] of Object.entries(ip.plugins || {})) {
      if (/aireins/i.test(k)) { const inst = Array.isArray(v) ? v[0] : v; if (inst && inst.version) return inst.version; }
    }
  } catch { /* fall through */ }
  return (loadJson(join(DIR, "..", ".claude-plugin", "plugin.json"), null) || loadJson(join(DIR, "plugin.json"), {})).version || "?";
}

function status() {
  const cfg = loadJson(join(AIREINS, "config.json"), {});
  const env = loadJson(join(HOME, ".claude", "settings.json"), {}).env || {};
  const version = pluginVersion();
  const caps = loadJson(join(AIREINS, "capabilities.json"), {});

  let vault = 0;
  try { for (const f of readdirSync(join(AIREINS, "vault"))) if (f.endsWith(".json")) vault += Object.keys(loadJson(join(AIREINS, "vault", f), {})).length; } catch { /* none */ }
  let collector = "not loaded";
  try { execFileSync("launchctl", ["list", "com.aireins.collector"], { stdio: "ignore" }); collector = "loaded"; } catch { /* not loaded */ }
  const off = Object.entries(caps).filter(([, v]) => v === false).map(([k]) => k);

  console.log("Reins status");
  console.log("  plugin version  :", version);
  console.log("  server          :", cfg.apiBase || env.AIREINS_API_BASE || "(not set)");
  console.log("  agent token     :", cfg.token || env.AIREINS_TOKEN ? "set" : "(not set)");
  console.log("  telemetry       :", env.CLAUDE_CODE_ENABLE_TELEMETRY === "1" ? `on → ${env.OTEL_EXPORTER_OTLP_ENDPOINT || "?"}` : "off");
  console.log("  collector daemon:", collector);
  console.log("  vault tokens    :", vault);
  console.log("  capabilities    :", off.length ? "off: " + off.join(", ") : "all on");
}

// Stage the whole bundle in a stable location and drop an `aireins` shim on PATH, so the
// command survives plugin-cache version bumps (re-run after an update to refresh). Then, unless
// already configured, offer to set the URL + token right away (one command instead of two).
async function install(args = []) {
  const cli = join(AIREINS, "cli");
  mkdirSync(cli, { recursive: true });
  for (const f of readdirSync(DIR)) if (f.endsWith(".mjs")) copyFileSync(join(DIR, f), join(cli, f));
  try { copyFileSync(join(DIR, "..", ".claude-plugin", "plugin.json"), join(cli, "plugin.json")); } catch { /* version becomes "?" */ }
  const target = join(cli, "aireins.mjs");
  const shim = `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`;
  let shimmed = false;
  for (const dir of ["/usr/local/bin", join(HOME, ".local", "bin")]) {
    try {
      mkdirSync(dir, { recursive: true });
      const sp = join(dir, "aireins");
      writeFileSync(sp, shim);
      chmodSync(sp, 0o755);
      console.log(`Installed: 'aireins' → ${sp}`);
      console.log(`CLI staged in ${cli}`);
      if (dir.includes(".local")) console.log(`If 'aireins' isn't found, add to PATH:\n  echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc`);
      shimmed = true;
      break;
    } catch { /* try next dir */ }
  }
  if (!shimmed) console.log(`Staged CLI in ${cli}. Couldn't write a PATH shim — add an alias instead:\n  alias aireins='node ${target}'`);

  // Register the hooks + MCP in settings.json — the part that actually governs CLI + desktop.
  try { writeSettingsHooks(); } catch (e) { console.log(`\n⚠ Could not write settings.json hooks: ${e?.message || e}`); }

  // Configure now (token + URL) unless it's already set, opted out, or non-interactive.
  const cfg = loadJson(join(AIREINS, "config.json"), {});
  if (cfg.token) { console.log(`\nAlready configured (server ${cfg.apiBase || "?"}). Run 'aireins config' to change it.`); return; }
  if (args.includes("--no-config") || !process.stdin.isTTY) { console.log("\nNext: run 'aireins config' to set your server URL + agent token."); return; }
  console.log("\nNot configured yet — let's set it up now (Ctrl-C to skip):");
  await configCmd([]); // prompts, writes ~/.aireins/config.json, verifies, then exits
}

// Register Reins' hooks + MCP directly in ~/.claude/settings.json, pointing at the staged
// self-loading scripts (~/.aireins/cli/*, which read ~/.aireins/config.json). This is what makes
// governance work in BOTH the CLI and the desktop Code tab (plugin-provided hooks don't run in the
// desktop app; settings.json hooks do). We also turn the plugin OFF so there's a single hook source
// (no double-prompts). Backs up settings.json first. Idempotent — safe to re-run after an update.
function writeSettingsHooks() {
  const cli = join(AIREINS, "cli");
  const sp = join(HOME, ".claude", "settings.json");
  const s = loadJson(sp, {});
  try { if (existsSync(sp)) copyFileSync(sp, sp + ".pre-aireins.bak"); } catch { /* best-effort */ }
  const cmd = (f) => `node ${JSON.stringify(join(cli, f))}`;
  s.hooks = {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: cmd("aireins-prompt-hook.mjs"), timeout: 15 }] }],
    PreToolUse: [{ matcher: "Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|Task|mcp__.*", hooks: [{ type: "command", command: cmd("claude-approval-hook-v2.mjs"), timeout: 600 }] }],
    PostToolUse: [{ matcher: "Bash|Read|WebFetch|Grep|Glob|NotebookRead|Task|mcp__.*", hooks: [{ type: "command", command: cmd("aireins-output-hook.mjs"), timeout: 30 }] }],
    Notification: [{ hooks: [{ type: "command", command: cmd("claude-notify-hook.mjs"), timeout: 15 }] }],
    SessionStart: [{ hooks: [{ type: "command", command: cmd("aireins-inventory.mjs"), timeout: 15 }] }],
    SessionEnd: [{ hooks: [{ type: "command", command: cmd("aireins-session-end.mjs"), timeout: 10 }] }],
  };
  s.mcpServers = { ...(s.mcpServers || {}), aireins: { command: "node", args: [join(cli, "aireins-ask-mcp.mjs")] } };
  s.enabledPlugins = { ...(s.enabledPlugins || {}), "aireins@aireins": false };
  if (typeof s.disableAllHooks === "undefined") s.disableAllHooks = false;
  mkdirSync(dirname(sp), { recursive: true });
  writeFileSync(sp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(sp, 0o600); } catch { /* best-effort */ }
  console.log("\nWrote hooks + MCP into ~/.claude/settings.json (backup: settings.json.pre-aireins.bak)");
  console.log("  → approval gate, DLP, inventory/sync, ask_human MCP — all via ~/.aireins/cli (self-loading)");
  console.log("  → disabled the plugin's own hooks so settings.json is the single source (CLI + desktop)");
}

// Interactive (or flag-driven) setup: write ~/.aireins/config.json with the server URL + agent
// token, which the hooks read as the source of truth (so the plugin works even if Claude Code's
// install prompt didn't fire). Verifies the token against the server before finishing.
async function configCmd(args) {
  const cfgPath = join(AIREINS, "config.json");
  const cfg = loadJson(cfgPath, {});
  const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  let url = flag("--url");
  let token = flag("--token");
  const defaultUrl = cfg.apiBase || "https://test-hrms.setupinsaudi.com/aireins/api";
  if (url === undefined || token === undefined) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    if (url === undefined) url = (await rl.question(`Reins server URL [${defaultUrl}]: `)).trim() || defaultUrl;
    if (token === undefined) token = (await rl.question("Reins agent token (Dashboard → My Agent → Generate token): ")).trim();
    rl.close();
  }
  url = String(url || defaultUrl).replace(/\/+$/, "");
  if (!token) { console.error("No token provided — config unchanged."); process.exit(1); }
  mkdirSync(AIREINS, { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, apiBase: url, token }, null, 2));
  try { chmodSync(cfgPath, 0o600); } catch { /* best-effort */ }
  console.log(`\nSaved ${cfgPath} (chmod 600)`);
  console.log(`  server : ${url}`);
  console.log(`  token  : set (${token.slice(0, 8)}…)`);
  try {
    const r = await fetch(`${url}/v1/capabilities`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
    console.log(r.ok ? "  ✓ verified against the server." : `  ⚠ server returned HTTP ${r.status} — double-check the token/URL.`);
  } catch (e) { console.log(`  ⚠ couldn't reach the server: ${String(e?.message || e)}`); }
  console.log("\nRestart Claude Code so the hooks pick this up.");
  process.exit(0);
}

function help() {
  console.log("Reins CLI\n");
  console.log("  aireins config                 set your server URL + agent token (interactive; also --url/--token)");
  console.log("  aireins reveal RNS_xxxx        resolve DLP tokens to real values (also --list, or pipe a blob)");
  console.log("  aireins scan [--case DIR]      read-only forensic scan of past agent transcripts (threats + DLP; --case writes a tamper-evident bundle)");
  console.log("  aireins agents                 list AI agents on this machine + whether Reins governs each");
  console.log("  aireins otel on [--collector]  enable raw-body telemetry   (otel off to disable)");
  console.log("  aireins sync                   re-run the session sync (inventory / policy / capabilities)");
  console.log("  aireins status                 server, plugin version, telemetry, vault, capabilities");
  console.log("  aireins install                full setup: stage CLI on PATH + write hooks/MCP to settings.json + set URL/token (--no-config to skip)");
  console.log("  aireins help");
}

switch (cmd) {
  case "config": configCmd(rest); break;
  case "reveal": run("aireins-reveal.mjs", rest); break;
  case "scan": run("aireins-scan.mjs", rest); break;
  case "agents": run("aireins-agents.mjs", rest); break;
  case "otel": run("aireins-otel-setup.mjs", rest); break;
  case "sync": run("aireins-inventory.mjs", rest); break;
  case "status": status(); break;
  case "install": install(rest); break;
  default: help();
}
