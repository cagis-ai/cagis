import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexConfigWithHooks, mergeCodexHooks, codexHookCommand, wireCodex } from "./codex-wire.mjs";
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
    // a backup exists because the second run saw an existing hooks.json
    assert.ok(existsSync(r2.hooksPath + ".pre-aireins.bak"), "existing hooks.json was backed up");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
