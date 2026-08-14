#!/usr/bin/env node
// codex-wire.mjs — wire (or refresh) Reins governance into the OpenAI Codex CLI in one pass, so
// `aireins install --codex` (and the one-command install.sh) govern Codex without a manual TOML edit.
//
// Two PURE, testable transforms + a thin FS wrapper the installer calls:
//   codexConfigWithHooks(tomlText)      -> config.toml text with [features] codex_hooks = true (idempotent)
//   mergeCodexHooks(hooksObj, command)  -> hooks.json object with exactly ONE Reins PreToolUse entry
//   codexHookCommand(cliDir)            -> the command string routing Codex Bash calls to the Reins hook
//   wireCodex({ home, cliDir })         -> writes ~/.codex/{config.toml,hooks.json} (backs up first)
//
// The output is exactly what `aireins agents` recognizes as "governed" (codex_hooks=true in
// config.toml AND an AIREINS_SOURCE=codex / claude-approval-hook entry in hooks.json), which the
// round-trip test asserts. Zero dependencies (Node built-ins only).

import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// How we recognize a Reins-authored PreToolUse entry (for idempotent refresh, without clobbering
// a user's own Codex hooks). Present in every command string we generate.
const REINS_MARK = /claude-approval-hook-v2\.mjs|AIREINS_SOURCE=codex/;

// The Codex Bash PreToolUse command. AIREINS_SOURCE=codex switches the SHARED Reins hook into
// deny-only mode (Codex honors only a `deny` decision). Absolute path to the staged CLI so it
// doesn't depend on shell $HOME expansion.
export function codexHookCommand(cliDir) {
  const hook = join(cliDir, "claude-approval-hook-v2.mjs");
  return `AIREINS_SOURCE=codex node ${JSON.stringify(hook)}`;
}

// Ensure `codex_hooks = true` under a [features] table. Idempotent; never removes unrelated content.
// Handles: already-true (no-op), present-but-false/other (flip to true), [features] exists (insert
// the key), no [features] table (append one). Line-based — no TOML parser, no new dependency.
export function codexConfigWithHooks(tomlText) {
  const src = String(tomlText == null ? "" : tomlText);
  const withNl = (s) => (s === "" || s.endsWith("\n") ? s : s + "\n");

  // Already enabled anywhere → leave as-is (just normalize a trailing newline).
  if (/^[ \t]*codex_hooks[ \t]*=[ \t]*true[ \t]*$/m.test(src)) return withNl(src);
  // Present with another value (e.g. false, or with an inline comment) → set to true.
  if (/^[ \t]*codex_hooks[ \t]*=.*$/m.test(src)) {
    return withNl(src.replace(/^([ \t]*)codex_hooks[ \t]*=.*$/m, "$1codex_hooks = true"));
  }
  // A [features] table exists but has no codex_hooks key → insert right after its header line.
  if (/^[ \t]*\[features\][ \t]*$/m.test(src)) {
    return withNl(src.replace(/^([ \t]*\[features\][ \t]*)$/m, "$1\ncodex_hooks = true"));
  }
  // No [features] table → append one (blank-line separated when there's existing content).
  const base = withNl(src);
  return base + (base ? "\n" : "") + "[features]\ncodex_hooks = true\n";
}

// Merge a single Reins PreToolUse entry into a Codex hooks.json object, preserving the user's own
// hooks. Idempotent: any prior Reins entry (matched by REINS_MARK) is replaced, so re-running
// refreshes the path instead of stacking duplicates.
export function mergeCodexHooks(hooksObj, command) {
  const o = hooksObj && typeof hooksObj === "object" && !Array.isArray(hooksObj) ? { ...hooksObj } : {};
  const hooks = o.hooks && typeof o.hooks === "object" && !Array.isArray(o.hooks) ? { ...o.hooks } : {};
  const pre = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const kept = pre.filter((e) => !REINS_MARK.test(JSON.stringify(e ?? "")));
  const reinsEntry = { matcher: "^Bash$", hooks: [{ type: "command", command, timeout: 600 }] };
  hooks.PreToolUse = [...kept, reinsEntry];
  o.hooks = hooks;
  return o;
}

// FS side: write ~/.codex/config.toml + hooks.json (backing up any existing file once, to
// *.pre-aireins.bak). Returns a summary. Best-effort caller wraps this in try/catch.
export function wireCodex({ home = homedir(), cliDir = join(homedir(), ".aireins", "cli") } = {}) {
  const dir = join(home, ".codex");
  mkdirSync(dir, { recursive: true });
  const cfgPath = join(dir, "config.toml");
  const hooksPath = join(dir, "hooks.json");
  const command = codexHookCommand(cliDir);

  // config.toml — enable the hooks feature.
  const beforeCfg = existsSync(cfgPath) ? readFileSync(cfgPath, "utf8") : "";
  const afterCfg = codexConfigWithHooks(beforeCfg);
  const changedConfig = afterCfg !== beforeCfg;
  if (changedConfig) {
    if (existsSync(cfgPath)) copyFileSync(cfgPath, cfgPath + ".pre-aireins.bak");
    writeFileSync(cfgPath, afterCfg);
  }

  // hooks.json — route Codex Bash calls to the Reins adapter.
  let existing = {};
  try { existing = JSON.parse(readFileSync(hooksPath, "utf8")); } catch { existing = {}; }
  const merged = mergeCodexHooks(existing, command);
  if (existsSync(hooksPath)) copyFileSync(hooksPath, hooksPath + ".pre-aireins.bak");
  writeFileSync(hooksPath, JSON.stringify(merged, null, 2) + "\n");

  return { cfgPath, hooksPath, command, changedConfig };
}

// --- CLI: `node codex-wire.mjs` wires Codex standalone (uses the staged ~/.aireins/cli hook). ---
function main() {
  try {
    const r = wireCodex();
    console.log("Wired Codex governance (restart Codex to apply; needs Codex CLI ≥ v0.117):");
    console.log(`  → ${r.cfgPath}  (codex_hooks = true)`);
    console.log(`  → ${r.hooksPath}  (Bash → Reins adapter, source=codex)`);
  } catch (e) {
    console.error(`Could not wire Codex: ${e?.message || e}`);
    process.exit(1);
  }
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
