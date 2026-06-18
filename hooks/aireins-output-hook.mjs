#!/usr/bin/env node
// Claude Code PostToolUse hook — DLP on tool RESULTS before they enter the model's context.
// Scans the tool output locally: secrets (API key, private key, JWT, AWS key) are REDACTED
// in place (replaced with [REDACTED:<id>] via updatedToolOutput) so they never reach the
// model; PII is logged. Only {detector,category,count} metadata is reported — the matched
// value never leaves the machine. Fail-open: any error leaves the output untouched.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redact } from "./detectors.mjs";

function loadCfg() {
  try { return JSON.parse(readFileSync(join(homedir(), ".aireins", "config.json"), "utf8")) || {}; } catch { return {}; }
}
const CFG = loadCfg();
const BASE = String(process.env.AIREINS_API_BASE || process.env.AIACTIONS_API_BASE || CFG.apiBase || "").replace(/\/+$/, "");
const DLP_URL = process.env.AIREINS_DLP_URL || process.env.AIACTIONS_DLP_URL || (BASE && `${BASE}/v1/dlp/event`) || "http://127.0.0.1:8091/v1/dlp/event";
const TOKEN = process.env.AIREINS_TOKEN || process.env.AIACTIONS_TOKEN || CFG.token || "";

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
  const { text, hits } = redact(raw, ["secret"]); // redact secrets, count PII
  if (!hits.length) process.exit(0); // clean → leave output untouched

  const redactedSecret = hits.some((h) => h.category === "secret");
  await report(toolName, hits, redactedSecret ? "redacted" : "logged");

  if (redactedSecret) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedToolOutput: text,
          additionalContext: `Reins DLP redacted ${hits.filter((h) => h.category === "secret").map((h) => h.detector).join(", ")} from this tool output.`,
        },
      }),
    );
  }
  process.exit(0);
}

main().catch(() => process.exit(0));
