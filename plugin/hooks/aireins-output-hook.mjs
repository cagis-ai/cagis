#!/usr/bin/env node
// Claude Code PostToolUse hook — DLP on tool RESULTS before they enter the model's context.
// Scans locally and applies the org's per-detector policy (set in the dashboard, cached at
// ~/.aireins/dlp-policy.json by the SessionStart hook). Per detector:
//   tokenize → RNS_ token + local vault (default for secrets; re-injectable on approval)
//   mask     → partial reveal (AKIA***5c)      redact → [REDACTED:<id>]
//   block    → the whole output is suppressed   log → recorded only      allow → ignored
// PII defaults to log. Only {detector,count} metadata is reported — the value never leaves the
// machine. AIREINS_DLP_TOKENIZE=0 makes the secret default redact instead of tokenize.
// Fail-open: any error leaves the output untouched.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { processOutput, setCustomDetectors } from "./detectors.mjs";
import { mergeVault, readDlpPolicy, readCapabilities, capEnabled, readCustomDetectors } from "./vault.mjs";
import { log } from "./log.mjs";

function loadCfg() {
  try { return JSON.parse(readFileSync(join(homedir(), ".aireins", "config.json"), "utf8")) || {}; } catch { return {}; }
}
const CFG = loadCfg();
const BASE = String(process.env.AIREINS_API_BASE || process.env.AIACTIONS_API_BASE || CFG.apiBase || "").replace(/\/+$/, "");
const DLP_URL = process.env.AIREINS_DLP_URL || process.env.AIACTIONS_DLP_URL || (BASE && `${BASE}/v1/dlp/event`) || "http://127.0.0.1:8091/v1/dlp/event";
const TOKEN = process.env.AIREINS_TOKEN || process.env.AIACTIONS_TOKEN || CFG.token || "";
const SECRET_BASELINE = process.env.AIREINS_DLP_TOKENIZE === "0" ? "redact" : "tokenize";

async function report(source, hits, action) {
  if (!TOKEN || !hits.length) return;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    await fetch(DLP_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ source, action, dlp: hits.map((h) => ({ detector: h.detector, count: h.count })) }),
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

function outputText(out) {
  if (typeof out === "string") return out;
  if (out == null) return "";
  try { return JSON.stringify(out); } catch { return String(out); }
}

async function main() {
  let payload = {};
  try { payload = JSON.parse((await readStdin()) || "{}"); } catch { process.exit(0); }
  if (!capEnabled(readCapabilities(), "dlp")) process.exit(0); // DLP disabled for this user → leave output untouched
  setCustomDetectors(readCustomDetectors());
  const toolName = payload.tool_name || "tool";
  const raw = outputText(payload.tool_output ?? payload.tool_response);

  const { text, hits, map, block } = processOutput(raw, readDlpPolicy(), SECRET_BASELINE);
  if (!hits.length) process.exit(0); // clean

  if (Object.keys(map).length) mergeVault(payload.session_id, map); // tokenized values → local vault

  // Report grouped by action (each detector may have a different policy).
  const groups = {};
  for (const h of hits) (groups[h.action] = groups[h.action] || []).push(h);
  for (const [action, hs] of Object.entries(groups)) await report(`output:${toolName}`, hs, action);

  const summary = hits.map((h) => `${h.detector}→${h.action}`).join(", ");
  log("info", "dlp.output", { tool: toolName, actions: hits.map((h) => `${h.detector}:${h.action}`), block }); // metadata only
  if (block) {
    const blocked = hits.filter((h) => h.action === "block").map((h) => h.detector).join(", ");
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        updatedToolOutput: `[Reins DLP: tool output suppressed — contained ${blocked}]`,
        additionalContext: `Reins DLP blocked this tool output (policy=block: ${blocked}).`,
      },
    }));
  } else if (text !== raw) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: text, additionalContext: `Reins DLP applied (${summary}).` },
    }));
  }
  process.exit(0);
}

// Guarded so the multi-call binary can import + run this as `aireins hook output` without a
// `node` subprocess, while direct `node …` invocation behaves exactly as before.
const isMain = import.meta.main ?? (!!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isMain) main().catch(() => process.exit(0));
export { main };
