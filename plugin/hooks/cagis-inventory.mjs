#!/usr/bin/env node
// CAGIS SessionStart hook — inventory the local AI assets (skills / agents / hooks / MCP
// servers / installed plugins / desktop apps) and push them to the CAGIS server
// (agent token → org + user). Fire-and-forget; best-effort; never blocks or fails the session.
//
//   cagis hook inventory                       Claude Code: the full flow below (Claude assets, settings.json
//                                              telemetry + permissions, CLI staging, skew notice)
//   cagis hook inventory --agent <other id>    the agent-neutral sync only (DESIGN §2.4): signed self-update,
//                                              capability + DLP caches, a minimal inventory POST tagged with
//                                              `source` — never touches ~/.claude, prints nothing
//
// Configuration (token, base URL, endpoint overrides, HOME) is read when main() runs, not at import, so one
// loaded module serves any environment.

import { readFileSync, readdirSync, writeFileSync, chmodSync, mkdirSync, copyFileSync } from "node:fs";
import { homedir, hostname, platform, release } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeDlpPolicy, writeCapabilities, readCapabilities, capEnabled, writeCustomDetectors, writeEmailAllowlist } from "./vault.mjs";
import { missingManagedHooks, hookSkewNotice, selfHeal } from "./cagis.mjs";
import { runSelfUpdate } from "./cagis-selfupdate.mjs";
import { parseArgs, noOpAnswer, isRendered } from "./hook-io.mjs";
import { resolveAgent, ADAPTERS } from "./agent-registry.mjs";
import { pendingNoticeText, clearNotices } from "./notices.mjs";

// Everything main() needs from the environment, read at call time. NOTE: the inventory endpoint is
// `inventoryUrl`, never a binding named `URL` — that would shadow the global URL constructor, breaking
// scrubUrl()'s `new URL()` (credentials would then leak past the regex fallback).
export function loadConfig(env = process.env) {
  const home = homedir();
  let cfg = {};
  try { cfg = JSON.parse(readFileSync(join(home, ".cagis", "config.json"), "utf8")) || {}; } catch { cfg = {}; }
  const base = String(env.CAGIS_API_BASE || cfg.apiBase || "").replace(/\/+$/, "");
  const url = (key, path) => env[key] || (base && `${base}${path}`) || `http://127.0.0.1:8091${path}`;
  return {
    home, cfg, base,
    token: env.CAGIS_TOKEN || cfg.token || "",
    // Zero-touch enrollment opt-in (org/enterprise): when set, the SessionStart hook self-heals governance from
    // the marketplace-delivered plugin (wire settings.json + pin the verifier key) instead of just nudging the
    // user to run `cagis install`. Off by default — auto-modifying a user's settings is opt-in.
    autoEnroll: env.CAGIS_AUTO_ENROLL === "1" || cfg.autoEnroll === true,
    inventoryUrl: url("CAGIS_INVENTORY_URL", "/v1/inventory"),
    policyUrl: url("CAGIS_DLP_POLICY_URL", "/v1/dlp/policy"),
    capsUrl: url("CAGIS_CAPS_URL", "/v1/capabilities"),
    permsUrl: url("CAGIS_PERMS_URL", "/v1/permissions"),
    versionUrl: url("CAGIS_VERSION_URL", "/v1/plugin/version"),
  };
}
const OTEL_KEYS = ["CLAUDE_CODE_ENABLE_TELEMETRY", "OTEL_LOGS_EXPORTER", "OTEL_METRICS_EXPORTER", "OTEL_EXPORTER_OTLP_PROTOCOL", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_LOG_RAW_API_BODIES", "OTEL_EXPORTER_OTLP_HEADERS"];

const safe = (fn) => { try { fn(); } catch { /* best-effort */ } };
const listDir = (p) => { try { return readdirSync(p, { withFileTypes: true }); } catch { return []; } };
// Content hash of a file-backed asset (skill SKILL.md / agent .md) so the server can detect a silent
// redefinition (integrity drift) across sessions. Metadata only — the CONTENT never leaves the machine.
const fileSha = (p) => { try { return createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 16); } catch { return undefined; } };

// Zero-setup telemetry: from the token + base URL given at plugin install, write the OTEL env
// into ~/.claude/settings.json so Claude Code exports usage + raw-body DLP audit DIRECT to the
// server — no flag, no env file, no setup command. Idempotent (only writes when something
// changed); takes effect on the next Claude Code start. Opt out with config.json `"otel": false`
// or CAGIS_OTEL_AUTO=0. Managed settings (MDM) still take precedence over this user file.
function autoProvisionTelemetry(ctx, caps) {
  if (process.env.CAGIS_OTEL_AUTO === "0") return;
  const { home: HOME, cfg: CFG, token: TOKEN, base: BASE } = ctx;
  const sp = join(HOME, ".claude", "settings.json");
  let s = {};
  try { s = JSON.parse(readFileSync(sp, "utf8")) || {}; } catch { /* fresh settings */ }
  s.env = s.env || {};
  let changed = false;
  let enabling = false;
  const nudgeFile = join(HOME, ".cagis", ".otel-nudge");
  // Disabled (admin turned off the `audit` capability, config opt-out, or no creds) → strip the
  // OTEL env so telemetry stops next session. Enabled → write it from the install token + URL.
  if (CFG.otel === false || !capEnabled(caps, "audit") || !TOKEN || !BASE) {
    for (const k of OTEL_KEYS) if (k in s.env) { delete s.env[k]; changed = true; }
    safe(() => { if (changed) writeFileSync(nudgeFile, "0"); }); // allow re-nudge if re-enabled later
  } else {
    enabling = true;
    const want = {
      CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_LOGS_EXPORTER: "otlp", OTEL_METRICS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json", OTEL_EXPORTER_OTLP_ENDPOINT: `${BASE}/v1/otlp`,
      OTEL_LOG_RAW_API_BODIES: "1", OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${TOKEN}`,
    };
    for (const [k, v] of Object.entries(want)) if (s.env[k] !== v) { s.env[k] = v; changed = true; }
  }
  if (changed) {
    try { writeFileSync(sp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 }); chmodSync(sp, 0o600); } catch { /* best-effort */ }
    // OTEL env is read at Claude Code STARTUP, so a just-enabled config only activates next launch.
    // Nudge once so the user knows to restart (otherwise audit/forensic silently stay empty).
    if (enabling) otelNudge(nudgeFile);
  }
}

function otelNudge(nudgeFile) {
  try { if (readFileSync(nudgeFile, "utf8").trim() === "1") return; } catch { /* not nudged yet */ }
  try { writeFileSync(nudgeFile, "1"); } catch { /* ignore */ }
  if (platform() === "darwin") {
    execFile("osascript", ["-e", 'display notification "Audit telemetry enabled — restart Claude Code to start sending raw-body audit to CAGIS." with title "CAGIS"'], () => {});
  }
}
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

// Version check: compare the installed plugin version to the server's latest and nudge once
// per new version (macOS notification). Best-effort; never blocks.
function installedVersion() {
  // Read the version from the staged CLI's own plugin.json first (that's the layout `cagis install` writes,
  // and what self-update replaces) so the version reflects what's actually running; fall back to the
  // marketplace-plugin layout (../.claude-plugin/plugin.json). Getting this right is what stops self-update
  // from re-applying the same version every session.
  const dir = dirname(fileURLToPath(import.meta.url));
  for (const p of [join(dir, "plugin.json"), join(dir, "..", ".claude-plugin", "plugin.json")]) {
    try { return JSON.parse(readFileSync(p, "utf8")).version || ""; } catch { /* try next */ }
  }
  return "";
}
function semverLt(a, b) {
  const pa = String(a).split("."), pb = String(b).split(".");
  for (let i = 0; i < 3; i++) { const x = +pa[i] || 0, y = +pb[i] || 0; if (x < y) return true; if (x > y) return false; }
  return false;
}
function nudge(ctx, installed, latest) {
  const f = join(ctx.home, ".cagis", ".version-nudge");
  try { if (readFileSync(f, "utf8").trim() === latest) return; } catch { /* not nudged yet */ }
  try { writeFileSync(f, latest); } catch { /* ignore */ }
  if (platform() === "darwin") {
    const msg = `v${latest} available (you have v${installed}). Run: claude plugin update cagis@cagis`.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    execFile("osascript", ["-e", `display notification "${msg}" with title "CAGIS plugin update"`], () => {});
  }
}
function versionCheck(ctx) {
  const installed = installedVersion();
  if (!installed || !ctx.token) return;
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 6000);
  fetch(ctx.versionUrl, { method: "POST", headers: { authorization: `Bearer ${ctx.token}` }, signal: c.signal })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => { if (d && d.latest && semverLt(installed, d.latest)) nudge(ctx, installed, d.latest); })
    .catch(() => {})
    .finally(() => clearTimeout(t));
}

// If a signed-update key is pinned (~/.cagis/update-key.pub, written by `cagis install`), pull + VERIFY +
// stage a newer signed release and re-wire, then notify to restart. No key ⇒ `noKey()` (the Claude path's
// version nudge; nothing for other agents). Best-effort and fail-open — never blocks the session;
// verification lives in cagis-selfupdate.mjs. deps (tests): selfUpdate, spawn, notify.
async function trySelfUpdate(ctx, { label = "Claude Code", noKey = () => {}, deps = {} } = {}) {
  // The compiled binary (Bun) runs every hook as `<binary> hook …`: a .mjs bundle staged into ~/.cagis/cli never
  // takes effect there, its own plugin.json is embedded (installedVersion() reads "", so every release looks newer)
  // and the re-wire below would spawn the binary with a .mjs path. It would download, stage and announce "Updated"
  // on every session. Until binary releases are signed and swapped in, the binary only nudges (noKey).
  if (typeof globalThis.Bun !== "undefined") { noKey(); return; }
  let pinnedKeyPem = "";
  try { pinnedKeyPem = readFileSync(join(ctx.home, ".cagis", "update-key.pub"), "utf8"); } catch { /* not pinned */ }
  if (!pinnedKeyPem) { noKey(); return; }
  const { selfUpdate = runSelfUpdate, spawn: spawnProc = spawnDetached, notify = notifyMac } = deps;
  const cliDir = join(ctx.home, ".cagis", "cli");
  const r = await Promise.resolve().then(() => selfUpdate({
    base: ctx.base, token: ctx.token, pinnedKeyPem, currentVersion: installedVersion(), cliDir,
    // Re-wire on the TRUSTED plugin path (not a governed shell call): the freshly-staged CLI re-runs
    // `install --no-config` — Claude Code's settings.json hooks (so a newly-added hook event lands) plus every
    // agent remembered in ~/.cagis/config.json `agents` — reusing the existing token.
    spawnFn: (dir) => { try { spawnProc(process.execPath, [join(dir, "cagis-bin.mjs"), "install", "--no-config"]); } catch { /* re-wire best-effort */ } },
  })).catch(() => null);
  if (r && r.ok) notify("CAGIS updated", `Updated to v${r.version}. Restart ${label} to apply.`);
}
function spawnDetached(cmd, argv) {
  const ch = spawn(cmd, argv, { detached: true, stdio: "ignore" });
  ch.unref();
}
function notifyMac(title, text) {
  if (platform() !== "darwin") return;
  const esc = (v) => String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  execFile("osascript", ["-e", `display notification "${esc(text)}" with title "${esc(title)}"`], () => {});
}

// Sync the org's Claude Code permission rules into ~/.claude/settings.json so the org controls
// what auto-allows / hard-denies (no per-laptop prompts for org-approved commands). Tracks the
// CAGIS-managed set in ~/.cagis/.managed-perms.json so removing a rule in the dashboard removes
// it here too, while leaving the employee's own rules untouched. Opt out with CAGIS_PERMS_AUTO=0.
function syncPermissions(ctx, perms) {
  if (process.env.CAGIS_PERMS_AUTO === "0" || !perms) return;
  const HOME = ctx.home;
  const sp = join(HOME, ".claude", "settings.json");
  let s = {};
  try { s = JSON.parse(readFileSync(sp, "utf8")) || {}; } catch { /* fresh */ }
  s.permissions = s.permissions || {};
  const mp = join(HOME, ".cagis", ".managed-perms.json");
  let prev = {};
  try { prev = JSON.parse(readFileSync(mp, "utf8")) || {}; } catch { /* none yet */ }
  const next = { allow: [], deny: [], ask: [] };
  let changed = false;
  for (const k of ["allow", "deny", "ask"]) {
    const want = Array.isArray(perms[k]) ? perms[k].filter((x) => typeof x === "string") : [];
    next[k] = want;
    const cur = Array.isArray(s.permissions[k]) ? s.permissions[k] : [];
    const prevK = Array.isArray(prev[k]) ? prev[k] : [];
    // keep the employee's own + still-managed rules; drop CAGIS-removed; add the new managed set.
    const merged = [...new Set([...cur.filter((x) => !prevK.includes(x) || want.includes(x)), ...want])];
    if (JSON.stringify(merged) !== JSON.stringify(cur)) { s.permissions[k] = merged; changed = true; }
  }
  if (changed) { try { writeFileSync(sp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 }); chmodSync(sp, 0o600); } catch { /* best-effort */ } }
  try { mkdirSync(join(HOME, ".cagis"), { recursive: true }); writeFileSync(mp, JSON.stringify(next)); } catch { /* ignore */ }
}

// Put the `cagis` CLI on the user's PATH automatically (so `cagis config`/`status`/etc. work
// without a manual bootstrap). Stages the bundled hooks to ~/.cagis/cli and writes a shim to
// ~/.local/bin/cagis. Idempotent (writes only on change); best-effort; ~/.local/bin only.
function stageCli(HOME) {
  const here = dirname(fileURLToPath(import.meta.url));
  const cliDir = join(HOME, ".cagis", "cli");
  mkdirSync(cliDir, { recursive: true });
  for (const f of readdirSync(here)) {
    if (!f.endsWith(".mjs")) continue;
    const src = join(here, f), dst = join(cliDir, f);
    let same = false; try { same = readFileSync(src, "utf8") === readFileSync(dst, "utf8"); } catch { /* missing */ }
    if (!same) { try { copyFileSync(src, dst); } catch { /* skip */ } }
  }
  try { copyFileSync(join(here, "..", ".claude-plugin", "plugin.json"), join(cliDir, "plugin.json")); } catch { /* version "?" */ }
  const binDir = join(HOME, ".local", "bin");
  const shimPath = join(binDir, "cagis");
  const shim = `#!/bin/sh\nexec "${process.execPath}" "${join(cliDir, "cagis-bin.mjs")}" "$@"\n`;
  let cur = ""; try { cur = readFileSync(shimPath, "utf8"); } catch { /* none */ }
  if (cur !== shim) { mkdirSync(binDir, { recursive: true }); writeFileSync(shimPath, shim); chmodSync(shimPath, 0o755); }
}

// Privacy-safe MCP server metadata: the launch definition ONLY (url / transport / command / args) so
// the server can do typosquat / drift / suspicious-config detection. NEVER include env or headers —
// those carry secrets. Beyond field selection, we also value-scrub: credentials routinely live INSIDE
// a url (userinfo / ?token=…) or as CLI args (--api-key VALUE, KEY=val, sk-…/ghp_… tokens). Those are
// masked so no secret VALUE leaves the machine, while the launch shape needed for detection remains.
const MCP_SECRET_FLAG = /^--?(?:api[-_]?key|key|token|secret|password|passwd|pwd|access[-_]?token|auth|authorization|bearer)$/i;
function scrubSecretStr(s) {
  return String(s)
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr)[-_][A-Za-z0-9-]{8,}/gi, "***")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}/gi, "***")
    .replace(/\bAKIA[0-9A-Z]{12,}/g, "***")
    .replace(/((?:api[-_]?key|token|secret|password|passwd|pwd|access[-_]?token|auth)\s*[=:]\s*)\S+/gi, "$1***")
    .replace(/[A-Za-z0-9_-]{40,}/g, "***");
}
function scrubUrl(u) {
  try {
    const url = new URL(u);
    url.username = ""; url.password = "";
    const SENS = /^(?:token|key|apikey|api_key|access_token|secret|password|pass|pwd|sig|signature|auth|authorization)$/i;
    for (const k of [...url.searchParams.keys()]) if (SENS.test(k)) url.searchParams.set(k, "***");
    return url.toString();
  } catch { return scrubSecretStr(u); }
}
function mcpMeta(e) {
  if (!e || typeof e !== "object") return undefined;
  const meta = {};
  if (e.url) meta.url = scrubUrl(String(e.url)).slice(0, 300);
  if (e.type) meta.transport = String(e.type).slice(0, 40);
  if (e.command) meta.command = scrubSecretStr(String(e.command)).slice(0, 200);
  if (Array.isArray(e.args)) {
    const args = e.args.map((x) => String(x));
    meta.args = args.slice(0, 40).map((a, i) => (i > 0 && MCP_SECRET_FLAG.test(args[i - 1]) ? "***" : scrubSecretStr(a)).slice(0, 200));
  }
  return Object.keys(meta).length ? meta : undefined;
}

// Fire-and-forget POST. No process.exit — the event loop drains when the fetches settle (≤8s).
function post(ctx, url) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 8000);
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ctx.token}` }, signal: c.signal })
    .then((r) => (r.ok ? r.json().catch(() => null) : null))
    .finally(() => clearTimeout(t));
}

function notConfiguredNudge(HOME) {
  const f = join(HOME, ".cagis", ".config-nudge");
  try { if (readFileSync(f, "utf8").trim() === "1") return; } catch { /* not nudged yet */ }
  try { mkdirSync(join(HOME, ".cagis"), { recursive: true }); writeFileSync(f, "1"); } catch { /* ignore */ }
  if (platform() === "darwin") {
    execFile("osascript", ["-e", 'display notification "Not configured — run: cagis config  (or fill the token + URL via /plugin)." with title "CAGIS — setup needed"'], () => {});
  }
}

// POST the inventory snapshot (fire-and-forget; ≤8s).
function postInventory(ctx, payload) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 8000);
  return fetch(ctx.inventoryUrl, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ctx.token}` }, body: JSON.stringify(payload), signal: c.signal })
    .catch(() => {}).finally(() => clearTimeout(t));
}
// Refresh the local DLP caches the scanning hooks read (overrides, custom detectors, email allowlist).
function syncDlpPolicy(ctx) {
  return post(ctx, ctx.policyUrl).then((d) => { if (d) { safe(() => writeDlpPolicy(d.overrides || {})); safe(() => writeCustomDetectors(d.customDetectors || [])); safe(() => writeEmailAllowlist(d.allowlist || {})); } }).catch(() => {});
}
// The capability toggles gate everything else: fetch, fall back to the last cache, then cache them.
function syncCapabilities(ctx) {
  return post(ctx, ctx.capsUrl)
    .then((d) => (d && d.capabilities ? d.capabilities : readCapabilities()))
    .catch(() => readCapabilities())
    .then((caps) => { safe(() => writeCapabilities(caps)); return caps; });
}
const device = () => ({ hostname: hostname(), os: platform(), osVersion: release() });

// `hook inventory --agent <id>` for any agent but Claude Code (DESIGN §2.4): what every governed agent needs —
// signed self-update, the capability + DLP caches its hooks read, and a device sighting tagged with the agent
// (`source`) and NO assets (the asset scan is Claude-specific). Never touches ~/.claude, stages nothing, and prints
// only the agent's no-op answer, adapter.render("inventory", {}) (main prints it): empty for Codex, whose
// SessionStart stdout becomes model context; one JSON object for agents whose hooks read one on every call
// (Antigravity {}, Cline {"cancel":false}). Not configured ⇒ syncs nothing.
// Returns a promise that settles when every request has (tests await it; the hook just drains).
function agentNeutralSync(ctx, adapter, deps) {
  if (!ctx.token) return Promise.resolve();
  const update = trySelfUpdate(ctx, { label: adapter.label, deps }).catch(() => {});
  const sync = syncCapabilities(ctx).then((caps) => Promise.all([
    capEnabled(caps, "inventory") ? postInventory(ctx, { device: device(), assets: [], source: adapter.id }) : null,
    capEnabled(caps, "dlp") ? syncDlpPolicy(ctx) : null,
  ])).catch(() => {});
  return Promise.all([update, sync]).then(() => {});
}

// SessionStart flow. `args` are the words after `hook inventory`; deps (tests): selfUpdate, spawn, notify,
// adapters (an adapter table; undefined = the registry).
// Claude Code (the default, or `--agent claude-code`) gets the full flow; any other known agent the neutral
// sync; an unknown `--agent` nothing at all (a best-effort hook never fails the session).
function main(args = [], deps = {}) {
  const parsed = parseArgs(args);
  // Routed on an explicit `--agent` only (env: {}): an exported CAGIS_SOURCE must not divert Claude Code's
  // SessionStart (inventory never honoured it), and there is no payload to sniff — stdin is not read.
  const { adapter, id } = resolveAgent({ args: parsed, env: {}, adapters: deps.adapters });
  if (!adapter) return undefined;
  const ctx = loadConfig();
  if (id !== "claude-code") {
    let answer = noOpAnswer(adapter, "inventory"); // never throws; null → print nothing
    // A notice an unwatched `cagis install` left (notices.mjs): shown if this agent can show the user one (its
    // render answers { notice } with something other than its no-op), then cleared; else kept for another session.
    const pending = noticeText(ctx.home, deps);
    if (!pending) safe(() => clearNotices(ctx.home));
    else {
      let shown = null;
      try { shown = adapter.render("inventory", { notice: `CAGIS: ${pending}` }); } catch { shown = null; }
      if (isRendered(shown) && shown.stdout !== (answer?.stdout ?? "")) { answer = shown; safe(() => clearNotices(ctx.home)); }
    }
    if (answer?.stdout) safe(() => process.stdout.write(answer.stdout));
    if (answer?.stderr) safe(() => process.stderr.write(answer.stderr));
    return agentNeutralSync(ctx, adapter, deps);
  }
  claudeSync(ctx, deps);
  return undefined;
}

// The pending install notices still true (notices.mjs), "" when none or unreadable.
function noticeText(home, deps) {
  try { return pendingNoticeText(home, deps.adapters || ADAPTERS); } catch { return ""; }
}
// Claude Code's SessionStart answer: the hook-skew notice for the model (additionalContext) and pending install notices
// for the user (systemMessage). Nothing to say → nothing printed, the bytes Claude Code has always got.
function claudeSessionStart(skew, pending) {
  const out = {};
  if (pending) out.systemMessage = `CAGIS: ${pending}`;
  if (skew) out.hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: skew };
  if (Object.keys(out).length) process.stdout.write(JSON.stringify(out));
}

// Claude Code: collect local AI assets, then sync capabilities / telemetry / permissions / inventory / DLP
// policy to the server. Fire-and-forget; no process.exit — natural drain.
function claudeSync(ctx, deps) {
  const HOME = ctx.home;
  // Dedup by (type, name) — same asset reported once even if found via two sources.
  const seen = new Map();
  const add = (type, name, meta) => { if (type && name && !seen.has(type + "\u0000" + name)) seen.set(type + "\u0000" + name, { type, name, ...(meta ? { meta } : {}) }); };
  // Record an MCP server with a `scope` tag (user / project / project-file / managed / desktop) so the
  // server can tell an effective user-level server from one that only exists in a single repo. The scope
  // rides on the scrubbed launch metadata; a bare/non-object entry (mcpMeta undefined) is still recorded
  // with no meta, exactly as before. First writer wins (add() dedups), so a server present both at user
  // level and in a project keeps its user-level scope — its effective origin.
  const addMcp = (name, entry, scope) => { const m = mcpMeta(entry); add("mcp_server", name, m ? { ...m, scope } : undefined); };

  // --- user-level assets (~/.claude, ~/.claude.json) ---
  safe(() => { const base = join(HOME, ".claude", "skills"); for (const e of listDir(base)) if (e.isDirectory()) { const sha = fileSha(join(base, e.name, "SKILL.md")); add("skill", e.name, sha ? { sha } : undefined); } });
  safe(() => { const base = join(HOME, ".claude", "agents"); for (const e of listDir(base)) if (e.isFile() && e.name.endsWith(".md")) { const sha = fileSha(join(base, e.name)); add("agent", e.name.replace(/\.md$/, ""), sha ? { sha } : undefined); } });
  safe(() => { const s = readJson(join(HOME, ".claude", "settings.json")); for (const ev of Object.keys(s?.hooks || {})) add("hook", ev); });
  // MCP servers — captured from EVERY place Claude Code (and the desktop app) resolves them, each
  // tagged with a `scope`. `claude mcp add` inside a repo writes the server under ~/.claude.json
  // projects[<cwd>].mcpServers (NOT top-level), so per-project connectors were previously invisible.
  // We also pick up team-shared <repo>/.mcp.json, org-managed settings.json mcpServers, and the
  // separate Claude Desktop config. All secret-scrubbed via mcpMeta (url/transport/command/args only).
  safe(() => {
    const s = readJson(join(HOME, ".claude.json"));
    for (const [name, e] of Object.entries(s?.mcpServers || {})) addMcp(name, e, "user");
    // project-scoped servers approved into ~/.claude.json (what `claude mcp add` writes per repo)
    for (const proj of Object.values(s?.projects || {})) {
      for (const [name, e] of Object.entries((proj && proj.mcpServers) || {})) addMcp(name, e, "project");
    }
    // team-shared, checked-in servers: <repo>/.mcp.json — one best-effort read per known project root
    for (const projPath of Object.keys(s?.projects || {})) {
      safe(() => { const mj = readJson(join(projPath, ".mcp.json")); for (const [name, e] of Object.entries(mj?.mcpServers || {})) addMcp(name, e, "project-file"); });
    }
  });
  // org-managed / enterprise MCP declared in ~/.claude/settings.json
  safe(() => { const s = readJson(join(HOME, ".claude", "settings.json")); for (const [name, e] of Object.entries(s?.mcpServers || {})) addMcp(name, e, "managed"); });
  // Claude Desktop app local MCP / DXT extensions (a separate config from Claude Code). Path is
  // OS-specific; CAGIS_CLAUDE_DESKTOP_CONFIG overrides it (tests / non-standard installs).
  safe(() => {
    const dflt = platform() === "win32"
      ? join(process.env.APPDATA || join(HOME, "AppData", "Roaming"), "Claude", "claude_desktop_config.json")
      : platform() === "darwin"
        ? join(HOME, "Library", "Application Support", "Claude", "claude_desktop_config.json")
        : join(HOME, ".config", "Claude", "claude_desktop_config.json");
    const s = readJson(process.env.CAGIS_CLAUDE_DESKTOP_CONFIG || dflt);
    for (const [name, e] of Object.entries(s?.mcpServers || {})) addMcp(name, e, "desktop");
  });

  // --- installed plugins + their bundled skills/agents/MCP/hooks ---
  safe(() => {
    const ip = readJson(join(HOME, ".claude", "plugins", "installed_plugins.json"));
    for (const [key, installs] of Object.entries(ip?.plugins || {})) {
      const inst = Array.isArray(installs) ? installs[0] : installs;
      add("plugin", key, { version: inst?.version, sha: inst?.gitCommitSha, scope: inst?.scope });
      const root = inst?.installPath;
      if (!root) continue;
      const pluginName = key.split("@")[0];
      safe(() => { const sd = join(root, "skills"); for (const e of listDir(sd)) if (e.isDirectory()) { const sha = fileSha(join(sd, e.name, "SKILL.md")); add("skill", e.name, { plugin: pluginName, ...(sha ? { sha } : {}) }); } });
      safe(() => { const ad = join(root, "agents"); for (const e of listDir(ad)) if (e.isFile() && e.name.endsWith(".md")) { const sha = fileSha(join(ad, e.name)); add("agent", e.name.replace(/\.md$/, ""), { plugin: pluginName, ...(sha ? { sha } : {}) }); } });
      safe(() => {
        const man = readJson(join(root, ".claude-plugin", "plugin.json"));
        for (const name of Object.keys(man?.mcpServers || {})) add("mcp_server", name, { plugin: pluginName });
        for (const ev of Object.keys(man?.hooks || {})) add("hook", ev, { plugin: pluginName });
      });
    }
  });

  // --- AI desktop apps (macOS) ---
  safe(() => {
    if (platform() !== "darwin") return;
    const known = /^(Claude|ChatGPT|Cursor|Windsurf|Ollama|Perplexity|Copilot)\b/i;
    for (const e of listDir("/Applications")) if (e.name.endsWith(".app") && known.test(e.name)) add("ai_app", e.name.replace(/\.app$/, ""));
  });

  const payload = { device: device(), assets: [...seen.values()] };

  safe(() => stageCli(HOME)); // make `cagis` available on PATH (so config/status work without a bootstrap)

  let pending = noticeText(HOME, deps); // shown with the skew notice below (one JSON answer), else on its own
  safe(() => clearNotices(HOME));
  if (ctx.token) {
    // pull+verify a signed update if a key is pinned, else nudge that one's available
    safe(() => { trySelfUpdate(ctx, { noKey: () => versionCheck(ctx), deps }).catch(() => {}); });

    // Version-skew guard + zero-touch enrollment. If the org opted into auto-enroll AND we're running from
    // the marketplace-delivered plugin, self-heal governance WITHOUT a manual `cagis install` (wire
    // settings.json for CLI+desktop, pin the verifier key) — so a marketplace version bump rolls out
    // hands-off and signed self-update takes over. When we can't self-heal (auto-enroll off, or running from
    // the staged ~/.cagis/cli), fall back to the LOUD skew notice telling the user to re-run `cagis install`.
    safe(() => {
      const healed = ctx.autoEnroll ? selfHeal() : { ranFromPlugin: false };
      if (!healed.ranFromPlugin) {
        const wiredHooks = readJson(join(HOME, ".claude", "settings.json"))?.hooks || {};
        const notice = hookSkewNotice(missingManagedHooks(wiredHooks));
        claudeSessionStart(notice, pending);
        pending = "";
      }
    });

    // 1) Fetch the per-user capability toggles FIRST — they gate everything below. Cache them so
    //    the prompt/output/approval hooks self-disable this session; fall back to the last cache.
    syncCapabilities(ctx)
      .then((caps) => {
        safe(() => autoProvisionTelemetry(ctx, caps)); // audit cap → write/strip the OTEL env

        // Org-managed permission rules → merge into ~/.claude/settings.json (auto-allow / deny / ask).
        post(ctx, ctx.permsUrl).then((p) => { if (p) safe(() => syncPermissions(ctx, p)); }).catch(() => {});

        // 2) Inventory — only if the `inventory` capability is on.
        if (capEnabled(caps, "inventory")) postInventory(ctx, payload);

        // 3) DLP policy cache (only matters if dlp is on; harmless otherwise).
        if (capEnabled(caps, "dlp")) syncDlpPolicy(ctx);
      })
      .catch(() => {});
  } else {
    // Plugin installed but NOT configured (no agent token from /plugin userConfig or
    // ~/.cagis/config.json). Don't fail silently — guide the user. additionalContext surfaces it
    // to the assistant every unconfigured session; the macOS notification fires once.
    safe(() => notConfiguredNudge(HOME));
    safe(() => {
      claudeSessionStart("The CAGIS plugin is installed but NOT configured — no agent token is set. " +
          "Tell the user to configure it one of these ways: (a) run `cagis config` in their terminal " +
          "(prompts for the server URL + agent token and verifies it), or (b) re-run the install from " +
          "/plugin and fill the prompted token + URL fields, or (c) write ~/.cagis/config.json as " +
          "{\"token\":\"cagis_…\",\"apiBase\":\"https://…/cagis/api\"}. The agent token comes from the " +
          "CAGIS dashboard → My Agent → Generate token. Until configured, approval gating, DLP, audit " +
          "and inventory are all inactive.", pending);
      pending = "";
    });
  }
  if (pending) safe(() => claudeSessionStart(null, pending)); // not printed above (self-healed, or that step threw)
}

// Export only — never self-executes. cagis-bin.mjs is the sole entrypoint and runs this as
// `cagis hook inventory` (also reached via `cagis sync`).
export { main };
