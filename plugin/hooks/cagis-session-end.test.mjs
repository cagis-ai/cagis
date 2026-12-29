// cagis-session-end.mjs in-process (so coverage counts): it clears the session's vault + chain trail, then sends
// the end beacon — best-effort on every path. A beacon that rejects, throws synchronously or hangs (bounded by its
// 4 s abort timer) never breaks the hook, and unreadable stdin sends nothing.
// HOME is a throwaway dir set BEFORE the hook (vault.mjs / chains.mjs freeze their dirs at import) is loaded;
// no CAGIS_* variable leaks in from this machine.
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "cagis-session-end-"));
for (const k of Object.keys(process.env)) if (k.startsWith("CAGIS_")) delete process.env[k];
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.CAGIS_TOKEN = "t-session-end";
process.env.CAGIS_BEACON_URL = "http://127.0.0.1:9/v1/session/beacon";
after(() => rmSync(HOME, { recursive: true, force: true }));

const { main } = await import("./cagis-session-end.mjs");
const { ADAPTERS } = await import("./agent-registry.mjs");
const { plannedAdapter } = await import("./adapter-kit.mjs");
// The real registry ships no planned adapter today; the planned path is exercised with a synthetic stub.
const PLANNED = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent" });
const WITH_PLANNED = { ...ADAPTERS, [PLANNED.id]: PLANNED };

const vaultFile = (sid) => join(HOME, ".cagis", "vault", `${sid}.json`);
const trailFile = (sid) => join(HOME, ".cagis", "trails", `${sid}.json`);
function seed(sid) {
  mkdirSync(join(HOME, ".cagis", "vault"), { recursive: true });
  mkdirSync(join(HOME, ".cagis", "trails"), { recursive: true });
  writeFileSync(vaultFile(sid), "{}");
  writeFileSync(trailFile(sid), JSON.stringify({ actions: [["secret_access"]] }));
}

// Run main with a stubbed fetch and process.exit; resolves with the exit code, the fetch calls and whether it ended.
async function run(stdin, fetchImpl, args = [], adapters = undefined) {
  const calls = [];
  const saved = { fetch: globalThis.fetch, exit: process.exit };
  let code = null;
  globalThis.fetch = (url, opts) => { calls.push({ url: String(url), body: JSON.parse(opts.body), signal: opts.signal }); return fetchImpl(url, opts); };
  process.exit = (c) => { code = c ?? 0; };
  try {
    await main(args, { stdin: Readable.from([Buffer.from(stdin)]), adapters });
  } finally {
    globalThis.fetch = saved.fetch;
    process.exit = saved.exit;
  }
  return { code, calls };
}
const ok = async () => ({ ok: true });

test("clears the session's vault and chain trail, then sends the end beacon (ended:true, source)", async () => {
  seed("se-1");
  const r = await run(JSON.stringify({ session_id: "se-1", cwd: "/w" }), ok);
  assert.equal(r.code, 0);
  assert.equal(existsSync(vaultFile("se-1")), false);
  assert.equal(existsSync(trailFile("se-1")), false);
  assert.deepEqual(r.calls.map((c) => c.body), [{ sessionId: "se-1", cwd: "/w", ended: true, source: "claude-code" }]);
});

test("a beacon that REJECTS is swallowed: the files are still cleared, exit 0", async () => {
  seed("se-rej");
  const r = await run(JSON.stringify({ session_id: "se-rej" }), async () => { throw new Error("ECONNREFUSED"); });
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 1);
  assert.equal(existsSync(vaultFile("se-rej")), false);
});

test("a fetch that THROWS synchronously is swallowed too, exit 0", async () => {
  const r = await run(JSON.stringify({ session_id: "se-throw" }), () => { throw new TypeError("fetch is broken"); });
  assert.equal(r.code, 0);
  assert.equal(r.calls.length, 1);
});

test("a HANGING beacon is aborted by its 4 s timer — the hook ends, it never waits forever", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const hang = (_url, opts) => new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    let done = false;
    const p = run(JSON.stringify({ session_id: "se-hang" }), hang).finally(() => { done = true; });
    let elapsed = 0;
    while (!done && elapsed < 6000) { await new Promise((r) => setImmediate(r)); mock.timers.tick(100); elapsed += 100; }
    assert.equal(done, true, `still waiting after ${elapsed} ms of (mocked) time`); // before awaiting: fail, never hang
    const r = await p;
    assert.equal(r.code, 0);
    assert.equal(r.calls[0].signal.aborted, true, "the request was aborted, not left running");
    assert.ok(elapsed >= 4000, `aborted only after the 4 s bound (at ${elapsed} ms)`);
  } finally {
    mock.timers.reset();
  }
});

test("unreadable stdin: nothing is sent (no session the agent named), exit 0", async () => {
  for (const stdin of ["not json{", ""]) {
    const r = await run(stdin, ok);
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls, [], JSON.stringify(stdin));
  }
});

test("an unknown or planned agent: nothing cleared, nothing sent, exit 0", async () => {
  seed("se-other");
  for (const args of [["--agent", "bogus"], ["--agent", "zz-planned"]]) {
    const r = await run(JSON.stringify({ session_id: "se-other" }), ok, args, WITH_PLANNED);
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls, []);
  }
  assert.equal(existsSync(vaultFile("se-other")), true, "not ours to clear");
});

test("no agent token (env or config): the files are cleared but nothing is sent", async () => {
  seed("se-notoken");
  const saved = process.env.CAGIS_TOKEN;
  delete process.env.CAGIS_TOKEN;
  try {
    const r = await run(JSON.stringify({ session_id: "se-notoken" }), ok);
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls, []);
    assert.equal(existsSync(vaultFile("se-notoken")), false);
  } finally {
    process.env.CAGIS_TOKEN = saved;
  }
});

test("the beacon URL and token fall back to ~/.cagis/config.json (apiBase trailing slash trimmed)", async () => {
  const saved = { token: process.env.CAGIS_TOKEN, url: process.env.CAGIS_BEACON_URL };
  delete process.env.CAGIS_TOKEN;
  delete process.env.CAGIS_BEACON_URL;
  mkdirSync(join(HOME, ".cagis"), { recursive: true });
  writeFileSync(join(HOME, ".cagis", "config.json"), JSON.stringify({ token: "t-from-config", apiBase: "http://127.0.0.1:9/api/" }));
  try {
    const r = await run(JSON.stringify({ session_id: "se-cfg", cwd: "/w" }), ok);
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].url, "http://127.0.0.1:9/api/v1/session/beacon");
  } finally {
    rmSync(join(HOME, ".cagis", "config.json"), { force: true });
    process.env.CAGIS_TOKEN = saved.token;
    process.env.CAGIS_BEACON_URL = saved.url;
  }
});

// ---- the agent's no-op answer: adapter.render("session-end", {}) on every exit once the agent is known ---------
test("the hook ends with the agent's no-op answer — Antigravity {}, Cline {\"cancel\":false}, Claude Code nothing — after its work", async () => {
  for (const [args, stdin, want] of [
    [["--agent", "antigravity"], JSON.stringify({ conversationId: "se-ag", cwd: "/w", hookEventName: "Stop" }), "{}"],
    [["--agent", "cline"], "not json{", '{"cancel":false}'],
    [[], JSON.stringify({ session_id: "se-cc", cwd: "/w" }), ""],
  ]) {
    const out = { stdout: "", stderr: "", exits: [] };
    const sink = (k) => ({ write: (t, cb) => { out[k] += t; if (cb) cb(); return true; } });
    const saved = { fetch: globalThis.fetch, exit: process.exit };
    const calls = [];
    globalThis.fetch = async (url, opts) => { calls.push(JSON.parse(opts.body)); return { ok: true }; };
    process.exit = (c) => { out.exits.push(`process.exit(${c})`); };
    try {
      await main(args, { stdin: Readable.from([Buffer.from(stdin)]), io: { stdout: sink("stdout"), stderr: sink("stderr"), exit: (c) => out.exits.push(c) } });
    } finally {
      globalThis.fetch = saved.fetch;
      process.exit = saved.exit;
    }
    assert.deepEqual([out.stdout, out.stderr, out.exits], [want, "", [0]], JSON.stringify(args));
    if (args[1] === "antigravity") assert.deepEqual(calls.map((c) => [c.ended, c.source]), [[true, "antigravity"]], "the end beacon still goes first");
  }
});

test("no beacon URL and no apiBase: the end beacon goes to the local default API; a config.json of null is no config", async () => {
  const saved = { token: process.env.CAGIS_TOKEN, url: process.env.CAGIS_BEACON_URL };
  delete process.env.CAGIS_BEACON_URL;
  mkdirSync(join(HOME, ".cagis"), { recursive: true });
  writeFileSync(join(HOME, ".cagis", "config.json"), "null");
  try {
    const r = await run(JSON.stringify({ session_id: "se-default", cwd: "/w" }), ok);
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls.map((c) => c.url), ["http://127.0.0.1:8091/v1/session/beacon"]);
  } finally {
    rmSync(join(HOME, ".cagis", "config.json"), { force: true });
    process.env.CAGIS_TOKEN = saved.token;
    process.env.CAGIS_BEACON_URL = saved.url;
  }
});
