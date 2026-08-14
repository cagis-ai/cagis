#!/usr/bin/env node
// Claude Code Notification hook -> broker /v1/notify -> Slack heads-up.
//
// Claude Code fires Notification whenever it needs your attention: a permission
// prompt is waiting, a plan needs approval, a question is unanswered, or input
// has gone idle. We forward the message to Slack as a (non-actionable) alert so
// you know to come back. Fire-and-forget — never blocks Claude.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Config resolution order: env AIREINS_* (highest) -> ~/.aireins/config.json -> defaults.
function loadCfg() {
  try { return JSON.parse(readFileSync(join(homedir(), ".aireins", "config.json"), "utf8")) || {}; } catch { return {}; }
}
const CFG = loadCfg();
const CFG_BASE = String(CFG.apiBase || "").replace(/\/+$/, "");
const APPROVALS_URL = process.env.AIREINS_BROKER_URL || process.env.AIACTIONS_BROKER_URL || process.env.AIREINS_APPROVALS_URL || process.env.AIACTIONS_APPROVALS_URL || (CFG_BASE && `${CFG_BASE}/v1/approvals`) || "http://127.0.0.1:8091/v1/approvals";
const NOTIFY_URL = process.env.AIREINS_NOTIFY_URL || process.env.AIACTIONS_NOTIFY_URL || APPROVALS_URL.replace(/\/v1\/approvals\/?$/, "/v1/notify");
const TOKEN = process.env.AIREINS_TOKEN || process.env.AIACTIONS_BROKER_TOKEN || process.env.AIREINS_BROKER_TOKEN || process.env.AIACTIONS_TOKEN || CFG.token || "";

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  try {
    const payload = JSON.parse((await readStdin()) || "{}");
    const message = payload.message || "Claude is waiting for your input.";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    await fetch(NOTIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...(TOKEN ? { "x-broker-token": TOKEN } : {}) },
      body: JSON.stringify({ message, session_id: payload.session_id, cwd: payload.cwd }),
      signal: controller.signal,
    }).catch(() => {});
    clearTimeout(timer);
  } catch {
    // never block Claude on a notification
  }
  process.exit(0);
}

// Guarded so the multi-call binary can run this as `aireins hook notify`; direct `node …` unchanged.
const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main().catch(() => process.exit(0));
export { main };
