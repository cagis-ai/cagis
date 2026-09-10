// cagis-otel-lib.mjs — EXPORT-ONLY (no self-run, no side effects on import; safe to import from the
// statically-bundled binary entrypoint). The single source of truth for the "raw-body OTLP telemetry,
// DIRECT to the CAGIS server" env, shared by `cagis otel on` (cagis-otel-setup.mjs) and the install/config
// auto-enable (cagis.mjs).
//
// Why this matters (#B): raw LLM request/response bodies only reach CAGIS if the agent exports them via
// OTEL_LOG_RAW_API_BODIES=1. This path works WITHOUT the LLM Gateway — the agent may be signed into Claude
// with a company account rather than an API key, so Gateway routing can't be relied on. Enabling it by
// default at install time is what makes Forensic Review + Capture=Flagged/All work out of the box.
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from "node:fs";
import { dirname } from "node:path";

// Every OTEL key this manages — `off` removes exactly these, so neither mode leaves stragglers.
export const OTEL_KEYS = [
  "CLAUDE_CODE_ENABLE_TELEMETRY", "OTEL_LOGS_EXPORTER", "OTEL_METRICS_EXPORTER",
  "OTEL_EXPORTER_OTLP_PROTOCOL", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_LOG_RAW_API_BODIES",
  "OTEL_EXPORTER_OTLP_HEADERS",
];

// The transport-independent base — telemetry on, OTLP logs+metrics, and (the point) raw bodies exported.
export const OTEL_BASE_ENV = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_LOGS_EXPORTER: "otlp",
  OTEL_METRICS_EXPORTER: "otlp",
  OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
  OTEL_LOG_RAW_API_BODIES: "1",
};

// The full env for DIRECT export to the CAGIS server (no local collector daemon). Endpoint = <apiBase>/v1/otlp
// (Claude Code appends /v1/logs → /v1/otlp/v1/logs, the OTLP ingest route); the agent token authenticates
// the stream, which is what lets this run independently of the LLM Gateway.
export function otelDirectEnv({ apiBase, token }) {
  const base = String(apiBase || "").replace(/\/+$/, "");
  return {
    ...OTEL_BASE_ENV,
    OTEL_EXPORTER_OTLP_ENDPOINT: `${base}/v1/otlp`,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${token}`,
  };
}

// Has telemetry already been wired (direct OR collector)? The auto-enable checks this so it never clobbers
// a deliberate `cagis otel on --collector` (zero-egress) setup a user already chose.
export function otelEnabled(settings) {
  return !!(settings && settings.env && settings.env.OTEL_EXPORTER_OTLP_ENDPOINT);
}

// Merge the direct-export env into settings.json (chmod 600 — it holds the OTLP auth token), backing up an
// existing file once. Preserves every unrelated setting + env key. Returns the merged env.
export function applyOtelDirect(settingsPath, { apiBase, token }) {
  let settings = {};
  try { settings = JSON.parse(readFileSync(settingsPath, "utf8")) || {}; } catch { /* new/unreadable → start fresh */ }
  if (existsSync(settingsPath) && !existsSync(settingsPath + ".cagis-otel.bak")) {
    try { writeFileSync(settingsPath + ".cagis-otel.bak", readFileSync(settingsPath)); } catch { /* best-effort backup */ }
  }
  settings.env = { ...(settings.env || {}), ...otelDirectEnv({ apiBase, token }) };
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(settingsPath, 0o600); } catch { /* best-effort */ }
  return settings.env;
}
