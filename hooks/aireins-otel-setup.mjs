#!/usr/bin/env node
// Reins OTEL collector setup — turnkey enable/disable of the zero-egress raw-body DLP audit.
//
//   node aireins-otel-setup.mjs on    # enable: install collector, wire env, load daemon
//   node aireins-otel-setup.mjs off   # disable: stop daemon, remove env
//
// "on" does three things:
//   1. Copies the collector + detectors into ~/.aireins/ (a stable path for the daemon).
//   2. Merges the OTEL env into ~/.claude/settings.json (base endpoint → the local collector;
//      NO agent token in settings.json — the collector authenticates from ~/.aireins/config.json).
//   3. Installs + loads a launchd agent (com.aireins.collector) that runs the collector.
// Restart Claude Code afterwards for the telemetry env to take effect.
//
// Flags: --no-load (skip launchctl, for testing). Honors $HOME for sandboxed runs.

import { readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const HOME = homedir();
const SELF = dirname(fileURLToPath(import.meta.url));
const AIREINS = join(HOME, ".aireins");
const SETTINGS = join(HOME, ".claude", "settings.json");
const PLIST = join(HOME, "Library", "LaunchAgents", "com.aireins.collector.plist");
const LABEL = "com.aireins.collector";
const COLLECTOR = join(AIREINS, "aireins-otel-collector.mjs");

const PORT = process.env.AIREINS_COLLECTOR_PORT || "4318";
// Base endpoint → Claude Code appends /v1/logs and /v1/metrics, both hitting the local collector.
const OTEL_ENV = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_LOGS_EXPORTER: "otlp",
  OTEL_METRICS_EXPORTER: "otlp",
  OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
  OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${PORT}`,
  OTEL_LOG_RAW_API_BODIES: "1",
};

const args = process.argv.slice(2);
const mode = args.find((a) => a === "on" || a === "off") || "on";
const noLoad = args.includes("--no-load");

function readJson(p) { try { return JSON.parse(readFileSync(p, "utf8")) || {}; } catch { return {}; } }
function writeJson(p, obj) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(obj, null, 2) + "\n"); }
function tryExec(file, argv) { try { execFileSync(file, argv, { stdio: "ignore" }); return true; } catch { return false; } }

function plistXml(nodeBin) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${COLLECTOR}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>AIREINS_COLLECTOR_PORT</key><string>${PORT}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${join(AIREINS, "collector.log")}</string>
  <key>StandardErrorPath</key><string>${join(AIREINS, "collector.log")}</string>
</dict>
</plist>
`;
}

function enable() {
  // 1) stage the daemon scripts in a stable location
  mkdirSync(AIREINS, { recursive: true });
  for (const f of ["aireins-otel-collector.mjs", "detectors.mjs"]) {
    const src = join(SELF, f);
    if (existsSync(src)) copyFileSync(src, join(AIREINS, f));
  }

  // 2) merge OTEL env into settings.json (backup first; never clobber other settings)
  const settings = readJson(SETTINGS);
  if (existsSync(SETTINGS)) writeFileSync(SETTINGS + ".reins-otel.bak", readFileSync(SETTINGS));
  settings.env = { ...(settings.env || {}), ...OTEL_ENV };
  writeJson(SETTINGS, settings);

  // 3) install + load the launchd agent
  mkdirSync(dirname(PLIST), { recursive: true });
  writeFileSync(PLIST, plistXml(process.execPath));
  let loaded = false;
  if (!noLoad) {
    const uid = process.getuid?.() ?? "";
    tryExec("launchctl", ["bootout", `gui/${uid}/${LABEL}`]); // clear any prior instance
    loaded = tryExec("launchctl", ["bootstrap", `gui/${uid}`, PLIST]) || tryExec("launchctl", ["load", "-w", PLIST]);
  }

  console.log("Reins OTEL audit: ENABLED");
  console.log("  collector   :", COLLECTOR, `(listening on 127.0.0.1:${PORT})`);
  console.log("  settings.json:", SETTINGS, "(+ .reins-otel.bak backup)");
  console.log("  launchd agent:", PLIST, noLoad ? "(written, not loaded — --no-load)" : loaded ? "(loaded)" : "(written; load it with: launchctl load -w " + PLIST + ")");
  console.log("\n  → Restart Claude Code for telemetry to take effect.");
  console.log("  → Raw API bodies are scanned locally; only {detector,count} metadata reaches Reins.");
}

function disable() {
  if (!noLoad) {
    const uid = process.getuid?.() ?? "";
    tryExec("launchctl", ["bootout", `gui/${uid}/${LABEL}`]) || tryExec("launchctl", ["unload", "-w", PLIST]);
  }
  rmSync(PLIST, { force: true });
  const settings = readJson(SETTINGS);
  if (settings.env) { for (const k of Object.keys(OTEL_ENV)) delete settings.env[k]; writeJson(SETTINGS, settings); }
  console.log("Reins OTEL audit: DISABLED (daemon stopped, OTEL env removed). Restart Claude Code.");
}

if (mode === "off") disable();
else enable();
