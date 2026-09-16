#!/usr/bin/env node
// Claude Code UserPromptSubmit hook — DLP + prompt-injection/jailbreak scan on the user's prompt
// BEFORE it reaches the model. DLP applies the org's per-detector policy (cached at
// ~/.cagis/dlp-policy.json by SessionStart): a prompt can't be rewritten, so per detector "block" →
// block; else log+allow; "allow" → ignore (baseline secret→block, PII→log). Injection scanning
// (gate capability) flags jailbreak attempts ("ignore previous instructions", "enable developer
// mode", …) and reports them; it only BLOCKS when CAGIS_INJECTION_BLOCK=1 and a high/critical rule
// hits (the user is the trusted party, so blocking their own prompt is opt-in). Only metadata leaves
// the machine ({detector,count} / injection rule ids + severity). Fail-open: any error allows.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { processPrompt, setCustomDetectors, setEmailAllowlist } from "./detectors.mjs";
import { scanInjection, topInjection } from "./injection.mjs";
import { readDlpPolicy, readCapabilities, capEnabled, readCustomDetectors, readEmailAllowlist } from "./vault.mjs";
import { log } from "./log.mjs";

function loadCfg() {
  try { return JSON.parse(readFileSync(join(homedir(), ".cagis", "config.json"), "utf8")) || {}; } catch { return {}; }
}
const CFG = loadCfg();
const BASE = String(process.env.CAGIS_API_BASE || CFG.apiBase || "").replace(/\/+$/, "");
const DLP_URL = process.env.CAGIS_DLP_URL || (BASE && `${BASE}/v1/dlp/event`) || "http://127.0.0.1:8091/v1/dlp/event";
const SECURITY_URL = process.env.CAGIS_SECURITY_URL || (BASE && `${BASE}/v1/security/injection`) || "http://127.0.0.1:8091/v1/security/injection";
const BEACON_URL = process.env.CAGIS_BEACON_URL || (BASE && `${BASE}/v1/session/beacon`) || "http://127.0.0.1:8091/v1/session/beacon";
const TOKEN = process.env.CAGIS_TOKEN || CFG.token || "";
const INJECTION_BLOCK = process.env.CAGIS_INJECTION_BLOCK === "1"; // opt-in: hard-block high-severity prompt injection

async function postJson(url, body) {
  if (!TOKEN) return;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    }).catch(() => {});
    clearTimeout(t);
  } catch { /* fail-open */ }
}

const report = (hits, action) => hits.length ? postJson(DLP_URL, { source: "prompt", action, dlp: hits.map((h) => ({ detector: h.detector, count: h.count })) }) : undefined;
const reportInjection = (findings) => findings.length ? postJson(SECURITY_URL, { surface: "prompt", findings: findings.map((f) => ({ id: f.id, severity: f.severity, count: 1 })) }) : undefined;

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let payload = {};
  try { payload = JSON.parse((await readStdin()) || "{}"); } catch { process.exit(0); } // unparseable → allow
  const caps = readCapabilities();
  const dlpOn = capEnabled(caps, "dlp");
  const gateOn = capEnabled(caps, "gate");
  if (!dlpOn && !gateOn) process.exit(0); // nothing enabled → work as normal
  // #3 — enroll/heartbeat this session for gate-coverage attestation (so a session that runs but never
  // gates a tool — a stripped hook — is detectable). Fire-and-forget; gated on the gate capability.
  if (gateOn && payload.session_id) postJson(BEACON_URL, { sessionId: payload.session_id, cwd: payload.cwd });
  const prompt = payload.prompt || "";

  // --- DLP ---
  let dlpBlock = false, dlpBlocked = [];
  if (dlpOn) {
    setCustomDetectors(readCustomDetectors()); setEmailAllowlist(readEmailAllowlist());
    const { hits, block } = processPrompt(prompt, readDlpPolicy());
    dlpBlock = block;
    if (hits.length) {
      const groups = {};
      for (const h of hits) (groups[h.action] = groups[h.action] || []).push(h);
      for (const [action, hs] of Object.entries(groups)) await report(hs, action);
      dlpBlocked = hits.filter((h) => h.action === "blocked").map((h) => h.detector);
    }
  }

  // --- Prompt injection / jailbreak ---
  let injFindings = [];
  if (gateOn) {
    injFindings = scanInjection(prompt);
    if (injFindings.length) {
      await reportInjection(injFindings);
      log("warn", "injection.prompt", { rules: injFindings.map((f) => f.id) }); // metadata only
    }
  }
  const worstInj = topInjection(injFindings);
  const injBlock = INJECTION_BLOCK && worstInj && (worstInj.severity === "high" || worstInj.severity === "critical");

  // DLP block takes precedence (a leaked secret is the more urgent stop), then opt-in injection block.
  if (dlpBlock) {
    log("warn", "dlp.prompt_blocked", { detectors: dlpBlocked });
    process.stdout.write(JSON.stringify({
      decision: "block",
      reason: `CAGIS DLP blocked this prompt — it contains ${dlpBlocked.join(", ")}. Remove it and resend; rotate the credential if it was a secret.`,
    }));
  } else if (injBlock) {
    process.stdout.write(JSON.stringify({
      decision: "block",
      reason: `CAGIS blocked this prompt — it looks like a prompt-injection / jailbreak attempt (${worstInj.id}). If this is legitimate, rephrase without instruction-override language.`,
    }));
  }
  process.exit(0);
}

// Export only — never self-executes. cagis-bin.mjs is the sole entrypoint and runs this as
// `cagis hook prompt`; main() is fail-open (any error exits 0), so importing it for tests is
// side-effect-free.
export { main };
