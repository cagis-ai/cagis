// Unit tests for InventoryController and the security controllers against the COMPILED controllers (dist/)
// with mocked services. Focus: the agent-attribution beacons (/v1/asset-usage, /v1/tool-outcome) and the
// injection ingest (/v1/security/injection) record the NORMALISED agent from the request body (the old
// `req.agent.source ||` read was dead: the agent token carries no agent identity), capability gates hold,
// and the dashboard reads stay org-admin scoped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { InventoryController } = require("../dist/inventory/inventory.controller.js");
const { SecurityIngestController, SecurityController } = require("../dist/security/security.controller.js");

const CAPS = { gate: true, inventory: true };
const agentReq = (over = {}) => ({ agent: { id: "u1", orgId: "o1", username: "alice", email: "e1", capabilities: { ...CAPS }, ...over } });
const admin = { role: "tenant_admin", orgId: "org1", sub: "a1" };
const member = { role: "member", orgId: "org1", sub: "m1" };
const superAdmin = { role: "super_admin", orgId: null, sub: "s1" };

function inv() {
  const calls = {};
  const inventory = {
    ingest: async (...a) => { calls.ingest = a; return { deviceId: "d1", assets: 1 }; },
    listDevices: async (org) => { calls.devices = org; return []; },
    listAssets: async (org, type) => { calls.assets = [org, type]; return []; },
  };
  const assetUsage = {
    record: async (...a) => { calls.record = a; return { ok: true }; },
    recordOutcome: async (...a) => { calls.outcome = a; return { ok: true }; },
    usage: async (...a) => { calls.usage = a; return {}; },
    usageDetail: async (...a) => { calls.detail = a; return {}; },
    teamUsage: async (...a) => { calls.team = a; return {}; },
  };
  const users = {
    teamsLedBy: async () => ["t1"],
    teamMemberEmails: async (org, teams) => teams.map((t) => `${t}@x`),
    listByOrg: async () => [{ email: "a@x" }, { email: null }],
  };
  return { c: new InventoryController(inventory, assetUsage, users), calls };
}

// ---------------- /v1/asset-usage ----------------
test("asset-usage: records the normalised agent from the body; req.agent.source is ignored", async () => {
  const { c, calls } = inv();
  await c.usageBeacon(agentReq({ source: "codex" }), { kind: "skill", name: "pdf", toolName: "Skill", source: " Cursor ", sessionId: "s", cwd: "/w" });
  const [org, uid, email, d] = calls.record;
  assert.deepEqual([org, uid, email], ["o1", "u1", "e1"]);
  assert.deepEqual(d, { kind: "skill", name: "pdf", toolName: "Skill", source: "cursor", sessionId: "s", cwd: "/w" });
});

test("asset-usage: missing source → claude-code; unknown → other; capability off → dropped", async () => {
  const { c, calls } = inv();
  await c.usageBeacon(agentReq({ id: null, email: null }), { kind: "mcp", name: "github" });
  assert.equal(calls.record[3].source, "claude-code");
  assert.equal(calls.record[1], null);
  assert.equal(calls.record[2], "alice", "falls back to the username");
  await c.usageBeacon(agentReq(), { kind: "mcp", name: "github", source: ["codex"] });
  assert.equal(calls.record[3].source, "other");
  calls.record = null;
  assert.deepEqual(await c.usageBeacon(agentReq({ capabilities: { inventory: false } }), { kind: "skill", name: "x", source: "codex" }), { ok: false });
  assert.equal(calls.record, null);
  await c.usageBeacon(agentReq({ email: null, username: null }), undefined);
  assert.equal(calls.record[2], null);
  assert.equal(calls.record[3].source, "claude-code");
});

// ---------------- /v1/tool-outcome ----------------
test("tool-outcome: records the normalised agent; req.agent.source ignored; capability off → dropped", async () => {
  const { c, calls } = inv();
  await c.toolOutcome(agentReq({ source: "codex" }), { toolName: "Bash", outcome: "error", source: "agy", sessionId: "s", cwd: "/w" });
  assert.deepEqual(calls.outcome, ["o1", "u1", { toolName: "Bash", outcome: "error", source: "antigravity", sessionId: "s", cwd: "/w" }]);
  await c.toolOutcome(agentReq({ id: null }), {});
  assert.equal(calls.outcome[1], null);
  assert.equal(calls.outcome[2].source, "claude-code");
  calls.outcome = null;
  assert.deepEqual(await c.toolOutcome(agentReq({ capabilities: {} }), { source: "codex" }), { ok: false });
  assert.equal(calls.outcome, null);
});

// ---------------- /v1/inventory ingest ----------------
test("inventory ingest: capability gate + reporter identity", async () => {
  const { c, calls } = inv();
  assert.deepEqual(await c.ingest(agentReq({ capabilities: {} }), {}), { deviceId: null, assets: 0 });
  await c.ingest(agentReq(), { device: "d" });
  assert.deepEqual(calls.ingest, ["o1", "u1", { device: "d" }, "alice"]);
  await c.ingest(agentReq({ username: null }), undefined);
  assert.deepEqual(calls.ingest, ["o1", "u1", {}, "e1"]);
  await c.ingest(agentReq({ username: null, email: null }), null);
  assert.equal(calls.ingest[3], null);
});

// ---------------- dashboard reads ----------------
test("inventory dashboard reads: admin-only, org-scoped, super admin needs ?org=", async () => {
  const { c, calls } = inv();
  await assert.rejects(async () => c.devices({ user: member }), (e) => e.getStatus() === 403);
  await assert.rejects(async () => c.devices({ user: superAdmin }), (e) => e.getStatus() === 400);
  await c.devices({ user: admin }, "other-org");
  assert.equal(calls.devices, "org1");
  await c.assets({ user: superAdmin }, "skill", "org9");
  assert.deepEqual(calls.assets, ["org9", "skill"]);
  await c.usage({ user: admin }, "7", undefined, "uX");
  assert.deepEqual(calls.usage, ["org1", 7, "uX"]);
  await c.usage({ user: admin });
  assert.deepEqual(calls.usage, ["org1", 30, null]);
  await c.usageDetail({ user: admin }, undefined, undefined, "pdf", "skill", undefined, "uY");
  assert.deepEqual(calls.detail, ["org1", 30, { name: "pdf", kind: "skill", userId: "uY" }]);
  await c.usageDetail({ user: admin }, "3");
  assert.deepEqual(calls.detail, ["org1", 3, { name: null, kind: null, userId: null }]);
});

test("team usage: admin → whole org roster or one team; lead → their teams; others → 403", async () => {
  const { c, calls } = inv();
  await c.teamUsage({ user: admin }, "14");
  assert.deepEqual(calls.team, ["org1", 14, ["a@x"]]);
  await c.teamUsage({ user: admin }, undefined, "all");
  assert.deepEqual(calls.team, ["org1", 30, ["a@x"]]);
  await c.teamUsage({ user: admin }, undefined, "t9");
  assert.deepEqual(calls.team, ["org1", 30, ["t9@x"]]);
  await c.teamUsage({ user: member }, undefined, "t1");
  assert.deepEqual(calls.team, ["org1", 30, ["t1@x"]]);
  await assert.rejects(async () => c.teamUsage({ user: member }, undefined, "t2"), (e) => e.getStatus() === 403);
});

// ---------------- /v1/security/injection ----------------
function sec() {
  const calls = {};
  const security = {
    record: async (...a) => { calls.record = a; return a[4].length; },
    list: async (...a) => { calls.list = a; return {}; },
  };
  return { c: new SecurityIngestController(security), calls };
}

test("injection: records the normalised agent from the NEW `agent` field; surface unchanged", async () => {
  const { c, calls } = sec();
  const out = await c.injection(agentReq(), { surface: "output:Bash", agent: "Github-Copilot", findings: [{ id: "injection.override", severity: "high", count: 2 }] });
  assert.deepEqual(out, { ok: true, recorded: 1 });
  const [org, kind, surface, user, findings, subject, agent] = calls.record;
  assert.deepEqual([org, kind, surface, user, subject, agent], ["o1", "injection", "output:Bash", "e1", null, "copilot"]);
  assert.deepEqual(findings, [{ id: "injection.override", category: "injection", severity: "high", count: 2 }]);
});

test("injection: missing agent → claude-code; an agent-looking surface is not the agent; garbage → other", async () => {
  const { c, calls } = sec();
  await c.injection(agentReq(), { surface: "codex", findings: [{ id: "injection.a", severity: "low" }] });
  assert.equal(calls.record[2], "codex");
  assert.equal(calls.record[6], "claude-code");
  await c.injection(agentReq({ email: null }), { agent: { a: 1 }, findings: [{ id: "injection.a", severity: "low" }] });
  assert.equal(calls.record[2], "prompt", "default surface");
  assert.equal(calls.record[3], "alice");
  assert.equal(calls.record[6], "other");
});

// "mcp-gateway" is a server-side label: only the CAGIS MCP gateway, proven by the gateway service secret, may
// file a finding / usage beacon under it. Any other client claiming it is filed under "other".
const GW = "gw-attest-unit-value";
process.env.CAGIS_GATEWAY_SECRET = GW;
const gatewayReq = () => ({ ...agentReq(), headers: { "x-cagis-service": GW } });

test("injection / asset-usage / tool-outcome: a client claiming 'mcp-gateway' is 'other'; the attested gateway keeps it", async () => {
  const s = sec();
  const body = { surface: "mcp:output:x", agent: "mcp-gateway", findings: [{ id: "injection.a", severity: "low" }] };
  await s.c.injection(agentReq(), body);
  assert.equal(s.calls.record[6], "other");
  await s.c.injection({ ...agentReq(), headers: { "x-cagis-service": "wrong-value-of-same-len" } }, body);
  assert.equal(s.calls.record[6], "other", "a wrong secret attests nothing");
  await s.c.injection(gatewayReq(), body);
  assert.equal(s.calls.record[6], "mcp-gateway");

  const i = inv();
  await i.c.usageBeacon(agentReq(), { kind: "mcp", name: "x", source: "mcp-gateway" });
  assert.equal(i.calls.record[3].source, "other");
  await i.c.usageBeacon(gatewayReq(), { kind: "mcp", name: "x", source: "mcp-gateway" });
  assert.equal(i.calls.record[3].source, "mcp-gateway");
  await i.c.toolOutcome(agentReq(), { toolName: "Bash", outcome: "ok", source: "MCP-Gateway" });
  assert.equal(i.calls.outcome[2].source, "other");
  await i.c.toolOutcome(gatewayReq(), { toolName: "Bash", outcome: "ok", source: "codex" });
  assert.equal(i.calls.outcome[2].source, "codex", "attestation changes nothing for other ids");
});

test("injection: capability off / no valid findings → nothing recorded; batch filtered + capped", async () => {
  const { c, calls } = sec();
  assert.deepEqual(await c.injection(agentReq({ capabilities: {} }), { findings: [{ id: "injection.a", severity: "low" }] }), { ok: true, recorded: 0 });
  assert.deepEqual(await c.injection(agentReq(), { findings: [{ id: "mcp.x", severity: "low" }, { id: "injection.y", severity: "nope" }, null] }), { ok: true, recorded: 0 });
  assert.deepEqual(await c.injection(agentReq(), {}), { ok: true, recorded: 0 });
  assert.equal(calls.record, undefined);
  const many = Array.from({ length: 50 }, (_, i) => ({ id: "injection." + "r".repeat(200) + i, severity: "medium", count: "x" }));
  await c.injection(agentReq({ email: null, username: null }), { surface: "S".repeat(500), findings: many });
  assert.equal(calls.record[2].length, 200);
  assert.equal(calls.record[3], null);
  assert.equal(calls.record[4].length, 20);
  assert.equal(calls.record[4][0].id.length, 120);
  assert.equal(calls.record[4][0].count, 1);
});

test("security dashboard: admin-only + org-scoped findings / analytics / coverage", async () => {
  const calls = {};
  const security = { list: async (...a) => { calls.list = a; return {}; } };
  const analytics = { posture: async (...a) => { calls.posture = a; return {}; } };
  const attestation = { coverage: async (...a) => { calls.coverage = a; return {}; } };
  const c = new SecurityController(security, analytics, attestation);
  await assert.rejects(async () => c.findings({ user: member }, {}), (e) => e.getStatus() === 403);
  await assert.rejects(async () => c.posture({ user: superAdmin }), (e) => e.getStatus() === 400);
  await c.findings({ user: admin }, { org: "x", page: "2", kind: "injection", severity: "high", surface: "prompt", employee: "e", from: "f", to: "t", pageSize: "5" });
  assert.equal(calls.list[0], "org1");
  assert.deepEqual(calls.list[1], { page: "2", pageSize: "5", kind: "injection", severity: "high", surface: "prompt", employee: "e", from: "f", to: "t" });
  await c.findings({ user: admin }, undefined);
  assert.equal(calls.list[0], "org1");
  await c.posture({ user: admin }, "60");
  assert.deepEqual(calls.posture, ["org1", 60]);
  await c.posture({ user: admin });
  assert.deepEqual(calls.posture, ["org1", 30]);
  await c.coverage({ user: superAdmin }, "7", "org5");
  assert.deepEqual(calls.coverage, ["org5", 7]);
  await c.coverage({ user: admin });
  assert.deepEqual(calls.coverage, ["org1", 14]);
});
