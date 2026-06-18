#!/usr/bin/env node
// Claude Code UserPromptSubmit hook — DLP on the user's prompt BEFORE it reaches the model.
// Scans locally: a secret (API key, private key, JWT, AWS key) BLOCKS the prompt; PII is
// logged. Only {detector,category,count} metadata is reported — the prompt never leaves
// the machine. Fail-open: any error allows the prompt (never wedge the user's session).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { scanText } from "./detectors.mjs";

function loadCfg() {
  try { return JSON.parse(readFileSync(join(homedir(), ".aireins", "config.json"), "utf8")) || {}; } catch { return {}; }
}
const CFG = loadCfg();
const BASE = String(process.env.AIREINS_API_BASE || process.env.AIACTIONS_API_BASE || CFG.apiBase || "").replace(/\/+$/, "");
const DLP_URL = process.env.AIREINS_DLP_URL || process.env.AIACTIONS_DLP_URL || (BASE && `${BASE}/v1/dlp/event`) || "http://127.0.0.1:8091/v1/dlp/event";
const TOKEN = process.env.AIREINS_TOKEN || process.env.AIACTIONS_TOKEN || CFG.token || "";
const BLOCK_SECRETS = (process.env.AIREINS_DLP_PROMPT_BLOCK || "1") !== "0"; // default: block secrets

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
  const hits = scanText(payload.prompt || "");
  if (!hits.length) process.exit(0); // clean → allow silently

  const secrets = hits.filter((h) => h.category === "secret").map((h) => h.detector);
  if (BLOCK_SECRETS && secrets.length) {
    await report(hits, "blocked");
    process.stdout.write(
      JSON.stringify({
        decision: "block",
        reason: `Reins DLP blocked this prompt — it contains a secret (${secrets.join(", ")}). Remove the credential and resend; rotate it if it was exposed.`,
      }),
    );
    process.exit(0);
  }
  // PII (or secrets when blocking disabled): log, allow.
  await report(hits, "logged");
  process.exit(0);
}

main().catch(() => process.exit(0));
