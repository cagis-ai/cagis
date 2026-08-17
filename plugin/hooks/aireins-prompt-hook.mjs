#!/usr/bin/env node
// Claude Code UserPromptSubmit hook — DLP on the user's prompt BEFORE it reaches the model.
// Applies the org's per-detector policy (cached at ~/.aireins/dlp-policy.json by SessionStart).
// A prompt can't be rewritten, so per detector: action "block" → block the prompt; anything
// else (mask/redact/tokenize/log) → log and allow; "allow" → ignore. Baseline: secret→block,
// PII→log. Only {detector,count} metadata is reported. Fail-open: any error allows the prompt.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { processPrompt, setCustomDetectors } from "./detectors.mjs";
import { readDlpPolicy, readCapabilities, capEnabled, readCustomDetectors } from "./vault.mjs";
import { log } from "./log.mjs";

function loadCfg() {
  try { return JSON.parse(readFileSync(join(homedir(), ".aireins", "config.json"), "utf8")) || {}; } catch { return {}; }
}
const CFG = loadCfg();
const BASE = String(process.env.AIREINS_API_BASE || process.env.AIACTIONS_API_BASE || CFG.apiBase || "").replace(/\/+$/, "");
const DLP_URL = process.env.AIREINS_DLP_URL || process.env.AIACTIONS_DLP_URL || (BASE && `${BASE}/v1/dlp/event`) || "http://127.0.0.1:8091/v1/dlp/event";
const TOKEN = process.env.AIREINS_TOKEN || process.env.AIACTIONS_TOKEN || CFG.token || "";

async function report(hits, action) {
  if (!TOKEN || !hits.length) return;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    await fetch(DLP_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ source: "prompt", action, dlp: hits.map((h) => ({ detector: h.detector, count: h.count })) }),
      signal: ctrl.signal,
    }).catch(() => {});
    clearTimeout(t);
  } catch { /* fail-open */ }
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let payload = {};
  try { payload = JSON.parse((await readStdin()) || "{}"); } catch { process.exit(0); } // unparseable → allow
  if (!capEnabled(readCapabilities(), "dlp")) process.exit(0); // DLP disabled for this user → work as normal
  setCustomDetectors(readCustomDetectors());
  const { hits, block } = processPrompt(payload.prompt || "", readDlpPolicy());
  if (!hits.length) process.exit(0); // clean → allow silently

  // Report grouped by action (blocked vs logged).
  const groups = {};
  for (const h of hits) (groups[h.action] = groups[h.action] || []).push(h);
  for (const [action, hs] of Object.entries(groups)) await report(hs, action);

  if (block) {
    const blocked = hits.filter((h) => h.action === "blocked").map((h) => h.detector);
    log("warn", "dlp.prompt_blocked", { detectors: blocked }); // metadata only, never the value
    process.stdout.write(JSON.stringify({
      decision: "block",
      reason: `Reins DLP blocked this prompt — it contains ${blocked.join(", ")}. Remove it and resend; rotate the credential if it was a secret.`,
    }));
  }
  process.exit(0);
}

// Guarded so the multi-call binary can import + run this as `aireins hook prompt` without a
// `node` subprocess, while direct `node …` invocation behaves exactly as before.
const isMain = import.meta.main ?? (!!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isMain) main().catch(() => process.exit(0));
export { main };
