#!/usr/bin/env node
// Reins local OTEL collector — "scan and forward". NOT a Claude Code hook: run it as a
// long-lived local service (launchd/systemd) for the duration you use Claude Code.
//
// It listens on 127.0.0.1 for Claude Code's OTLP/HTTP log export, scans the raw Anthropic
// API request/response bodies LOCALLY for PII/secrets, and forwards ONLY {detector,count}
// metadata to the Reins server. The raw bodies are scanned and discarded — they never leave
// the machine. This is the zero-egress alternative to exporting raw bodies to the server.
//
// Point Claude Code at it (set before launching Claude Code):
//   OTEL_LOGS_EXPORTER=otlp
//   OTEL_EXPORTER_OTLP_PROTOCOL=http/json
//   OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:4318/v1/logs
//   OTEL_LOG_RAW_API_BODIES=1
//   CLAUDE_CODE_ENABLE_TELEMETRY=1

import http from "node:http";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { scanText } from "./detectors.mjs";

function loadCfg() {
  try { return JSON.parse(readFileSync(join(homedir(), ".aireins", "config.json"), "utf8")) || {}; } catch { return {}; }
}
const CFG = loadCfg();
const BASE = String(process.env.AIREINS_API_BASE || process.env.AIACTIONS_API_BASE || CFG.apiBase || "").replace(/\/+$/, "");
const DLP_URL = process.env.AIREINS_DLP_URL || (BASE && `${BASE}/v1/dlp/event`) || "http://127.0.0.1:8091/v1/dlp/event";
const TOKEN = process.env.AIREINS_TOKEN || process.env.AIACTIONS_TOKEN || CFG.token || "";
const PORT = Number(process.env.AIREINS_COLLECTOR_PORT || 4318);
const HOST = process.env.AIREINS_COLLECTOR_HOST || "127.0.0.1";

function anyValueStrings(v, out) {
  if (v == null) return;
  if (typeof v === "string") { out.push(v); return; }
  if (typeof v.stringValue === "string") out.push(v.stringValue);
  if (v.kvlistValue?.values) for (const kv of v.kvlistValue.values) anyValueStrings(kv?.value, out);
  if (v.arrayValue?.values) for (const el of v.arrayValue.values) anyValueStrings(el, out);
}
function otlpLogRecords(body) {
  const out = [];
  for (const rl of body?.resourceLogs || [])
    for (const sl of rl?.scopeLogs || [])
      for (const lr of sl?.logRecords || []) {
        const strs = [];
        anyValueStrings(lr?.body, strs);
        let event = typeof lr?.eventName === "string" ? lr.eventName : "otel";
        for (const a of lr?.attributes || []) {
          anyValueStrings(a?.value, strs);
          const sv = a?.value?.stringValue;
          if (typeof sv === "string" && /event|name/i.test(String(a?.key || "")) && /^claude_code\./.test(sv)) event = sv;
        }
        out.push({ event, text: strs.join("\n") });
      }
  if (!out.length) { try { out.push({ event: "otel", text: JSON.stringify(body) }); } catch { /* ignore */ } }
  return out;
}
const sourceOf = (e) => (/response/i.test(e) ? "otel:response" : /request|prompt/i.test(e) ? "otel:request" : "otel");

async function forward(source, hits) {
  if (!TOKEN || !hits.length) return;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    await fetch(DLP_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ source, action: "logged", dlp: hits }),
      signal: ctrl.signal,
    }).catch(() => {});
    clearTimeout(t);
  } catch { /* best-effort */ }
}

const server = http.createServer((req, res) => {
  if (req.method !== "POST") { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); return; }
  let b = "", len = 0;
  req.on("data", (d) => { len += d.length; if (len <= 8_000_000) b += d; }); // cap 8MB
  req.on("end", async () => {
    try {
      const records = otlpLogRecords(JSON.parse(b || "{}")).slice(0, 200);
      const agg = {}; // source → { detector → count }
      for (const r of records) {
        const hits = scanText(String(r.text || "").slice(0, 1_000_000));
        if (!hits.length) continue;
        const src = sourceOf(r.event);
        agg[src] = agg[src] || {};
        for (const h of hits) agg[src][h.detector] = (agg[src][h.detector] || 0) + h.count;
      }
      for (const [src, m] of Object.entries(agg)) await forward(src, Object.entries(m).map(([detector, count]) => ({ detector, count })));
    } catch { /* swallow — never break the exporter */ }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
});
server.listen(PORT, HOST, () => process.stderr.write(`Reins OTEL collector listening on http://${HOST}:${PORT}/v1/logs → forwards metadata to ${DLP_URL}\n`));
