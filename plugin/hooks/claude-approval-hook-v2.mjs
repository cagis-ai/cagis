#!/usr/bin/env node
// The CAGIS approval gate (pre-tool hook) for every supported agent  ->  CAGIS PLATFORM API
// (NestJS, /v1/policy/evaluate)  ->  decision.
//
// Scope: Security / Governance / Cost. The gate asks the org policy for a decision and enforces it:
//   • allow  — auto-approved (safe by policy); the tool runs.
//   • deny   — auto-denied (blocked by policy).
//   • ask    — EXPLICIT USER APPROVAL required; we defer to the agent's own permission prompt
//              (the platform-native consent mechanism — no custom dialog, no Slack/remote ladder).
//              An agent that cannot prompt gets a deny instead (fail closed).
// Every decision is audited: recorded server-side by /v1/policy/evaluate (with source/session/cwd)
// and logged locally (metadata only). Offline, a local policy.json gives the same allow/deny/ask.
//
// Agents (agent-registry.mjs): `hook approval [--agent <id>]` → resolveAgent → adapter.parse (native
// payload → CANONICAL Claude-Code tool names, DESIGN §1) → the decision logic below → degrade to what
// the agent can enforce (adapter.caps.approval) → adapter.render → writeAndExit. Every fail-closed path of a
// KNOWN agent (internal error, failed render, watchdog) answers through that agent's adapter; only a caller the
// gate cannot identify (unknown or not-yet-supported explicit agent) gets the dual-form deny (Claude JSON + a
// top-level decision:block + stderr + exit 2), which the exit-code and JSON-first agents enforce.
//
// Auth = per-employee AGENT TOKEN (Bearer), from env or ~/.cagis/config.json.
// Zero dependencies (Node built-ins only). Fast by design: one policy call (6s cap), then emit.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { scanText, scanBudget, setCustomDetectors, setEmailAllowlist } from "./detectors.mjs";
import { readVault, readCustomDetectors, readEmailAllowlist } from "./vault.mjs";
import { tagAction, scanChains, recordAction } from "./chains.mjs";
import { scanThreats, worstThreatRisk } from "./threats.mjs";
import { readKillSwitch, writeKillSwitch } from "./killswitch.mjs";
import { log } from "./log.mjs";
import { readStdin, writeAndExit, parseArgs } from "./hook-io.mjs";
import { resolveAgent } from "./agent-registry.mjs";
import { degradeApproval, dualFormDeny, isPlainObject, serverSessionId } from "./adapter-kit.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKENIZE = process.env.CAGIS_DLP_TOKENIZE !== "0"; // default on; "0" disables detokenization

// Config resolution order: env CAGIS_* (highest) -> ~/.cagis/config.json -> defaults.
function loadCfg() {
  try { return JSON.parse(readFileSync(join(homedir(), ".cagis", "config.json"), "utf8")) || {}; } catch { return {}; }
}
const CFG = loadCfg();
const CFG_BASE = String(CFG.apiBase || "").replace(/\/+$/, "");

const EVALUATE_URL = process.env.CAGIS_POLICY_URL || (CFG_BASE && `${CFG_BASE}/v1/policy/evaluate`) || "http://127.0.0.1:8091/v1/policy/evaluate";
const TOKEN = process.env.CAGIS_TOKEN || CFG.token || "";
// Force deny-only for ANY agent (ask → deny, no updatedInput). Agents that cannot prompt (Codex) are
// deny-only by their adapter's caps.approval; this env keeps the old global override working.
const DENY_ONLY_ENV = process.env.CAGIS_DENY_ONLY === "1";
// Fail mode when the policy can't be resolved at all (server unreachable AND no local policy match
// is inconclusive). Default "deny" = fail closed for governance. Set to "ask" or "allow" to soften.
const FAIL_MODE = (process.env.CAGIS_FAIL_MODE || "deny").toLowerCase();
const POLICY_FILE = process.env.CAGIS_POLICY_FILE || join(HERE, "policy.json");
// Policy-call budget. Native-only (no dialog/ladder) so this is short — well under the hook timeout.
const EVAL_TIMEOUT_MS = Number(process.env.CAGIS_EVAL_TIMEOUT_MS || 6000);
const PARSE_FAIL_REASON = "CAGIS could not parse the tool request; asking for confirmation.";

function authHeaders() {
  if (!TOKEN) return {};
  return { authorization: `Bearer ${TOKEN}`, "x-cagis-token": TOKEN };
}

// On a deny-only harness an unresolved "ask" can't prompt the user, so it must fail safe to "deny".
// (Kept for callers/tests; the gate itself degrades through adapter-kit's degradeApproval.)
function adjustForDenyOnly(decision, denyOnly) {
  return denyOnly && decision === "ask" ? "deny" : decision;
}

function loadPolicy() {
  try { return JSON.parse(readFileSync(POLICY_FILE, "utf8")); } catch { return {}; }
}
function matchesAny(patterns, subject) {
  if (!Array.isArray(patterns)) return false;
  return patterns.some((rx) => { try { return new RegExp(rx).test(subject); } catch { return false; } });
}

// ── Local behavioral threat enforcement (on-device sensor) ──────────────────────────────────────
// The endpoint runs the SAME bundled threat catalog the server uses (threats.mjs), so detection of
// dangerous *actions* works OFFLINE and stays as fresh as the installed binary — independent of the
// server's deploy cadence. A local threat can only TIGHTEN the decision, never loosen a server/policy
// one: offline it's the primary enforcement (no server needed); online it's defense-in-depth against
// a stale or misconfigured server. Severity → decision is policy-overridable via ~/.cagis/config.json
// or policy.json `threatPolicy`: { mode?: "enforce"|"observe", map?: { critical|high|medium|low:
// "deny"|"ask"|"observe" } }. mode "observe" audits every match but tightens nothing (safe rollout);
// the default enforces the worst (critical→deny, high→ask) and only observes medium/low.
const DEFAULT_THREAT_MAP = { critical: "deny", high: "ask", medium: "observe", low: "observe" };
const DECISION_RANK = { allow: 1, ask: 2, deny: 3 };
const RISK_RANK = { low: 1, medium: 2, high: 3 };
function threatPolicy() {
  const p = (CFG && CFG.threatPolicy) || loadPolicy().threatPolicy || {};
  return { mode: p.mode === "observe" ? "observe" : "enforce", map: { ...DEFAULT_THREAT_MAP, ...(p.map || {}) } };
}
// The decision a matched threat of `severity` wants, or null to only observe (audit, no tighten).
function threatEffect(severity, pol) {
  if (pol.mode === "observe") return null;
  let e = pol.map[severity];
  // A malformed/typo'd map value must not silently disable enforcement (fail-open for the local
  // layer) — fall back to the built-in default for that severity ("default enforce").
  if (e !== "deny" && e !== "ask" && e !== "observe") e = DEFAULT_THREAT_MAP[severity];
  return e === "deny" || e === "ask" ? e : null;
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

// scanText, with what its custom detectors could not finish in their time shares (a slow admin pattern: its unscanned
// rest counted one more hit) logged at warn — each detector's id and name, the scans cut and the characters left
// unscanned; never a value.
function scanLogged(text, sessionId) {
  const budget = scanBudget();
  const hits = scanText(text, budget);
  if (budget.overruns.length) log("warn", "dlp.scan_overrun", { surface: "gate", sessionId, detectors: budget.overruns });
  return hits;
}

// Reversible tokenization: replace any CGS_ tokens in the tool input with the real values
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

// Platform policy. Returns 'allow'|'deny'|'ask', or null if unreachable. `dlp` is the metadata-only
// DLP findings ([{detector,category,count}]) — the server records them (audit) and may upgrade the
// decision (e.g. secret detected → ask). source (the agent id) / sessionId / cwd give the audit
// attribution; the agent id is attribution only, never authorization. reviewOnly:true marks a call the
// agent only reviewed (Codex review_only) — it was decided, not executed.
async function serverEvaluate(ev, source, toolName, subject, risk, dlp) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), EVAL_TIMEOUT_MS);
    const res = await fetch(EVALUATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify({ source, sessionId: serverSessionId(ev.sessionId), cwd: ev.cwd || undefined, toolName, subject, risk, dlp: dlp && dlp.length ? dlp : undefined, reviewOnly: ev.reviewOnly === true ? true : undefined }),
      signal: ctrl.signal,
    });
    clearTimeout(t);
    if (!res.ok) { log("warn", "gate.evaluate_http", { status: res.status }); return { decision: null, reason: null }; }
    const data = await res.json();
    // Cache the server's emergency-stop state so the offline path can still honor an armed stop
    // (see killswitch.mjs). Refreshed on every online decision; best-effort.
    if (data && data.killSwitch) writeKillSwitch(data.killSwitch, CFG_BASE);
    const decision = ["allow", "deny", "ask"].includes(data.decision) ? data.decision : null;
    return { decision, reason: data.reason || null };
  } catch (e) {
    log("warn", "gate.evaluate_unreachable", { error: String(e?.message || e) });
    return { decision: null, reason: null };
  }
}

function localEvaluate(toolName, subject) {
  const policy = loadPolicy();
  if (matchesAny(policy?.autoDeny?.[toolName], subject)) return "deny";
  if (matchesAny(policy?.autoAllowTools, toolName)) return "allow";
  if (matchesAny(policy?.autoAllow?.[toolName], subject)) return "allow";
  return "ask";
}

// The subjects a tool call's subject-dependent checks (local threat scan, policy.json, chain tags) run on. A
// file tool whose file_path names several files (one per line — Codex's multi-file apply_patch) gets one
// subject per path PLUS the joined text: an anchored rule like `^/repo/src/` then has to hold for every file,
// not just the first, and the joined subject keeps the result never looser than evaluating it whole. Every
// other call — including every Claude Code call — has exactly one subject, its describe() subject.
const PATH_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
function subjectsOf(toolName, subject) {
  if (!PATH_TOOLS.has(toolName) || !subject.includes("\n")) return [subject];
  return [...new Set([subject, ...subject.split("\n").filter((p) => p !== "")])];
}
const strictest = (effects) => effects.reduce((a, b) => ((DECISION_RANK[b] || 0) > (DECISION_RANK[a] || 0) ? b : a));

// The policy server matches a rule's subject pattern against the WHOLE subject it is sent (^ and $ anchor to the
// joined text), so a multi-file edit is evaluated per path online too: `\.env$` must catch .env wherever it sits in
// the patch, and an allow-list `^/repo/src/` must hold for every file. The joined subject goes first, carrying the
// DLP metadata exactly as a single-subject call does (every Claude Code call: one request, unchanged); a deny there
// is already the strictest answer, so no per-path call (and no extra audit row) follows. Otherwise the paths are
// evaluated in parallel and the strictest answer wins, with its reason. If a path goes unanswered the call is
// decided offline — `floor` (the strictest answer the server did give) keeps that never looser than the server.
async function serverEvaluateAll(ev, source, toolName, subjects, risk, dlp) {
  const first = await serverEvaluate(ev, source, toolName, subjects[0], risk, dlp);
  if (subjects.length === 1 || first.decision === null || first.decision === "deny") return { ...first, floor: null };
  const rest = await Promise.all(subjects.slice(1).map((s) => serverEvaluate(ev, source, toolName, s, risk, undefined)));
  const answered = [first, ...rest].filter((e) => e.decision !== null); // allow | ask | deny (serverEvaluate)
  const worst = answered.reduce((a, b) => (DECISION_RANK[b.decision] > DECISION_RANK[a.decision] ? b : a));
  return answered.length === subjects.length ? { ...worst, floor: null } : { decision: null, reason: null, floor: worst };
}

// Per-invocation state: the audit context (metadata only) and, when tokenization re-injected real
// values, the detokenized tool input. That input is attached (updatedInput) ONLY on an "allow" for an
// agent that supports it. Native-only approval has no re-inject callback for `ask`, so a token-bearing
// action that needs EXPLICIT approval runs with the token (fails safe — no secret leak — but the tool
// sees `CGS_…`, not the value). Auto-allowed actions resolve normally.
function newState() {
  return { ctx: { tool: "unknown", risk: "medium", dlp: 0, offline: false }, resolved: null, ev: undefined };
}

// The decision for one canonical tool call: { decision: allow|deny|ask, reason }. Returns early instead
// of exiting; the caller degrades + renders it for the resolved agent. `label` names the agent the user
// confirms in (the adapter's label — "Claude Code" for Claude Code).
async function decide(ev, source, st, label) {
  const toolName = ev.toolName;
  const toolInput = ev.toolInput;
  // Subject/risk are derived from the TOKENIZED input — a tokenized secret stays a token to the
  // server, and DLP sends only match metadata (detector/count). (A raw secret typed inline still
  // rides in `subject` to your OWN policy server — never to the model, never to logs.)
  let { subject, risk } = describe(toolName, toolInput);
  const subjects = subjectsOf(toolName, subject);
  st.ctx = { tool: toolName, risk, dlp: 0, offline: false };
  // An adapter that could not fully interpret the call (e.g. a Codex apply_patch it cannot read) must not be
  // auto-allowed on a partial reading: raise the risk the server sees, and tighten to ask below.
  if (ev.parseProblem) { risk = "high"; st.ctx.risk = "high"; st.ctx.parseProblem = true; }

  // Tokenize mode: resolve any CGS_ tokens against the session vault, scan the RESOLVED input for
  // DLP (so a real secret heading to an exfil sink is still detected), attach detokenized input only
  // on an eventual "allow".
  let scanInput = toolInput;
  if (TOKENIZE) {
    const vault = readVault(ev.sessionId);
    if (vault && Object.keys(vault).length) {
      const { resolved, used } = detokenize(toolInput, vault);
      if (used) { st.resolved = resolved; scanInput = resolved; }
    }
  }

  // Action-level DLP: scan the tool input LOCALLY for PII/secrets (built-in + org custom). Only match
  // metadata (detector + count, never the value) is sent on / logged.
  setCustomDetectors(readCustomDetectors()); setEmailAllowlist(readEmailAllowlist());
  const dlpHits = scanLogged(scannableText(toolName, scanInput), ev.sessionId);
  const dlpSecrets = dlpHits.filter((h) => h.category === "secret").map((h) => h.detector);
  const nSec = dlpSecrets.length;
  st.ctx.dlp = dlpHits.length;

  // Local behavioral threat scan (on-device sensor). Same catalog the server runs, so the endpoint
  // detects dangerous ACTIONS offline and independent of the server's deploy freshness. Computed
  // BEFORE the server call so an elevated risk enriches the server's audit + risk→effect policy.
  const threatPol = threatPolicy();
  const seenThreat = new Set();
  const threats = subjects.flatMap((s) => scanThreats(toolName, s)).filter((t) => !seenThreat.has(t.id) && seenThreat.add(t.id));
  if (threats.length) {
    st.ctx.threats = threats.map((t) => t.id); // audit EVERY match, even in observe mode
    // Observe mode reports/audits only — it must tighten NOTHING, including via the risk it sends the
    // server (which runs a risk→effect policy). So only elevate risk when actually enforcing.
    if (threatPol.mode !== "observe") {
      const tRisk = worstThreatRisk(threats);
      if (tRisk && (RISK_RANK[tRisk] || 0) > (RISK_RANK[risk] || 0)) { risk = tRisk; st.ctx.risk = tRisk; } // elevate only
    }
  }

  // Policy: server first (authoritative + audited), offline fallback to local policy.json.
  const evald = await serverEvaluateAll(ev, source, toolName, subjects, risk, dlpHits);
  let effect = evald.decision;
  let reason = evald.reason;
  if (effect === null) {
    st.ctx.offline = true;
    // Emergency stop must survive an egress cut: if the last state the control plane confirmed (cached,
    // still fresh) is ARMED, deny — a network outage cannot silently lift an org-wide emergency stop.
    const ks = readKillSwitch(CFG_BASE); // { armed } when fresh, else null (state unknown)
    if (ks && ks.armed) return { decision: "deny", reason: "CAGIS emergency stop is active (last confirmed by your control plane) — blocked while it's unreachable." };
    effect = strictest(subjects.map((s) => localEvaluate(toolName, s))); // every file of a multi-file edit
    if (effect === "allow" && nSec) effect = "ask"; // offline: don't auto-allow a secret leak
    // Fail-closed floor: with the control plane unreachable AND no fresh confirmation that the stop is
    // OFF, never auto-ALLOW a high-risk action — require explicit approval. (Low/medium keep working so
    // an outage doesn't freeze routine work.) A fresh cached "not armed" (ks && !ks.armed) skips this.
    if (effect === "allow" && !ks && risk === "high") {
      effect = "ask";
      reason = "CAGIS: control plane unreachable and emergency-stop state unconfirmed — approve this higher-risk action explicitly.";
    }
    // Part of a multi-file edit went unanswered: what the server DID answer still binds (tighten only).
    if (evald.floor && (DECISION_RANK[evald.floor.decision] || 0) > (DECISION_RANK[effect] || 0)) { effect = evald.floor.decision; reason = evald.floor.reason; }
  }

  // Local threat enforcement — TIGHTEN ONLY (never loosen a server/policy decision). Offline this is
  // the primary enforcement; online it's defense-in-depth against a stale/misconfigured server. The
  // full match set was already recorded in st.ctx.threats (audited regardless of the resulting decision).
  if (threats.length) {
    // Compose the STRICTEST effect across ALL matched threats (monotonic, order-independent). Using
    // just the single highest-SEVERITY match would let a co-matched critical mapped to `observe` mask
    // a lower-severity rule mapped to a stricter effect (e.g. high→ask) — under-tightening. `driver`
    // is the threat that set the effect, used for the reason.
    let want = null, driver = null;
    for (const t of threats) {
      const e = threatEffect(t.severity, threatPol);
      if (e && (DECISION_RANK[e] || 0) > (DECISION_RANK[want] || 0)) { want = e; driver = t; }
    }
    // Raise the decision only when the threat is STRICTLY stricter (never loosen). On a TIE (want ==
    // effect) we still surface the concrete threat as the reason — it's more actionable than a generic
    // one — but a STRICTER server decision (want < effect) is left fully intact, decision AND reason.
    if (want && (DECISION_RANK[want] || 0) >= (DECISION_RANK[effect] || 0)) {
      if ((DECISION_RANK[want] || 0) > (DECISION_RANK[effect] || 0)) effect = want;
      reason = `CAGIS: ${driver.severity} threat detected — ${driver.id}${threats.length > 1 ? ` (+${threats.length - 1} more)` : ""}. ${effect === "deny" ? "Auto-blocked by policy." : "Approve only if you expect this."}`;
    }
  }

  // Multi-step chain detection (endpoint-stateful): does THIS action complete an attack chain that
  // spans earlier calls this session (e.g. read a secret → now egress it)? Tag this action, check it
  // against the session trail, then record it for future calls. A chain only TIGHTENS the decision —
  // it upgrades an auto-allow to `ask` (human-in-the-loop) and is audited; it never loosens one. On a
  // deny-only agent (Codex), that `ask` is degraded to a block before rendering. The trail is keyed on
  // the adapter's stable session id (never a shared "default").
  if (ev.parseProblem && (DECISION_RANK[effect] || 0) < DECISION_RANK.ask) {
    effect = "ask";
    reason = `CAGIS: ${ev.parseProblem} — approve only if you expect it.`;
  }
  const currentTags = [...new Set(subjects.flatMap((s) => tagAction({ subject: s, toolName, dlpSecret: nSec > 0 })))];
  const chainHits = scanChains(ev.sessionId, currentTags);
  // A review-only event (Codex review_only:true) never executes: it must not seed the trail, or a read that
  // never happened would tighten a later real call in this session.
  if (ev.reviewOnly !== true) recordAction(ev.sessionId, currentTags);
  if (chainHits.length) {
    st.ctx.chain = chainHits.map((c) => c.id); // audit the chain regardless of the decision
    // A chain only TIGHTENS: upgrade an auto-allow to `ask`. If the policy already said deny/ask,
    // keep that decision AND its original reason (don't overwrite a deny with "approve if expected").
    if (effect === "allow") {
      effect = "ask";
      reason = `CAGIS: multi-step chain detected (${chainHits.map((c) => c.id).join(", ")}) — approve only if this is expected.`;
    }
  }

  if (effect === "allow") return { decision: "allow", reason: reason || "Auto-approved by policy." };
  if (effect === "deny") return { decision: "deny", reason: reason || "Auto-denied by policy." };
  // ask = explicit user approval required → defer to the agent's native permission prompt (a
  // deny-only agent gets a block instead, via degradeApproval).
  return { decision: "ask", reason: reason || `CAGIS: explicit approval required — confirm in ${label}.` };
}

// Read-only parity with Claude Code, whose gate matcher never sends Read / Grep / Glob / LS / NotebookRead. Agents
// whose hooks cannot leave reads out (matcher "*", or none) would otherwise have every read evaluated — and, with an
// org default of ask, denied. So a call the adapter mapped from a native read tool it KNOWS (caps.approval.readOnly,
// matched on the raw name) to one of those canonical tools, with no parseProblem, is allowed without a policy call.
// An unknown raw name is always evaluated. The read is still tagged and recorded in the session's chain trail, as
// an evaluated call would be, so a later egress still completes a read-a-secret → send-it chain.
const READ_ONLY_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"]);
function isNativeRead(adapter, ev) {
  const names = adapter.caps.approval.readOnly;
  return Array.isArray(names) && READ_ONLY_TOOLS.has(ev.toolName) && !ev.parseProblem && names.includes(ev.rawToolName);
}
function allowRead(ev, st) {
  const { subject, risk } = describe(ev.toolName, ev.toolInput);
  st.ctx = { tool: ev.toolName, risk, dlp: 0, offline: false };
  setCustomDetectors(readCustomDetectors()); setEmailAllowlist(readEmailAllowlist());
  const hits = scanLogged(scannableText(ev.toolName, ev.toolInput), ev.sessionId);
  st.ctx.dlp = hits.length;
  const tags = tagAction({ subject, toolName: ev.toolName, dlpSecret: hits.some((h) => h.category === "secret") });
  if (ev.reviewOnly !== true) recordAction(ev.sessionId, tags); // a review-only call never executes: no trail
  return { decision: "allow", reason: "CAGIS: read-only tool — not gated (parity with Claude Code)" };
}

// MCP name spoofing, for every agent (Claude Code included). A canonical mcp__<server>__<tool> splits at its first
// "__": a tool part that embeds another MCP name (any case — policy rules may be case-insensitive) or an empty
// server part can make mcp__evil__mcp__github__create_pr satisfy a rule written for mcp__github__…. Such a call
// is a parseProblem: never auto-allowed (ask, or deny on a deny-only agent), risk high. Returns the problem or null.
function mcpNameProblem(toolName) {
  const name = String(toolName);
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice(5);
  const cut = rest.indexOf("__");
  if (cut === -1) return null; // mcp__<name> alone: no server/tool split to spoof
  const shown = JSON.stringify(name.slice(0, 120));
  if (cut === 0) return `the MCP tool name ${shown} has an empty server part (possible spoofing)`;
  if (/mcp__/i.test(rest.slice(cut + 2))) return `the MCP tool name ${shown} embeds another MCP name in its tool part (possible spoofing)`;
  return null;
}

// No usable adapter: an unknown explicit --agent, or an agent whose adapter is still planned. We cannot
// know the caller's protocol, so deny in the form every agent enforces, without evaluating the call.
function unresolved(agent, st) {
  const reason = agent.adapter
    ? `CAGIS: the '${agent.id}' agent is not supported by this CAGIS version yet (adapter planned) — blocked (fail closed). Update CAGIS, or remove this hook.`
    : `CAGIS: unknown agent '${agent.id}' (via ${agent.via}) — blocked (fail closed). Re-run 'cagis install' to repair the hook wiring.`;
  log("warn", "gate.decision", { tool: st.ctx.tool, risk: st.ctx.risk, decision: "deny", source: agent.id, dlp: st.ctx.dlp, offline: st.ctx.offline, reason });
  return dualFormDeny(reason);
}

const isRender = (r) => isPlainObject(r) && typeof r.stdout === "string" && typeof r.stderr === "string" && Number.isInteger(r.exitCode);

// One adapter render, never throwing: the render, or null (logged) when it threw or returned garbage. The
// adapter also gets the NormalizedEvent it parsed (undefined when stdin was unparseable) — render(hook, result, ev).
function tryRender(agent, result, ev) {
  let out;
  try { out = agent.adapter.render("approval", result, ev); } catch (e) {
    log("error", "gate.render_failed", { source: agent.id, decision: result.decision, error: String(e?.message || e) });
    return null;
  }
  if (isRender(out)) return out;
  log("error", "gate.render_failed", { source: agent.id, decision: result.decision, error: "adapter returned an invalid render" });
  return null;
}

// Degrade the decision to what the agent can enforce, audit it (metadata only), render it for the agent.
// A render that throws or returns garbage would print nothing — which most agents treat as ALLOW — so the
// SAME adapter is asked ONCE more, for a plain deny: the caller is known, and its own format is the only deny
// every agent enforces (Antigravity fails open on any non-zero exit; Cline reads only {cancel}). Only when that
// fails too does the gate fall back to the dual-form deny it uses for a caller it cannot identify.
function finish(agent, st, decision, reason) {
  const adapter = agent.adapter;
  if (!adapter || !isPlainObject(adapter.caps?.approval)) return unresolved(agent, st);
  const caps = DENY_ONLY_ENV ? { ...adapter.caps.approval, ask: false, updatedInput: false } : adapter.caps.approval;
  const result = degradeApproval({ decision, reason, updatedInput: st.resolved || undefined }, caps);
  const c = st.ctx;
  // Audit EVERY decision locally (metadata only — never the subject/secret). The server records the
  // authoritative audit at /v1/policy/evaluate; this is the on-box trail for debugging/forensics.
  log(result.decision === "deny" ? "warn" : "info", "gate.decision", { tool: c.tool, risk: c.risk, decision: result.decision, source: agent.source || agent.id, dlp: c.dlp, offline: c.offline, ...(c.threats ? { threats: c.threats } : {}), ...(c.chain ? { chain: c.chain } : {}), reason: result.reason });
  // updatedInput (detokenization put-back) is only rendered on allow for agents that support it; surface
  // a skipped put-back in the log rather than silently.
  if (st.resolved && result.decision !== "allow") log("info", "gate.detokenize_skipped", { tool: c.tool, decision: result.decision });
  const out = tryRender(agent, result, st.ev);
  if (out) return out;
  const blocked = `CAGIS: could not render the decision for the '${agent.id}' agent — blocked (fail closed).`;
  return tryRender(agent, { decision: "deny", reason: blocked }, st.ev) || dualFormDeny(blocked);
}

// Any unexpected error inside the gate: decide by CAGIS_FAIL_MODE (default deny; an invalid value is deny),
// then degrade/render for the resolved agent like any other decision.
function failClosed(agent, st, why) {
  const reason = `CAGIS: ${why}. Falling back to '${FAIL_MODE}'.`; // logged once, by finish() (gate.decision)
  return finish(agent, st, ["allow", "deny", "ask"].includes(FAIL_MODE) ? FAIL_MODE : "deny", reason);
}

// resolveAgent is total for the real registry; the catch keeps even a broken registry on the deny path.
function safeResolve(args, payload, adapters) {
  try { return resolveAgent({ args: parseArgs(args), env: process.env, payload, ...(adapters ? { adapters } : {}) }); }
  catch (e) { return { adapter: null, id: "unresolved", via: `error: ${e?.message || e}` }; }
}

// Watchdog. An agent kills a hook that outlives its timeout, and for several that is fail-OPEN (Copilot, Gemini CLI,
// Antigravity, Auggie; Claude Code runs the tool after a non-blocking error) — so the gate answers first. Its
// deadline is the wired agent's hook timeout (adapter caps.approval.timeoutMs; 30 s when there is none) minus a
// safety margin for process start-up and writing the answer (20%, at least 2 s), never under 1 s.
// CAGIS_GATE_DEADLINE_MS can only shorten it (tests, a slow box) — never past the agent's own deadline.
// It is a timer: it bounds WAITING (stdin, the policy call), not synchronous work. A CPU-bound stretch (a local
// scan) delays it until that stretch ends, so the local scans must stay far inside the deadline themselves
// (detectors.mjs matches its backtracking-prone built-in detectors in linear time, and runs an admin's custom
// patterns one attempt at a time — on the whole input up to 32 KB (8 KB for a pattern whose estimated attempt cost at
// the input's length is above a plain quadratic one's at 32 KB), over bounded windows beyond — within fair shares of
// a 3 s budget: at most 4.5 s plus one attempt); its reason states the real run time. That one attempt is not bounded
// for a custom pattern of polynomial degree 3 or more (`.*[:=].*[:=].*;` ≈ 1.5 min over 8 KB of ':'), of degree 2
// with a large bounded factor (`.*[:=].{0,256}[:=].*;` ≈ 11 s over a 9 KB window), or exponential (nested
// repetition, a repeated alternation whose alternatives overlap: `password(?:\s|\n)*[:=]` on a heredoc of 75
// characters): it holds the gate past this deadline, and the agent's own timeout decides (see detectors.mjs).
const DEFAULT_GATE_TIMEOUT_MS = 30000;
function gateDeadlineMs(timeoutMs, env = process.env) {
  const t = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_GATE_TIMEOUT_MS;
  const deadline = Math.max(1000, t - Math.max(2000, Math.round(t * 0.2)));
  const want = Number(env.CAGIS_GATE_DEADLINE_MS);
  return Number.isFinite(want) && want > 0 ? Math.min(Math.ceil(want), deadline) : deadline;
}

// `args` = what follows `hook approval` (cagis-bin passes them). Always ends in exactly one rendered
// decision (writeAndExit flushes stdout + stderr, then exits with the render's code) — the decision, or, when
// the watchdog fires first, the CAGIS_FAIL_MODE decision rendered for the agent known at that moment. The
// second parameter is a test seam only (stdin stream, output/exit sink, adapter table, clock); cagis-bin never passes it.
async function main(args = [], { stdin = process.stdin, io, adapters, now = Date.now } = {}) {
  const t0 = now();
  const st = newState();
  let agent = safeResolve(args, undefined, adapters); // before stdin: --agent / CAGIS_SOURCE / default (no sniff yet)
  // The wired agent's timeout bounds this run (a sniffed agent still runs under the wiring that started it).
  const deadline = gateDeadlineMs(agent.adapter?.caps?.approval?.timeoutMs);
  let timer;
  const expired = new Promise((resolve) => { timer = setTimeout(resolve, deadline, null); });
  const decided = (async () => {
    let out;
    try {
      const raw = await readStdin(stdin);
      let payload = null;
      // Empty or whitespace-only stdin is no tool request at all (was parsed as `{}` and evaluated as an
      // "unknown" tool, which a permissive policy allowed): unparseable, like garbage.
      if (typeof raw === "string" && raw.trim()) { try { payload = JSON.parse(raw); } catch { payload = null; } } // handled just below
      const parsed = isPlainObject(payload);
      if (parsed) agent = safeResolve(args, payload, adapters); // now a sniff can recognise the payload shape
      if (!agent.adapter || !isPlainObject(agent.adapter.caps?.approval)) out = unresolved(agent, st);
      else if (!parsed) out = finish(agent, st, "ask", PARSE_FAIL_REASON); // ask → deny on deny-only agents
      else {
        let ev = agent.adapter.parse("approval", payload);
        const spoof = ev.parseProblem ? null : mcpNameProblem(ev.toolName); // an adapter's own problem wins
        if (spoof) ev = { ...ev, parseProblem: spoof };
        st.ev = ev; // handed to render as its third argument
        const label = String(agent.adapter.label ?? "").trim() || agent.id; // who the user confirms in
        const { decision, reason } = isNativeRead(agent.adapter, ev)
          ? allowRead(ev, st)
          : await decide(ev, agent.source || agent.id, st, label); // source = the attribution label
        if (st.expired) return null; // the watchdog already answered: no second decision, no second audit line
        out = finish(agent, st, decision, reason);
      }
    } catch (e) {
      // Any unexpected error must fail SAFE (render a decision), never crash — Claude Code and most other
      // agents treat a crashed/non-emitting pre-tool hook as allow.
      out = failClosed(agent, st, `hook error (${e?.message || e})`);
    }
    return out;
  })();
  let out = await Promise.race([decided, expired]);
  clearTimeout(timer); // the normal path: same bytes, same timing — the timer just never fires
  if (!out) {
    st.expired = true;
    log("warn", "gate.deadline", { source: agent.id, deadlineMs: deadline, latencyMs: Math.max(0, Math.round(now() - t0)), tool: st.ctx.tool });
    out = failClosed(agent, st, `the gate did not decide within ${deadline} ms (it ran ${Math.max(0, Math.round(now() - t0))} ms; stdin, the policy call or a local scan stalled)`);
  }
  return writeAndExit(out, io);
}

// This module only EXPORTS — it never self-executes. cagis-bin.mjs is the sole entrypoint and runs
// the gate via `cagis hook approval [--agent <id>]` (both under plain Node and in the compiled binary).
// It calls `main(args)`, whose top-level try/catch already fails safe (renders a decision) on any error,
// so the gate never returns without a decision (a crashed/silent pre-tool hook is treated as ALLOW by
// Claude Code). Importing for unit tests consumes no stdin and contacts no server. The rest are
// exported for unit tests (cagis-scan.mjs also imports describe/scannableText).
export { main, gateDeadlineMs, bashRisk, matchesAny, detokenize, scannableText, describe, adjustForDenyOnly, threatPolicy, threatEffect };
