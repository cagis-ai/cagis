// Unit tests for the transcript-forensic Stop hook's pure extractor. It must return the LATEST turn's
// prompt + assistant response(s), anchored at the last real user prompt (never a tool_result-only message),
// each keyed by its transcript uuid (for server-side dedup).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { extractTurn, captureTurn, main } from "./cagis-forensic-hook.mjs";
import { ADAPTERS } from "./agent-registry.mjs";
import { plannedAdapter } from "./adapter-kit.mjs";

const L = (o) => JSON.stringify(o);
const jsonl = (...lines) => lines.join("\n");

// Deps factory: a readable single-turn transcript + a fetch spy, overridable per case.
function deps(over = {}) {
  const calls = [];
  const transcript = jsonl(
    L({ type: "user", uuid: "u1", message: { role: "user", content: "ship it" } }),
    L({ type: "assistant", uuid: "a1", message: { role: "assistant", content: "shipped" } }),
  );
  return {
    calls,
    d: {
      token: "tok",
      url: "http://api/v1/forensic/transcript",
      caps: { forensics: true },
      readFile: () => transcript,
      fetchFn: async (url, opts) => { calls.push({ url, opts }); return { ok: true }; },
      ...over,
    },
  };
}
const PAYLOAD = { transcript_path: "/t.jsonl", session_id: "sess1" };

test("extractTurn: returns the last turn's request + assistant responses, with uuids", () => {
  const text = jsonl(
    L({ type: "user", uuid: "u0", message: { role: "user", content: [{ type: "text", text: "first prompt" }] } }),
    L({ type: "assistant", uuid: "a0", message: { role: "assistant", content: [{ type: "text", text: "old answer" }] } }),
    L({ type: "user", uuid: "u1", message: { role: "user", content: [{ type: "text", text: "deploy the app" }] } }),
    L({ type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "on it" }, { type: "tool_use", name: "Bash", input: { command: "ls" } }] } }),
    L({ type: "user", uuid: "tr", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } }), // no text → not an anchor, no record
    L({ type: "assistant", uuid: "a2", message: { role: "assistant", content: [{ type: "text", text: "done deploying" }] } }),
  );
  const recs = extractTurn(text);
  assert.deepEqual(recs, [
    { kind: "request", text: "deploy the app", uuid: "u1" },
    { kind: "response", text: "on it", uuid: "a1" },
    { kind: "response", text: "done deploying", uuid: "a2" },
  ]);
});

test("extractTurn: string-content messages are handled; blank/garbage lines ignored", () => {
  const text = jsonl(
    "",
    "not json",
    "42",
    L({ type: "user", uuid: "u1", message: { role: "user", content: "hello there" } }),
    L({ type: "assistant", uuid: "a1", message: { role: "assistant", content: "hi" } }),
  );
  assert.deepEqual(extractTurn(text), [
    { kind: "request", text: "hello there", uuid: "u1" },
    { kind: "response", text: "hi", uuid: "a1" },
  ]);
});

test("extractTurn: no user prompt (only tool_result / assistant) → no records", () => {
  const text = jsonl(
    L({ type: "user", uuid: "tr", message: { role: "user", content: [{ type: "tool_result", content: "x" }] } }),
    L({ type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: {} }] } }),
  );
  assert.deepEqual(extractTurn(text), []);
});

test("extractTurn: empty / whitespace input → []", () => {
  assert.deepEqual(extractTurn(""), []);
  assert.deepEqual(extractTurn("   \n  \n"), []);
});

// ---- captureTurn: the injectable core (branches + happy path) ----
test("captureTurn: posts the extracted turn with a bearer token when forensics is on", async () => {
  const { calls, d } = deps();
  const r = await captureTurn(PAYLOAD, d);
  assert.deepEqual(r, { posted: 2 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.headers.authorization, "Bearer tok");
  const sent = JSON.parse(calls[0].opts.body);
  assert.equal(sent.sessionId, "sess1");
  assert.deepEqual(sent.records.map((x) => x.kind), ["request", "response"]);
});

test("captureTurn: skips when no token / forensics off / no transcript path", async () => {
  assert.deepEqual(await captureTurn(PAYLOAD, deps({ token: "" }).d), { skipped: "no-token" });
  assert.deepEqual(await captureTurn(PAYLOAD, deps({ caps: { forensics: false } }).d), { skipped: "no-forensics" });
  assert.deepEqual(await captureTurn({ session_id: "s" }, deps().d), { skipped: "no-transcript" });
});

test("captureTurn: skips on an unreadable transcript, and when the turn is empty (fail-open)", async () => {
  const readErr = deps({ readFile: () => { throw new Error("ENOENT"); } });
  assert.deepEqual(await captureTurn(PAYLOAD, readErr.d), { skipped: "unreadable" });
  assert.equal(readErr.calls.length, 0, "no POST when there's nothing to read");
  const noTurn = deps({ readFile: () => "not a turn\n" });
  assert.deepEqual(await captureTurn(PAYLOAD, noTurn.d), { skipped: "empty" });
});

test("captureTurn: a failing fetch never throws (best-effort)", async () => {
  const { d } = deps({ fetchFn: async () => { throw new Error("network down"); } });
  const r = await captureTurn(PAYLOAD, d); // must not reject
  assert.deepEqual(r, { posted: 2 });
});

// main(): an agent CAGIS has no forensic support for — unknown, or planned (the real registry ships no planned
// adapter today, so a synthetic stub is injected) — exits 0 at once and never reads a transcript or POSTs.
test("main: an unknown or planned agent exits 0 at once and sends nothing", async () => {
  const planned = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent" });
  const adapters = { ...ADAPTERS, [planned.id]: planned };
  const EXIT = Symbol("exit");
  const saved = { exit: process.exit, fetch: globalThis.fetch };
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; return { ok: true }; };
  try {
    for (const args of [["--agent", "bogus"], ["--agent", "zz-planned"]]) {
      let code = null;
      process.exit = (c) => { code = c ?? 0; throw EXIT; };
      await main(args, { stdin: Readable.from([Buffer.from(JSON.stringify(PAYLOAD))]), adapters }).catch((e) => { if (e !== EXIT) throw e; });
      assert.equal(code, 0, JSON.stringify(args));
    }
    assert.equal(fetched, 0);
  } finally {
    process.exit = saved.exit;
    globalThis.fetch = saved.fetch;
  }
});

test("extractTurn: the role falls back to message.role; a role that is neither user nor assistant is left out; a missing uuid is null", () => {
  const recs = extractTurn(jsonl(
    L({ message: { role: "user", content: "deploy staging" } }), // no `type`: the role comes from message.role
    L({ type: "system", uuid: "s1", message: { content: "a system note with text" } }), // not request/response
    L({ uuid: "x1", message: { content: "no role anywhere" } }), // no role at all
    L({ type: "assistant", message: { content: [{ type: "text", text: "deployed" }] } }),
  ));
  assert.deepEqual(recs, [
    { kind: "request", text: "deploy staging", uuid: null },
    { kind: "response", text: "deployed", uuid: null },
  ]);
});

test("captureTurn: a transcript path without a session id is skipped (nothing to file it under)", async () => {
  const { d, calls } = deps();
  assert.deepEqual(await captureTurn({ transcript_path: "/t.jsonl" }, d), { skipped: "no-transcript" });
  assert.deepEqual(await captureTurn({ transcript_path: "/t.jsonl", session_id: "" }, d), { skipped: "no-transcript" });
  assert.equal(calls.length, 0);
});

test("main: empty stdin and garbage stdin both exit 0 and send nothing (fail-open)", async () => {
  const EXIT = Symbol("exit");
  const saved = { exit: process.exit, fetch: globalThis.fetch };
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; return { ok: true }; };
  try {
    for (const stdin of ["", "{not json"]) {
      let code = null;
      process.exit = (c) => { code = c ?? 0; throw EXIT; };
      await main(["--agent", "claude-code"], { stdin: Readable.from([Buffer.from(stdin)]) }).catch((e) => { if (e !== EXIT) throw e; });
      assert.equal(code, 0, JSON.stringify(stdin));
    }
    assert.equal(fetched, 0);
  } finally {
    process.exit = saved.exit;
    globalThis.fetch = saved.fetch;
  }
});
