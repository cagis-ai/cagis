#!/usr/bin/env node
// Claude Code PostToolUse hook — DLP on tool RESULTS before they enter the model's context.
// Scans the tool output locally for secrets (API key, private key, JWT, AWS key) and PII.
//
//   Default (tokenize): secrets are replaced with a stable token (RNS_xxx) and the real value
//     is stashed in a session-local vault, so the PreToolUse hook can re-inject it at
//     execution (the model still never sees the plaintext). The vault is wiped on SessionEnd.
//   Set AIREINS_DLP_TOKENIZE=0 to fall back to destructive redaction ([REDACTED:<id>]).
//
// PII is always log-only. Only {detector,count} metadata is reported — the matched value
// never leaves the machine. Fail-open: any error leaves the output untouched.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redact, tokenizeSecrets } from "./detectors.mjs";
import { mergeVault } from "./vault.mjs";

function loadCfg() {
  try { return JSON.parse(readFileSync(join(homedir(), ".aireins", "config.json"), "utf8")) || {}; } catch { return {}; }
}
const CFG = loadCfg();
const BASE = String(process.env.AIREINS_API_BASE || process.env.AIACTIONS_API_BASE || CFG.apiBase || "").replace(/\/+$/, "");
const DLP_URL = process.env.AIREINS_DLP_URL || process.env.AIACTIONS_DLP_URL || (BASE && `${BASE}/v1/dlp/event`) || "http://127.0.0.1:8091/v1/dlp/event";
const TOKEN = process.env.AIREINS_TOKEN || process.env.AIACTIONS_TOKEN || CFG.token || "";
const TOKENIZE = process.env.AIREINS_DLP_TOKENIZE !== "0"; // default on; "0" → destructive redaction

async function report(toolName, hits, action) {
  if (!TOKEN || !hits.length) return;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    await fetch(DLP_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ source: `output:${toolName || "tool"}`, action, dlp: hits.map((h) => ({ detector: h.detector, count: h.count })) }),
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

// Tool output can be a string or structured (e.g. {stdout, stderr}); scan its text form.
function outputText(out) {
  if (typeof out === "string") return out;
  if (out == null) return "";
  try { return JSON.stringify(out); } catch { return String(out); }
}

async function main() {
  let payload = {};
  try { payload = JSON.parse((await readStdin()) || "{}"); } catch { process.exit(0); }
  const toolName = payload.tool_name || "tool";
  const raw = outputText(payload.tool_output ?? payload.tool_response);

  // Tokenize mode stashes the real value locally and emits RNS_ tokens; default mode
  // destructively redacts. Either way the model never sees the plaintext.
  const { text, hits, map } = TOKENIZE ? tokenizeSecrets(raw) : { ...redact(raw, ["secret"]), map: null };
  if (!hits.length) process.exit(0); // clean → leave output untouched

  const secretDetectors = hits.filter((h) => h.category === "secret").map((h) => h.detector);
  const handledSecret = secretDetectors.length > 0;
  if (TOKENIZE && map && Object.keys(map).length) mergeVault(payload.session_id, map);
  await report(toolName, hits, handledSecret ? (TOKENIZE ? "tokenized" : "redacted") : "logged");

  if (handledSecret) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedToolOutput: text,
          additionalContext: `Reins DLP ${TOKENIZE ? "tokenized" : "redacted"} ${secretDetectors.join(", ")} in this tool output.`,
        },
      }),
    );
  }
  process.exit(0);
}

main().catch(() => process.exit(0));
