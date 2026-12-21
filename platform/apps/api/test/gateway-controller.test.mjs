// Unit tests for GatewayController (the hook-facing /v1 surface) against the COMPILED controller (dist/)
// with mocked services. Focus: agent attribution on the gate path (/v1/policy/evaluate) and the beacons —
// the reported `source` is normalised to the closed AGENT_IDS vocabulary, recorded on the audit row, the
// session attestation, DLP rows and the webhook payload, and NEVER influences the decision. Plus boundary
// bounding of client strings, and the remaining endpoints so the controller is covered end to end.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { GatewayController } = require("../dist/gateway/gateway.controller.js");
const { DETECTORS } = require("../dist/dlp/detectors.js");

const GW_VALUE = "gw-unit-test-value";
process.env.CAGIS_GATEWAY_SECRET = GW_VALUE;
process.env.CAGIS_PLUGIN_VERSION = "9.8.7";

// An email assembled at runtime (a PII hit for the scanners) — no literal address in the source.
const EMAIL = ["alice", "example.com"].join("@");

const CAPS = { gate: true, dlp: true, audit: true, inventory: true, forensics: false };
const agentReq = (over = {}) => ({ agent: { id: "u1", orgId: "o1", teamId: "t1", username: "alice", email: null, capabilities: { ...CAPS }, ...over }, headers: {} });
const tick = () => new Promise((r) => setImmediate(r));

function mk({ result = { decision: "allow", matchedRule: null }, dlpPolicy = {}, forensicsPolicy = { mode: "flagged", retentionDays: 30 } } = {}) {
  const calls = { evaluate: [], logAuto: [], recordDecision: [], deliver: [], dlpRecord: [], beacon: [], snapshot: [], storeBody: [] };
  const policy = {
    evaluate: async (org, args) => { calls.evaluate.push({ org, args }); return typeof result === "function" ? result(args) : { ...result }; },
    saveSnapshot: async (org, hash, snap) => { calls.snapshot.push({ org, hash, snap }); },
  };
  const approvals = { logAuto: async (d) => { calls.logAuto.push(d); } };
  const dlp = {
    getPolicy: async () => dlpPolicy,
    emailAllowlistRx: async () => null,
    record: async (...a) => { calls.dlpRecord.push(a); },
    customDetectors: async () => [{ id: "c1" }],
    getEmailAllowlist: async () => ({ domains: ["corp.test"] }),
    allDetectorRx: async () => DETECTORS,
    getForensicsPolicy: async () => forensicsPolicy,
    storeBody: async (...a) => { calls.storeBody.push(a); },
  };
  const users = {
    getRoutingForGateway: async (org, uid, tid) => ({ enabled: true, org, uid, tid }),
    getBudgetPolicy: async () => ({ monthlyUsdLimit: 100 }),
    overrideBudgets: async () => ({ team: { monthlyUsdLimit: 50 }, user: null }),
    getPermissions: async (org) => ({ allow: ["Read"], org }),
  };
  const usage = {
    spend: async () => ({ orgUsd: 1, userUsd: 2, teamUsd: 3 }),
    budgetVerdict: (b, spend, userUsd, level) => ({ level, spend }),
    combineBudgets: (vs) => ({ verdicts: vs.filter(Boolean).map((v) => v.level) }),
    recordGatewayUsage: async (...a) => { calls.gatewayUsage = a; },
  };
  const webhooks = { deliver: async (...a) => { calls.deliver.push(a); } };
  const attestation = {
    beacon: async (org, uid, d) => { calls.beacon.push({ org, uid, d }); return { ok: true }; },
    recordDecision: async (...a) => { calls.recordDecision.push(a); },
  };
  return { c: new GatewayController(policy, approvals, dlp, users, usage, webhooks, attestation), calls };
}

// ======================= /v1/policy/evaluate: agent attribution =======================
test("evaluate: the normalised agent id reaches the audit row, the session attestation and both webhooks", async () => {
  const { c, calls } = mk({ result: { decision: "deny", matchedRule: { id: "r1", description: "no rm" } } });
  const out = await c.evaluate(agentReq(), { source: "  Codex ", toolName: "Bash", subject: "rm -rf /tmp/x", risk: "high", sessionId: "s1", cwd: "/w" });
  await tick();
  assert.equal(out.decision, "deny");
  assert.equal(calls.logAuto.length, 1);
  assert.equal(calls.logAuto[0].source, "codex");
  assert.deepEqual(calls.recordDecision[0], ["o1", "u1", "s1", "codex", "/w"]);
  const evts = calls.deliver.map(([, e]) => e);
  assert.deepEqual(evts.sort(), ["decision.logged", "request.blocked"]);
  for (const [org, , payload] of calls.deliver) {
    assert.equal(org, "o1");
    assert.equal(payload.agent, "codex");
    assert.equal(payload.tool, "Bash");
  }
});

test("evaluate: a missing source is recorded as claude-code (old plugins); garbage as other", async () => {
  for (const [source, want] of [[undefined, "claude-code"], ["", "claude-code"], ["opencode", "other"], [{ x: 1 }, "other"], [["codex"], "other"], ["x".repeat(10_000), "other"], ["gemini", "gemini-cli"]]) {
    const { c, calls } = mk();
    await c.evaluate(agentReq(), { source, toolName: "Read", subject: "a.txt", sessionId: "s" });
    await tick();
    assert.equal(calls.logAuto[0].source, want, `source ${JSON.stringify(source)?.slice(0, 20)}`);
    assert.equal(calls.recordDecision[0][3], want);
    assert.equal(calls.deliver.find(([, e]) => e === "decision.logged")[2].agent, want);
  }
});

test("evaluate: the agent id NEVER influences the decision (not passed to policy, identical verdicts)", async () => {
  const verdicts = [];
  for (const source of [undefined, "claude-code", "codex", "cursor", "other", "garbage!!", { evil: true }, "mcp-gateway"]) {
    const { c, calls } = mk({ result: (args) => ({ decision: /rm/.test(args.subject) ? "deny" : "allow", matchedRule: null }) });
    const out = await c.evaluate(agentReq(), { source, toolName: "Bash", subject: "rm -rf build", risk: "high" });
    assert.deepEqual(Object.keys(calls.evaluate[0].args).sort(), ["risk", "subject", "toolName"], "source is not a policy input");
    verdicts.push(out.decision);
  }
  assert.deepEqual(new Set(verdicts), new Set(["deny"]));
});

test("evaluate: a user's agent-token identity is never overridden by a self-reported req.agent.source", async () => {
  const { c, calls } = mk();
  await c.evaluate(agentReq({ source: "codex" }), { source: "cursor", toolName: "Bash", subject: "ls", sessionId: "s" });
  await tick();
  assert.equal(calls.logAuto[0].source, "cursor", "the body is the only source of the label");
  assert.equal(calls.recordDecision[0][3], "cursor");
});

test("evaluate / beacon / dlp/event: only a gateway-attested request may label itself mcp-gateway; any other claim is 'other'", async () => {
  const spoof = mk();
  const out1 = await spoof.c.evaluate(agentReq(), { source: "mcp-gateway", toolName: "Bash", subject: "ls", sessionId: "s" });
  await tick();
  assert.equal(spoof.calls.logAuto[0].source, "other");
  assert.equal(spoof.calls.recordDecision[0][3], "other");
  assert.equal(spoof.calls.deliver.find(([, e]) => e === "decision.logged")[2].agent, "other");

  const gw = mk();
  const gwReq = agentReq();
  gwReq.headers["x-cagis-service"] = GW_VALUE;
  const out2 = await gw.c.evaluate(gwReq, { source: "mcp-gateway", toolName: "Bash", subject: "ls", sessionId: "s" });
  await tick();
  assert.equal(gw.calls.logAuto[0].source, "mcp-gateway");
  assert.equal(gw.calls.recordDecision[0][3], "mcp-gateway");
  assert.equal(gw.calls.deliver.find(([, e]) => e === "decision.logged")[2].agent, "mcp-gateway");
  assert.equal(out1.decision, out2.decision, "attestation changes the label, never the decision");

  await spoof.c.sessionBeacon(agentReq(), { sessionId: "s", source: "mcp-gateway" });
  assert.equal(spoof.calls.beacon[0].d.source, "other");
  await spoof.c.dlpEvent(agentReq(), { agent: "mcp-gateway", dlp: [{ detector: "email" }] });
  assert.equal(spoof.calls.dlpRecord.at(-1)[6], "other");
  await gw.c.dlpEvent(gwReq, { agent: "mcp-gateway", dlp: [{ detector: "email" }] });
  assert.equal(gw.calls.dlpRecord.at(-1)[6], "mcp-gateway");
});

// ======================= /v1/policy/evaluate: boundary bounding =======================
test("evaluate: toolName / cwd / sessionId are bounded for storage + emission; policy still sees the raw tool name", async () => {
  const { c, calls } = mk();
  const longTool = "mcp__srv__" + "t".repeat(990);
  await c.evaluate(agentReq(), { source: "codex", toolName: longTool, subject: "x", cwd: "/" + "d".repeat(2000), sessionId: "S".repeat(1000) });
  await tick();
  assert.equal(calls.evaluate[0].args.toolName, longTool, "the decision path is unchanged (a truncated name could dodge a deny rule)");
  const row = calls.logAuto[0];
  assert.equal(row.toolName.length, 200);
  assert.equal(row.cwd.length, 500);
  assert.equal(row.sessionId.length, 200);
  const [, , sid, , cwd] = calls.recordDecision[0];
  assert.equal(sid.length, 200);
  assert.equal(cwd.length, 500);
  for (const [, , p] of calls.deliver) assert.equal(p.tool.length, 200);
});

test("evaluate: non-string cwd / sessionId / toolName are coerced or dropped, never thrown on", async () => {
  const { c, calls } = mk();
  await assert.doesNotReject(() => c.evaluate(agentReq(), { toolName: 42, cwd: 7, sessionId: { a: 1 }, subject: "x" }));
  await tick();
  const row = calls.logAuto[0];
  assert.equal(row.toolName, "42");
  assert.equal(row.cwd, "7");
  assert.equal(row.sessionId, null, "an object session id is dropped, not stringified to [object Object]");
  assert.equal(calls.recordDecision[0][2], undefined);
});

test("evaluate: stored + emitted strings are Postgres-safe (no lone surrogate from the 200 cut, no NUL); policy sees the raw values", async () => {
  const { c, calls } = mk();
  const tool = "A".repeat(199) + "\u{1F600}x"; // the emoji straddles the 200-unit storage limit
  await c.evaluate(agentReq(), { source: "codex", toolName: tool, subject: "x", sessionId: "s\u0000id", cwd: "/w\uD83D" });
  await tick();
  assert.equal(calls.evaluate[0].args.toolName, tool, "the decision path still gets the raw tool name");
  const row = calls.logAuto[0];
  assert.equal(row.toolName, "A".repeat(199), "the dangling half of the emoji is dropped");
  assert.equal(row.sessionId, "s\uFFFDid");
  assert.equal(row.cwd, "/w\uFFFD");
  assert.deepEqual(calls.recordDecision[0].slice(2), ["s\uFFFDid", "codex", "/w\uFFFD"]);
  for (const [, , p] of calls.deliver) assert.equal(p.tool, "A".repeat(199));
});

test("beacon + dlp/event: bounded client strings are Postgres-safe too", async () => {
  const { c, calls } = mk();
  await c.sessionBeacon(agentReq(), { sessionId: "S".repeat(199) + "\u{1F600}", cwd: "/c\u0000", hookVersion: "2\uDE00" });
  assert.deepEqual(calls.beacon[0].d, { sessionId: "S".repeat(199), source: "claude-code", cwd: "/c\uFFFD", hookVersion: "2\uFFFD", ended: false });
  await c.dlpEvent(agentReq(), { source: "out\u0000put", action: "logged", dlp: [{ detector: "d\u0000", count: 1 }] });
  const [, surface, , hits] = calls.dlpRecord[0];
  assert.equal(surface, "out\uFFFDput");
  assert.equal(hits[0].detector, "d\uFFFD");
});

test("evaluate: missing optional fields → nulls on the row and payload", async () => {
  const { c, calls } = mk();
  await c.evaluate(agentReq(), {});
  await tick();
  const row = calls.logAuto[0];
  assert.equal(row.toolName, null);
  assert.equal(row.cwd, null);
  assert.equal(row.sessionId, null);
  const p = calls.deliver.find(([, e]) => e === "decision.logged")[2];
  assert.equal(p.tool, null);
  assert.equal(p.risk, null);
  assert.equal(p.user, "alice");
});

// ======================= /v1/policy/evaluate: DLP overlay =======================
test("evaluate: DLP hits escalate allow→ask and both detection rows carry the agent id", async () => {
  const { c, calls } = mk({ dlpPolicy: { phone: "allow" } });
  const out = await c.evaluate(agentReq(), {
    source: "cursor", toolName: "Bash", subject: `mail ${EMAIL}`, risk: "low",
    dlp: [{ detector: "aws_key", category: "secret", count: 2 }, { detector: "email", category: "pii", count: 1 }, { detector: "phone", category: "pii" }, null, { nodetector: 1 }],
  });
  await tick();
  assert.equal(out.decision, "ask");
  assert.match(out.reason, /DLP: aws_key/);
  assert.equal(out.dlp.hits.length, 3, "the raw hits are echoed (incl. allow-overridden) for the hook");
  assert.equal(calls.dlpRecord.length, 2);
  const [esc, logged] = calls.dlpRecord;
  assert.deepEqual([esc[0], esc[1], esc[2], esc[4], esc[6]], ["o1", "Bash", "alice", "escalated", "cursor"]);
  assert.deepEqual(esc[3], [{ detector: "aws_key", count: 2 }]);
  assert.deepEqual([logged[4], logged[6]], ["logged", "cursor"]);
  assert.deepEqual(logged[3], [{ detector: "email", count: 1 }], "the allow-overridden detector is dropped");
  assert.ok(!String(esc[5]).includes(EMAIL), "the sample is redacted");
  assert.equal(calls.deliver.find(([, e]) => e === "request.flagged")[2].agent, "cursor");
});

test("evaluate: a 'block' override escalates a PII detector; a deny stays a deny", async () => {
  const { c, calls } = mk({ result: { decision: "deny", matchedRule: null }, dlpPolicy: { email: "block" } });
  const out = await c.evaluate(agentReq(), { toolName: "Write", subject: "x", dlp: [{ detector: "email", category: "pii" }] });
  assert.equal(out.decision, "deny");
  assert.equal(out.reason, "default deny");
  assert.equal(calls.dlpRecord[0][4], "escalated");
  assert.equal(calls.dlpRecord[0][6], "claude-code");
  assert.equal(calls.dlpRecord[0][1], "Write");
});

test("evaluate: DLP rows are bounded like /v1/dlp/event (count clamped, detector cut, rows capped); the DECISION still sees every hit", async () => {
  const { c, calls } = mk();
  const many = [{ detector: { not: "a string" }, category: "pii", count: 1 }]; // an unstorable detector is not stored
  for (let i = 0; i < 150; i++) many.push({ detector: "pii" + i, category: "pii", count: i % 2 ? 1e12 : "NaN" });
  many.push({ detector: "S".repeat(500), category: "secret", count: Infinity }); // past any storage cap
  const out = await c.evaluate(agentReq(), { source: "codex", toolName: "Bash", subject: "x", dlp: many });
  await tick();
  assert.equal(out.decision, "ask", "a secret after 150 other hits still escalates: the storage cap never fails open");
  assert.equal(out.dlp.hits.length, 152, "the hook still gets every hit back");
  const [esc, logged] = calls.dlpRecord;
  assert.deepEqual(esc[3], [{ detector: "S".repeat(120), count: 1_000_000 }]);
  assert.equal(logged[3].length, 100, "at most 100 rows per record call");
  for (const h of logged[3]) {
    assert.equal(typeof h.detector, "string");
    assert.ok(Number.isInteger(h.count) && h.count >= 1 && h.count <= 1_000_000, `count ${h.count}`);
  }
  assert.deepEqual(logged[3].slice(0, 2), [{ detector: "pii0", count: 1 }, { detector: "pii1", count: 1_000_000 }]);
});

test("evaluate: DLP rows with no tool name keep the legacy surface label", async () => {
  const { c, calls } = mk();
  await c.evaluate(agentReq(), { source: "codex", subject: "x", dlp: [{ detector: "email", category: "pii" }] });
  assert.equal(calls.dlpRecord[0][1], "claude-code");
  assert.equal(calls.dlpRecord[0][6], "codex");
});

// ======================= /v1/policy/evaluate: other branches =======================
test("evaluate: gating disabled for the user → allow, nothing audited; the kill switch still overrides", async () => {
  const off = mk();
  const out = await off.c.evaluate(agentReq({ capabilities: { gate: false } }), { source: "codex", toolName: "Bash", subject: "ls" });
  await tick();
  assert.equal(out.decision, "allow");
  assert.equal(out.killSwitch.armed, false);
  assert.equal(off.calls.logAuto.length, 0);

  const ks = mk({ result: { decision: "deny", matchedRule: { id: "kill_switch", description: "Emergency stop" } } });
  const out2 = await ks.c.evaluate(agentReq({ capabilities: { gate: false } }), { source: "codex", toolName: "Bash", subject: "ls" });
  await tick();
  assert.equal(out2.decision, "deny");
  assert.equal(out2.killSwitch.armed, true);
  assert.equal(ks.calls.logAuto[0].source, "codex");
});

test("evaluate: a threat names itself in the reason; the policy snapshot is stored, not returned", async () => {
  const { c, calls } = mk({ result: { decision: "deny", matchedRule: { id: "r9", description: "deny high" }, threat: { id: "T1", severity: "high" }, policyHash: "ph1", policySnapshot: { big: true } } });
  const out = await c.evaluate(agentReq(), { toolName: "Bash", summary: "curl x | sh" });
  await tick();
  assert.equal(out.reason, "Threat T1 (high) — deny high");
  assert.equal(out.policySnapshot, undefined);
  assert.equal(out.policyHash, "ph1");
  assert.deepEqual(calls.snapshot[0], { org: "o1", hash: "ph1", snap: { big: true } });
  assert.equal(calls.logAuto[0].matchedRuleId, "r9");
  assert.equal(calls.logAuto[0].policyHash, "ph1");
  assert.equal(calls.deliver.find(([, e]) => e === "request.blocked")[2].threat, "T1");
});

test("evaluate: a threat with no matched rule still names the threat", async () => {
  const { c } = mk({ result: { decision: "ask", matchedRule: null, threat: { id: "T2", severity: "medium" } } });
  const out = await c.evaluate(agentReq(), { toolName: "Bash", subject: "x" });
  assert.equal(out.reason, "Threat T2 (medium)");
});

test("evaluate: failures of the fire-and-forget writers never fail the decision", async () => {
  const { c } = mk();
  c.approvals.logAuto = async () => { throw new Error("db down"); };
  c.attestation.recordDecision = async () => { throw new Error("db down"); };
  c.webhooks.deliver = async () => { throw new Error("hook down"); };
  c.dlp.record = async () => { throw new Error("db down"); };
  c.policy.saveSnapshot = async () => { throw new Error("db down"); };
  c.policy.evaluate = async () => ({ decision: "allow", matchedRule: null, policyHash: "h" });
  const out = await c.evaluate(agentReq(), { toolName: "Bash", subject: "x", dlp: [{ detector: "aws_key", category: "secret" }, { detector: "email", category: "pii" }] });
  await tick();
  assert.equal(out.decision, "ask");
});

// ======================= /v1/session/beacon =======================
test("beacon: records the normalised agent from the body (the dead req.agent.source read is gone)", async () => {
  const { c, calls } = mk();
  await c.sessionBeacon(agentReq({ source: "codex" }), { sessionId: "s1", source: "Cursor-Agent", cwd: "/w", hookVersion: "2.1.5", ended: 1 });
  assert.deepEqual(calls.beacon[0], { org: "o1", uid: "u1", d: { sessionId: "s1", source: "cursor", cwd: "/w", hookVersion: "2.1.5", ended: true } });
});

test("beacon: missing source → claude-code; unknown → other; strings bounded; no user id → null", async () => {
  const { c, calls } = mk();
  await c.sessionBeacon(agentReq(), { sessionId: "s1" });
  assert.equal(calls.beacon[0].d.source, "claude-code");
  assert.equal(calls.beacon[0].d.ended, false);
  await c.sessionBeacon(agentReq({ id: null }), { sessionId: "S".repeat(900), source: "nope", cwd: "/" + "c".repeat(900), hookVersion: "v".repeat(90) });
  const d = calls.beacon[1].d;
  assert.equal(calls.beacon[1].uid, null);
  assert.equal(d.source, "other");
  assert.equal(d.sessionId.length, 200);
  assert.equal(d.cwd.length, 500);
  assert.equal(d.hookVersion.length, 40);
  await c.sessionBeacon(agentReq(), undefined);
  assert.equal(calls.beacon[2].d.source, "claude-code");
  assert.equal(calls.beacon[2].d.sessionId, undefined);
});

// ======================= /v1/dlp/event =======================
test("dlp/event: the agent comes ONLY from the new `agent` field; `source` stays the surface", async () => {
  const { c, calls } = mk({ dlpPolicy: { phone: "allow" } });
  const out = await c.dlpEvent(agentReq(), { source: "output", agent: "Gemini", action: "masked", dlp: [{ detector: "email", count: 3 }, { detector: "phone" }] });
  assert.deepEqual(out, { ok: true, recorded: 1 });
  const [org, surface, user, hits, action, sample, agent] = calls.dlpRecord[0];
  assert.deepEqual([org, surface, user, action, sample, agent], ["o1", "output", "alice", "masked", null, "gemini-cli"]);
  assert.deepEqual(hits, [{ detector: "email", count: 3 }]);
});

test("dlp/event: an agent-looking surface is NOT read as the agent; a missing agent is claude-code", async () => {
  const { c, calls } = mk();
  await c.dlpEvent(agentReq(), { source: "codex", hits: [{ detector: "email" }] });
  const [, surface, , , action, , agent] = calls.dlpRecord[0];
  assert.equal(surface, "codex");
  assert.equal(agent, "claude-code");
  assert.equal(action, "logged");
});

test("dlp/event: surface, action, detector and count are bounded; the batch is capped", async () => {
  const { c, calls } = mk();
  const many = Array.from({ length: 500 }, (_, i) => ({ detector: "d" + i, count: i % 2 ? "Infinity" : -5 }));
  many[0] = { detector: "D".repeat(500), count: 1e12 };
  await c.dlpEvent(agentReq(), { source: "S".repeat(900), action: "A".repeat(200), agent: "cursor", dlp: many });
  const [, surface, , hits, action, , agent] = calls.dlpRecord[0];
  assert.equal(surface.length, 200);
  assert.equal(action.length, 40);
  assert.equal(agent, "cursor");
  assert.equal(hits.length, 100);
  assert.equal(hits[0].detector.length, 120);
  for (const h of hits) assert.ok(Number.isInteger(h.count) && h.count >= 1 && h.count <= 1_000_000, `count ${h.count}`);
});

test("dlp/event: capability off → accept-and-drop; no hits → nothing recorded; default surface is prompt", async () => {
  const off = mk();
  assert.deepEqual(await off.c.dlpEvent(agentReq({ capabilities: { dlp: false } }), { dlp: [{ detector: "email" }] }), { ok: true, recorded: 0 });
  assert.equal(off.calls.dlpRecord.length, 0);
  const none = mk();
  assert.deepEqual(await none.c.dlpEvent(agentReq(), { dlp: "not-an-array" }), { ok: true, recorded: 0 });
  assert.equal(none.calls.dlpRecord.length, 0);
  const dflt = mk();
  await dflt.c.dlpEvent(agentReq(), { dlp: [{ detector: "email" }], source: { nested: true } });
  assert.equal(dflt.calls.dlpRecord[0][1], "prompt");
});

// ======================= remaining endpoints =======================
test("routing / llm usage: require the gateway service secret", async () => {
  const { c, calls } = mk();
  await assert.rejects(async () => c.routing(agentReq()), (e) => e.getStatus() === 403);
  await assert.rejects(async () => c.llmUsage(agentReq(), {}), (e) => e.getStatus() === 403);
  const req = agentReq({ email: "e1" });
  req.headers["x-cagis-service"] = GW_VALUE;
  const r = await c.routing(req);
  assert.equal(r.enabled, true);
  assert.deepEqual(r.budget.verdicts, ["team", "org"]);
  assert.deepEqual(await c.llmUsage(req, { model: "m" }), { ok: true });
  assert.deepEqual(calls.gatewayUsage, ["o1", "e1", { model: "m" }, "u1", "t1"]);
  const bare = agentReq({ id: null, teamId: null, username: null });
  bare.headers["x-cagis-service"] = GW_VALUE;
  await c.routing(bare);
  await c.llmUsage(bare, null);
  assert.deepEqual(calls.gatewayUsage, ["o1", null, {}, null, null]);
});

test("capabilities / permissions / dlp policy / plugin version", async () => {
  const { c } = mk();
  assert.deepEqual(c.capabilities(agentReq()), { capabilities: CAPS });
  assert.deepEqual(c.capabilities(agentReq({ capabilities: undefined })), { capabilities: {} });
  assert.deepEqual(await c.permissions(agentReq()), { allow: ["Read"], org: "o1" });
  const pol = await c.dlpPolicy(agentReq());
  assert.deepEqual(pol.customDetectors, [{ id: "c1" }]);
  assert.deepEqual(pol.allowlist, { domains: ["corp.test"] });
  assert.deepEqual(c.pluginVersion(), { latest: "9.8.7" });
});

const updDir = mkdtempSync(join(tmpdir(), "cagis-upd-"));
after(() => rmSync(updDir, { recursive: true, force: true }));
const resMock = () => { const r = { code: 200, sent: null, ct: null }; r.status = (n) => { r.code = n; return r; }; r.end = () => r; r.type = (t) => { r.ct = t; return r; }; r.send = (b) => { r.sent = b; return r; }; return r; };

test("plugin manifest / bundle: served from CAGIS_UPDATE_DIR byte-for-byte; absent → no update", async () => {
  const { c } = mk();
  delete process.env.CAGIS_UPDATE_DIR;
  assert.deepEqual(c.pluginManifest(), {});
  const none = resMock(); c.pluginBundle(none); assert.equal(none.code, 404);
  process.env.CAGIS_UPDATE_DIR = updDir;
  assert.deepEqual(c.pluginManifest(), {}, "dir set but file missing");
  writeFileSync(join(updDir, "manifest.json"), "{not json");
  assert.deepEqual(c.pluginManifest(), {}, "unparseable manifest → no update");
  writeFileSync(join(updDir, "manifest.json"), JSON.stringify({ version: "9.9.9", sha256: "ab" }));
  assert.deepEqual(c.pluginManifest(), { version: "9.9.9", sha256: "ab" });
  const bytes = '{"files":{"a.mjs":"x"}}  ';
  writeFileSync(join(updDir, "bundle.json"), bytes);
  const res = resMock(); c.pluginBundle(res);
  assert.equal(res.ct, "application/json");
  assert.equal(res.sent.toString("utf8"), bytes, "exact bytes (never re-serialised)");
  delete process.env.CAGIS_UPDATE_DIR;
});

test("otlp logs: audit off → {}; scans + records per surface; forensics retains bodies; never throws", async () => {
  const off = mk();
  assert.deepEqual(await off.c.otlpLogs(agentReq({ capabilities: { audit: false } }), {}), {});
  const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [
    { eventName: "claude_code.api_request", body: { stringValue: `{"messages":[{"content":"reach ${EMAIL}"}]}` } },
    { eventName: "claude_code.api_response", body: { stringValue: "nothing here" } },
  ] }] }] };
  const scan = mk();
  assert.deepEqual(await scan.c.otlpLogs(agentReq(), body), {});
  assert.equal(scan.calls.dlpRecord.length, 1);
  const [org, surface, user, rows, action, sample, agent] = scan.calls.dlpRecord[0];
  assert.deepEqual([org, surface, user, action, agent], ["o1", "otel:request", "alice", "logged", undefined]);
  assert.deepEqual(rows.map((r) => r.detector), ["email"]);
  assert.ok(sample && !sample.includes(EMAIL));
  assert.equal(scan.calls.storeBody.length, 0, "no forensics → bodies discarded");

  const keep = mk({ forensicsPolicy: { mode: "all", retentionDays: 7 } });
  await keep.c.otlpLogs(agentReq({ capabilities: { ...CAPS, forensics: true } }), body);
  assert.equal(keep.calls.storeBody.length, 2, "Capture=All keeps every API body");

  const boom = mk();
  boom.c.dlp.allDetectorRx = async () => { throw new Error("db"); };
  assert.deepEqual(await boom.c.otlpLogs(agentReq(), body), {});
});

test("forensic transcript: gated by audit + forensics; dedup ids from session + uuid; never throws", async () => {
  const a = mk();
  assert.deepEqual(await a.c.forensicTranscript(agentReq({ capabilities: { audit: false } }), {}), {});
  assert.deepEqual(await a.c.forensicTranscript(agentReq(), { records: [{ text: "x" }] }), {});
  assert.equal(a.calls.storeBody.length, 0, "forensics off → nothing retained");

  const k = mk({ forensicsPolicy: { mode: "all", retentionDays: 7 } });
  const req = agentReq({ capabilities: { ...CAPS, forensics: true } });
  await k.c.forensicTranscript(req, { sessionId: "sess", records: [{ kind: "request", uuid: "u1", text: `to ${EMAIL}` }, { kind: "response", text: "ok" }, { kind: "response", uuid: "u3", text: "" }] });
  assert.equal(k.calls.storeBody.length, 2);
  assert.equal(k.calls.storeBody[0][2], "transcript:request");
  assert.equal(k.calls.storeBody[0][7], "sess:u1");
  assert.equal(k.calls.storeBody[1][2], "transcript:response");
  assert.equal(k.calls.storeBody[1][7], null, "no uuid → no dedup id");
  assert.equal(k.calls.dlpRecord[0][1], "transcript:request");

  const b = mk();
  b.c.dlp.getForensicsPolicy = async () => { throw new Error("db"); };
  assert.deepEqual(await b.c.forensicTranscript(req, { records: "nope" }), {});
});
