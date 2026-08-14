import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexConfigWithHooks, codexHooksEnabledInToml, mergeCodexHooks, codexHookCommand, wireCodex } from "./codex-wire.mjs";
import { discoverAgents } from "./aireins-agents.mjs";

// ---- codexConfigWithHooks -------------------------------------------------

test("config: empty file → creates [features] codex_hooks = true", () => {
  const out = codexConfigWithHooks("");
  assert.match(out, /\[features\]/);
  assert.match(out, /^\s*codex_hooks = true\s*$/m);
});

test("config: idempotent — running twice equals running once", () => {
  const once = codexConfigWithHooks("");
  assert.equal(codexConfigWithHooks(once), once);
  const withOther = codexConfigWithHooks("[features]\ncodex_hooks = true\n");
  assert.equal(codexConfigWithHooks(withOther), withOther);
});

test("config: flips codex_hooks = false → true without touching other keys/sections", () => {
  const src = "[core]\nmodel = \"o4\"\n\n[features]\ncodex_hooks = false\nother = true\n";
  const out = codexConfigWithHooks(src);
  assert.match(out, /^\s*codex_hooks = true\s*$/m);
  assert.doesNotMatch(out, /codex_hooks\s*=\s*false/);
  assert.match(out, /\[core\]/);
  assert.match(out, /model = "o4"/);
  assert.match(out, /^\s*other = true\s*$/m);
});

test("config: existing [features] table without the key → key inserted, table not duplicated", () => {
  const out = codexConfigWithHooks("[features]\nsomething = 1\n");
  assert.equal(out.match(/\[features\]/g).length, 1);
  assert.match(out, /^\s*codex_hooks = true\s*$/m);
  assert.match(out, /^\s*something = 1\s*$/m);
});

test("config: no [features] table but other tables → appends features, keeps the rest", () => {
  const out = codexConfigWithHooks("[core]\nmodel = \"o4\"\n");
  assert.match(out, /\[core\]/);
  assert.match(out, /\[features\]/);
  assert.match(out, /^\s*codex_hooks = true\s*$/m);
});

// ---- mergeCodexHooks ------------------------------------------------------

const CMD = codexHookCommand("/home/u/.aireins/cli");

test("hooks: adds a Reins PreToolUse entry", () => {
  const merged = mergeCodexHooks({}, CMD);
  const pre = merged.hooks.PreToolUse;
  assert.equal(pre.length, 1);
  assert.equal(pre[0].matcher, "^Bash$");
  assert.equal(pre[0].hooks[0].command, CMD);
  assert.equal(pre[0].hooks[0].timeout, 600);
});

test("hooks: preserves the user's own non-Reins PreToolUse entries", () => {
  const existing = { hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: "node /my/own.mjs" }] }] } };
  const merged = mergeCodexHooks(existing, CMD);
  const cmds = merged.hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
  assert.ok(cmds.includes("node /my/own.mjs"), "user hook kept");
  assert.ok(cmds.includes(CMD), "reins hook added");
  assert.equal(merged.hooks.PreToolUse.length, 2);
});

test("hooks: idempotent — refresh replaces the old Reins entry, never stacks duplicates", () => {
  let m = mergeCodexHooks({}, codexHookCommand("/old/path/cli"));
  m = mergeCodexHooks(m, CMD); // refresh with a new staged path
  const reins = m.hooks.PreToolUse.filter((e) => JSON.stringify(e).includes("AIREINS_SOURCE=codex"));
  assert.equal(reins.length, 1, "exactly one Reins entry");
  assert.equal(reins[0].hooks[0].command, CMD, "path refreshed to the latest");
});

test("hooks: null-safe on garbage input", () => {
  for (const bad of [null, undefined, [], "x", 42, { hooks: "nope" }, { hooks: { PreToolUse: "nope" } }]) {
    const m = mergeCodexHooks(bad, CMD);
    assert.equal(m.hooks.PreToolUse.length, 1);
  }
});

// ---- wireCodex (FS) + end-to-end contract with `aireins agents` -----------

test("wireCodex writes both files, backs up existing, and `discoverAgents` then reports codex governed", () => {
  const home = mkdtempSync(join(tmpdir(), "reins-codex-"));
  try {
    const cliDir = join(home, ".aireins", "cli");
    const r = wireCodex({ home, cliDir });

    assert.ok(existsSync(r.cfgPath), "config.toml written");
    assert.ok(existsSync(r.hooksPath), "hooks.json written");
    const cfgText = readFileSync(r.cfgPath, "utf8");
    const hooksObj = JSON.parse(readFileSync(r.hooksPath, "utf8"));
    assert.match(cfgText, /codex_hooks\s*=\s*true/);

    // The contract that matters: `aireins agents` must classify codex as governed. Feed it the
    // same shape aireins-agents.mjs's detect() builds from these on-disk files.
    const env = {
      codexInstalled: true,
      codexHooksEnabled: /codex_hooks\s*=\s*true/.test(cfgText),
      codexHooks: hooksObj,
    };
    const codex = discoverAgents(env).find((a) => a.agent === "codex");
    assert.equal(codex.governed, true, "codex is governed after wireCodex");
    assert.equal(codex.via, "hooks.json");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("wireCodex is idempotent — re-wiring produces identical files and no duplicate entry", () => {
  const home = mkdtempSync(join(tmpdir(), "reins-codex-"));
  try {
    const cliDir = join(home, ".aireins", "cli");
    const r1 = wireCodex({ home, cliDir });
    const cfg1 = readFileSync(r1.cfgPath, "utf8");
    const hooks1 = readFileSync(r1.hooksPath, "utf8");
    const r2 = wireCodex({ home, cliDir });
    assert.equal(readFileSync(r2.cfgPath, "utf8"), cfg1, "config.toml stable on re-wire");
    assert.equal(readFileSync(r2.hooksPath, "utf8"), hooks1, "hooks.json stable on re-wire");
    const reins = JSON.parse(hooks1).hooks.PreToolUse.filter((e) => JSON.stringify(e).includes("AIREINS_SOURCE=codex"));
    assert.equal(reins.length, 1, "no duplicate Reins entry after re-wiring");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("wireCodex backs up a PRE-EXISTING file once and never clobbers the pristine original", () => {
  const home = mkdtempSync(join(tmpdir(), "reins-codex-"));
  try {
    const dir = join(home, ".codex");
    mkdirSync(dir, { recursive: true });
    const original = JSON.stringify({ hooks: { PreToolUse: [{ matcher: "^Bash$", hooks: [{ type: "command", command: "node /my/own.mjs" }] }] } }, null, 2);
    writeFileSync(join(dir, "hooks.json"), original);
    const cliDir = join(home, ".aireins", "cli");
    const r1 = wireCodex({ home, cliDir });
    assert.ok(existsSync(r1.hooksPath + ".pre-aireins.bak"), "existing file backed up");
    assert.equal(readFileSync(r1.hooksPath + ".pre-aireins.bak", "utf8"), original, "backup == the user's original");
    // Re-wire (idempotent) — the pristine backup must NOT be overwritten with the Reins-modified file.
    wireCodex({ home, cliDir });
    assert.equal(readFileSync(r1.hooksPath + ".pre-aireins.bak", "utf8"), original, "backup still == pristine original after re-run");
    // user hook preserved alongside the Reins one
    const cmds = JSON.parse(readFileSync(r1.hooksPath, "utf8")).hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
    assert.ok(cmds.includes("node /my/own.mjs"), "user hook preserved");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---- table-aware TOML (findings #2, #3) -----------------------------------

test("config #2: [features] header with a trailing comment → key inserted, NOT a duplicate table", () => {
  const out = codexConfigWithHooks("[features] # my features\nmodel = 1\n");
  assert.equal(out.match(/^\s*\[features\]/gm).length, 1, "exactly one [features] table");
  assert.ok(codexHooksEnabledInToml(out), "feature enabled under [features]");
});

test("config #3: a stray codex_hooks OUTSIDE [features] is left alone; the real key is set in [features]", () => {
  const out = codexConfigWithHooks("codex_hooks = false\n[features]\nmodel = 1\n");
  assert.ok(codexHooksEnabledInToml(out), "codex_hooks=true present UNDER [features]");
  // the root-level stray line is untouched (still false), proving we didn't flip the wrong key
  assert.match(out, /^codex_hooks = false$/m);
});

test("config #3: codex_hooks under a NON-features table does not count as enabled", () => {
  assert.equal(codexHooksEnabledInToml("[other]\ncodex_hooks = true\n"), false);
  assert.equal(codexHooksEnabledInToml("[features]\ncodex_hooks = true\n"), true);
  assert.equal(codexHooksEnabledInToml("codex_hooks = true\n"), false); // root, no table
});

test("config: [[features]] array-of-tables is REFUSED (would corrupt TOML), not silently appended", () => {
  assert.throws(() => codexConfigWithHooks("[[features]]\ncodex_hooks = true\n"), /\[\[features\]\]/);
  // and the detector agrees it is NOT enabled (array-table ≠ the [features] table Codex reads)
  assert.equal(codexHooksEnabledInToml("[[features]]\ncodex_hooks = true\n"), false);
});

// ---- binary-mode command + invalid-JSON safety (findings #1-binary, #5) ---

test("codexHookCommand: binary form routes to `<binary> hook approval` (no node)", () => {
  const c = codexHookCommand("/x/cli", "/usr/local/bin/aireins");
  assert.match(c, /^AIREINS_SOURCE=codex "\/usr\/local\/bin\/aireins" hook approval$/);
  assert.doesNotMatch(c, /\bnode\b/);
});

test("wireCodex throws (does NOT wipe) on an existing but invalid hooks.json", () => {
  const home = mkdtempSync(join(tmpdir(), "reins-codex-"));
  try {
    const dir = join(home, ".codex");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "hooks.json"), "{ this is not json,,, ");
    assert.throws(() => wireCodex({ home, cliDir: join(home, ".aireins", "cli") }), /not valid JSON/);
    // the user's file is left exactly as it was
    assert.equal(readFileSync(join(dir, "hooks.json"), "utf8"), "{ this is not json,,, ");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
