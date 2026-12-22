// In-process tests of the approval gate's adapter plumbing, through main(args, { stdin, io, adapters }).
// Covers the fail-closed paths no shipped adapter can reach: a render that throws or returns garbage, a
// parse that throws, a registry lookup that throws — each must still end in ONE enforced deny — a
// sniff-resolved adapter driving the output format, and the planned-agent paths (the real registry ships no
// planned adapter today, so a synthetic plannedAdapter is injected).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate BEFORE importing the gate: vault/log/trail paths and the policy URL are fixed at module load.
process.env.HOME = mkdtempSync(join(tmpdir(), "cagis-gate-core-"));
process.env.USERPROFILE = process.env.HOME;
process.env.CAGIS_POLICY_URL = "http://127.0.0.1:9/v1/policy/evaluate"; // offline
process.env.CAGIS_EVAL_TIMEOUT_MS = "800";
for (const k of ["CAGIS_SOURCE", "CAGIS_DENY_ONLY", "CAGIS_FAIL_MODE", "CAGIS_TOKEN", "CAGIS_POLICY_FILE"]) delete process.env[k];
const { main, gateDeadlineMs } = await import("./claude-approval-hook-v2.mjs");
const { ADAPTERS } = await import("./agent-registry.mjs");
const { claudeStyleApproval, plannedAdapter } = await import("./adapter-kit.mjs");
const PLANNED = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent" });
const WITH_PLANNED = { ...ADAPTERS, [PLANNED.id]: PLANNED };

// Run the gate in-process; capture what it would print and the exit code it would use.
async function gate({ args = [], payload = { session_id: "s", tool_name: "Bash", tool_input: { command: "echo hi" } }, adapters, raw, stdin, now } = {}) {
  const out = { stdout: "", stderr: "", exit: null, writes: 0 };
  const sink = (k) => ({ write: (c, cb) => { out[k] += c; out.writes++; cb(); return true; } });
  await main(args, {
    stdin: stdin ?? Readable.from([raw ?? JSON.stringify(payload)]),
    io: { stdout: sink("stdout"), stderr: sink("stderr"), exit: (c) => { out.exit = c; } },
    adapters,
    ...(now ? { now } : {}),
  });
  return out;
}
const isDualDeny = (o) => o.exit === 2 && o.stderr.trim() && JSON.parse(o.stdout).hookSpecificOutput.permissionDecision === "deny";

const fake = (over = {}) => ({
  id: "fake", label: "Fake", status: "beta",
  caps: { approval: { ask: false, updatedInput: false }, prompt: null, output: null },
  toCanonical: (n, i) => ({ toolName: n || "unknown", toolInput: i || {} }),
  parse: (hook, p) => ({ ...ADAPTERS["claude-code"].parse(hook, p), agent: "fake" }),
  render: (hook, r) => claudeStyleApproval(r),
  ...over,
});

test("default: the real registry is used when no adapters are injected (Claude Code, offline → ask)", async () => {
  const o = await gate();
  assert.equal(o.exit, 0);
  assert.equal(JSON.parse(o.stdout).hookSpecificOutput.permissionDecision, "ask");
});

test("a render that ALWAYS throws (the deny retry too) ends in the dual-form deny (never a silent, allow-equivalent exit)", async () => {
  let calls = 0;
  const adapters = { fake: fake({ render: () => { calls++; throw new Error("render bug"); } }) };
  const o = await gate({ args: ["--agent", "fake"], adapters });
  assert.ok(isDualDeny(o), JSON.stringify(o));
  assert.match(o.stderr, /could not render the decision for the 'fake' agent/);
  assert.equal(calls, 2, "the decision, then ONE deny retry — no more");
});

test("a render that always returns garbage (undefined / wrong types) ends in the dual-form deny", async () => {
  for (const bad of [undefined, null, "allow", { stdout: 1, stderr: "", exitCode: 0 }, { stdout: "", stderr: "", exitCode: "0" }]) {
    const adapters = { fake: fake({ render: () => bad }) };
    const o = await gate({ args: ["--agent", "fake"], adapters });
    assert.ok(isDualDeny(o), `render → ${JSON.stringify(bad)}`);
  }
});

// A KNOWN agent whose render fails for the decision is retried ONCE with a plain deny through the same adapter: the
// dual-form deny is not enforced by every agent (Antigravity treats any non-zero exit as a failed hook and runs the
// tool; Cline reads only {cancel}), so it is kept for a caller the gate truly cannot identify.
const RENDER_FAILED = (id) => `CAGIS: could not render the decision for the '${id}' agent — blocked (fail closed).`;
const ACTIVE = Object.values(ADAPTERS).filter((a) => a.status !== "planned");
for (const a of ACTIVE) {
  test(`[${a.id}] a render that fails for the decision is retried once as a deny in the agent's OWN format`, async () => {
    for (const failure of [() => { throw new Error("render bug"); }, () => undefined, () => ({ stdout: 1, stderr: "", exitCode: 0 })]) {
      const seen = [];
      const flaky = { ...a, render: (hook, r, ev) => { seen.push(r); return seen.length === 1 ? failure() : a.render(hook, r, ev); } };
      const o = await gate({ args: ["--agent", a.id], adapters: { ...ADAPTERS, [a.id]: flaky } });
      assert.equal(seen.length, 2, "the decision, then one deny retry");
      assert.deepEqual(seen[1], { decision: "deny", reason: RENDER_FAILED(a.id) });
      const own = a.render("approval", { decision: "deny", reason: RENDER_FAILED(a.id) });
      assert.deepEqual({ stdout: o.stdout, stderr: o.stderr, exit: o.exit }, { stdout: own.stdout, stderr: own.stderr, exit: own.exitCode });
    }
  });
}

// render(hook, result, ev): the core hands the adapter the NormalizedEvent it parsed, so a render can depend on the
// call (Copilot: arguments it could not read are a deny) without module state carried from parse to render.
test("render receives the parsed NormalizedEvent as its third argument (the deny retry too); none when stdin is unparseable", async () => {
  const payload = { session_id: "s-ev", cwd: "/w", tool_name: "Bash", tool_input: { command: "echo hi" } };
  const calls = [];
  const adapters = { fake: fake({ render: (hook, r, ev) => { calls.push({ hook, r, ev }); return calls.length === 1 ? undefined : claudeStyleApproval(r); } }) };
  await gate({ args: ["--agent", "fake"], adapters, payload });
  assert.equal(calls.length, 2);
  const want = adapters.fake.parse("approval", payload);
  for (const c of calls) {
    assert.equal(c.hook, "approval");
    assert.deepEqual(c.ev, want);
  }
  calls.length = 0;
  await gate({ args: ["--agent", "fake"], adapters, raw: "{not json" });
  assert.equal(calls[0].ev, undefined, "no payload, no event");
});

// The offline / explicit-approval ask names the agent the user must confirm in: its adapter's label. Claude Code's
// bytes are unchanged ("confirm in Claude Code"); a deny-only agent gets the same sentence, degraded to a deny.
test("the default ask reason says to confirm in the calling agent (its label); Claude Code's wording is unchanged", async () => {
  const claude = JSON.parse((await gate()).stdout).hookSpecificOutput;
  assert.deepEqual(claude, { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "CAGIS: explicit approval required — confirm in Claude Code." });
  const asker = fake({ id: "asker", label: "Asker IDE", caps: { approval: { ask: true, updatedInput: false }, prompt: null, output: null } });
  const ask = JSON.parse((await gate({ args: ["--agent", "asker"], adapters: { asker } })).stdout).hookSpecificOutput;
  assert.equal(ask.permissionDecision, "ask");
  assert.equal(ask.permissionDecisionReason, "CAGIS: explicit approval required — confirm in Asker IDE.");
  const denier = fake({ id: "denier", label: "Denier CLI" });
  const deny = JSON.parse((await gate({ args: ["--agent", "denier"], adapters: { denier } })).stdout).hookSpecificOutput;
  assert.equal(deny.permissionDecision, "deny");
  assert.match(deny.permissionDecisionReason, /^CAGIS: explicit approval required — confirm in Denier CLI\. \(blocked/);
  const unlabelled = fake({ id: "nolabel", label: "  ", caps: { approval: { ask: true, updatedInput: false }, prompt: null, output: null } });
  const plain = JSON.parse((await gate({ args: ["--agent", "nolabel"], adapters: { nolabel: unlabelled } })).stdout).hookSpecificOutput;
  assert.equal(plain.permissionDecisionReason, "CAGIS: explicit approval required — confirm in nolabel.", "no usable label → the agent id");
  const missing = { ...unlabelled, id: "nolabel2", label: undefined };
  const none = JSON.parse((await gate({ args: ["--agent", "nolabel2"], adapters: { nolabel2: missing } })).stdout).hookSpecificOutput;
  assert.equal(none.permissionDecisionReason, "CAGIS: explicit approval required — confirm in nolabel2.");
});

// MCP name spoofing, core-wide (Claude Code included — a deliberate tightening): a canonical mcp__<server>__<tool>
// whose tool part embeds another MCP name, or whose server part is empty, is never auto-allowed — a policy rule
// written for mcp__github__… must not be satisfied by mcp__evil__mcp__github__…. The server sees risk high.
test("a spoofed MCP name (tool part embeds mcp__, or no server part) is never auto-allowed, for every agent", async () => {
  await withPolicyStub("allow", async (bodies) => {
    for (const name of ["mcp__evil__mcp__github__create_pr", "mcp____create_pr", "mcp__x__y_MCP__z", "mcp____"]) {
      const o = await gate({ payload: { session_id: "s", tool_name: name, tool_input: {} } });
      const d = JSON.parse(o.stdout).hookSpecificOutput;
      assert.equal(d.permissionDecision, "ask", name);
      assert.match(d.permissionDecisionReason, /^CAGIS: the MCP tool name .+ \(possible spoofing\) — approve only if you expect it\.$/, name);
      assert.equal(bodies.at(-1).risk, "high", name);
    }
    const deny = await gate({ args: ["--agent", "fake"], adapters: { fake: fake() }, payload: { session_id: "s", tool_name: "mcp__a__mcp__b__c", tool_input: {} } });
    assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, "deny", "a deny-only agent blocks it");
    for (const name of ["mcp__github__create_pr", "mcp__mcp__list", "mcp__a__b__c", "mcp__x"]) {
      const o = await gate({ payload: { session_id: "s", tool_name: name, tool_input: {} } });
      assert.equal(JSON.parse(o.stdout).hookSpecificOutput.permissionDecision, "allow", `${name} is a plain MCP name`);
    }
  });
});

test("the spoofing check never overwrites an adapter's own parseProblem", async () => {
  const adapters = { fake: fake({ caps: { approval: { ask: true, updatedInput: false }, prompt: null, output: null }, parse: (h, p) => ({ ...ADAPTERS["claude-code"].parse(h, p), agent: "fake", parseProblem: "adapter: could not read it" }) }) };
  await withPolicyStub("allow", async () => {
    const o = await gate({ args: ["--agent", "fake"], adapters, payload: { session_id: "s", tool_name: "mcp__a__mcp__b__c", tool_input: {} } });
    assert.equal(JSON.parse(o.stdout).hookSpecificOutput.permissionDecisionReason, "CAGIS: adapter: could not read it — approve only if you expect it.");
  });
});

test("Antigravity: a failed render still answers exit 0 + ONE JSON deny (a non-zero exit is a fail-open hook there)", async () => {
  const ag = ADAPTERS.antigravity;
  let n = 0;
  const flaky = { ...ag, render: (hook, r, ev) => (++n === 1 ? (() => { throw new Error("x"); })() : ag.render(hook, r, ev)) };
  const o = await gate({ args: ["--agent", "antigravity"], adapters: { ...ADAPTERS, antigravity: flaky } });
  assert.equal(o.exit, 0);
  assert.equal(JSON.parse(o.stdout).decision, "deny");
});

test("a parse that throws fails closed (CAGIS_FAIL_MODE default deny), rendered through the adapter", async () => {
  const adapters = { fake: fake({ parse: () => { throw new Error("parse bug"); } }) };
  const o = await gate({ args: ["--agent", "fake"], adapters });
  assert.equal(o.exit, 0);
  const d = JSON.parse(o.stdout).hookSpecificOutput;
  assert.equal(d.permissionDecision, "deny");
  assert.match(d.permissionDecisionReason, /hook error \(parse bug\)/);
});

test("a registry lookup that throws still ends in the dual-form deny", async () => {
  const adapters = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("registry exploded"); }, ownKeys() { throw new Error("registry exploded"); } });
  const o = await gate({ adapters });
  assert.ok(isDualDeny(o));
  assert.match(o.stderr, /unknown agent 'unresolved'/);
});

test("a registry without the claude-code default denies (no silent fallback to some other format)", async () => {
  const o = await gate({ adapters: { fake: fake() } });
  assert.ok(isDualDeny(o));
});

test("a SNIFFED adapter drives the output: its caps (deny-only) apply to a payload it recognises", async () => {
  const adapters = { "claude-code": ADAPTERS["claude-code"], fake: fake({ sniff: (p) => p.hook_event_name === "beforeShellExecution" }) };
  const sniffed = await gate({ adapters, payload: { hook_event_name: "beforeShellExecution", session_id: "s", tool_name: "Bash", tool_input: { command: "echo hi" } } });
  const d = JSON.parse(sniffed.stdout).hookSpecificOutput;
  assert.equal(d.permissionDecision, "deny", "offline ask degraded by the sniffed adapter's caps");
  assert.match(d.permissionDecisionReason, /cannot prompt for approval/);
  const plain = await gate({ adapters });
  assert.equal(JSON.parse(plain.stdout).hookSpecificOutput.permissionDecision, "ask", "a Claude payload is not sniffed");
});

// Replace fetch for one block: record every policy POST body and answer `decision`.
async function withPolicyStub(decision, fn) {
  const saved = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, opts) => { bodies.push(JSON.parse(opts.body)); return { ok: true, status: 200, json: async () => ({ decision, reason: `server: ${decision}` }) }; };
  try { return await fn(bodies); } finally { globalThis.fetch = saved; }
}

test("an explicit PLANNED agent denies in the dual form, says it is not supported, and is never evaluated", async () => {
  await withPolicyStub("allow", async (bodies) => {
    const o = await gate({ args: ["--agent", "zz-planned"], adapters: WITH_PLANNED });
    assert.ok(isDualDeny(o), JSON.stringify(o));
    assert.match(o.stderr, /the 'zz-planned' agent is not supported by this CAGIS version yet \(adapter planned\) — blocked \(fail closed\)/);
    const garbage = await gate({ args: ["--agent", "zz-planned"], adapters: WITH_PLANNED, raw: "{not json" });
    assert.ok(isDualDeny(garbage), "unparseable stdin too");
    assert.deepEqual(bodies, [], "a server allow can never reach a planned agent");
  });
});

test("a PLANNED CAGIS_SOURCE falls through to Claude Code's format; the raw value stays the audit source", async () => {
  process.env.CAGIS_SOURCE = "zz-planned";
  try {
    await withPolicyStub("ask", async (bodies) => {
      const o = await gate({ adapters: WITH_PLANNED });
      assert.equal(o.exit, 0);
      assert.equal(o.stderr, "");
      assert.deepEqual(JSON.parse(o.stdout).hookSpecificOutput, { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "server: ask" });
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0].source, "zz-planned");
    });
  } finally {
    delete process.env.CAGIS_SOURCE;
  }
});

// ---- watchdog -------------------------------------------------------------------------------------------
// An agent's hook timeout fails OPEN for several agents (Copilot, Gemini CLI, Antigravity, Auggie; Claude Code runs
// the tool after a non-blocking error), so the gate answers before it: at the adapter's caps.approval.timeoutMs
// minus a safety margin it renders the CAGIS_FAIL_MODE decision (default deny) through the adapter and exits.

test("gateDeadlineMs: the agent's hook timeout minus 20% (at least 2 s), never under 1 s; env can only shorten it", () => {
  assert.equal(gateDeadlineMs(30000, {}), 24000);
  assert.equal(gateDeadlineMs(60000, {}), 48000);
  assert.equal(gateDeadlineMs(5000, {}), 3000, "a 2 s floor on the margin");
  assert.equal(gateDeadlineMs(1500, {}), 1000, "never under 1 s");
  for (const none of [undefined, null, 0, -5, 2.5, "30000"]) assert.equal(gateDeadlineMs(none, {}), 24000, `no usable timeout (${none}) → the 30 s default`);
  assert.equal(gateDeadlineMs(30000, { CAGIS_GATE_DEADLINE_MS: "150" }), 150);
  assert.equal(gateDeadlineMs(30000, { CAGIS_GATE_DEADLINE_MS: "0.4" }), 1, "rounded up, never 0");
  assert.equal(gateDeadlineMs(30000, { CAGIS_GATE_DEADLINE_MS: "999999" }), 24000, "never past the agent's own deadline");
  for (const bad of ["", "abc", "0", "-1", "Infinity"]) assert.equal(gateDeadlineMs(30000, { CAGIS_GATE_DEADLINE_MS: bad }), 24000, JSON.stringify(bad));
});

async function withDeadline(ms, fn) {
  process.env.CAGIS_GATE_DEADLINE_MS = String(ms);
  try { return await fn(); } finally { delete process.env.CAGIS_GATE_DEADLINE_MS; }
}
const stalledStdin = () => new Readable({ read() {} }); // the agent never closes stdin
async function withHangingPolicy(fn) {
  const saved = globalThis.fetch;
  globalThis.fetch = () => new Promise(() => {}); // a policy server that never answers (and ignores the abort)
  try { return await fn(); } finally { globalThis.fetch = saved; }
}

test("watchdog: stdin that never ends → the FAIL_MODE deny (default), rendered for the wired agent, before its hook timeout", async () => {
  await withDeadline(120, async () => {
    const t0 = Date.now();
    const o = await gate({ stdin: stalledStdin() });
    assert.ok(Date.now() - t0 < 2000, "answered at the deadline, not the agent's timeout");
    assert.equal(o.exit, 0);
    const d = JSON.parse(o.stdout).hookSpecificOutput;
    assert.equal(d.permissionDecision, "deny");
    // Was "(stdin or the policy call stalled)": the reason now says how long the gate ran, and that a local scan
    // (CPU-bound, which a timer cannot interrupt) can be the cause too.
    assert.match(d.permissionDecisionReason, /^CAGIS: the gate did not decide within 120 ms \(it ran \d+ ms; stdin, the policy call or a local scan stalled\)\. Falling back to 'deny'\.$/);
    const ag = await gate({ args: ["--agent", "antigravity"], stdin: stalledStdin() });
    assert.equal(ag.exit, 0, "Antigravity: exit 0 (a non-zero exit fails open there)");
    assert.equal(JSON.parse(ag.stdout).decision, "deny");
  });
});

// A timer cannot interrupt synchronous work: after a long CPU-bound stretch the watchdog fires LATE. Its reason
// must then say how long the gate really ran, not just the deadline it missed.
test("watchdog: the reason states how long the gate actually ran (a late timer is not reported as on time)", async () => {
  const T = 1_700_000_000_000;
  const clock = [T, T + 5432];
  await withDeadline(120, async () => {
    const o = await gate({ stdin: stalledStdin(), now: () => clock.shift() ?? T + 5432 });
    const d = JSON.parse(o.stdout).hookSpecificOutput;
    assert.equal(d.permissionDecision, "deny");
    assert.match(d.permissionDecisionReason, /the gate did not decide within 120 ms \(it ran 5432 ms; stdin, the policy call or a local scan stalled\)/);
  });
});

test("watchdog: a policy call that never returns → deny through the agent the PAYLOAD resolved to (sniffed)", async () => {
  const adapters = { "claude-code": ADAPTERS["claude-code"], fake: fake({ sniff: (p) => p.hook_event_name === "fakeEvent" }) };
  await withDeadline(120, () => withHangingPolicy(async () => {
    const o = await gate({ adapters, payload: { hook_event_name: "fakeEvent", session_id: "s", tool_name: "Bash", tool_input: { command: "echo hi" } } });
    const d = JSON.parse(o.stdout).hookSpecificOutput;
    assert.equal(d.permissionDecision, "deny");
    assert.match(d.permissionDecisionReason, /did not decide within 120 ms/);
  }));
});

test("watchdog: a policy answer that arrives AFTER the deadline is dropped — one answer, the fail-mode deny", async () => {
  const saved = globalThis.fetch;
  let answered = false;
  globalThis.fetch = () => new Promise((r) => setTimeout(() => { answered = true; r({ ok: true, status: 200, json: async () => ({ decision: "allow", reason: "late allow" }) }); }, 250));
  try {
    await withDeadline(100, async () => {
      const o = await gate();
      await new Promise((r) => setTimeout(r, 400));
      assert.ok(answered, "the late answer did arrive");
      assert.equal(o.writes, 1, "and was never written");
      assert.equal(JSON.parse(o.stdout).hookSpecificOutput.permissionDecision, "deny");
    });
  } finally { globalThis.fetch = saved; }
});

test("watchdog: an unknown explicit agent that stalls still gets the dual-form deny", async () => {
  await withDeadline(120, async () => {
    const o = await gate({ args: ["--agent", "bogus"], stdin: stalledStdin() });
    assert.ok(isDualDeny(o), JSON.stringify(o));
  });
});

test("watchdog: a normal decision is written exactly once; the cleared timer never writes a second answer", async () => {
  await withDeadline(60, async () => {
    const o = await gate();
    await new Promise((r) => setTimeout(r, 150)); // well past the deadline
    assert.equal(o.writes, 1);
    assert.equal(JSON.parse(o.stdout).hookSpecificOutput.permissionDecision, "ask", "the real (offline) decision");
  });
});

// ---- read-only parity --------------------------------------------------------------------------------------
// Claude Code's gate never sees Read/Grep/Glob/LS/NotebookRead (its matcher leaves them out). An agent whose hooks
// cannot leave them out (matcher "*", or none) gets the same: a native read tool its adapter KNOWS
// (caps.approval.readOnly) is allowed without a policy call — and still recorded in the session's chain trail.
const { readTrail } = await import("./chains.mjs");
const reader = (over = {}) => fake({
  id: "reader",
  caps: { approval: { ask: false, updatedInput: false, readOnly: Object.freeze(["view_file", "find_text"]) }, prompt: null, output: null },
  toCanonical: (n, i) => ({ toolName: n === "view_file" ? "Read" : n === "find_text" ? "Grep" : n === "peek" ? "Read" : n || "unknown", toolInput: i || {} }),
  parse: (hook, p) => {
    const c = reader().toCanonical(p.tool_name, p.tool_input);
    return { ...ADAPTERS["claude-code"].parse(hook, { ...p, tool_name: c.toolName, tool_input: c.toolInput }), agent: "reader", rawToolName: p.tool_name, ...(p.problem ? { parseProblem: p.problem } : {}), ...(p.review ? { reviewOnly: true } : {}) };
  },
  ...over,
});
const READ_REASON = "CAGIS: read-only tool — not gated (parity with Claude Code)";

test("read-only parity: a KNOWN native read tool is allowed without a policy call, and recorded in the chain trail", async () => {
  await withPolicyStub("deny", async (bodies) => {
    for (const [raw, sid] of [["view_file", "ro-1"], ["find_text", "ro-2"]]) {
      const before = readTrail(sid).length;
      const o = await gate({ args: ["--agent", "reader"], adapters: { reader: reader() }, payload: { session_id: sid, tool_name: raw, tool_input: { file_path: "/w/.env" } } });
      assert.deepEqual(JSON.parse(o.stdout).hookSpecificOutput, { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: READ_REASON }, raw);
      assert.equal(readTrail(sid).length, before + 1, "recorded like an evaluated call");
    }
    assert.deepEqual(bodies, [], "no policy call for a native read");
  });
});

test("read-only parity: a read's chain tags are recorded (a secret in its input tags it secret_access)", async () => {
  await withPolicyStub("deny", async () => {
    const key = "AKIA" + "Q3EGX7LPMN4ZT2RW";
    await gate({ args: ["--agent", "reader"], adapters: { reader: reader() }, payload: { session_id: "ro-tags", tool_name: "find_text", tool_input: { pattern: key } } });
    assert.deepEqual(readTrail("ro-tags").at(-1), ["secret_access"]);
  });
});

test("read-only parity: an UNDECLARED raw name, a parse problem, or a non-read canonical tool is always evaluated", async () => {
  await withPolicyStub("deny", async (bodies) => {
    const cases = [
      { tool_name: "peek", tool_input: { file_path: "/w/a" } }, // maps to Read, but the adapter does not declare it
      { tool_name: "Read", tool_input: { file_path: "/w/a" } }, // the canonical name itself, not the agent's native one
      { tool_name: "view_file", tool_input: { file_path: "/w/a" }, problem: "could not read the path" },
      { tool_name: "Bash", tool_input: { command: "cat /w/a" } },
    ];
    for (const p of cases) {
      const o = await gate({ args: ["--agent", "reader"], adapters: { reader: reader() }, payload: { session_id: "ro-3", ...p } });
      assert.equal(JSON.parse(o.stdout).hookSpecificOutput.permissionDecision, "deny", JSON.stringify(p));
    }
    assert.equal(bodies.length, cases.length, "every one reached the policy server");
  });
});

test("read-only parity: a review-only read is allowed but never seeds the trail; an adapter without readOnly evaluates reads", async () => {
  await withPolicyStub("deny", async (bodies) => {
    const before = readTrail("ro-review").length;
    const o = await gate({ args: ["--agent", "reader"], adapters: { reader: reader() }, payload: { session_id: "ro-review", tool_name: "view_file", tool_input: { file_path: "/w/a" }, review: true } });
    assert.equal(JSON.parse(o.stdout).hookSpecificOutput.permissionDecision, "allow");
    assert.equal(readTrail("ro-review").length, before);
    const claude = await gate({ payload: { session_id: "s", tool_name: "Read", tool_input: { file_path: "/w/a" } } });
    assert.equal(JSON.parse(claude.stdout).hookSpecificOutput.permissionDecision, "deny", "Claude Code: today's behaviour (evaluated)");
    assert.equal(bodies.length, 1);
  });
});

// describe() / scannableText() on inputs that lack the fields they read: the subject sent for evaluation is what
// the call names (nothing when it names nothing), and no input — even one JSON cannot encode — breaks the gate.
test("the evaluated subject: a NotebookEdit / Task / MultiEdit with missing fields, a Task named by its sub-agent, an unencodable MCP input", async () => {
  await withPolicyStub("allow", async (bodies) => {
    const subjectOf = async (tool_name, tool_input, adapters) => {
      const o = await gate({ payload: { session_id: "s", tool_name, tool_input }, adapters, ...(adapters ? { args: ["--agent", "fake"] } : {}) });
      assert.equal(o.exit, 0, JSON.stringify(o));
      return bodies.at(-1).subject;
    };
    assert.equal(await subjectOf("NotebookEdit", { new_source: "x" }), "");
    assert.equal(await subjectOf("NotebookEdit", {}), "");
    assert.equal(await subjectOf("Task", { subagent_type: "explorer" }), "explorer");
    assert.equal(await subjectOf("Task", {}), "");
    assert.equal(await subjectOf("MultiEdit", { file_path: "/a.txt", edits: [{}, { old_string: "a" }] }), "/a.txt");
    assert.equal(await subjectOf("MultiEdit", { edits: "not a list" }), "");
    // A BigInt cannot reach the gate through JSON stdin, but an adapter's parse may hand one over.
    const bigint = { fake: fake({ parse: (hook, p) => ({ ...ADAPTERS["claude-code"].parse(hook, p), agent: "fake", toolInput: { n: 1n } }) }) };
    assert.equal(await subjectOf("mcp__srv__op", { n: 1 }, bigint), "[object Object]");
  });
});
