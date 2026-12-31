#!/usr/bin/env node
// CAGIS CLI — one entrypoint for the local helpers.
//
//   cagis reveal CGS_xxxx            resolve DLP tokens to real values (--list, or stdin blob)
//   cagis otel on [--collector]      enable raw-body telemetry  (off to disable)
//   cagis sync                       re-run the SessionStart sync (inventory / policy / caps)
//   cagis status                     server, plugin version, telemetry, vault, capabilities
//   cagis install                    full setup: stage CLI + write hooks into settings.json (+ --agent <id>…) + config
//   cagis unwire <agent>             remove CAGIS's hooks from one agent's config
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
import { applyOtelDirect, otelEnabled } from "./cagis-otel-lib.mjs";
import claudeAdapter, { claudeHookCommand } from "./agent-claude.mjs";
import { ADAPTERS, AGENT_IDS, getAdapter } from "./agent-registry.mjs";
import { capturesCmd } from "./cagis-capture.mjs";
import { saveNotices } from "./notices.mjs";
import { main as agentsMain } from "./cagis-agents.mjs";
import { runtimeFiles } from "./runtime-files.mjs";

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

// A requested wiring that failed leaves that agent UNGOVERNED: say why on stderr and make the whole command
// exit non-zero (install keeps going so the rest of the machine is still set up; configCmd's final exit and a
// natural exit both honour process.exitCode).
// → the notice (notices.mjs) for a run whose output nobody watched.
function wiringFailed(label, e, id) {
  const why = String(e?.message || e);
  console.error(`\n✖ Could not wire ${label}: ${why}`);
  console.error(`  ${label} is NOT governed by CAGIS until this is fixed — then re-run \`cagis install\`.`);
  process.exitCode = 1;
  return { agent: id, kind: "failed", text: `Could not wire ${label}: ${why} — ${label} is NOT governed by CAGIS until this is fixed; then re-run \`cagis install\`.` };
}

// Delegate to a sibling script, inheriting stdio so stdin pipes and TTY output pass through. The compiled binary has
// no such file (its modules are embedded under /$bunfs; spawning the binary with that path only printed the help):
// those verbs say so and exit 2 instead of doing nothing.
function run(script, args, verb) {
  if (RUNNING_AS_BINARY) {
    console.error(`cagis ${verb}: not available in the self-contained cagis binary — it needs the Node version of the CAGIS CLI (install CAGIS with Node >= 22.6 available).`);
    process.exitCode = 2;
    return;
  }
  const child = spawn(process.execPath, [join(DIR, script), ...args], { stdio: "inherit" });
  child.on("close", (code) => process.exit(code || 0));
}

// The command that runs this CLI again: the compiled binary IS the CLI (`<binary> <args>`); under Node it is node +
// cagis-bin.mjs. (In the binary DIR is inside its embedded /$bunfs: no file there can be spawned.)
export function selfCommand(args, { binary = RUNNING_AS_BINARY, execPath = process.execPath, dir = DIR } = {}) {
  return binary ? { cmd: execPath, argv: [...args] } : { cmd: execPath, argv: [join(dir, "cagis-bin.mjs"), ...args] };
}
function runSelf(args) {
  const { cmd, argv } = selfCommand(args);
  const child = spawn(cmd, argv, { stdio: "inherit" });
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
    // The runtime files only (runtime-files.mjs, never the tests) — the same set the signed self-update ships.
    for (const f of runtimeFiles(DIR)) copyFileSync(join(DIR, f), join(cli, f));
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

  // Register the hooks in settings.json — the part that actually governs CLI + desktop. A failure here means
  // the machine is NOT governed: say so loudly and finish with a non-zero exit (configuration still runs).
  const notices = []; // what this run tells the user about an agent left ungoverned (kept for the next session if unseen)
  try { writeSettingsHooks(wiredBin); } catch (e) { notices.push(wiringFailed("Claude Code", e, "claude-code")); }

  // Pin the self-update verifier key (bootstraps signed auto-update; no-op/fail-closed if no real key ships).
  try { pinUpdateKey(); } catch { /* best-effort — auto-update simply stays inactive */ }

  // Other agents — the same policy engine through each agent's own hook config: the ones requested now
  // (--agent <id>… / --codex), every supported installed one (--all-agents), and every one wired before
  // (~/.cagis/config.json `agents` — so `install --no-config`, which self-update runs, refreshes them all).
  // Only an INSTALLED agent is wired (never create ~/.codex etc. for an absent one); a failure is loud.
  const flags = agentFlags(args);
  for (const err of flags.errors) installError(err);
  const persisted = persistedAgents(loadJson(join(CAGIS, "config.json"), {}));
  const wired = wireAgents({ ...flags, persisted, discovered: agentsWiredOnMachine(), cliDir: cli, binaryPath: wiredBin, notices });
  rememberAgents(wired);
  // No terminal showed this run's output (self-update's detached re-wire, MDM): keep its notices for the next
  // SessionStart to show (cagis-inventory). A run a person watched — or one with nothing to say — clears them.
  saveNotices(HOME, process.stderr.isTTY ? [] : notices);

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

// ---- other agents --------------------------------------------------------------------------------------

const knownIds = (adapters = ADAPTERS) => Object.keys(adapters).join(", "); // the registry's keys are AGENT_IDS, in order
const adapterIn = (adapters, id) => (Object.prototype.hasOwnProperty.call(adapters, id) ? adapters[id] : null);
// An id from argv/config, as printed in a message: trimmed, lower-case, printable, bounded.
const normAgentId = (v) => String(v ?? "").trim().toLowerCase().replace(/[^\x20-\x7e]/g, "").slice(0, 64);

function installError(msg) {
  console.error(`\n✖ cagis install: ${msg}`);
  process.exitCode = 1;
}

// `--agent <id>` / `--agent=<id>` (repeatable), `--codex` (≡ `--agent codex`), `--all-agents`. A flag with no
// id is an error (it must not silently wire nothing).
export function agentFlags(args = []) {
  const requested = [];
  const errors = [];
  const need = `--agent needs an agent id (known: ${knownIds()})`;
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === "--codex") requested.push("codex");
    else if (a === "--agent") {
      const v = args[i + 1];
      if (v === undefined || String(v).startsWith("--") || !normAgentId(v)) errors.push(need);
      else { requested.push(normAgentId(v)); i++; }
    } else if (a.startsWith("--agent=")) {
      const v = normAgentId(a.slice("--agent=".length));
      if (v) requested.push(v); else errors.push(need);
    }
  }
  return { requested: [...new Set(requested)], all: args.includes("--all-agents"), errors };
}

// ~/.cagis/config.json `agents` — hand-editable, so read defensively: only non-empty strings count.
export function persistedAgents(cfg) {
  const list = cfg && Array.isArray(cfg.agents) ? cfg.agents : [];
  return [...new Set(list.filter((x) => typeof x === "string" && x.trim()).map(normAgentId))];
}

// Supported agents that a PRE-ADAPTER CAGIS installer wired, on a machine that predates config.json `agents` —
// today only main's `cagis install --codex` gate (adapter.legacyWiring, Codex only). The self-update re-wire may
// then migrate it (unless the user trusted it: see wireAgents) and rememberAgents records it. Wiring the user made
// by hand (the README's DIY `CAGIS_SOURCE=<harness>` recipe, a shim of their own) is NEVER adopted here: a detached
// re-wire would replace it with no one to see the message. `cagis unwire` removes the handlers, so an unwired
// agent is not picked up again. Best-effort: a failing check skips that agent.
// `adapters` / `home` are test seams (default: the registry and the real home); install never passes them.
export function agentsWiredOnMachine({ adapters = ADAPTERS, home = HOME } = {}) {
  const ids = [];
  for (const a of Object.values(adapters)) {
    if (a.id === "claude-code" || a.status === "planned" || typeof a.legacyWiring !== "function") continue;
    try { if (a.legacyWiring({ home }) === true) ids.push(a.id); } catch { /* not wired, as far as we can tell */ }
  }
  return ids;
}

// A SILENT re-wire (a remembered or discovered agent — what self-update's detached `install --no-config` does)
// must never turn a governed agent into one that runs no CAGIS gate. Codex runs a changed user hook only once the
// user re-trusts it in /hooks (adapter.rewireNeedsTrust): while its gate is governed and a re-wire would change a
// declaration the user trusted, leave it as it is — the gate code itself is still updated (it runs from
// ~/.cagis/cli). An explicit `--agent <id>` / `--codex` / `--all-agents` updates it and says to re-trust.
function keepsTrustedWiring(a, why, ctx) {
  if (why !== "persisted" && why !== "discovered") return false;
  if (typeof a.rewireNeedsTrust !== "function") return false;
  try { return a.detect({ home: ctx.home }).governed === true && a.rewireNeedsTrust(ctx) === true; } catch { return false; }
}

// Wire each agent and print what happened. Returns the ids that are installed and were wired (or attempted —
// a failed wiring is remembered so the next install retries it). Claude Code is wired by writeSettingsHooks.
// `adapters` / `home`: test seams, as for agentsWiredOnMachine.
// `discovered`: agentsWiredOnMachine() — wired by an earlier CAGIS, not remembered yet.
export function wireAgents({ requested = [], all = false, persisted = [], discovered = [], cliDir, binaryPath = null, adapters = ADAPTERS, home = HOME, notices = [] }) {
  const plan = new Map(); // id → "requested" | "persisted" | "discovered" | "all" (strongest reason wins: first added)
  for (const id of requested) if (!plan.has(id)) plan.set(id, "requested");
  for (const id of persisted) if (!plan.has(id)) plan.set(id, "persisted");
  for (const id of discovered) if (!plan.has(id)) plan.set(id, "discovered");
  if (all) for (const a of Object.values(adapters)) if (a.status !== "planned" && !plan.has(a.id)) plan.set(a.id, "all");
  const attempted = [];
  for (const [id, why] of plan) {
    if (id === "claude-code") continue; // always wired above
    const a = adapterIn(adapters, id);
    if (!a) {
      if (why === "requested") installError(`unknown agent '${id}' (known: ${knownIds(adapters)})`);
      else console.log(`\nNote: ignoring unknown agent '${id}' in ~/.cagis/config.json (known: ${knownIds(adapters)}).`);
      continue;
    }
    if (a.status === "planned") {
      if (why === "requested") installError(`${a.label} (${id}) is not supported by this CAGIS version yet (adapter planned) — not wired. See \`cagis agents\`.`);
      else if (why === "persisted" || why === "discovered") console.log(`\nNote: ${a.label} is not supported by this CAGIS version yet — skipped.`);
      continue;
    }
    let installed = false;
    try { installed = a.detect({ home }).installed === true; } catch { installed = false; } // detect never throws; belt and braces
    const skip = () => { if (why !== "all") console.log(`\n${a.label} was not found on this machine — skipped (install it, then re-run \`cagis install --agent ${id}\`).`); };
    if (!installed) { skip(); continue; }
    if (keepsTrustedWiring(a, why, { home, cliDir, binaryPath })) {
      const text = `${a.label}: left the CAGIS hooks you trusted as they are — updating them now would make ${a.label} skip the CAGIS gate until you trust them again. To update them, run \`cagis install --agent ${id}\`, then trust the CAGIS hooks in ${a.label} (/hooks).`;
      console.log(`\n${text}`);
      notices.push({ agent: id, kind: "kept-trusted", text });
      continue;
    }
    try {
      const r = a.wire({ home, cliDir, binaryPath });
      attempted.push(id);
      console.log(`\nWired ${a.label} governance → ${(r.files || []).join(", ")}${r.changed ? "" : " (already up to date)"}`);
      if (r.summary) console.log(`  ${r.summary}`);
      for (const w of r.warnings || []) console.log(`  ⚠ ${w}`);
      for (const s of r.nextSteps || []) console.log(`  ${s}`);
      // Also on stderr: a hook the agent will not run until the user trusts it is a governance gap.
      if (r.needsTrust === true) {
        const text = `${a.label} does not run the CAGIS hooks until you trust them in ${a.label} (/hooks) — until then it is NOT governed.`;
        console.error(`\n⚠ ${text}`);
        notices.push({ agent: id, kind: "needs-trust", text });
      }
    } catch (e) {
      if (e?.code === "CAGIS_AGENT_NOT_INSTALLED") { skip(); continue; }
      attempted.push(id);
      notices.push(wiringFailed(a.label, e, id));
    }
  }
  if (all && !attempted.length) console.log("\n--all-agents: no other supported agent is installed on this machine.");
  return attempted;
}

// What keeps the agents CAGIS wires on this machine (Claude Code + config.json `agents`) from being fully governed:
// "<label>: <first problem>" for each one that is installed but not governed, or governed with a problem detect
// reports (e.g. a Devin gate without fail_closed). Best-effort: a detect that throws is skipped (detect never throws).
export function governanceGaps({ adapters = ADAPTERS, home = HOME, cfg = loadJson(join(CAGIS, "config.json"), {}) } = {}) {
  const gaps = [];
  for (const id of new Set(["claude-code", ...persistedAgents(cfg)])) {
    const a = adapterIn(adapters, id);
    if (!a || a.status === "planned") continue;
    let d;
    try { d = a.detect({ home }); } catch { continue; }
    if (d?.installed !== true) continue;
    const problems = Array.isArray(d.problems) ? d.problems.filter((p) => typeof p === "string" && p.trim()) : [];
    if (d.governed === true && !problems.length) continue;
    gaps.push(`${a.label}: ${problems[0] ?? "not governed — run `cagis agents` for details"}`);
  }
  return gaps;
}

// Remember wired agents in ~/.cagis/config.json `agents` (registry order; unknown junk dropped) so that
// `install --no-config` — what self-update runs — re-wires them. Writes only when the list changes, 0600.
function rememberAgents(wired, forget = []) {
  const p = join(CAGIS, "config.json");
  let raw = null;
  try { raw = readFileSync(p, "utf8"); } catch { /* no config yet */ }
  let cfg = {};
  if (raw !== null && raw.trim()) {
    try { cfg = JSON.parse(raw); } catch { cfg = null; }
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
      // Never clobber it: it may hold the agent token the user still has to fix by hand.
      console.error("\n⚠ ~/.cagis/config.json is not valid JSON — not updated, so the wired agents are not remembered (updates will not re-wire them). Fix the file, then re-run `cagis install`.");
      return;
    }
  }
  const c = cfg;
  const keep = new Set([...persistedAgents(c), ...wired].filter((id) => !forget.includes(id)));
  const next = AGENT_IDS.filter((id) => id !== "claude-code" && keep.has(id));
  if (c.agents === undefined && !next.length) return;
  if (JSON.stringify(c.agents) === JSON.stringify(next)) return;
  mkdirSync(CAGIS, { recursive: true });
  writeFileSync(p, JSON.stringify({ ...c, agents: next }, null, 2), { mode: 0o600 });
  try { chmodSync(p, 0o600); } catch { /* best-effort */ }
}

// `cagis unwire <agent>` — remove CAGIS's hooks from that agent's config (the user's own hooks stay) and
// forget it, so the next `install --no-config` (self-update) does not wire it again.
function unwireCmd(args = []) {
  const raw = args.find((a) => !String(a).startsWith("--"));
  if (raw === undefined || !normAgentId(raw)) {
    console.error(`usage: cagis unwire <agent>   (known: ${knownIds()})`);
    process.exitCode = 1;
    return;
  }
  const id = normAgentId(raw);
  const a = getAdapter(id);
  if (!a) { console.error(`cagis unwire: unknown agent '${id}' (known: ${knownIds()})`); process.exitCode = 1; return; }
  let r;
  try { r = a.unwire({ home: HOME }); } catch (e) {
    console.error(`✖ Could not unwire ${a.label}: ${String(e?.message || e)}`);
    process.exitCode = 1;
    return;
  }
  rememberAgents([], [id]);
  if (!r?.changed) { console.log(`${a.label}: no CAGIS hooks to remove.`); return; }
  console.log(`Removed ${r.removed} CAGIS hook(s) from ${a.label} → ${(r.files || []).join(", ")}`);
  if (id === "claude-code") console.log("  Claude Code is now NOT governed. Any later `cagis install` (or auto-enroll) wires it again.");
  else console.log(`  ${a.label} is now NOT governed by CAGIS. Restart it to apply; \`cagis install --agent ${id}\` wires it again.`);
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

// Pure + testable: the `hooks` block to write into settings.json. When installed from the zero-dep
// binary, every entrypoint runs as `<binary> hook <name>` (no `node` on the endpoint); otherwise
// `node <staged path>`. Kept in sync with cagis-bin.mjs's dispatch table + Claude Code's hook
// event names. Native-only approval: the PreToolUse gate returns allow/deny/ask fast, so a short
// timeout is enough (no dialog/ladder to wait on).
// The table itself lives in agent-claude.mjs (CLAUDE_HOOK_PLAN — the single source): UserPromptSubmit →
// prompt; PreToolUse → approval; PostToolUse → output (DLP) and usage (observation only, kept separate so
// usage capture can't affect the DLP/gate path); SessionStart → inventory; SessionEnd → session-end; Stop →
// forensic (transcript capture for the desktop app, which the CLI's OTEL export can't reach).
export function buildHooksConfig({ cliDir, binaryPath = null }) {
  return { hooks: claudeAdapter.wirePlan({ command: (hook) => claudeHookCommand(hook, { cliDir, binaryPath }) }).hooks };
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

// Register CAGIS' hooks directly in ~/.claude/settings.json, pointing at the staged self-loading scripts
// (~/.cagis/cli/*, which read ~/.cagis/config.json). This is what makes governance work in BOTH the CLI and
// the desktop Code tab (plugin-provided hooks don't run in the desktop app; settings.json hooks do). The
// Claude Code adapter MERGES (the user's own hooks survive), turns the plugin OFF so there's a single hook
// source, backs settings.json up ONCE, and refuses (throws) to overwrite a file that isn't valid JSON.
function writeSettingsHooks(binaryPath = null) {
  claudeAdapter.wire({ home: HOME, cliDir: join(CAGIS, "cli"), binaryPath });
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
    // `cagis install --token` reaches here after wiring: a failed wiring (exitCode already 1) means some agent
    // is NOT governed, so the success banner would be a false claim — say what is true instead.
    // A wiring that succeeded can still leave an agent ungoverned (Codex runs new hooks only once trusted in /hooks;
    // an older Devin is wired without fail_closed): then say so and name it — a next step, not a failure (exit 0).
    const gaps = process.exitCode ? [] : governanceGaps();
    if (process.exitCode) console.error("\n✖ CAGIS is NOT governing everything on this machine — fix the wiring error(s) above, then re-run `cagis install`.");
    else if (gaps.length) console.log(`\n⚠ CAGIS is set up, but not every agent is governed yet:\n${gaps.map((g) => `  • ${g}`).join("\n")}\n  Do the step(s) above, then check with \`cagis agents\`.`);
    else console.log("\n" + green("✓ CAGIS is governing this machine.") + " Approval gating + DLP are active for your agents.");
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
  process.exit(process.exitCode || 0); // non-zero when `cagis install` failed to wire a requested agent
}

function help() {
  console.log("CAGIS CLI\n");
  console.log("  cagis config                 set your server URL + agent token (interactive; also --url/--token)");
  console.log("                                 auto-enables raw-body telemetry (OTEL_LOG_RAW_API_BODIES) — pass --no-otel to skip");
  console.log("  cagis reveal CGS_xxxx        resolve DLP tokens to real values (also --list, or pipe a blob)");
  console.log("  cagis scan [--case DIR]      read-only forensic scan of past agent transcripts (threats + DLP; --case writes a tamper-evident bundle)");
  console.log("  cagis agents                 list AI agents on this machine + whether CAGIS governs each (and why not)");
  console.log("  cagis otel on [--collector]  enable raw-body telemetry   (otel off to disable)");
  console.log("  cagis sync                   re-run the session sync (inventory / policy / capabilities)");
  console.log("  cagis status                 server, plugin version, telemetry, vault, capabilities");
  console.log("  cagis install [--agent <id>]… [--all-agents] [--codex] [--token T] [--url U]");
  console.log("                                 full setup: stage CLI on PATH + Claude Code hooks in settings.json, then verify +");
  console.log("                                 register, and enable raw-body telemetry by default. Other agents: --agent <id>");
  console.log("                                 (repeatable; --codex = --agent codex) or --all-agents (every supported agent that is");
  console.log("                                 installed). Wired agents are remembered and re-wired by every later install / update.");
  console.log("                                 --token/--url configure non-interactively (MDM); --no-config to skip; --no-otel to skip telemetry");
  console.log("  cagis unwire <agent>         remove CAGIS's hooks from one agent (your own hooks stay) and stop re-wiring it");
  console.log("  cagis captures [--clear]     list (or delete) redacted hook payloads recorded by `cagis hook capture --agent <id>`");
  console.log("  cagis help");
}

// Exported so cagis-bin.mjs (the sole self-executing entry) dispatches CLI verbs to it. This
// module never self-executes — `cagis <verb>` runs `cagis-bin.mjs`, which calls runCli.
export function runCli(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "config": return configCmd(rest);
    case "reveal": return run("cagis-reveal.mjs", rest, cmd);
    case "scan": return run("cagis-scan.mjs", rest, cmd);
    case "agents": return agentsMain();
    case "otel": return run("cagis-otel-setup.mjs", rest, cmd);
    case "sync": return runSelf(["hook", "inventory", ...rest]);
    case "status": return status();
    case "install": return install(rest);
    case "unwire":
    case "uninstall-agent": return unwireCmd(rest);
    case "captures": process.exitCode = capturesCmd(rest, { home: HOME }); return;
    default: return help();
  }
}
