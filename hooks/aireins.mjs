#!/usr/bin/env node
// Reins CLI — one entrypoint for the local helpers.
//
//   aireins reveal RNS_xxxx            resolve DLP tokens to real values (--list, or stdin blob)
//   aireins otel on [--collector]      enable raw-body telemetry  (off to disable)
//   aireins sync                       re-run the SessionStart sync (inventory / policy / caps)
//   aireins status                     server, plugin version, telemetry, vault, capabilities
//   aireins install                    put an `aireins` command on your PATH
//   aireins help
//
// Subcommands delegate to the sibling scripts; `status`/`install` are handled here.

import { spawn, execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, chmodSync, mkdirSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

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
// command survives plugin-cache version bumps (re-run after an update to refresh).
function install() {
  const cli = join(AIREINS, "cli");
  mkdirSync(cli, { recursive: true });
  for (const f of readdirSync(DIR)) if (f.endsWith(".mjs")) copyFileSync(join(DIR, f), join(cli, f));
  try { copyFileSync(join(DIR, "..", ".claude-plugin", "plugin.json"), join(cli, "plugin.json")); } catch { /* version becomes "?" */ }
  const target = join(cli, "aireins.mjs");
  const shim = `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`;
  for (const dir of ["/usr/local/bin", join(HOME, ".local", "bin")]) {
    try {
      mkdirSync(dir, { recursive: true });
      const sp = join(dir, "aireins");
      writeFileSync(sp, shim);
      chmodSync(sp, 0o755);
      console.log(`Installed: 'aireins' → ${sp}`);
      console.log(`CLI staged in ${cli}`);
      if (dir.includes(".local")) console.log(`If 'aireins' isn't found, add to PATH:\n  echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc`);
      return;
    } catch { /* try next dir */ }
  }
  console.log(`Staged CLI in ${cli}. Couldn't write a PATH shim — add an alias instead:\n  alias aireins='node ${target}'`);
}

function help() {
  console.log("Reins CLI\n");
  console.log("  aireins reveal RNS_xxxx        resolve DLP tokens to real values (also --list, or pipe a blob)");
  console.log("  aireins otel on [--collector]  enable raw-body telemetry   (otel off to disable)");
  console.log("  aireins sync                   re-run the session sync (inventory / policy / capabilities)");
  console.log("  aireins status                 server, plugin version, telemetry, vault, capabilities");
  console.log("  aireins install                put an 'aireins' command on your PATH");
  console.log("  aireins help");
}

switch (cmd) {
  case "reveal": run("aireins-reveal.mjs", rest); break;
  case "otel": run("aireins-otel-setup.mjs", rest); break;
  case "sync": run("aireins-inventory.mjs", rest); break;
  case "status": status(); break;
  case "install": install(); break;
  default: help();
}
