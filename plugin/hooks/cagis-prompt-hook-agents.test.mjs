// cagis-prompt-hook.mjs through the adapter seam, in-process (so coverage counts): which adapter renders the
// {block, reason} result, and the best-effort rules around it — a render that throws or returns garbage, an
// adapter without a prompt hook, and an unknown agent all mean exit 0, nothing printed, nothing sent.
// The Claude Code bytes are pinned by claude-hooks-snapshot.test.mjs and cagis-prompt-hook-cov.test.mjs.
// HOME and the token are fixed BEFORE the hook (which freezes them at import) is loaded.
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "cagis-prompt-agents-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.CAGIS_TOKEN = "t-prompt-agents";
process.env.CAGIS_API_BASE = "http://127.0.0.1:9";
for (const k of ["CAGIS_SOURCE", "CAGIS_INJECTION_BLOCK", "CAGIS_DLP_URL", "CAGIS_SECURITY_URL", "CAGIS_BEACON_URL"]) delete process.env[k];
after(() => rmSync(HOME, { recursive: true, force: true }));

const { main } = await import("./cagis-prompt-hook.mjs");
const { ADAPTERS } = await import("./agent-registry.mjs");
const { plannedAdapter } = await import("./adapter-kit.mjs");
// The real registry ships no planned adapter today; the planned path is exercised with a synthetic stub.
const PLANNED = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent" });
const WITH_PLANNED = { ...ADAPTERS, [PLANNED.id]: PLANNED };

const KEY = "AKIA" + "Q3EGX7LPMN4ZT2RW"; // AWS access-key shape, assembled at runtime

async function run(args, payload, { adapters } = {}) {
  const out = { stdout: "", stderr: "", code: null, posts: [] };
  const sink = (k) => ({ write: (s, cb) => { out[k] += s; if (cb) cb(); return true; } });
  const io = { stdout: sink("stdout"), stderr: sink("stderr"), exit: (c) => { out.code = c; } };
  const saved = { exit: process.exit, fetch: globalThis.fetch };
  process.exit = (c) => { throw { __exit: c ?? 0 }; };
  globalThis.fetch = async (url, opts) => { out.posts.push({ url: String(url), body: JSON.parse(opts.body) }); return { ok: true }; };
  try {
    await main(args, { stdin: Readable.from([Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload))]), io, adapters });
  } catch (e) {
    if (e && e.__exit !== undefined) out.code = e.__exit; else throw e;
  } finally {
    process.exit = saved.exit;
    globalThis.fetch = saved.fetch;
  }
  return out;
}
const secretPrompt = { session_id: "p-1", cwd: "/w", prompt: `deploy with ${KEY}` };
const withRender = (render, caps = ADAPTERS.codex.caps) => ({ "claude-code": ADAPTERS["claude-code"], codex: { ...ADAPTERS.codex, caps, render } });

test("codex: the block is rendered by the Codex adapter and written through the io sink", async () => {
  const r = await run(["--agent", "codex"], secretPrompt);
  assert.equal(r.code, 0);
  assert.deepEqual(Object.keys(JSON.parse(r.stdout)), ["decision", "reason"]);
  assert.equal(JSON.parse(r.stdout).decision, "block");
  assert.equal(r.stderr, "");
  // Was `posts.every(…)` alone, which passes vacuously when nothing is sent: pin the POSTs themselves.
  assert.deepEqual(r.posts.map((p) => new URL(p.url).pathname).sort(), ["/v1/dlp/event", "/v1/session/beacon"]);
  assert.ok(r.posts.every((p) => (p.url.endsWith("/v1/session/beacon") ? p.body.source === "codex" : p.body.agent === "codex")), JSON.stringify(r.posts));
});

test("the adapter receives exactly {block, reason}; a clean prompt is {block:false}", async () => {
  const seen = [];
  const render = (hook, result) => { seen.push([hook, result]); return { stdout: "", stderr: "", exitCode: 0 }; };
  await run(["--agent", "codex"], secretPrompt, { adapters: withRender(render) });
  await run(["--agent", "codex"], { ...secretPrompt, prompt: "hello" }, { adapters: withRender(render) });
  assert.equal(seen[0][0], "prompt");
  assert.deepEqual(Object.keys(seen[0][1]), ["block", "reason"]);
  assert.equal(seen[0][1].block, true);
  assert.match(seen[0][1].reason, /aws_key/);
  assert.deepEqual(seen[1], ["prompt", { block: false, reason: "" }]);
});

test("render's third argument is the NormalizedEvent the adapter parsed from this payload", async () => {
  const seen = [];
  const render = (hook, result, ev) => { seen.push(ev); return { stdout: "", stderr: "", exitCode: 0 }; };
  await run(["--agent", "codex"], secretPrompt, { adapters: withRender(render) });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], ADAPTERS.codex.parse("prompt", secretPrompt));
});

test("a render that throws or returns garbage → exit 0, nothing printed (fail open: the prompt goes through)", async () => {
  for (const render of [() => { throw new Error("boom"); }, () => ({ nope: true }), () => null, () => ({ stdout: 1, stderr: "", exitCode: 0 }), () => ({ stdout: "", stderr: "", exitCode: "2" })]) {
    const r = await run(["--agent", "codex"], secretPrompt, { adapters: withRender(render) });
    assert.deepEqual([r.stdout, r.stderr, r.code], ["", "", 0]);
  }
});

test("an adapter without a prompt hook, an unknown or a planned agent → exit 0, nothing printed, nothing sent", async () => {
  const noPrompt = withRender(() => { throw new Error("must not be called"); }, { ...ADAPTERS.codex.caps, prompt: null });
  for (const [args, adapters] of [[["--agent", "codex"], noPrompt], [["--agent", "bogus"]], [["--agent", "zz-planned"], WITH_PLANNED], [["--agent"]]]) {
    const r = await run(args, secretPrompt, { adapters });
    assert.deepEqual([r.stdout, r.code, r.posts], ["", 0, []], JSON.stringify(args));
  }
});

test("a JSON value that is not an object parses to an empty prompt: nothing blocked, no beacon", async () => {
  for (const raw of ["null", "[]", "42", '"str"']) {
    const r = await run([], raw);
    assert.deepEqual([r.stdout, r.code], ["", 0], raw);
    assert.equal(r.posts.length, 0);
  }
});

// The session beacon is sent on EVERY prompt. main fired it and forgot it; awaiting it for its whole 4 s fetch
// timeout would stall every prompt behind a slow or unreachable server. It gets a short bounded grace instead.
// Mocked timers make this deterministic: the hook must finish well inside 1 s of (mocked) time.
test("a hanging beacon endpoint delays the prompt by a short bounded grace, never the 4 s fetch timeout", async () => {
  const saved = globalThis.fetch;
  const sent = [];
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const hang = (url, opts) => { sent.push(String(url)); return new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(new Error("aborted")))); };
    const out = { stdout: "", code: null };
    const io = { stdout: { write: (s, cb) => { out.stdout += s; cb?.(); return true; } }, stderr: { write: (_s, cb) => { cb?.(); return true; } }, exit: (c) => { out.code = c; } };
    const exitSaved = process.exit;
    process.exit = (c) => { throw { __exit: c ?? 0 }; };
    globalThis.fetch = hang;
    let done = false;
    const p = main(["--agent", "codex"], { stdin: Readable.from([Buffer.from(JSON.stringify({ session_id: "p-hang", cwd: "/w", prompt: "hello" }))]), io })
      .catch((e) => { if (!(e && e.__exit !== undefined)) throw e; out.code = e.__exit; })
      .finally(() => { done = true; process.exit = exitSaved; });
    let elapsed = 0;
    while (!done && elapsed < 1000) { await new Promise((r) => setImmediate(r)); mock.timers.tick(10); elapsed += 10; }
    assert.equal(done, true, `still waiting on the beacon after ${elapsed} ms of (mocked) time`);
    await p;
    assert.equal(out.code, 0);
    assert.equal(out.stdout, "", "a clean prompt is not blocked");
    assert.deepEqual(sent.map((u) => new URL(u).pathname), ["/v1/session/beacon"], "the beacon was sent");
  } finally {
    mock.timers.reset();
    globalThis.fetch = saved;
  }
});
