#!/usr/bin/env node
// CAGIS CLI — one entrypoint for the local helpers.
//
//   cagis reveal CGS_xxxx            resolve DLP tokens to real values (--list, or stdin blob)
//   cagis otel on [--collector]      enable raw-body telemetry  (off to disable)
//   cagis sync                       re-run the SessionStart sync (inventory / policy / caps)
//   cagis status                     server, plugin version, telemetry, vault, capabilities
//   cagis install                    full setup: stage CLI + write hooks/MCP into settings.json + config
//   cagis help
//
// Subcommands delegate to the sibling scripts; `status`/`install` are handled here.

import { spawn, execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, chmodSync, mkdirSync, copyFileSync, existsSync } from "node:fs";
import { createPublicKey } from "node:crypto";
import { homedir, hostname, platform, release, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { wireCodex } from "./codex-wire.mjs";
import { applyOtelDirect, otelEnabled } from "./cagis-otel-lib.mjs";

const SELF = fileURLToPath(import.meta.url);
const DIR = dirname(SELF);
const HOME = homedir();
const CAGIS = join(HOME, ".cagis");

// When compiled with Bun --compile, the whole endpoint runs from ONE self-contained binary (no
// Node on the box). In that build the `Bun` global exists and process.execPath is the binary — so
// hooks are wired as `<binary> hook <name>` instead of `node <path>`. Under plain Node both are
// false/unchanged, so every existing install behaves exactly as before.
const RUNNING_AS_BINARY = typeof globalThis.Bun !== "undefined";
const SELF_EXE = process.env.CAGIS_SELF_EXE || process.execPath;
// Where `cagis install` places the PATH shim / self-contained binary. Overridable (CAGIS_BIN_DIRS,
// colon-separated) so packaging and tests can target a sandbox instead of the real /usr/local/bin.
const BIN_DIRS = process.env.CAGIS_BIN_DIRS ? process.env.CAGIS_BIN_DIRS.split(":").filter(Boolean) : ["/usr/local/bin", join(HOME, ".local", "bin")];
// Whether to prompt interactively. Normally a real TTY; CAGIS_FORCE_TTY=1 lets a non-TTY caller (a test,
// or a wrapper feeding answers on stdin) exercise the prompt path deterministically.
const isInteractive = () => process.env.CAGIS_FORCE_TTY === "1" || Boolean(process.stdin.isTTY);

const loadJson = (p, dflt) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return dflt; } };
const green = (s) => (process.stdout.isTTY ? `\x1b[32m${s}\x1b[0m` : s);
// Read `--flag value` from an argv array; ignore a missing value or one that is actually the next
// flag (so `--token` with no value can't silently swallow `--url` as its value).
const flagVal = (args, name) => { const i = args.indexOf(name); const v = args[i + 1]; return i >= 0 && v !== undefined && !String(v).startsWith("--") ? v : undefined; };

// Delegate to a sibling script, inheriting stdio so stdin pipes and TTY output pass through.
function run(script, args) {
  const child = spawn(process.execPath, [join(DIR, script), ...args], { stdio: "inherit" });
  child.on("close", (code) => process.exit(code || 0));
}

// The ACTUAL installed plugin version (authoritative — from Claude Code's registry), so a stale
// staged CLI snapshot doesn't misreport. Falls back to the bundled/staged plugin.json.
function pluginVersion() {
  try {
    const ip = loadJson(join(HOME, ".claude", "plugins", "installed_plugins.json"), {});
    for (const [k, v] of Object.entries(ip.plugins || {})) {
      if (/cagis/i.test(k)) { const inst = Array.isArray(v) ? v[0] : v; if (inst && inst.version) return inst.version; }
    }
  } catch { /* fall through */ }
  return (loadJson(join(DIR, "..", ".claude-plugin", "plugin.json"), null) || loadJson(join(DIR, "plugin.json"), {})).version || "?";
}

function status() {
  const cfg = loadJson(join(CAGIS, "config.json"), {});
  const env = loadJson(join(HOME, ".claude", "settings.json"), {}).env || {};
  const version = pluginVersion();
  const caps = loadJson(join(CAGIS, "capabilities.json"), {});

  let vault = 0;
  try { for (const f of readdirSync(join(CAGIS, "vault"))) if (f.endsWith(".json")) vault += Object.keys(loadJson(join(CAGIS, "vault", f), {})).length; } catch { /* none */ }
  let collector = "not loaded";
  try { execFileSync("launchctl", ["list", "com.cagis.collector"], { stdio: "ignore" }); collector = "loaded"; } catch { /* not loaded */ }
  const off = Object.entries(caps).filter(([, v]) => v === false).map(([k]) => k);

  console.log("CAGIS status");
  console.log("  plugin version  :", version);
  console.log("  server          :", cfg.apiBase || env.CAGIS_API_BASE || "(not set)");
  console.log("  agent token     :", cfg.token || env.CAGIS_TOKEN ? "set" : "(not set)");
  console.log("  telemetry       :", env.CLAUDE_CODE_ENABLE_TELEMETRY === "1" ? `on → ${env.OTEL_EXPORTER_OTLP_ENDPOINT || "?"}` : "off");
  console.log("  collector daemon:", collector);
  console.log("  vault tokens    :", vault);
  console.log("  capabilities    :", off.length ? "off: " + off.join(", ") : "all on");
}

// Stage the whole bundle in a stable location and drop an `cagis` shim on PATH, so the
// command survives plugin-cache version bumps (re-run after an update to refresh). Then wire the
// requested surfaces (Claude CLI + desktop always; Codex with --codex) and, unless already
// configured or opted out, set the URL + token — inline via --token/--url (for the one-command
// install.sh and MDM) or interactively. One command instead of the old plugin + config dance.
// Pin the signed self-update verifier key OUTSIDE the updatable bundle (~/.cagis/update-key.pub) so a
// malicious update can never rotate the key it will be checked against. Source: env (tests / MDM push)
// or the key shipped next to the CLI. A placeholder / absent / malformed key leaves auto-update INACTIVE
// (fail-closed) — nothing is pinned, so the endpoint never applies an update.
function pinUpdateKey() {
  let pem = process.env.CAGIS_UPDATE_PUBKEY || "";
  if (!pem) { try { pem = readFileSync(join(DIR, "update-key.pub"), "utf8"); } catch { return; } }
  try { createPublicKey(pem); } catch { return; } // must actually parse as a public key (a placeholder/comment doesn't)
  mkdirSync(CAGIS, { recursive: true });
  writeFileSync(join(CAGIS, "update-key.pub"), pem, { mode: 0o644 });
  console.log("  → pinned the self-update verification key (~/.cagis/update-key.pub)");
}

async function install(args = []) {
  // Token via env (CAGIS_INSTALL_TOKEN) is preferred over --token so install.sh doesn't expose the
  // secret in this process's argv (visible to other local users via `ps`); --token still works.
  const tokenArg = flagVal(args, "--token") ?? (process.env.CAGIS_INSTALL_TOKEN || undefined);
  const urlArg = flagVal(args, "--url");
  const wantCodex = args.includes("--codex");

  const cli = join(CAGIS, "cli");
  let wiredBin = null; // stable binary path to wire (binary mode only); null → node-mode wiring
  if (RUNNING_AS_BINARY) {
    // Self-contained binary. Make sure it's at a STABLE path before wiring (the installer may have
    // exec'd us from a temp dir); wiring a temp path would fail the gate open after tmp cleanup.
    wiredBin = stabilizeBinary();
    if (!wiredBin) {
      console.error(
        "cagis: could not place the 'cagis' binary on a permanent PATH location " +
        "(/usr/local/bin and ~/.local/bin are not writable) and it's running from a temp dir.\n" +
        "  Governance was NOT wired (wiring a temp path would silently stop gating after a reboot).\n" +
        "  Fix: move the binary somewhere permanent and re-run, e.g.\n" +
        "    sudo install -m 0755 <this-binary> /usr/local/bin/cagis && cagis install …",
      );
      process.exit(1);
    }
    console.log(`CAGIS binary: ${wiredBin} (zero-dependency; no Node needed)`);
  } else {
    mkdirSync(cli, { recursive: true });
    for (const f of readdirSync(DIR)) if (f.endsWith(".mjs")) copyFileSync(join(DIR, f), join(cli, f));
    try { copyFileSync(join(DIR, "..", ".claude-plugin", "plugin.json"), join(cli, "plugin.json")); } catch { /* version becomes "?" */ }
    const target = join(cli, "cagis-bin.mjs");
    const shim = `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`;
    let shimmed = false;
    for (const dir of BIN_DIRS) {
      try {
        mkdirSync(dir, { recursive: true });
        const sp = join(dir, "cagis");
        writeFileSync(sp, shim);
        chmodSync(sp, 0o755);
        console.log(`Installed: 'cagis' → ${sp}`);
        console.log(`CLI staged in ${cli}`);
        if (dir.includes(".local")) console.log(`If 'cagis' isn't found, add to PATH:\n  echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc`);
        shimmed = true;
        break;
      } catch { /* try next dir */ }
    }
    if (!shimmed) console.log(`Staged CLI in ${cli}. Couldn't write a PATH shim — add an alias instead:\n  alias cagis='node ${target}'`);
  }

  // Register the hooks + MCP in settings.json — the part that actually governs CLI + desktop.
  try { writeSettingsHooks(wiredBin); } catch (e) { console.log(`\n⚠ Could not write settings.json hooks: ${e?.message || e}`); }

  // Pin the self-update verifier key (bootstraps signed auto-update; no-op/fail-closed if no real key ships).
  try { pinUpdateKey(); } catch { /* best-effort — auto-update simply stays inactive */ }

  // Codex — same policy engine, one pass (opt-in). Writes ~/.codex/hooks.json only (never config.toml);
  // an absent Codex is skipped, never half-created.
  if (wantCodex) {
    try {
      const r = wireCodex({ home: HOME, env: process.env, cliDir: cli, binaryPath: wiredBin });
      console.log(`\nWired Codex governance → ${r.hooksPath}${r.changed ? "" : " (already up to date)"}`);
      console.log("  gate (deny-only): shell commands, apply_patch edits, MCP tools · prompt DLP · tool-output DLP (shell + MCP)");
      for (const w of r.warnings) console.log(`  ⚠ ${w}`);
      if (r.needsTrust) console.log("  Next: open Codex and run /hooks to review and trust the CAGIS hooks — Codex does not run new or changed user hooks until you do.");
      console.log("  Restart Codex to apply. Needs Codex ≥ 0.124 (hooks on by default); with 0.173+ a failing gate also blocks the tool.");
    } catch (e) {
      if (e?.code === "CAGIS_AGENT_NOT_INSTALLED") console.log(`\nCodex: ${e.message}`);
      else console.log(`\n⚠ Could not wire Codex: ${e?.message || e}`);
    }
  }

  const cfg = loadJson(join(CAGIS, "config.json"), {});
  // Inline token (from install.sh / MDM) → configure non-interactively and verify, even if a
  // previous token existed (supports re-push). configCmd verifies + registers + exits.
  if (tokenArg !== undefined) {
    const cargs = ["--token", tokenArg];
    if (urlArg !== undefined) cargs.unshift("--url", urlArg);
    if (args.includes("--no-otel")) cargs.push("--no-otel"); // forward the raw-body-telemetry opt-out
    await configCmd(cargs);
    return;
  }
  // URL only (e.g. MDM sets the org server; the user adds their token later).
  if (urlArg !== undefined) {
    const p = join(CAGIS, "config.json");
    const c = loadJson(p, {});
    mkdirSync(CAGIS, { recursive: true });
    writeFileSync(p, JSON.stringify({ ...c, apiBase: String(urlArg).replace(/\/+$/, "") }, null, 2), { mode: 0o600 });
    try { chmodSync(p, 0o600); } catch { /* best-effort */ }
    console.log(`\nServer URL saved (${urlArg}). Add your token: 'cagis config --token cagis_…'.`);
    return;
  }
  // No inline creds: keep an existing token, else prompt (or defer when non-interactive).
  if (cfg.token) { console.log(`\nAlready configured (server ${cfg.apiBase || "?"}). Run 'cagis config' to change it.`); return; }
  if (args.includes("--no-config") || !isInteractive()) { console.log("\nNext: run 'cagis config' to set your server URL + agent token."); return; }
  console.log("\nNot configured yet — let's set it up now (Ctrl-C to skip):");
  await configCmd(args.includes("--no-otel") ? ["--no-otel"] : []); // prompts, writes config, verifies, exits
}

// Best-effort: register this endpoint with the server right after config verifies, so it shows up
// in the console immediately (the SessionStart inventory hook enriches it on the next agent start).
// Metadata only — hostname/OS, no assets — and never fatal.
async function registerEndpoint(url, token) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    await fetch(`${url}/v1/inventory`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ device: { hostname: hostname(), os: platform(), osVersion: release() }, assets: [] }),
      signal: ctrl.signal,
    }).catch(() => {});
    clearTimeout(t);
  } catch { /* best-effort */ }
}

// Register CAGIS' hooks + MCP directly in ~/.claude/settings.json, pointing at the staged
// self-loading scripts (~/.cagis/cli/*, which read ~/.cagis/config.json). This is what makes
// governance work in BOTH the CLI and the desktop Code tab (plugin-provided hooks don't run in the
// desktop app; settings.json hooks do). We also turn the plugin OFF so there's a single hook source
// (no double-prompts). Backs up settings.json first. Idempotent — safe to re-run after an update.
// Pure + testable: the `hooks` block to write into settings.json. When installed from the zero-dep
// binary, every entrypoint runs as `<binary> hook <name>` (no `node` on the endpoint); otherwise
// `node <staged path>`. Kept in sync with cagis-bin.mjs's dispatch table + Claude Code's hook
// event names. Native-only approval: the PreToolUse gate returns allow/deny/ask fast, so a short
// timeout is enough (no dialog/ladder to wait on).
export function buildHooksConfig({ cliDir, binaryPath = null }) {
  // Node and binary modes are now symmetric: every hook routes through cagis-bin's dispatch (the
  // sole self-executing entry — the individual hook modules only export). Node → `node
  // "<cli>/cagis-bin.mjs" hook <name>`; binary → `"<binary>" hook <name>`.
  const nodeCmd = (name) => `node ${JSON.stringify(join(cliDir, "cagis-bin.mjs"))} hook ${name}`;
  const binCmd = (name) => `${JSON.stringify(binaryPath)} hook ${name}`;
  const cmd = binaryPath ? binCmd : nodeCmd;
  const c = { prompt: cmd("prompt"), approval: cmd("approval"), output: cmd("output"), inventory: cmd("inventory"), sessionEnd: cmd("session-end"), usage: cmd("usage"), forensic: cmd("forensic") };
  const hooks = {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: c.prompt, timeout: 15 }] }],
    PreToolUse: [{ matcher: "Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|Task|mcp__.*", hooks: [{ type: "command", command: c.approval, timeout: 30 }] }],
    // Two PostToolUse hooks, independent: `output` scans results (DLP); `usage` records skill/plugin/
    // subagent invocations (observation only — adds Skill, never gates). Kept separate so usage capture
    // can't affect the DLP/gate path.
    PostToolUse: [
      { matcher: "Bash|Read|WebFetch|Grep|Glob|NotebookRead|Task|mcp__.*", hooks: [{ type: "command", command: c.output, timeout: 30 }] },
      { matcher: "Task|Skill|mcp__.*", hooks: [{ type: "command", command: c.usage, timeout: 10 }] },
    ],
    SessionStart: [{ hooks: [{ type: "command", command: c.inventory, timeout: 15 }] }],
    SessionEnd: [{ hooks: [{ type: "command", command: c.sessionEnd, timeout: 10 }] }],
    // Stop → transcript-based forensic capture (desktop-app coverage; the CLI's OTEL raw-body export can't
    // reach the Code tab). Observation only — never blocks; the server redacts + applies the Capture policy.
    Stop: [{ hooks: [{ type: "command", command: c.forensic, timeout: 10 }] }],
  };
  return { hooks };
}

// --- version-skew guard (used by the SessionStart hook) --------------------------------------------
// The whole point: an install written before a hook existed silently drops that capability (that's how
// desktop-app forensic capture was off — no Stop→forensic hook). These pure helpers let SessionStart
// compare what's wired against what the current CLI expects and say so loudly, instead of failing silent.

// The managed hook NAMES the current CLI wires, derived from buildHooksConfig — the single source of truth.
export function expectedHookNames() {
  const { hooks } = buildHooksConfig({ cliDir: "" });
  const names = new Set();
  for (const groups of Object.values(hooks)) for (const g of (groups || [])) for (const h of (g.hooks || [])) {
    const m = String(h.command || "").match(/(?:^|\s)hook\s+([a-z][a-z0-9-]*)/i);
    if (m) names.add(m[1]);
  }
  return [...names].sort();
}
// The managed hook NAMES actually wired in a settings.json `hooks` object — ours only (a foreign hook on
// the same event must not mask a missing CAGIS one).
export function wiredHookNames(settingsHooks) {
  const names = new Set();
  for (const groups of Object.values(settingsHooks || {})) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) for (const h of (g?.hooks || [])) {
      const c = String(h?.command || "");
      const m = c.match(/(?:^|\s)hook\s+([a-z][a-z0-9-]*)/i);
      if (m && /cagis/i.test(c)) names.add(m[1]);
    }
  }
  return [...names].sort();
}
// Managed hooks the current CLI expects but that aren't wired → version skew (fix: re-run `cagis install`).
export function missingManagedHooks(settingsHooks) {
  const wired = new Set(wiredHookNames(settingsHooks));
  return expectedHookNames().filter((n) => !wired.has(n));
}
// A one-line SessionStart notice for skew (empty when nothing's missing). Names what each missing hook enables.
const HOOK_ROLE = { forensic: "desktop-app forensic capture (Stop)", approval: "the approval gate", prompt: "prompt DLP / injection scanning", output: "output DLP", usage: "usage capture", inventory: "inventory / sync", "session-end": "session close" };
export function hookSkewNotice(missing) {
  if (!missing || !missing.length) return "";
  const roles = missing.map((n) => HOOK_ROLE[n] || n).join(", ");
  return `CAGIS: your governance hooks are out of date — not wired: ${roles}. ` +
    "Fix: run `cagis install` from your CAGIS checkout, then fully restart Claude Code. " +
    "Surface this to the user; until then those capabilities are inactive (they fail silently).";
}

// Register CAGIS' hooks + MCP directly in ~/.claude/settings.json, pointing at the staged
// self-loading scripts (~/.cagis/cli/*, which read ~/.cagis/config.json). This is what makes
// governance work in BOTH the CLI and the desktop Code tab (plugin-provided hooks don't run in the
// desktop app; settings.json hooks do). We also turn the plugin OFF so there's a single hook source
// (no double-prompts). Backs up settings.json ONCE. Idempotent — safe to re-run after an update.
function writeSettingsHooks(binaryPath = null) {
  const cli = join(CAGIS, "cli");
  const sp = join(HOME, ".claude", "settings.json");
  const s = loadJson(sp, {});
  try { if (existsSync(sp) && !existsSync(sp + ".pre-cagis.bak")) copyFileSync(sp, sp + ".pre-cagis.bak"); } catch { /* best-effort */ }
  const { hooks } = buildHooksConfig({ cliDir: cli, binaryPath });
  s.hooks = hooks;
  // Drop any MCP server we wired in a prior version (ask_human was removed).
  if (s.mcpServers && s.mcpServers.cagis) { delete s.mcpServers.cagis; if (!Object.keys(s.mcpServers).length) delete s.mcpServers; }
  s.enabledPlugins = { ...(s.enabledPlugins || {}), "cagis@cagis": false };
  if (typeof s.disableAllHooks === "undefined") s.disableAllHooks = false;
  mkdirSync(dirname(sp), { recursive: true });
  writeFileSync(sp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(sp, 0o600); } catch { /* best-effort */ }
  console.log("\nWrote hooks into ~/.claude/settings.json (backup: settings.json.pre-cagis.bak)");
  console.log("  → approval gate, DLP, inventory/sync" + (binaryPath ? " — via the CAGIS binary (no Node needed)" : " — via ~/.cagis/cli (self-loading)"));
  console.log("  → disabled the plugin's own hooks so settings.json is the single source (CLI + desktop)");
}

// Zero-touch enrollment: bring governance fully wired WITHOUT a manual `cagis install`. Called from the
// plugin's SessionStart hook when the org opts in (config `autoEnroll` / env CAGIS_AUTO_ENROLL). Only acts
// when running from the PLUGIN source (not the staged ~/.cagis/cli copy — restaging stale code from itself
// would be wrong) and the machine is under-wired (a managed hook missing from settings.json, or the verifier
// key not yet pinned). Idempotent + best-effort. Result: settings.json hooks wired (CLI + desktop) + the
// self-update key pinned — so a marketplace-delivered plugin auto-enrolls and signed self-update takes over,
// and `cagis install` never has to run per machine. (`stageCli` in the SessionStart hook has already copied
// this plugin's code into ~/.cagis/cli before we point settings.json at it.)
export function selfHeal(binaryPath = null) {
  if (DIR === join(CAGIS, "cli")) return { ranFromPlugin: false, enrolled: false, keyPinned: existsSync(join(CAGIS, "update-key.pub")) };
  const wired = loadJson(join(HOME, ".claude", "settings.json"), {}).hooks || {};
  const needHooks = missingManagedHooks(wired).length > 0;
  const needKey = !existsSync(join(CAGIS, "update-key.pub"));
  if (needHooks) { try { writeSettingsHooks(binaryPath); } catch { /* best-effort — a session is never blocked on enrollment */ } }
  if (needKey) { try { pinUpdateKey(); } catch { /* best-effort — auto-update simply stays inactive */ } }
  return { ranFromPlugin: true, enrolled: needHooks, keyPinned: existsSync(join(CAGIS, "update-key.pub")) };
}

// Ensure the running binary is at a STABLE PATH location (not the installer's temp dir) before we
// wire `<binary> hook …` into settings.json — otherwise tmp cleanup/reboot removes it and the gate
// silently fails open. Returns the stable path (SELF_EXE if already stable, or if no dir is writable
// — with a loud warning). Binary-mode only.
function stabilizeBinary() {
  const dests = BIN_DIRS;
  if (dests.some((d) => SELF_EXE === join(d, "cagis"))) return SELF_EXE; // already on PATH
  for (const d of dests) {
    try {
      mkdirSync(d, { recursive: true });
      const dest = join(d, "cagis");
      copyFileSync(SELF_EXE, dest);
      chmodSync(dest, 0o755);
      console.log(`Installed 'cagis' → ${dest}`);
      if (d.includes(".local")) console.log(`If 'cagis' isn't found, add to PATH:\n  echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc`);
      return dest;
    } catch { /* try next dir */ }
  }
  // Couldn't copy anywhere. If we're running from the installer's TEMP dir, wiring that path would
  // silently fail the gate open after tmp cleanup — refuse (return null → caller aborts). If we're
  // at some other non-temp location (e.g. Homebrew, an explicit CAGIS_BIN), that path is stable
  // enough to wire, with a note.
  const fromTemp = SELF_EXE.startsWith(tmpdir()) || SELF_EXE.includes("cagis-install.") || /^\/(tmp|var\/folders)\//.test(SELF_EXE);
  if (fromTemp) return null;
  console.error(`Note: leaving the binary at ${SELF_EXE} (couldn't write /usr/local/bin or ~/.local/bin). Ensure this path is permanent.`);
  return SELF_EXE;
}

// Interactive (or flag-driven) setup: write ~/.cagis/config.json with the server URL + agent
// token, which the hooks read as the source of truth (so the plugin works even if Claude Code's
// install prompt didn't fire). Verifies the token against the server before finishing.
async function configCmd(args) {
  const cfgPath = join(CAGIS, "config.json");
  const cfg = loadJson(cfgPath, {});
  let url = flagVal(args, "--url");
  let token = flagVal(args, "--token");
  const defaultUrl = cfg.apiBase || "https://cagis.example.com/api";
  // Only prompt when attached to a terminal. Under `curl … | sh` / MDM (non-TTY), NEVER block on a
  // prompt: fall back to the default/existing URL, and require the token to be supplied inline.
  let interactive = false;
  if (url === undefined || token === undefined) {
    if (isInteractive()) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      if (url === undefined) url = (await rl.question(`CAGIS server URL [${defaultUrl}]: `)).trim() || defaultUrl;
      if (token === undefined) token = (await rl.question("CAGIS agent token (Dashboard → My Agent → Generate token): ")).trim();
      rl.close();
      interactive = true;
    } else {
      if (url === undefined) url = defaultUrl;
      if (token === undefined) { console.error("No token provided (non-interactive). Pass --token (or set ~/.cagis/config.json)."); process.exit(1); }
    }
  }
  url = String(url || defaultUrl).replace(/\/+$/, "");
  if (!token) { console.error("No token provided — config unchanged."); process.exit(1); }
  mkdirSync(CAGIS, { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, apiBase: url, token }, null, 2), { mode: 0o600 }); // create private (no 0644 window)
  try { chmodSync(cfgPath, 0o600); } catch { /* best-effort */ }
  console.log(`\nSaved ${cfgPath} (chmod 600)`);
  console.log(`  server : ${url}`);
  console.log(`  token  : set (${token.slice(0, 8)}…)`);
  let verified = false;
  try {
    const r = await fetch(`${url}/v1/capabilities`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
    verified = r.ok;
    console.log(r.ok ? "  ✓ verified against the server." : `  ⚠ server returned HTTP ${r.status} — double-check the token/URL.`);
  } catch (e) { console.log(`  ⚠ couldn't reach the server: ${String(e?.message || e)}`); }
  if (verified) {
    await registerEndpoint(url, token); // show up in the console right away (best-effort)
    console.log("\n" + green("✓ CAGIS is governing this machine.") + " Approval gating + DLP are active for your agents.");
    // #B — enable raw-body OTLP telemetry by DEFAULT so LLM request/response bodies reach CAGIS (for
    // Forensic Review + Capture=Flagged/All) WITHOUT the LLM Gateway. Skippable with --no-otel /
    // CAGIS_NO_OTEL=1, and never clobbers a telemetry setup the user already chose (e.g. a zero-egress
    // collector via `cagis otel on --collector`). Best-effort — a failure here must not fail config.
    const skipOtel = args.includes("--no-otel") || process.env.CAGIS_NO_OTEL === "1";
    const settingsPath = join(HOME, ".claude", "settings.json");
    if (!skipOtel && !otelEnabled(loadJson(settingsPath, {}))) {
      try {
        applyOtelDirect(settingsPath, { apiBase: url, token });
        console.log("  ✓ raw-body telemetry enabled (OTEL → " + url + "/v1/otlp) — bodies are scanned server-side; only metadata is retained unless Forensic capture is on.");
      } catch (e) { console.log(`  ⚠ couldn't enable raw-body telemetry automatically (run 'cagis otel on'): ${String(e?.message || e)}`); }
    } else if (skipOtel) {
      console.log("  · raw-body telemetry NOT enabled (--no-otel). Enable later with 'cagis otel on'.");
    }
  }
  console.log("\nRestart Claude Code so the hooks pick this up.");
  // Non-interactive (MDM/install.sh): a failed verify is a real failure — exit non-zero so the
  // caller knows the endpoint is NOT governed. Interactive users get 0 (they can re-run).
  if (!verified && !interactive) process.exit(1);
  process.exit(0);
}

function help() {
  console.log("CAGIS CLI\n");
  console.log("  cagis config                 set your server URL + agent token (interactive; also --url/--token)");
  console.log("                                 auto-enables raw-body telemetry (OTEL_LOG_RAW_API_BODIES) — pass --no-otel to skip");
  console.log("  cagis reveal CGS_xxxx        resolve DLP tokens to real values (also --list, or pipe a blob)");
  console.log("  cagis scan [--case DIR]      read-only forensic scan of past agent transcripts (threats + DLP; --case writes a tamper-evident bundle)");
  console.log("  cagis agents                 list AI agents on this machine + whether CAGIS governs each");
  console.log("  cagis otel on [--collector]  enable raw-body telemetry   (otel off to disable)");
  console.log("  cagis sync                   re-run the session sync (inventory / policy / capabilities)");
  console.log("  cagis status                 server, plugin version, telemetry, vault, capabilities");
  console.log("  cagis install [--codex] [--token T] [--url U]");
  console.log("                                 full setup: stage CLI on PATH + hooks/MCP to settings.json (+ Codex with --codex),");
  console.log("                                 then verify + register, and enable raw-body telemetry by default.");
  console.log("                                 --token/--url configure non-interactively (MDM); --no-config to skip; --no-otel to skip telemetry");
  console.log("  cagis help");
}

// Exported so cagis-bin.mjs (the sole self-executing entry) dispatches CLI verbs to it. This
// module never self-executes — `cagis <verb>` runs `cagis-bin.mjs`, which calls runCli.
export function runCli(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "config": return configCmd(rest);
    case "reveal": return run("cagis-reveal.mjs", rest);
    case "scan": return run("cagis-scan.mjs", rest);
    case "agents": return run("cagis-agents.mjs", rest);
    case "otel": return run("cagis-otel-setup.mjs", rest);
    case "sync": return run("cagis-bin.mjs", ["hook", "inventory", ...rest]);
    case "status": return status();
    case "install": return install(rest);
    default: return help();
  }
}
