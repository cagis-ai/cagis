#!/usr/bin/env node
// Claude Code PreToolUse hook  ->  Reins PLATFORM API (NestJS, /v1/*)  ->  local dialog  ->  Slack.
//
//   1. Ask the platform policy: allow / deny / ask  (POST /v1/policy/evaluate).
//      (Offline fallback: local policy.json next to this file.)
//   2. If "ask": macOS Approve/Deny dialog (~25s) — answer here, never touch Slack.
//   3. If the dialog times out (you're away): escalate (POST /v1/approvals) -> Slack / dashboard -> phone.
//
// Auth = per-employee AGENT TOKEN (Bearer). Configure via ~/.claude/settings.json env.
// Zero dependencies (Node built-ins only). v2 = new platform contract (camelCase, `decision`).

import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { scanText, setCustomDetectors } from "./detectors.mjs";
import { readVault, readCustomDetectors } from "./vault.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKENIZE = process.env.AIREINS_DLP_TOKENIZE !== "0"; // default on; "0" disables detokenization

// Config resolution order: env AIREINS_* (highest) -> ~/.aireins/config.json -> defaults.
function loadCfg() {
  try { return JSON.parse(readFileSync(join(homedir(), ".aireins", "config.json"), "utf8")) || {}; } catch { return {}; }
}
const CFG = loadCfg();
const CFG_BASE = String(CFG.apiBase || "").replace(/\/+$/, "");

const APPROVALS_URL = process.env.AIREINS_APPROVALS_URL || process.env.AIACTIONS_APPROVALS_URL || (CFG_BASE && `${CFG_BASE}/v1/approvals`) || "http://127.0.0.1:8091/v1/approvals";
const EVALUATE_URL = process.env.AIREINS_POLICY_URL || process.env.AIACTIONS_POLICY_URL || (CFG_BASE && `${CFG_BASE}/v1/policy/evaluate`) || APPROVALS_URL.replace(/\/v1\/approvals\/?$/, "/v1/policy/evaluate");
const TOKEN = process.env.AIREINS_TOKEN || process.env.AIACTIONS_TOKEN || process.env.AIREINS_BROKER_TOKEN || process.env.AIACTIONS_BROKER_TOKEN || CFG.token || "";
const SOURCE = process.env.AIREINS_SOURCE || process.env.AIACTIONS_SOURCE || "claude-code";
// Deny-only harness (e.g. Codex): honors ONLY a "deny" decision — it ignores allow/ask/updatedInput
// and runs the command otherwise. So an unresolved "ask" must fail safe to "deny", we force the
// escalation ladder (never a passthrough `ask`), and we can't re-inject detokenized input.
const DENY_ONLY = process.env.AIREINS_DENY_ONLY === "1" || SOURCE === "codex";
// Human-facing agent name for the approval dialog — the gate's decision point must show the RIGHT
// requesting agent (the server audit already records `source`).
const SOURCE_LABEL = SOURCE === "codex" ? "Codex" : SOURCE === "claude-code" ? "Claude Code" : SOURCE;
const FAIL_MODE = (process.env.AIREINS_FAIL_MODE || process.env.AIACTIONS_FAIL_MODE || "deny").toLowerCase();
// Self-limit a touch under Claude Code's PreToolUse `timeout` (plugin.json: 600s) so the hook
// returns its own decision before Claude Code kills it. This is the TOTAL budget (local dialog +
// remote escalation ladder); the server caps the ladder's total wait at what we pass here. At
// 590s it accommodates e.g. a 60s dialog + a 480s Slack rung (= 540s) with headroom.
const HOOK_TIMEOUT_MS = Number(process.env.AIREINS_HOOK_TIMEOUT_MS || process.env.AIACTIONS_HOOK_TIMEOUT_MS || 590_000);
const POLICY_FILE = process.env.AIREINS_POLICY_FILE || process.env.AIACTIONS_POLICY_FILE || join(HERE, "policy.json");
const LOCAL_TIMEOUT_SEC = Number(process.env.AIREINS_LOCAL_TIMEOUT_SEC || process.env.AIACTIONS_LOCAL_TIMEOUT_SEC || 25);
const LOCAL_PROMPT = (process.env.AIREINS_LOCAL_PROMPT || process.env.AIACTIONS_LOCAL_PROMPT || "dialog").toLowerCase();
// Enforcement-mode default used only when the server doesn't specify one (offline / older API).
// "native" = guardrails: an `ask` decision is deferred to the AI tool's OWN permission prompt
// (no Reins dialog, no Slack/escalation); deny/allow are still enforced. Default = ladder.
const ASK_MODE = (process.env.AIREINS_ASK_MODE || process.env.AIACTIONS_ASK_MODE || CFG.askMode || "").toLowerCase();

// Resolve how an `ask` decision is handled: the server's askMode wins; else the local fallback.
function resolveAskMode(evald, fallback) {
  const m = evald && evald.askMode;
  if (m === "native" || m === "ladder") return m;
  return fallback === "native" ? "native" : "ladder";
}

function authHeaders() {
  if (!TOKEN) return {};
  return { authorization: `Bearer ${TOKEN}`, "x-aiactions-token": TOKEN };
}

// When tokenization re-injected real values, RESOLVED_INPUT holds the detokenized tool input.
// It is attached (updatedInput) ONLY on an "allow" — so the real secret reaches the tool only
// after the action is approved, never on deny/ask.
let RESOLVED_INPUT = null;
// On a deny-only harness an unresolved "ask" can't prompt the user, so it must fail safe to "deny".
function adjustForDenyOnly(decision, denyOnly) {
  return denyOnly && decision === "ask" ? "deny" : decision;
}
function emit(decision, reason) {
  const d = adjustForDenyOnly(decision, DENY_ONLY);
  if (d !== decision) reason = `${reason} (blocked — this agent cannot prompt for approval)`;
  const out = { hookEventName: "PreToolUse", permissionDecision: d, permissionDecisionReason: reason };
  // updatedInput (detokenization put-back) is unsupported on deny-only harnesses (they reject it).
  if (!DENY_ONLY && d === "allow" && RESOLVED_INPUT) out.updatedInput = RESOLVED_INPUT;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: out }));
  process.exit(0);
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function loadPolicy() {
  try { return JSON.parse(readFileSync(POLICY_FILE, "utf8")); } catch { return {}; }
}
function matchesAny(patterns, subject) {
  if (!Array.isArray(patterns)) return false;
  return patterns.some((rx) => { try { return new RegExp(rx).test(subject); } catch { return false; } });
}

function bashRisk(cmd) {
  const high =
    /(\brm\b|\bsudo\b|mkfs|\bdd\s+if=|:\(\)\s*\{|chmod\s+-R|chown\s+-R|(curl|wget)[^|]*\|\s*(sh|bash)|>\s*\/dev\/(?!null|stdout|stderr)|\bgit\s+push\b|npm\s+publish|--force\b|\bkubectl\b\s+delete|terraform\s+(apply|destroy))/i;
  const med = /(\bmv\b|\bcp\b|\binstall\b|\bdocker\b|\bkubectl\b|\bpsql\b|\bmysql\b|\bbrew\b)/i;
  if (high.test(cmd)) return "high";
  if (med.test(cmd)) return "medium";
  return "low";
}

function describe(toolName, input) {
  switch (toolName) {
    case "Bash": return { summary: "Run a shell command", subject: input.command || "", risk: bashRisk(input.command || "") };
    case "Write": return { summary: "Create / overwrite a file", subject: input.file_path || "", risk: "medium" };
    case "Edit":
    case "MultiEdit": return { summary: "Edit a file", subject: input.file_path || "", risk: "medium" };
    case "NotebookEdit": return { summary: "Edit a notebook", subject: input.notebook_path || "", risk: "medium" };
    case "WebFetch": return { summary: "Fetch a URL", subject: input.url || "", risk: "low" };
    case "Task": return { summary: "Run a sub-agent", subject: input.description || input.subagent_type || "", risk: "medium" };
    default: return { summary: `Use ${toolName}`, subject: safeJson(input), risk: "medium" };
  }
}
function safeJson(obj) { try { return JSON.stringify(obj, null, 2); } catch { return String(obj); } }

// The full text to DLP-scan for a given tool's input — the command, file content, fetched
// URL+prompt, etc. Scanned locally; only match metadata (no values) leaves the machine.
function scannableText(toolName, input) {
  switch (toolName) {
    case "Bash": return input.command || "";
    case "Write": return `${input.file_path || ""}\n${input.content || ""}`;
    case "Edit": return `${input.file_path || ""}\n${input.old_string || ""}\n${input.new_string || ""}`;
    case "MultiEdit":
      return `${input.file_path || ""}\n` + (Array.isArray(input.edits) ? input.edits.map((e) => `${e.old_string || ""}\n${e.new_string || ""}`).join("\n") : "");
    case "NotebookEdit": return input.new_source || "";
    case "WebFetch": return `${input.url || ""}\n${input.prompt || ""}`;
    case "Task": return `${input.description || ""}\n${input.prompt || ""}`;
    default: return safeJson(input); // mcp__* and anything else: scan the whole input
  }
}

// Reversible tokenization: replace any RNS_ tokens in the tool input with the real values
// from the session vault. Substitution is done on the JSON form (JSON-escaping each value)
// so tokens are resolved wherever they appear. Returns { resolved, used }.
function detokenize(toolInput, vault) {
  let js = JSON.stringify(toolInput);
  let used = false;
  for (const [tok, val] of Object.entries(vault)) {
    if (js.includes(tok)) { js = js.split(tok).join(JSON.stringify(String(val)).slice(1, -1)); used = true; }
  }
  if (!used) return { resolved: toolInput, used: false };
  try { return { resolved: JSON.parse(js), used: true }; } catch { return { resolved: toolInput, used: false }; }
}
function osStr(s) { return '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"'; }

function askLocalDialog(toolName, summary, subject, risk, timeoutSec) {
  return new Promise((resolve) => {
    if (process.platform !== "darwin") return resolve("timeout");
    const body =
      `${SOURCE_LABEL} wants to use: ${toolName}\nRisk: ${risk.toUpperCase()}\n\n${summary}` +
      (subject ? `\n\n${String(subject).slice(0, 400)}` : "") +
      `\n\nNo response in ${timeoutSec}s -> sent to Slack.`;
    const script =
      `display dialog ${osStr(body)} with title "Reins - approve?" ` +
      `buttons {"Deny", "Approve"} default button "Approve" cancel button "Deny" ` +
      `with icon note giving up after ${timeoutSec}`;
    execFile("osascript", ["-e", script], { timeout: (timeoutSec + 5) * 1000 }, (err, stdout) => {
      if (err) {
        if (err.code === 1 && /User canceled|-128/.test(String(err.stderr || err))) return resolve("deny");
        return resolve("timeout");
      }
      const out = String(stdout);
      if (/gave up:true/.test(out)) return resolve("timeout");
      if (/button returned:Approve/.test(out)) return resolve("allow");
      if (/button returned:Deny/.test(out)) return resolve("deny");
      resolve("timeout");
    });
  });
}

// Platform policy. Returns 'allow'|'deny'|'ask', or null if unreachable. `dlp` is the
// metadata-only DLP findings ([{detector,category,count}]) — the server records them and
// may upgrade the decision (e.g. secret detected → ask).
async function serverEvaluate(toolName, subject, risk, dlp) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    const res = await fetch(EVALUATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ toolName, subject, risk, dlp: dlp && dlp.length ? dlp : undefined }),
      signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!res.ok) return { decision: null, dialog: null, reason: null };
    const data = await res.json();
    const decision = ["allow", "deny", "ask"].includes(data.decision) ? data.decision : null;
    return { decision, dialog: data.dialog || null, reason: data.reason || null };
  } catch {
    return { decision: null, dialog: null, reason: null };
  }
}

function localEvaluate(toolName, subject) {
  const policy = loadPolicy();
  if (matchesAny(policy?.autoDeny?.[toolName], subject)) return "deny";
  if (matchesAny(policy?.autoAllowTools, toolName)) return "allow";
  if (matchesAny(policy?.autoAllow?.[toolName], subject)) return "allow";
  return "ask";
}

function failOpen(why) {
  const reason = `Reins: ${why}. Falling back to '${FAIL_MODE}'.`;
  if (FAIL_MODE === "allow") emit("allow", reason);
  if (FAIL_MODE === "deny") emit("deny", reason);
  emit("ask", reason);
}

async function escalate(payload, toolName, summary, subject, risk, startedAt) {
  const remainingMs = Math.max(15_000, HOOK_TIMEOUT_MS - (Date.now() - startedAt));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remainingMs);
  try {
    const res = await fetch(APPROVALS_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({
        source: SOURCE,
        sessionId: payload.session_id,
        cwd: payload.cwd,
        toolName,
        summary,
        subject,
        risk,
        timeoutMs: remainingMs - 5_000,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) failOpen(`platform returned HTTP ${res.status}`);
    const data = await res.json();
    emit(
      data.decision === "allow" ? "allow" : data.decision === "ask" ? "ask" : "deny",
      data.reason || (data.timedOut ? "Timed out — resolved by on-timeout policy." : "Decided via remote approval."),
    );
  } catch (e) {
    clearTimeout(timer);
    failOpen(`platform unreachable (${e?.message || e})`);
  }
}

async function main() {
  const startedAt = Date.now();
  const raw = await readStdin();
  let payload = {};
  try { payload = JSON.parse(raw || "{}"); } catch { emit("ask", "AiActions hook could not parse the tool request; falling back to normal prompt."); }

  const toolName = payload.tool_name || "unknown";
  const toolInput = payload.tool_input || {};
  // Subject/summary/risk are derived from the TOKENIZED input — so the real secret is never
  // shown in the desktop dialog or sent to the server, even when we re-inject it for execution.
  let { summary, subject, risk } = describe(toolName, toolInput);

  // Tokenize mode: resolve any RNS_ tokens against the session vault. We scan the RESOLVED
  // input for DLP (so a real secret heading to an exfil sink is still detected and escalated)
  // and only attach the detokenized input on an eventual "allow".
  let scanInput = toolInput;
  if (TOKENIZE) {
    const vault = readVault(payload.session_id);
    if (Object.keys(vault).length) {
      const { resolved, used } = detokenize(toolInput, vault);
      if (used) { RESOLVED_INPUT = resolved; scanInput = resolved; }
    }
  }

  // Action-level DLP: scan the tool input LOCALLY for PII/secrets (built-in + org custom). Only
  // the match metadata (detector + count, never the value) is sent on. A secret in the action
  // annotates the human-facing prompt and lets the server upgrade an auto-allow to "ask".
  setCustomDetectors(readCustomDetectors());
  const dlpHits = scanText(scannableText(toolName, scanInput));
  const dlpSecrets = dlpHits.filter((h) => h.category === "secret").map((h) => h.detector);
  if (dlpHits.length) summary = `${summary}  [DLP: ${dlpHits.map((h) => `${h.detector}×${h.count}`).join(", ")}]`;

  // 1) Platform policy (server), with offline fallback to local policy.json.
  const evald = await serverEvaluate(toolName, subject, risk, dlpHits);
  let effect = evald.decision;
  if (effect === null) {
    effect = localEvaluate(toolName, subject);
    if (effect === "allow" && dlpSecrets.length) effect = "ask"; // offline: don't auto-allow a secret leak
  }
  if (effect === "allow") emit("allow", evald.reason || "Auto-approved by policy.");
  if (effect === "deny") emit("deny", evald.reason || "Auto-denied by policy.");

  // 2) ask. Guardrails ("native") mode: defer to the AI tool's OWN permission prompt — emit `ask`
  //    and stop (no Reins dialog, no Slack/escalation). Policy deny/allow was already enforced above.
  //    A deny-only harness (Codex) has no native prompt to defer to, so skip it and use the ladder.
  if (!DENY_ONLY && resolveAskMode(evald, ASK_MODE) === "native") {
    emit("ask", evald.reason || "Reins policy: your tool will ask you to confirm this action.");
  }

  // 3) ladder mode: local desktop dialog first. Honor the tenant's dialog config from the server
  //    (enabled + window); fall back to the env settings if absent (older API / offline).
  const dialogOn = evald.dialog ? !!evald.dialog.enabled : LOCAL_PROMPT !== "off";
  const dialogSec = (evald.dialog && evald.dialog.windowSec) || LOCAL_TIMEOUT_SEC;
  if (dialogOn) {
    const local = await askLocalDialog(toolName, summary, subject, risk, dialogSec);
    if (local === "allow") emit("allow", "Approved locally (desktop dialog).");
    if (local === "deny") emit("deny", "Denied locally (desktop dialog).");
  }

  // 4) escalate to Slack / dashboard and block until a decision (or timeout).
  await escalate(payload, toolName, summary, subject, risk, startedAt);
}

// Only run as a hook when executed directly (`node claude-approval-hook-v2.mjs`); importing for
// unit tests must not consume stdin or contact the server.
const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();

// `main` is exported so the multi-call binary (aireins-bin.mjs → `aireins hook approval`) can run
// this gate without a `node` subprocess; the isMain guard keeps direct `node …` and unit-test
// imports side-effect-free. The rest are exported for unit tests.
export { main, bashRisk, matchesAny, detokenize, scannableText, describe, resolveAskMode, adjustForDenyOnly };
