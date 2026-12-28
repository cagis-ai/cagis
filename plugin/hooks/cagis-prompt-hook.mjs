#!/usr/bin/env node
// UserPromptSubmit hook (Claude Code, Codex, …) — DLP + prompt-injection/jailbreak scan on the user's prompt
// BEFORE it reaches the model. DLP applies the org's per-detector policy (cached at
// ~/.cagis/dlp-policy.json by SessionStart): a prompt can't be rewritten, so per detector "block" →
// block; else log+allow; "allow" → ignore (baseline secret→block, PII→log). Injection scanning
// (gate capability) flags jailbreak attempts ("ignore previous instructions", "enable developer
// mode", …) and reports them; it only BLOCKS when CAGIS_INJECTION_BLOCK=1 and a high/critical rule
// hits (the user is the trusted party, so blocking their own prompt is opt-in). Only metadata leaves
// the machine ({detector,count} / injection rule ids + severity). Fail-open: any error allows.
//
// Agents: `hook prompt [--agent <id>]`. The agent's adapter parses the payload (prompt, session id, cwd) and
// renders the {block, reason} result in that agent's protocol; every POST names the agent (beacon `source`,
// DLP event / injection finding `agent` — their `source` / `surface` stay "prompt"). An agent CAGIS cannot
// speak for (unknown, planned, or without a prompt hook) gets no output and nothing is sent. Once the agent is known,
// every early exit (unreadable stdin, DLP and gate both off, a render that fails) answers with that agent's no-op,
// adapter.render("prompt", {}): empty for Claude Code and Codex, "{}" for Antigravity. The session beacon is sent
// only for an event that carries a prompt (Antigravity's PreInvocation fires before every model call), and only on a
// session's first prompt and then at most once per BEACON_INTERVAL_MS (beaconDue); one that did not land is retried
// (beaconMissed).

import { readFileSync, statSync, writeFileSync, utimesSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { processPrompt, scanBudget, setCustomDetectors, setEmailAllowlist } from "./detectors.mjs";
import { scanInjection, topInjection } from "./injection.mjs";
import { readDlpPolicy, readCapabilities, capEnabled, readCustomDetectors, readEmailAllowlist } from "./vault.mjs";
import { log } from "./log.mjs";
import { readStdin, writeAndExit, isRendered, exitNoOp, settleWithin } from "./hook-io.mjs";
import { isAnonSessionId } from "./adapter-kit.mjs";
import { resolveHookEvent } from "./agent-registry.mjs";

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
const BEACON_GRACE_MS = 300; // how long a prompt may wait for its session beacon (see main)
// Time. The smallest UserPromptSubmit timeout an adapter wires is 15 s, and a hook the agent times out does NOT block
// the prompt. So the decision is due DECIDE_BY_MS after the hook starts: the custom detectors get what is left of it
// after the reports' grace (a scan takes at most 1.5 × its budget plus one attempt), at most SCAN_BUDGET_MS; the
// reports go out together and get REPORT_GRACE_MS in all (each is still aborted after 4 s; what has not landed is
// dropped); then the beacon its BEACON_GRACE_MS. ≈ 8.3 s plus one attempt at worst.
const DECIDE_BY_MS = 8000;
const SCAN_BUDGET_MS = 3000;
const REPORT_GRACE_MS = 2000;
// The server needs the beacon now and then, not per prompt: it counts a session "active" when seen in the last 15
// minutes, flags one silent after 5 with no gate decision, and every gate decision refreshes it too.
const BEACON_INTERVAL_MS = 5 * 60_000;
const BEACON_MARKER_TTL_MS = 86_400_000; // a marker older than a day belongs to a finished session
const BEACON_RETRY_MS = 30_000; // a beacon with no answer within the grace is retried this much later (beaconMissed)
const MARKER = /^[0-9a-f]{32}$/;

// Is this session's beacon due? One marker file per (agent, session) under ~/.cagis/beacons, its mtime the last
// send. Due when there is no marker, or it is BEACON_INTERVAL_MS old (or from the future: a clock that went back
// never silences a session). Marks the send BEFORE it happens (so two concurrent prompts do not both send) — but
// PROVISIONALLY, due again BEACON_RETRY_MS on: the request only leaves once the event loop runs, after the
// synchronous scans, and a hook killed before the answer (the agent's timeout, the user cancelling) never gets to
// correct the marker. beaconLanded advances it to a full interval once the server has answered 2xx. Returns
// { file } — file null when it could not be marked — or null when not due. Best-effort, failing toward SENDING: a
// marker it cannot read or write means the beacon goes out (attestation over latency). A new session also prunes
// day-old markers.
function beaconDue(agent, sessionId, now) {
  const dir = join(homedir(), ".cagis", "beacons");
  const file = join(dir, createHash("sha256").update(`${agent}\0${sessionId}`).digest("hex").slice(0, 32));
  let last = null;
  try { last = statSync(file).mtimeMs; } catch { last = null; }
  const age = last === null ? null : now - last;
  if (age !== null && age >= 0 && age < BEACON_INTERVAL_MS) return null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, "", { mode: 0o600 });
    const provisional = new Date(now - BEACON_INTERVAL_MS + BEACON_RETRY_MS);
    utimesSync(file, provisional, provisional);
    if (last === null) pruneMarkers(dir, now);
  } catch { return { file: null }; } // cannot mark: send every time rather than never
  return { file };
}
// The server answered 2xx: the beacon counts as sent, so the session is not due again for BEACON_INTERVAL_MS.
// Best-effort: a marker that cannot be touched only means the beacon is sent again sooner.
function beaconLanded(due, now) {
  if (!due.file) return;
  try { utimesSync(due.file, new Date(now), new Date(now)); } catch { /* the marker is gone: the next prompt sends anyway */ }
}
// A beacon that did not land must not count as sent: rewind its marker so a later prompt sends it again — the next
// prompt after a refused / reset connection or a non-2xx answer (retryAfterMs 0), BEACON_RETRY_MS later when there
// was no answer within the grace (the server may have it, or may be hanging: retrying on every prompt would cost each
// one the grace again; a hook killed before this point leaves beaconDue's provisional marker, which says the same).
// Best-effort.
function beaconMissed(due, now, retryAfterMs) {
  if (!due.file) return;
  const t = new Date(now - BEACON_INTERVAL_MS + retryAfterMs);
  try { utimesSync(due.file, t, t); } catch { /* the marker is gone: the next prompt sends anyway */ }
}
function pruneMarkers(dir, now) {
  for (const name of readdirSync(dir)) {
    if (!MARKER.test(name)) continue;
    try { if (now - statSync(join(dir, name)).mtimeMs > BEACON_MARKER_TTL_MS) rmSync(join(dir, name), { force: true }); } catch { /* best-effort */ }
  }
}

// → true when the server answered 2xx, else false (never throws: fail-open).
async function postJson(url, body) {
  if (!TOKEN) return false;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    }).catch(() => null);
    clearTimeout(t);
    return Boolean(res && res.ok);
  } catch { return false; }
}

// `source` on /v1/dlp/event is the SURFACE ("prompt"); the agent goes in its own `agent` field. Callers send only
// non-empty hit / finding lists.
const report = (agent, hits, action) => postJson(DLP_URL, { source: "prompt", action, dlp: hits.map((h) => ({ detector: h.detector, count: h.count })), agent });
const reportInjection = (agent, findings) => postJson(SECURITY_URL, { surface: "prompt", findings: findings.map((f) => ({ id: f.id, severity: f.severity, count: 1 })), agent });

// `args` = what follows `hook prompt` (cagis-bin passes them). The second parameter is a test seam only (`now`: the
// beacon markers' clock; `scanMs` / `decideByMs`: the custom scan's budget and the decision's deadline).
async function main(args = [], { stdin = process.stdin, io, adapters, now = Date.now, scanMs = SCAN_BUDGET_MS, decideByMs = DECIDE_BY_MS } = {}) {
  const started = performance.now();
  let payload, unreadable = false;
  try { payload = JSON.parse((await readStdin(stdin)) || "{}"); } catch { payload = {}; unreadable = true; }
  const h = resolveHookEvent({ hook: "prompt", cap: "prompt", args, payload, adapters });
  if (!h) return process.exit(0); // an agent CAGIS cannot speak for: allow, print nothing, send nothing
  const { id: agent, adapter, ev } = h;
  if (unreadable) return exitNoOp(adapter, "prompt", ev, io); // nothing to scan → allow, in the agent's protocol
  const caps = readCapabilities();
  const dlpOn = capEnabled(caps, "dlp");
  const gateOn = capEnabled(caps, "gate");
  if (!dlpOn && !gateOn) return exitNoOp(adapter, "prompt", ev, io); // nothing enabled → work as normal
  // #3 — enroll/heartbeat this session for gate-coverage attestation (so a session that runs but never
  // gates a tool — a stripped hook — is detectable). Gated on the gate capability and on a session id the
  // agent sent itself, and on an event that carries a prompt (Antigravity's PreInvocation runs before EVERY model
  // call; one without the user's input is not a prompt). Sent on the session's first prompt, then at most every
  // BEACON_INTERVAL_MS (beaconDue). Started AFTER the synchronous scans, with the reports (postJson arms its 4 s
  // abort at once, and a scan of up to 1.5 × its budget plus one attempt would fire it before the request was written),
  // and given a short grace before exit: process.exit would kill the request in flight.
  const hasPrompt = typeof ev.prompt === "string" && ev.prompt !== "";
  const due = gateOn && hasPrompt && TOKEN && !isAnonSessionId(ev.sessionId) ? beaconDue(agent, ev.sessionId, now()) : null;
  const prompt = hasPrompt ? ev.prompt : "";

  // Every report goes out at once, not awaited in turn; they get REPORT_GRACE_MS together before the answer.
  const pending = [];

  // --- DLP ---
  let dlpBlock = false, dlpBlocked = [];
  if (dlpOn) {
    setCustomDetectors(readCustomDetectors()); setEmailAllowlist(readEmailAllowlist());
    const budget = scanBudget(Math.max(0, Math.min(scanMs, (decideByMs - (performance.now() - started) - REPORT_GRACE_MS) / 1.5)));
    const { hits, block } = processPrompt(prompt, readDlpPolicy(), budget);
    // A custom detector cut short by its time share: its rest was left unscanned and counted one more hit. Metadata only.
    if (budget.overruns.length) log("warn", "dlp.scan_overrun", { surface: "prompt", agent, sessionId: ev.sessionId, detectors: budget.overruns });
    dlpBlock = block;
    if (hits.length) {
      const groups = {};
      for (const h of hits) (groups[h.action] = groups[h.action] || []).push(h);
      for (const [action, hs] of Object.entries(groups)) pending.push(report(agent, hs, action));
      dlpBlocked = hits.filter((h) => h.action === "blocked").map((h) => h.detector);
    }
  }

  // --- Prompt injection / jailbreak ---
  let injFindings = [];
  if (gateOn) {
    injFindings = scanInjection(prompt);
    if (injFindings.length) {
      pending.push(reportInjection(agent, injFindings));
      log("warn", "injection.prompt", { agent, sessionId: ev.sessionId, rules: injFindings.map((f) => f.id) }); // metadata only
    }
  }
  const worstInj = topInjection(injFindings);
  const beacon = due ? postJson(BEACON_URL, { sessionId: ev.sessionId, cwd: ev.cwd ?? undefined, source: agent }) : null;
  const injBlock = INJECTION_BLOCK && worstInj && (worstInj.severity === "high" || worstInj.severity === "critical");

  // DLP block takes precedence (a leaked secret is the more urgent stop), then opt-in injection block.
  let result = { block: false, reason: "" };
  if (dlpBlock) {
    log("warn", "dlp.prompt_blocked", { agent, sessionId: ev.sessionId, detectors: dlpBlocked });
    result = { block: true, reason: `CAGIS DLP blocked this prompt — it contains ${dlpBlocked.join(", ")}. Remove it and resend; rotate the credential if it was a secret.` };
  } else if (injBlock) {
    result = { block: true, reason: `CAGIS blocked this prompt — it looks like a prompt-injection / jailbreak attempt (${worstInj.id}). If this is legitimate, rephrase without instruction-override language.` };
  }
  await settleWithin(pending, REPORT_GRACE_MS);
  // The beacon gets a short bounded grace, not its 4 s fetch timeout: a slow or unreachable server must not stall
  // the user's prompt (main fired it and forgot it). Within the grace it usually lands; past it, process exit
  // drops it — attestation is best-effort.
  if (beacon) {
    const landed = await Promise.race([beacon, new Promise((r) => { const t = setTimeout(() => r(null), BEACON_GRACE_MS); t?.unref?.(); })]);
    if (landed === true) beaconLanded(due, now());
    else beaconMissed(due, now(), landed === false ? 0 : BEACON_RETRY_MS); // null: no answer in time
  }
  // The adapter renders the result in its agent's protocol (Claude Code / Codex: top-level
  // {"decision":"block","reason"}). Best-effort: a render that throws or returns garbage allows the prompt (the
  // agent's no-op answer, or nothing).
  let out = null;
  try { out = adapter.render("prompt", result, ev); } catch { out = null; }
  if (!isRendered(out)) return exitNoOp(adapter, "prompt", ev, io);
  return writeAndExit(out, io); // exits only after stdout/stderr have flushed
}

// Export only — never self-executes. cagis-bin.mjs is the sole entrypoint and runs this as
// `cagis hook prompt [--agent <id>]`; main() is fail-open (any error exits 0), so importing it for tests is
// side-effect-free.
export { main };
