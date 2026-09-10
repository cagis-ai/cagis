#!/usr/bin/env node
// Claude Code Stop hook — transcript-based forensic capture, so Forensic Review works in the DESKTOP APP
// (Code tab) too, not just the CLI's OTEL raw-body export (OTEL_LOG_RAW_API_BODIES runs only in the CLI).
// On each turn's end it reads the session transcript, extracts the latest turn's user prompt + assistant
// response, and POSTs them to /v1/forensic/transcript. The SERVER redacts (secrets→tokens, PII→masked) +
// encrypts + applies the Capture policy — nothing raw is retained, and only the forensics tier keeps bodies.
// Dedup by transcript message uuid, so a re-fired Stop is idempotent. Fidelity note: this is the transcript
// (prompt + response text), NOT the raw API wire body (no system prompt / tools schema) — hooks can't see
// that. Fail-open: any error exits 0 and never blocks the session.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readCapabilities, capEnabled } from "./vault.mjs";

function loadCfg() { try { return JSON.parse(readFileSync(join(homedir(), ".cagis", "config.json"), "utf8")) || {}; } catch { return {}; } }
const CFG = loadCfg();
const BASE = String(process.env.CAGIS_API_BASE || CFG.apiBase || "").replace(/\/+$/, "");
const FORENSIC_URL = process.env.CAGIS_FORENSIC_URL || (BASE && `${BASE}/v1/forensic/transcript`) || "http://127.0.0.1:8091/v1/forensic/transcript";
const TOKEN = process.env.CAGIS_TOKEN || CFG.token || "";
const MAX_TEXT = 200_000; // per-record cap (server also bounds); keeps the POST reasonable

// Pure + testable. Parse a Claude Code transcript (JSONL) and return the LATEST turn's records —
// [{ kind: "request"|"response", text, uuid }] — anchored at the last real user prompt (a user entry WITH
// text, i.e. not a tool_result-only message). Tool_use/tool_result blocks are omitted (governed by the
// Pre/PostToolUse hooks); this captures the prompt and the model's textual response.
export function extractTurn(jsonlText) {
  const entries = [];
  for (const line of String(jsonlText || "").split("\n")) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    const role = o.type || (o.message && o.message.role) || "";
    const content = o.message && o.message.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) text = content.filter((c) => c && c.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
    entries.push({ uuid: o.uuid || null, role, text: text.trim() });
  }
  let start = -1;
  for (let i = entries.length - 1; i >= 0; i--) { if (entries[i].role === "user" && entries[i].text) { start = i; break; } }
  if (start < 0) return [];
  const recs = [];
  for (let i = start; i < entries.length; i++) {
    const e = entries[i];
    if (!e.text) continue;
    const kind = e.role === "assistant" ? "response" : e.role === "user" ? "request" : null;
    if (!kind) continue;
    recs.push({ kind, text: e.text.slice(0, MAX_TEXT), uuid: e.uuid });
  }
  return recs;
}

// Core capture logic with INJECTED deps (token, url, caps, readFile, fetchFn) so it's fully unit-testable
// without process.exit / real I/O. Returns a small status object naming why it skipped or what it posted.
export async function captureTurn(payload, { token, url, caps, readFile, fetchFn }) {
  if (!token) return { skipped: "no-token" };
  if (!capEnabled(caps, "forensics")) return { skipped: "no-forensics" }; // no forensics tier → nothing to capture
  const tp = payload?.transcript_path;
  const sessionId = payload?.session_id || "";
  if (!tp || !sessionId) return { skipped: "no-transcript" };
  let text = "";
  try { text = readFile(tp); } catch { return { skipped: "unreadable" }; } // transcript unreadable → skip
  const records = extractTurn(text);
  if (!records.length) return { skipped: "empty" };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 4000);
  await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ sessionId, records }),
    signal: ctrl.signal,
  }).catch(() => {}); // best-effort — a failed POST never blocks the session
  clearTimeout(t);
  return { posted: records.length };
}

async function readStdin() { const chunks = []; for await (const c of process.stdin) chunks.push(c); return Buffer.concat(chunks).toString("utf8"); }

async function main() {
  let payload = {};
  try { payload = JSON.parse((await readStdin()) || "{}"); } catch { process.exit(0); }
  try {
    await captureTurn(payload, {
      token: TOKEN,
      url: FORENSIC_URL,
      caps: readCapabilities(),
      readFile: (p) => readFileSync(p, "utf8"),
      fetchFn: fetch,
    });
  } catch { /* fail-open */ } finally { process.exit(0); }
}

// Export only — cagis-bin.mjs is the sole entrypoint and runs this as `cagis hook forensic`.
export { main };
