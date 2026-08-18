#!/usr/bin/env node
// CAGIS OTEL setup — turnkey enable/disable of the full-context (raw-body) DLP audit + usage.
//
//   node cagis-otel-setup.mjs on              # DEFAULT: export DIRECT to your CAGIS server (no daemon)
//   node cagis-otel-setup.mjs on --collector  # zero-egress: scan locally via a collector daemon
//   node cagis-otel-setup.mjs off             # disable (remove env; stop daemon if present)
//
// Direct mode (default) is the minimal-footprint setup: it just writes the OTEL env into
// ~/.claude/settings.json (endpoint = <apiBase>/v1/otlp, with your agent token in the OTLP auth
// header) — nothing runs in the background. Raw API bodies go to the server, which scans them
// and DISCARDS the bodies (records only {detector,count}). Reads token + apiBase from
// ~/.cagis/config.json. Restart Claude Code afterwards (telemetry env is read at startup).
//
// Flags: --no-load (skip launchctl, for testing). Honors $HOME for sandboxed runs.

import { readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const HOME = homedir();
const SELF = dirname(fileURLToPath(import.meta.url));
const CAGIS = join(HOME, ".cagis");
const SETTINGS = join(HOME, ".claude", "settings.json");
const CONFIG = join(CAGIS, "config.json");
const PLIST = join(HOME, "Library", "LaunchAgents", "com.cagis.collector.plist");
const LABEL = "com.cagis.collector";
const COLLECTOR = join(CAGIS, "cagis-otel-collector.mjs");
const PORT = process.env.CAGIS_COLLECTOR_PORT || "4318";

// Every OTEL key this tool manages (removed on `off`, so neither mode leaves stragglers).
const OTEL_KEYS = [
  "CLAUDE_CODE_ENABLE_TELEMETRY", "OTEL_LOGS_EXPORTER", "OTEL_METRICS_EXPORTER",
  "OTEL_EXPORTER_OTLP_PROTOCOL", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_LOG_RAW_API_BODIES",
  "OTEL_EXPORTER_OTLP_HEADERS",
];
const BASE_ENV = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_LOGS_EXPORTER: "otlp",
  OTEL_METRICS_EXPORTER: "otlp",
  OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
  OTEL_LOG_RAW_API_BODIES: "1",
};

const args = process.argv.slice(2);
const mode = args.find((a) => a === "on" || a === "off") || "on";
const collectorMode = args.includes("--collector");
const noLoad = args.includes("--no-load");

const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")) || {}; } catch { return {}; } };
const writeJson = (p, obj, m) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(obj, null, 2) + "\n", m ? { mode: m } : undefined); if (m) chmodSync(p, m); };
const tryExec = (file, argv) => { try { execFileSync(file, argv, { stdio: "ignore" }); return true; } catch { return false; } };
const uid = () => process.getuid?.() ?? "";

function mergeEnv(extra, mode600) {
  const settings = readJson(SETTINGS);
  if (existsSync(SETTINGS)) writeFileSync(SETTINGS + ".cagis-otel.bak", readFileSync(SETTINGS));
  settings.env = { ...(settings.env || {}), ...BASE_ENV, ...extra };
  writeJson(SETTINGS, settings, mode600 ? 0o600 : undefined);
}

function stopDaemon() {
  if (!noLoad) tryExec("launchctl", ["bootout", `gui/${uid()}/${LABEL}`]) || tryExec("launchctl", ["unload", "-w", PLIST]);
  rmSync(PLIST, { force: true });
}

function plistXml(nodeBin) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${nodeBin}</string><string>${COLLECTOR}</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>CAGIS_COLLECTOR_PORT</key><string>${PORT}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${join(CAGIS, "collector.log")}</string>
  <key>StandardErrorPath</key><string>${join(CAGIS, "collector.log")}</string>
</dict>
</plist>
`;
}

function enableDirect() {
  const cfg = readJson(CONFIG);
  const token = cfg.token, apiBase = String(cfg.apiBase || "").replace(/\/+$/, "");
  if (!token || !apiBase) {
    console.error(`Direct mode needs ${CONFIG} with { "token", "apiBase" }. Set those first (dashboard → My Agent), or use --collector.`);
    process.exit(1);
  }
  stopDaemon(); // a clean switch from any prior collector setup
  mergeEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: `${apiBase}/v1/otlp`, OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${token}` }, 0o600);
  console.log("CAGIS OTEL audit: ENABLED (direct → server, no daemon)");
  console.log("  endpoint     :", `${apiBase}/v1/otlp`, "(Claude Code appends /v1/logs, /v1/metrics)");
  console.log("  settings.json:", SETTINGS, "(chmod 600 — holds the OTLP auth token; + .cagis-otel.bak)");
  console.log("\n  → Restart Claude Code for telemetry to take effect.");
  console.log("  → Raw bodies go to the server, which scans + DISCARDS them (records metadata only).");
}

function enableCollector() {
  mkdirSync(CAGIS, { recursive: true });
  for (const f of ["cagis-otel-collector.mjs", "detectors.mjs"]) {
    const src = join(SELF, f);
    if (existsSync(src)) copyFileSync(src, join(CAGIS, f));
  }
  mergeEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${PORT}` });
  mkdirSync(dirname(PLIST), { recursive: true });
  writeFileSync(PLIST, plistXml(process.execPath));
  let loaded = false;
  if (!noLoad) {
    tryExec("launchctl", ["bootout", `gui/${uid()}/${LABEL}`]);
    loaded = tryExec("launchctl", ["bootstrap", `gui/${uid()}`, PLIST]) || tryExec("launchctl", ["load", "-w", PLIST]);
  }
  console.log("CAGIS OTEL audit: ENABLED (zero-egress collector)");
  console.log("  collector    :", COLLECTOR, `(127.0.0.1:${PORT})`, noLoad ? "(not loaded — --no-load)" : loaded ? "(loaded)" : "(written; launchctl load -w " + PLIST + ")");
  console.log("  settings.json:", SETTINGS, "(+ .cagis-otel.bak)");
  console.log("\n  → Restart Claude Code. Raw bodies are scanned locally; only metadata leaves.");
}

function disable() {
  stopDaemon();
  const settings = readJson(SETTINGS);
  if (settings.env) { for (const k of OTEL_KEYS) delete settings.env[k]; writeJson(SETTINGS, settings); }
  console.log("CAGIS OTEL audit: DISABLED (env removed; daemon stopped if present). Restart Claude Code.");
}

if (mode === "off") disable();
else if (collectorMode) enableCollector();
else enableDirect();
