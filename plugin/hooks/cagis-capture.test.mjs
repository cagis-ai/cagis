// cagis-capture.mjs — `cagis hook capture --agent <id> [--event <e>]` and `cagis captures [--clear]` (DESIGN
// §2.5): record an agent's raw hook payload, REDACTED, so a new adapter can be built from real fixtures.
//   • every string (and key) goes through the DLP scanner (all categories, custom detectors, no allowlist):
//     matches become <redacted:detector>; any string over 2 KB becomes <truncated:N bytes>;
//   • ~/.cagis/captures/<id>-<event>-<n>.json, dir 0700, file 0600, never overwriting;
//   • the hook answers with the agent's pass-through response and exits 0 — even when it cannot write.
// Secret-shaped values are assembled at runtime (no literal secret in this file). Every filesystem test uses a
// throwaway home.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { setEmailAllowlist } from "./detectors.mjs";
import { CAPTURE_MAX_BYTES, redactForCapture, captureEvent, main, capturesCmd, writeCapture } from "./cagis-capture.mjs";
import { ADAPTERS } from "./agent-registry.mjs";
import { plannedAdapter } from "./adapter-kit.mjs";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const AWS = "AKIA" + "Q".repeat(16);
const EMAIL = "alice" + "@" + "example.com";
const GH = "ghp" + "_" + "a1".repeat(18);

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "cagis-capture-"));
  return Promise.resolve().then(() => fn(home)).finally(() => rmSync(home, { recursive: true, force: true }));
}
function fakeIo() {
  const io = { out: "", err: "", code: null };
  io.stdout = { write: (s, cb) => { io.out += s; cb?.(); } };
  io.stderr = { write: (s, cb) => { io.err += s; cb?.(); } };
  io.exit = (c) => { io.code = c; };
  return io;
}
const capDir = (home) => join(home, ".cagis", "captures");
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
async function capture(home, args, input, extra = {}) {
  const io = fakeIo();
  await main(args, { home, readInput: async () => input, io, env: {}, customDetectors: [], ...extra });
  return io;
}

// ---- redaction ----------------------------------------------------------------------------------------

test("redactForCapture: every string value is scanned; matches become <redacted:detector>; the rest is kept", () => {
  const r = redactForCapture({ tool_input: { command: `aws s3 ls --key ${AWS}`, to: [EMAIL, "ok"] }, n: 3, b: true, z: null, s: "plain" });
  assert.deepEqual(r, { tool_input: { command: "aws s3 ls --key <redacted:aws_key>", to: ["<redacted:email>", "ok"] }, n: 3, b: true, z: null, s: "plain" });
});

test("redactForCapture: keys are redacted too; PII is redacted even when the org allowlists it for DLP", () => {
  setEmailAllowlist({ domains: ["example.com"] });
  try {
    assert.deepEqual(redactForCapture({ [EMAIL]: GH }), { "<redacted:email>": "<redacted:github_token>" });
  } finally { setEmailAllowlist(null); }
});

test("redactForCapture: a string over 2 KB (bytes, not chars) becomes <truncated:N>; exactly 2 KB is kept and scanned", () => {
  assert.equal(CAPTURE_MAX_BYTES, 2048);
  const edge = "x".repeat(2048);
  assert.equal(redactForCapture(edge), edge);
  assert.equal(redactForCapture("x".repeat(2049)), "<truncated:2049>");
  assert.equal(redactForCapture("é".repeat(1025)), "<truncated:2050>", "2050 UTF-8 bytes");
  assert.equal(redactForCapture(AWS + "y".repeat(3000)), "<truncated:3020>", "a truncated secret never reaches the file");
  assert.deepEqual(redactForCapture({ ["k".repeat(3000)]: 1 }), { "<truncated:3000>": 1 });
});

test("redactForCapture: admin custom detectors apply; a runaway nesting depth is cut", () => {
  assert.equal(redactForCapture("ticket PRJ-12345 done", { customDetectors: [{ id: "jira", category: "pii", pattern: "PRJ-\\d+" }] }), "ticket <redacted:jira> done");
  let deep = "leaf";
  for (let i = 0; i < 100; i++) deep = { d: deep };
  let r = redactForCapture(deep);
  let depth = 0;
  while (r && typeof r === "object") { r = r.d; depth++; }
  assert.equal(r, "<truncated:depth>");
  assert.ok(depth >= 32 && depth < 100, `cut at ${depth}`);
});

// A card number sent as a JSON NUMBER (a payment API's request body) is as sensitive as the string form: every
// safe integer is scanned through its decimal text. An integer past 2^53 cannot be scanned faithfully (JSON.parse
// already rounded it), so it is replaced outright. Other scalars are kept as they are.
const CARD = Number("4111" + "1111" + "1111" + "1111");      // Visa test number, assembled at runtime
const AMEX = Number("3782" + "8224" + "6310" + "005");       // Amex test number (15 digits)
test("redactForCapture: numbers are scanned too — a card number sent as a JSON number is redacted", () => {
  const r = redactForCapture({ card: CARD, amex: [AMEX], amount: 42, ms: 1734567890123, neg: -7.5, big: 12345678901234567890, ok: true, nil: null });
  assert.deepEqual(r, { card: "<redacted:credit_card>", amex: ["<redacted:credit_card>"], amount: 42, ms: 1734567890123, neg: -7.5, big: "<redacted:long_number>", ok: true, nil: null });
  assert.equal(redactForCapture(CARD), "<redacted:credit_card>");
  for (const v of [NaN, Infinity, 0, -0]) assert.ok(Object.is(redactForCapture(v), v), String(v));
});

test("captureEvent: --event, else the payload's hook_event_name, else 'event'; sanitised to [A-Za-z0-9_-] (≤ 64)", () => {
  assert.equal(captureEvent("PreToolUse", { hook_event_name: "Stop" }), "PreToolUse");
  assert.equal(captureEvent(undefined, { hook_event_name: "Post Tool/Use" }), "PostToolUse");
  assert.equal(captureEvent(undefined, { hookEventName: "beforeShellExecution" }), "beforeShellExecution");
  assert.equal(captureEvent("../../etc", {}), "etc");
  assert.equal(captureEvent("", null), "event");
  assert.equal(captureEvent(undefined, "x"), "event");
  assert.equal(captureEvent("a".repeat(100), {}).length, 64);
});

test("captureEvent: after --event and the payload's own event name, the adapter's optional eventName(payload); sanitised the same way", () => {
  const ws = { eventName: (p) => p.agent_action_name };
  assert.equal(captureEvent(undefined, { agent_action_name: "pre_run_command" }, ws), "pre_run_command");
  assert.equal(captureEvent("PreX", { agent_action_name: "pre_run_command" }, ws), "PreX", "--event wins");
  assert.equal(captureEvent(undefined, { hook_event_name: "Stop", agent_action_name: "pre_run_command" }, ws), "Stop", "the payload's hook_event_name wins");
  assert.equal(captureEvent(undefined, { agent_action_name: "../pre run" }, ws), "prerun");
  // best-effort: no eventName, one that throws or returns a non-string, or nothing usable → "event"
  for (const a of [undefined, null, {}, { eventName: 5 }, { eventName: () => { throw new Error("x"); } }, { eventName: () => ({}) }, { eventName: () => 42 }, { eventName: () => "" }]) {
    assert.equal(captureEvent(undefined, { agent_action_name: "pre_run_command" }, a), "event");
  }
});

// ---- the hook ---------------------------------------------------------------------------------------

test("hook capture: writes ~/.cagis/captures/<id>-<event>-<n>.json (0700/0600), then answers pass-through, exit 0", () => withHome(async (home) => {
  const payload = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: `curl -H "x: ${GH}"` } };
  const io = await capture(home, ["--agent", "codex", "--event", "PreToolUse"], JSON.stringify(payload));
  assert.equal(io.code, 0);
  assert.equal(io.out, "", "Codex's pass-through is an empty stdout");
  const file = join(capDir(home), "codex-PreToolUse-1.json");
  assert.deepEqual(readJson(file), { ...payload, tool_input: { command: 'curl -H "x: <redacted:github_token>"' } });
  assert.equal(statSync(capDir(home)).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, "utf8"), /ghp_/);
  await capture(home, ["--agent", "codex", "--event", "PreToolUse"], "{}");
  assert.ok(existsSync(join(capDir(home), "codex-PreToolUse-2.json")), "never overwrites: n increments");
}));

// A planned agent is the main reason capture exists (`cagis agents` tells users to capture its payloads). The
// real registry ships no planned adapter today (cursor, used here before, is beta), so a stub is injected.
test("hook capture: numbering continues after the highest existing capture; a loose dir mode is tightened", () => withHome(async (home) => {
  const planned = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent" });
  mkdirSync(capDir(home), { recursive: true, mode: 0o755 });
  writeFileSync(join(capDir(home), "zz-planned-Stop-7.json"), "{}");
  writeFileSync(join(capDir(home), "zz-planned-Stop-x.json"), "{}");
  const io = await capture(home, ["--agent=zz-planned"], JSON.stringify({ hook_event_name: "Stop" }), { adapters: { ...ADAPTERS, [planned.id]: planned } });
  assert.ok(existsSync(join(capDir(home), "zz-planned-Stop-8.json")), "planned agents are captured — that is the point");
  assert.deepEqual([io.code, io.out], [0, ""], "and answered with the stub's pass-through");
  assert.equal(statSync(capDir(home)).mode & 0o777, 0o700);
}));

test("hook capture: input that is not JSON is kept as redacted raw text", () => withHome(async (home) => {
  await capture(home, ["--agent", "codex", "--event", "x"], `not json ${EMAIL}`);
  assert.deepEqual(readJson(join(capDir(home), "codex-x-1.json")), { parseError: true, raw: "not json <redacted:email>" });
}));

test("hook capture: no --agent resolves like any hook (default Claude Code) and renders Claude's pass-through", () => withHome(async (home) => {
  const io = await capture(home, [], JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "hi" }));
  assert.equal(io.code, 0);
  assert.equal(io.out, "");
  assert.ok(existsSync(join(capDir(home), "claude-code-UserPromptSubmit-1.json")));
}));

test("hook capture: render's third argument is the NormalizedEvent the adapter parsed (a throwing parse → none; still pass-through)", () => withHome(async (home) => {
  const seen = [];
  const payload = { session_id: "cap-1", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } };
  const spy = { ...ADAPTERS.codex, render: (hook, r, ev) => { seen.push([hook, ev]); return ADAPTERS.codex.render(hook, r, ev); } };
  const io = await capture(home, ["--agent", "codex"], JSON.stringify(payload), { adapters: { ...ADAPTERS, codex: spy } });
  assert.equal(io.code, 0);
  assert.deepEqual(seen, [["capture", ADAPTERS.codex.parse("capture", payload)]]);
  const broken = { ...spy, parse: () => { throw new Error("parse bug"); } };
  const io2 = await capture(home, ["--agent", "codex"], JSON.stringify(payload), { adapters: { ...ADAPTERS, codex: broken } });
  assert.deepEqual([io2.code, io2.out], [0, ""]);
  assert.deepEqual(seen[1], ["capture", undefined]);
}));

test("hook capture: an unknown --agent writes nothing, says why on stderr, and still never blocks (exit 0)", () => withHome(async (home) => {
  const io = await capture(home, ["--agent", "bogus"], "{}");
  assert.equal(io.code, 0);
  assert.equal(io.out, "");
  assert.match(io.err, /unknown agent 'bogus'/);
  assert.equal(existsSync(capDir(home)), false);
}));

test("hook capture: a capture that cannot be written still answers pass-through, exit 0", () => withHome(async (home) => {
  writeFileSync(join(home, ".cagis"), "a file where the directory should be");
  const io = await capture(home, ["--agent", "codex"], "{}");
  assert.equal(io.code, 0);
  assert.equal(io.out, "");
  assert.match(io.err, /capture not written/);
}));

test("hook capture: a card number in a JSON number field never reaches the capture file", () => withHome(async (home) => {
  const io = await capture(home, ["--agent", "codex", "--event", "PreToolUse"], JSON.stringify({ tool_input: { card: CARD } }));
  assert.equal(io.code, 0);
  const [f] = readdirSync(capDir(home));
  const text = readFileSync(join(capDir(home), f), "utf8");
  assert.doesNotMatch(text, new RegExp(String(CARD)));
  assert.deepEqual(readJson(join(capDir(home), f)), { tool_input: { card: "<redacted:credit_card>" } });
}));

// writeCapture with an injected fs: concurrent hooks race for the next number (exclusive create → EEXIST).
function fakeFs({ existing = [], failWith = () => null } = {}) {
  const writes = [];
  return {
    writes,
    mkdirSync: () => {}, chmodSync: () => {}, readdirSync: () => existing,
    writeFileSync: (path, text, opts) => {
      writes.push({ path, flag: opts?.flag, mode: opts?.mode });
      const code = failWith(path, writes.length);
      if (code) throw Object.assign(new Error(code), { code });
    },
  };
}

test("writeCapture: a name taken by a concurrent hook (EEXIST) moves on to the next number", () => {
  const fs = fakeFs({ existing: ["codex-Stop-4.json", "codex-Stop-x.json", "other-Stop-9.json"], failWith: (_p, n) => (n <= 2 ? "EEXIST" : null) });
  const path = writeCapture("/h", "codex", "Stop", { a: 1 }, fs);
  assert.equal(path, join("/h", ".cagis", "captures", "codex-Stop-7.json"));
  assert.deepEqual(fs.writes.map((w) => basename(w.path)), ["codex-Stop-5.json", "codex-Stop-6.json", "codex-Stop-7.json"]);
  assert.ok(fs.writes.every((w) => w.flag === "wx" && w.mode === 0o600), "exclusive create, 0600");
});

test("writeCapture: 20 taken names in a row → EEXIST 'no free capture file name'; any other error is thrown at once", () => {
  const busy = fakeFs({ failWith: () => "EEXIST" });
  assert.throws(() => writeCapture("/h", "codex", "Stop", {}, busy), (e) => e.code === "EEXIST" && /no free capture file name/.test(e.message));
  assert.equal(busy.writes.length, 20);
  const denied = fakeFs({ failWith: () => "EACCES" });
  assert.throws(() => writeCapture("/h", "codex", "Stop", {}, denied), (e) => e.code === "EACCES");
  assert.equal(denied.writes.length, 1);
});

test("hook capture: no free capture name is reported on stderr and the tool call still proceeds", () => withHome(async (home) => {
  const io = await capture(home, ["--agent", "codex", "--event", "Stop"], "{}", { fs: fakeFs({ failWith: () => "EEXIST" }) });
  assert.equal(io.code, 0);
  assert.equal(io.out, "");
  assert.match(io.err, /capture not written \(EEXIST\) — the tool call proceeds/);
}));

test("hook capture: reading stdin failing is a pass-through too", () => withHome(async (home) => {
  const io = fakeIo();
  await main(["--agent", "codex"], { home, readInput: async () => { throw new Error("EPIPE"); }, io, env: {}, customDetectors: [] });
  assert.equal(io.code, 0);
  assert.equal(io.out, "");
}));

// The capture hook is identified by --agent (or the payload's sniff), like every best-effort hook: CAGIS_SOURCE is
// the approval gate's legacy label only (README / ARCHITECTURE). A value leaked into the environment of a capture
// hook wired without --agent must neither relabel the capture nor switch the answer to another agent's protocol.
test("hook capture: CAGIS_SOURCE is ignored — --agent, the payload's sniff, else claude-code", () => withHome(async (home) => {
  const claudePayload = JSON.stringify({ session_id: "s", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } });
  for (const leaked of ["codex", "cline", "cursor"]) {
    const io = await capture(home, [], claudePayload, { env: { CAGIS_SOURCE: leaked } });
    assert.equal(io.code, 0);
    assert.equal(io.out, "", `${leaked}: Claude Code's pass-through (no output), not ${leaked}'s`);
  }
  assert.deepEqual(readdirSync(capDir(home)).sort(), ["claude-code-PreToolUse-1.json", "claude-code-PreToolUse-2.json", "claude-code-PreToolUse-3.json"]);
  const io = await capture(home, ["--agent", "codex"], claudePayload, { env: { CAGIS_SOURCE: "cline" } });
  assert.equal(io.code, 0);
  assert.ok(readdirSync(capDir(home)).includes("codex-PreToolUse-1.json"), "--agent still decides");
}));

// ---- cagis captures [--clear] ---------------------------------------------------------------------------

function collect() {
  const lines = [];
  return { lines, log: (s) => lines.push(String(s)) };
}

test("captures: lists capture files (name + size) and nothing else", () => withHome(async (home) => {
  await capture(home, ["--agent", "codex", "--event", "Stop"], "{}");
  writeFileSync(join(capDir(home), "notes.txt"), "mine");
  const out = collect();
  assert.equal(capturesCmd([], { home, log: out.log }), 0);
  const text = out.lines.join("\n");
  assert.match(text, /codex-Stop-1\.json\s+3 B/); // "{}\n"
  assert.doesNotMatch(text, /notes\.txt/);
  assert.match(text, /1 capture\(s\) in .*captures/);
}));

test("captures: none yet → how to wire a capture (each adapter's docs.capture snippet)", () => withHome(async (home) => {
  const out = collect();
  capturesCmd([], { home, log: out.log });
  const text = out.lines.join("\n");
  assert.match(text, /No captures yet/);
  assert.match(text, /cagis hook capture --agent <id> --event <event>/);
  assert.match(text, /codex: Add to ~\/\.codex\/hooks\.json/);
}));

test("captures --clear removes only capture files", () => withHome(async (home) => {
  await capture(home, ["--agent", "codex", "--event", "a"], "{}");
  await capture(home, ["--agent", "codex", "--event", "a"], "{}");
  writeFileSync(join(capDir(home), "notes.txt"), "mine");
  const out = collect();
  capturesCmd(["--clear"], { home, log: out.log });
  assert.match(out.lines.join("\n"), /Removed 2 capture\(s\)/);
  assert.deepEqual(readdirSync(capDir(home)), ["notes.txt"]);
  const again = collect();
  capturesCmd(["--clear"], { home: join(home, "nowhere"), log: again.log });
  assert.match(again.lines.join("\n"), /Removed 0 capture\(s\)/);
}));

// ---- end to end through cagis-bin (as shipped) ----------------------------------------------------------

test("CLI: `cagis hook capture` + `cagis captures` + `--clear` through cagis-bin, HOME a temp dir", () => withHome(async (home) => {
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: "", PATH: "" };
  const bin = join(HOOKS_DIR, "cagis-bin.mjs");
  const hook = spawnSync(process.execPath, [bin, "hook", "capture", "--agent", "codex", "--event", "PreToolUse"], { env, input: JSON.stringify({ tool_name: "Bash", tool_input: { command: AWS } }), encoding: "utf8" });
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(hook.stdout, "");
  assert.deepEqual(readJson(join(capDir(home), "codex-PreToolUse-1.json")), { tool_name: "Bash", tool_input: { command: "<redacted:aws_key>" } });
  const list = spawnSync(process.execPath, [bin, "captures"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /codex-PreToolUse-1\.json/);
  const clear = spawnSync(process.execPath, [bin, "captures", "--clear"], { env, encoding: "utf8" });
  assert.match(clear.stdout, /Removed 1 capture/);
  const help = spawnSync(process.execPath, [bin, "help"], { env, encoding: "utf8" });
  assert.match(help.stdout, /cagis captures \[--clear\]/);
}));

test("hook capture: a Windsurf payload without --event is named from its agent_action_name", () => withHome(async (home) => {
  const payload = { agent_action_name: "pre_user_prompt", trajectory_id: "t-1", execution_id: "e-1", timestamp: "2026-01-01T00:00:00Z", tool_info: { user_prompt: "hi" } };
  const io = await capture(home, ["--agent", "windsurf"], JSON.stringify(payload));
  assert.equal(io.code, 0);
  assert.ok(existsSync(join(capDir(home), "windsurf-pre_user_prompt-1.json")));
}));

test("redactForCapture: a custom-detector list that is not an array counts as none (never thrown on)", () => {
  assert.deepEqual(redactForCapture({ a: "plain" }, { customDetectors: "nope" }), { a: "plain" });
  assert.deepEqual(redactForCapture({ a: "plain" }, { customDetectors: { id: "x" } }), { a: "plain" });
});

test("hook capture: an adapter whose render throws still records the payload and answers the empty pass-through, exit 0", () => withHome(async (home) => {
  const adapters = { ...ADAPTERS, codex: { ...ADAPTERS.codex, render: () => { throw new Error("boom"); } } };
  const io = await capture(home, ["--agent", "codex", "--event", "PreToolUse"], JSON.stringify({ hook_event_name: "PreToolUse" }), { adapters });
  assert.deepEqual([io.code, io.out], [0, ""]);
  assert.ok(existsSync(join(capDir(home), "codex-PreToolUse-1.json")));
}));
