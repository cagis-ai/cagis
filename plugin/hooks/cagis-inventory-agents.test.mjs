// `cagis hook inventory --agent <non-claude>` (DESIGN §2.4 last bullet): the agent-neutral sync only —
// signed self-update, the capability cache, the DLP policy / custom-detector / allowlist caches and a minimal
// inventory POST tagged with the agent as `source` — and NEVER anything under ~/.claude (no settings.json
// telemetry/permissions writes, no Claude asset scan), no CLI staging, no Claude-specific nudges, nothing on
// stdout (a Codex SessionStart hook's stdout becomes model context).
//
// Deterministic: fetch is stubbed, HOME is a throwaway directory set BEFORE the module graph loads (vault.mjs
// fixes its cache paths at import), self-update / spawn / notifications are injected.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTERS } from "./agent-registry.mjs";
import { plannedAdapter } from "./adapter-kit.mjs";

const HOME = mkdtempSync(join(tmpdir(), "cagis-inv-agents-"));
const SAVED = {};
const KEYS = ["HOME", "USERPROFILE", "CAGIS_TOKEN", "CAGIS_API_BASE", "CAGIS_SOURCE", "CAGIS_INVENTORY_URL", "CAGIS_CAPS_URL", "CAGIS_PERMS_URL", "CAGIS_DLP_POLICY_URL", "CAGIS_VERSION_URL", "CAGIS_AUTO_ENROLL", "CAGIS_OTEL_AUTO", "CAGIS_PERMS_AUTO"];
let main;

before(async () => {
  for (const k of KEYS) { SAVED[k] = process.env[k]; delete process.env[k]; }
  process.env.HOME = HOME;
  process.env.USERPROFILE = HOME;
  process.env.CAGIS_OTEL_AUTO = "0"; // the Claude path must never write OTEL env or fire a desktop notification here
  process.env.CAGIS_PERMS_AUTO = "0";
  ({ main } = await import("./cagis-inventory.mjs"));
});
after(() => {
  for (const k of KEYS) { if (SAVED[k] === undefined) delete process.env[k]; else process.env[k] = SAVED[k]; }
  rmSync(HOME, { recursive: true, force: true });
});

const resp = (obj) => ({ ok: true, status: 200, json: async () => obj });

// stdout is node:test's own result channel: stub it only around a SYNCHRONOUS call (never across an await,
// which would swallow other tests' results). The neutral path's "prints nothing" is proven end to end below.
function syncStdout(fn) {
  const saved = process.stdout.write;
  const out = [];
  process.stdout.write = (s) => { out.push(String(s)); return true; };
  let r;
  try { r = fn(); } finally { process.stdout.write = saved; }
  return { out, result: r };
}

// Reset HOME's tree, configure (token/base in ~/.cagis/config.json), stub fetch; returns the recorded calls.
function setup({ token = "cagis_tkn", caps = {}, policy = null, claude = null, pinnedKey = false } = {}) {
  for (const f of readdirSync(HOME)) rmSync(join(HOME, f), { recursive: true, force: true });
  mkdirSync(join(HOME, ".cagis"), { recursive: true });
  writeFileSync(join(HOME, ".cagis", "config.json"), JSON.stringify(token ? { token, apiBase: "http://cagis.test/api/" } : {}));
  if (pinnedKey) writeFileSync(join(HOME, ".cagis", "update-key.pub"), "-----BEGIN PUBLIC KEY-----\nstub\n-----END PUBLIC KEY-----\n");
  if (claude !== null) {
    mkdirSync(join(HOME, ".claude"), { recursive: true });
    writeFileSync(join(HOME, ".claude", "settings.json"), claude);
  }
  const calls = [];
  globalThis.fetch = async (u, opts = {}) => {
    const url = String(u);
    calls.push({ url, body: opts.body ? JSON.parse(opts.body) : undefined, auth: opts.headers?.authorization });
    if (url.endsWith("/v1/capabilities")) return resp({ capabilities: caps });
    if (url.endsWith("/v1/dlp/policy")) return resp(policy);
    return resp(null);
  };
  return calls;
}
const urls = (calls) => calls.map((c) => c.url.replace("http://cagis.test/api", ""));
const cache = (name) => JSON.parse(readFileSync(join(HOME, ".cagis", name), "utf8"));
const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

test("--agent codex: caps, minimal inventory POST with source, DLP caches — and nothing under ~/.claude, nothing on stdout", async () => {
  const policy = { overrides: { email: "block" }, customDetectors: [{ id: "jira", pattern: "PRJ-\\d+" }], allowlist: { domains: ["corp.test"] } };
  const calls = setup({ caps: { inventory: true, dlp: true }, policy });
  const { out, result } = syncStdout(() => main(["--agent", "codex"]));
  await result;
  assert.deepEqual(out, []);
  assert.deepEqual(urls(calls), ["/v1/capabilities", "/v1/inventory", "/v1/dlp/policy"], "no permissions sync, no version check");
  assert.ok(calls.every((c) => c.auth === "Bearer cagis_tkn"));
  const inv = calls.find((c) => c.url.endsWith("/v1/inventory")).body;
  assert.deepEqual(inv.assets, []);
  assert.equal(inv.source, "codex");
  assert.equal(typeof inv.device.hostname, "string");
  assert.deepEqual(cache("capabilities.json"), { inventory: true, dlp: true });
  assert.deepEqual(cache("custom-detectors.json"), policy.customDetectors);
  assert.equal(existsSync(join(HOME, ".claude")), false, "~/.claude never created");
  assert.equal(existsSync(join(HOME, ".cagis", "cli")), false, "the CLI is not staged from a non-Claude hook");
  assert.equal(existsSync(join(HOME, ".local")), false);
});

test("--agent codex leaves an existing ~/.claude/settings.json byte-identical (no OTEL env, no permissions)", async () => {
  const original = JSON.stringify({ env: {}, permissions: { allow: ["Bash(ls)"] } });
  setup({ caps: { inventory: true, dlp: true, audit: true }, claude: original });
  await main(["--agent=codex"]);
  assert.equal(readFileSync(join(HOME, ".claude", "settings.json"), "utf8"), original);
});

test("--agent codex with the inventory and dlp capabilities off: only the capability cache is refreshed", async () => {
  const calls = setup({ caps: { inventory: false, dlp: false } });
  await main(["--agent", "codex"]);
  assert.deepEqual(urls(calls), ["/v1/capabilities"]);
  assert.deepEqual(cache("capabilities.json"), { inventory: false, dlp: false });
});

test("--agent codex: a capabilities fetch that fails falls back to the cached capabilities (fail open)", async () => {
  const calls = setup();
  writeFileSync(join(HOME, ".cagis", "capabilities.json"), JSON.stringify({ inventory: false }));
  globalThis.fetch = async (u) => { calls.push({ url: String(u) }); throw new Error("offline"); };
  await main(["--agent", "codex"]);
  assert.deepEqual(urls(calls), ["/v1/capabilities", "/v1/dlp/policy"], "cached inventory:false honoured; dlp defaults on");
});

test("--agent codex, not configured (no token): does nothing — no network, no stdout, no files", async () => {
  const calls = setup({ token: "" });
  const { out, result } = syncStdout(() => main(["--agent", "codex"]));
  await result;
  assert.deepEqual(calls, []);
  assert.deepEqual(out, []);
  assert.deepEqual(readdirSync(join(HOME, ".cagis")), ["config.json"]);
});

test("--agent codex with a pinned key: signed self-update with the exact re-wire call (`install --no-config`)", async () => {
  setup({ pinnedKey: true, caps: { inventory: false, dlp: false } });
  const seen = {};
  const spawned = [];
  const notes = [];
  await main(["--agent", "codex"], {
    selfUpdate: async (opts) => { seen.opts = opts; opts.spawnFn(opts.cliDir); return { ok: true, version: "9.9.9" }; },
    spawn: (cmd, argv) => spawned.push([cmd, argv]),
    notify: (title, msg) => notes.push([title, msg]),
  });
  assert.equal(seen.opts.base, "http://cagis.test/api");
  assert.equal(seen.opts.token, "cagis_tkn");
  assert.match(seen.opts.pinnedKeyPem, /BEGIN PUBLIC KEY/);
  assert.equal(seen.opts.cliDir, join(HOME, ".cagis", "cli"));
  assert.deepEqual(spawned, [[process.execPath, [join(HOME, ".cagis", "cli", "cagis-bin.mjs"), "install", "--no-config"]]]);
  assert.deepEqual(notes, [["CAGIS updated", "Updated to v9.9.9. Restart Codex to apply."]]);
});

// The compiled binary runs every hook as `<binary> hook …`: a signed .mjs bundle staged into ~/.cagis/cli never takes
// effect there, its own plugin.json is inside the binary (the version read is "", so every release looks newer), and
// the re-wire would spawn the binary with a .mjs path it cannot run. It downloaded, staged and announced "Updated —
// restart" on EVERY session. Until binary releases are signed and swapped (open), it does not self-update.
test("in the compiled binary there is no .mjs self-update: nothing staged, no re-wire, no false 'Updated' notice", async () => {
  setup({ pinnedKey: true, caps: { inventory: false, dlp: false } });
  let updated = false;
  const notes = [];
  globalThis.Bun = globalThis.Bun ?? { cagisTestStub: true };
  try {
    await main(["--agent", "codex"], { selfUpdate: async () => { updated = true; return { ok: true, version: "9.9.9" }; }, notify: (...a) => notes.push(a) });
  } finally { if (globalThis.Bun?.cagisTestStub) delete globalThis.Bun; }
  assert.equal(updated, false);
  assert.deepEqual(notes, []);
});

test("--agent codex: no pinned key → no self-update and no Claude-specific version nudge; a failing update is ignored", async () => {
  const calls = setup({ caps: { inventory: false, dlp: false } });
  let updated = false;
  await main(["--agent", "codex"], { selfUpdate: async () => { updated = true; return { ok: true }; } });
  assert.equal(updated, false);
  assert.ok(!urls(calls).includes("/v1/plugin/version"));
  setup({ pinnedKey: true, caps: { inventory: false, dlp: false } });
  const notes = [];
  await main(["--agent", "codex"], { selfUpdate: async () => { throw new Error("bad signature"); }, notify: (...a) => notes.push(a) });
  assert.deepEqual(notes, []);
});

// The real registry ships no planned adapter today (cursor, used here before, is beta): the planned case is
// exercised with a synthetic stub injected through deps.adapters.
test("a planned agent gets the same neutral sync (source = its id)", async () => {
  const planned = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent" });
  const calls = setup({ caps: { inventory: true, dlp: false } });
  await main(["--agent", "zz-planned"], { adapters: { ...ADAPTERS, [planned.id]: planned } });
  assert.equal(calls.find((c) => c.url.endsWith("/v1/inventory")).body.source, "zz-planned");
});

test("a beta agent (cursor) gets the neutral sync too (source = its id)", async () => {
  const calls = setup({ caps: { inventory: true, dlp: false } });
  await main(["--agent", "cursor"]);
  assert.equal(calls.find((c) => c.url.endsWith("/v1/inventory")).body.source, "cursor");
});

test("an unknown --agent does nothing at all (best-effort hook: no network, no stdout)", async () => {
  const calls = setup({ caps: { inventory: true } });
  const { out, result } = syncStdout(() => main(["--agent", "bogus"]));
  assert.equal(result, undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(out, []);
});

test("no --agent keeps the Claude Code path: Claude assets scanned, permissions synced, skew notice, no `source` tag", async () => {
  const calls = setup({ caps: { inventory: true, dlp: false }, claude: "{}" }); // no CAGIS hooks wired → skew notice
  mkdirSync(join(HOME, ".claude", "skills", "pptx"), { recursive: true });
  for (const m of [".otel-nudge", ".config-nudge"]) writeFileSync(join(HOME, ".cagis", m), "1"); // no osascript
  const { out } = syncStdout(() => main([]));
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
  assert.match(out.join(""), /hookSpecificOutput/, "the Claude path still prints its SessionStart skew notice");
  const inv = calls.find((c) => c.url.endsWith("/v1/inventory")).body;
  assert.ok(inv.assets.some((a) => a.type === "skill" && a.name === "pptx"));
  assert.equal("source" in inv, false);
  assert.ok(urls(calls).includes("/v1/permissions"), "the Claude path still syncs permissions");
});

test("end to end through cagis-bin: `hook inventory --agent codex` prints nothing and creates no ~/.claude", async () => {
  const { spawnSync } = await import("node:child_process");
  const { dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const home = mkdtempSync(join(tmpdir(), "cagis-inv-agents-e2e-"));
  try {
    mkdirSync(join(home, ".cagis"), { recursive: true });
    // Configured, but the server is a closed local port: every request fails fast (fail open, best-effort).
    writeFileSync(join(home, ".cagis", "config.json"), JSON.stringify({ token: "cagis_tkn", apiBase: "http://127.0.0.1:9" }));
    const bin = join(dirname(fileURLToPath(import.meta.url)), "cagis-bin.mjs");
    for (const agent of ["codex", "bogus"]) {
      const r = spawnSync(process.execPath, [bin, "hook", "inventory", "--agent", agent], { env: { HOME: home, USERPROFILE: home, PATH: "" }, input: "{}", encoding: "utf8", timeout: 20000 });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "", agent);
    }
    assert.equal(existsSync(join(home, ".claude")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("inventory routes on an explicit --agent only: an exported CAGIS_SOURCE=codex does not divert Claude Code's SessionStart", async () => {
  const calls = setup({ caps: { inventory: true, dlp: false } });
  for (const m of [".otel-nudge", ".config-nudge"]) writeFileSync(join(HOME, ".cagis", m), "1");
  process.env.CAGIS_SOURCE = "codex";
  try {
    syncStdout(() => main([]));
    for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
  } finally { delete process.env.CAGIS_SOURCE; }
  assert.ok(urls(calls).includes("/v1/permissions"), "the Claude path ran");
  assert.equal("source" in calls.find((c) => c.url.endsWith("/v1/inventory")).body, false);
});

// ---- the agent's no-op answer: adapter.render("inventory", {}) --------------------------------------------------
// The neutral sync has nothing to say, but an agent whose hooks read one JSON answer on every call gets one (an empty
// stdout is a failed hook run there): Antigravity {}, Cline {"cancel":false}. Codex's no-op is empty (its SessionStart
// stdout would become model context), and Claude Code keeps its own SessionStart output.
test("--agent antigravity / cline: the neutral sync prints that agent's no-op answer once, configured or not; codex prints nothing", async () => {
  for (const token of ["cagis_tkn", null]) {
    for (const [agent, want] of [["antigravity", ["{}"]], ["cline", ['{"cancel":false}']], ["codex", []]]) {
      const calls = setup({ token, caps: { inventory: true, dlp: false } });
      const { out, result } = syncStdout(() => main(["--agent", agent]));
      await result;
      assert.deepEqual(out, want, `${agent} token=${token}`);
      if (token) assert.equal(calls.find((c) => c.url.endsWith("/v1/inventory")).body.source, agent, "the sync still runs");
      else assert.deepEqual(calls, []);
      assert.equal(existsSync(join(HOME, ".claude")), false);
    }
  }
});

test("a render that throws or returns garbage prints nothing; the neutral sync still runs", async () => {
  for (const render of [() => { throw new Error("boom"); }, () => "{}"]) {
    const calls = setup({ caps: { inventory: true, dlp: false } });
    const adapters = { ...ADAPTERS, antigravity: { ...ADAPTERS.antigravity, render } };
    const { out, result } = syncStdout(() => main(["--agent", "antigravity"], { adapters }));
    await result;
    assert.deepEqual(out, []);
    assert.equal(calls.find((c) => c.url.endsWith("/v1/inventory")).body.source, "antigravity");
  }
});

// ---- notices an unwatched `cagis install` left (notices.mjs) ------------------------------------------------------
// Shown at the next SessionStart that can show the user a message — Claude Code (systemMessage, in the same JSON
// answer as the hook-skew notice) or an agent whose render answers { notice } (Codex: systemMessage) — then cleared.
// An agent that cannot show one keeps them for another session; a notice that is no longer true is dropped.
const NOTICE_FILE = () => join(HOME, ".cagis", "pending-notices.json");
const ungoverned = { id: "zz-gap", label: "Gappy", status: "beta", detect: () => ({ installed: true, governed: false }) };
const withGap = { ...ADAPTERS, "zz-gap": ungoverned };
const leaveNotice = (text = "Gappy does not run the CAGIS hooks until you trust them.") =>
  writeFileSync(NOTICE_FILE(), JSON.stringify([{ agent: "zz-gap", kind: "needs-trust", text }]));

test("Claude Code SessionStart: a pending notice is the user-facing systemMessage, in ONE answer with the hook-skew notice; then cleared", async () => {
  setup({ caps: { inventory: false, dlp: false }, claude: "{}" }); // no CAGIS hooks wired → the skew notice fires
  leaveNotice();
  const { out } = syncStdout(() => main([], { adapters: withGap }));
  assert.equal(out.length, 1, "one JSON answer");
  const answer = JSON.parse(out[0]);
  assert.equal(answer.systemMessage, "CAGIS: Gappy does not run the CAGIS hooks until you trust them.");
  assert.equal(answer.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(answer.hookSpecificOutput.additionalContext, /cagis install/);
  assert.equal(existsSync(NOTICE_FILE()), false);
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
});

test("Claude Code SessionStart: with no skew answer to join (settings.json unreadable), the notice is printed on its own", async () => {
  setup({ caps: { inventory: false, dlp: false } }); // no ~/.claude/settings.json: that step throws (best-effort)
  leaveNotice();
  const { out } = syncStdout(() => main([], { adapters: withGap }));
  assert.deepEqual(out.map((s) => JSON.parse(s)), [{ systemMessage: "CAGIS: Gappy does not run the CAGIS hooks until you trust them." }]);
  assert.equal(existsSync(NOTICE_FILE()), false);
  for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
});

test("--agent <id>: shown and cleared by an agent that can show it (Codex); kept by one that cannot (Antigravity, a render that throws); a stale one is dropped", async () => {
  setup({ token: null });
  leaveNotice();
  const ag = syncStdout(() => main(["--agent", "antigravity"], { adapters: withGap }));
  await ag.result;
  assert.deepEqual(ag.out, ["{}"], "Antigravity's answer has no place for it: its no-op, unchanged");
  assert.equal(existsSync(NOTICE_FILE()), true, "kept for a session that can show it");
  const throwing = { ...withGap, antigravity: { ...ADAPTERS.antigravity, render: (hook, r) => { if (r?.notice) throw new Error("boom"); return ADAPTERS.antigravity.render(hook, r); } } };
  const th = syncStdout(() => main(["--agent", "antigravity"], { adapters: throwing }));
  await th.result;
  assert.deepEqual(th.out, ["{}"]);
  assert.equal(existsSync(NOTICE_FILE()), true);
  const cx = syncStdout(() => main(["--agent", "codex"], { adapters: withGap }));
  await cx.result;
  assert.deepEqual(cx.out.map((s) => JSON.parse(s)), [{ systemMessage: "CAGIS: Gappy does not run the CAGIS hooks until you trust them." }]);
  assert.equal(existsSync(NOTICE_FILE()), false, "shown once");
  // No longer true (the agent is governed now): dropped without a word.
  leaveNotice();
  const governedNow = { ...ADAPTERS, "zz-gap": { ...ungoverned, detect: () => ({ installed: true, governed: true }) } };
  const st = syncStdout(() => main(["--agent", "codex"], { adapters: governedNow }));
  await st.result;
  assert.deepEqual(st.out, []);
  assert.equal(existsSync(NOTICE_FILE()), false);
});
