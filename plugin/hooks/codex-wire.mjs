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
// deny-only mode (Codex honors only a `deny` decision). When installed from the zero-dep binary,
// route to `<binary> hook approval` (no `node`); otherwise `node <staged hook path>` (absolute, so
// it doesn't depend on shell $HOME expansion).
export function codexHookCommand(cliDir, binaryPath) {
  if (binaryPath) return `AIREINS_SOURCE=codex ${JSON.stringify(binaryPath)} hook approval`;
  const hook = join(cliDir, "claude-approval-hook-v2.mjs");
  return `AIREINS_SOURCE=codex node ${JSON.stringify(hook)}`;
}

// Table-aware because Codex reads specifically `[features].codex_hooks`: a `codex_hooks` key at the
// root or under another table does NOT enable the feature. We track the current table per line so we
// (a) only treat a key as "present" when it's under [features], and (b) match a [features] header
// even with a trailing comment (so we never append a DUPLICATE [features] table → invalid TOML).
const TABLE_RE = /^\s*\[(.+?)\]\s*(#.*)?$/;                    // [features]  or  [features] # note
const CODEX_RE = /^(\s*)codex_hooks(\s*)=(\s*)(.*?)(\s*)(#.*)?$/; // g4 = value

// True iff config.toml has `codex_hooks = true` UNDER the [features] table (what Codex honors).
export function codexHooksEnabledInToml(tomlText) {
  let table = "";
  for (const raw of String(tomlText == null ? "" : tomlText).split("\n")) {
    const t = raw.match(TABLE_RE);
    if (t) { table = t[1].trim(); continue; }
    if (table === "features") { const c = raw.match(CODEX_RE); if (c && c[4].trim() === "true") return true; }
  }
  return false;
}

// Ensure `codex_hooks = true` under [features]. Idempotent; never removes unrelated content, never
// duplicates the table, and leaves any stray codex_hooks outside [features] alone.
export function codexConfigWithHooks(tomlText) {
  const src = String(tomlText == null ? "" : tomlText);
  const withNl = (s) => (s === "" || s.endsWith("\n") ? s : s + "\n");
  // `[[features]]` (array-of-tables) conflicts with the `[features]` table Codex expects. Appending
  // `[features]` here would produce invalid TOML that Codex can't parse (yet we'd report "governed").
  // Refuse and let the caller surface it, rather than silently corrupt the file.
  if (/^\s*\[\[\s*features\s*\]\]\s*(#.*)?$/m.test(src)) {
    throw new Error("config.toml declares [[features]] (array of tables); Reins needs a [features] table. Fix it, then re-run.");
  }
  const lines = src.split("\n");
  let table = "";
  let featuresHeaderIdx = -1;
  let codexIdx = -1; // codex_hooks line index, ONLY when under [features]
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].match(TABLE_RE);
    if (t) { table = t[1].trim(); if (table === "features" && featuresHeaderIdx === -1) featuresHeaderIdx = i; continue; }
    if (table === "features" && codexIdx === -1 && CODEX_RE.test(lines[i])) codexIdx = i;
  }
  if (codexIdx !== -1) {
    const c = lines[codexIdx].match(CODEX_RE);
    if (c[4].trim() === "true") return withNl(src);      // already enabled
    lines[codexIdx] = `${c[1]}codex_hooks = true`;         // flip in place (preserve indent)
    return withNl(lines.join("\n"));
  }
  if (featuresHeaderIdx !== -1) {                          // table exists, key missing → insert
    lines.splice(featuresHeaderIdx + 1, 0, "codex_hooks = true");
    return withNl(lines.join("\n"));
  }
  const base = withNl(src);                                // no [features] table → append one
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
  const reinsEntry = { matcher: "^Bash$", hooks: [{ type: "command", command, timeout: 30 }] };
  hooks.PreToolUse = [...kept, reinsEntry];
  o.hooks = hooks;
  return o;
}

// FS side: write ~/.codex/config.toml + hooks.json (backing up any existing file once, to
// *.pre-aireins.bak). Returns a summary. Best-effort caller wraps this in try/catch.
export function wireCodex({ home = homedir(), cliDir = join(homedir(), ".aireins", "cli"), binaryPath = null } = {}) {
  const dir = join(home, ".codex");
  mkdirSync(dir, { recursive: true });
  const cfgPath = join(dir, "config.toml");
  const hooksPath = join(dir, "hooks.json");
  const command = codexHookCommand(cliDir, binaryPath);

  // Back up a file ONCE (never clobber the pristine pre-Reins original on a re-run) and only when
  // we're actually changing it.
  const backupOnce = (p) => { if (existsSync(p) && !existsSync(p + ".pre-aireins.bak")) copyFileSync(p, p + ".pre-aireins.bak"); };

  // Compute + VALIDATE both files before writing EITHER, so a failure (bad TOML or invalid
  // hooks.json) leaves the machine untouched rather than half-wired.
  const beforeCfg = existsSync(cfgPath) ? readFileSync(cfgPath, "utf8") : "";
  const afterCfg = codexConfigWithHooks(beforeCfg); // may throw on [[features]]

  // hooks.json — never silently discard a user's file:
  // strip a leading BOM (common, harmless) but THROW on genuinely invalid JSON so we don't wipe it.
  let existing = {};
  if (existsSync(hooksPath)) {
    const rawTxt = readFileSync(hooksPath, "utf8").replace(/^\uFEFF/, "");
    if (rawTxt.trim()) {
      try { existing = JSON.parse(rawTxt); }
      catch { throw new Error(`${hooksPath} is not valid JSON — left untouched. Fix or move it, then re-run.`); }
    }
  }
  const mergedText = JSON.stringify(mergeCodexHooks(existing, command), null, 2) + "\n";

  // Both valid — now write (each only if it actually changed).
  const changedConfig = afterCfg !== beforeCfg;
  if (changedConfig) { backupOnce(cfgPath); writeFileSync(cfgPath, afterCfg); }
  const changedHooks = !existsSync(hooksPath) || readFileSync(hooksPath, "utf8") !== mergedText;
  if (changedHooks) { backupOnce(hooksPath); writeFileSync(hooksPath, mergedText); }

  return { cfgPath, hooksPath, command, changedConfig, changedHooks };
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
// import.meta.main is the only reliable entry check inside a Bun --compile binary (argv[1] is a
// user arg there, not the module path); fall back to the argv/url comparison on older Node.
if (import.meta.main ?? (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href)) main();
