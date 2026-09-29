// Integration test — /quality/overview against the REAL app + Postgres. Seeds approvals, tool_outcomes,
// asset_usage_events and cc_analytics_days for an org, then asserts the DETERMINISTIC scores (session
// health, per-asset reliability, agent acceptance), plus org-admin authz and org-scoping.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis CAGIS_DEV=1 node --test test/integration/quality-overview.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

const approval = (orgId, sessionId, status) =>
  ctx.seq.query(
    "INSERT INTO approvals (id,org_id,session_id,status,tool_name,created_at) VALUES (:id,:o,:s,:st,'Bash',now())",
    { replacements: { id: randomUUID(), o: orgId, s: sessionId, st: status } });
const toolError = (orgId, sessionId) =>
  ctx.seq.query(
    "INSERT INTO tool_outcomes (id,org_id,tool_name,outcome,source,session_id,ts) VALUES (:id,:o,'Bash','error','claude-code',:s,now())",
    { replacements: { id: randomUUID(), o: orgId, s: sessionId } });
const assetUse = (orgId, sessionId, kind, name) =>
  ctx.seq.query(
    "INSERT INTO asset_usage_events (id,org_id,kind,name,source,session_id,ts) VALUES (:id,:o,:k,:n,'claude-code',:s,now())",
    { replacements: { id: randomUUID(), o: orgId, k: kind, n: name, s: sessionId } });
const cc = (orgId, accepted, rejected) =>
  ctx.seq.query(
    "INSERT INTO cc_analytics_days (id,org_id,provider,date,actor_email,tool_accepted,tool_rejected) VALUES (:id,:o,'anthropic',current_date,'dev@x.test',:a,:r)",
    { replacements: { id: randomUUID(), o: orgId, a: accepted, r: rejected } });

// Scenario: 3 sessions — A clean, B has a denial, C has a tool error. 1 of 3 clean → score 33.
async function seedScenario(orgId) {
  await assetUse(orgId, "sA", "skill", "good"); await approval(orgId, "sA", "allow");            // clean
  await assetUse(orgId, "sB", "skill", "risky"); await approval(orgId, "sB", "deny");            // denial
  await assetUse(orgId, "sC", "skill", "risky"); await toolError(orgId, "sC");                    // error
}

test("quality overview computes deterministic session/asset/acceptance scores", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  await seedScenario(orgId);
  await cc(orgId, 90, 10);

  const r = await api(ctx, "/quality/overview?days=30", { token: adminToken });
  assert.equal(r.status, 200);
  const b = r.body;
  assert.equal(b.sessionHealth.sessions, 3);
  assert.equal(b.sessionHealth.cleanSessions, 1);
  assert.equal(b.sessionHealth.score, 33, "1/3 clean → 33");

  const byName = Object.fromEntries(b.assetReliability.map((a) => [a.name, a]));
  assert.equal(byName.good.score, 100, "'good' had no error sessions");
  assert.equal(byName.risky.sessions, 2);
  assert.equal(byName.risky.errorSessions, 1);
  assert.equal(byName.risky.score, 50, "'risky' hit an error in 1 of its 2 sessions");
  // worst-first ordering (SQL): risky (0.5 err rate) before good (0)
  assert.equal(b.assetReliability[0].name, "risky");

  assert.deepEqual(b.agentAcceptance, { available: true, accepted: 90, rejected: 10, rate: 0.9, score: 90 });
});

test("rescore skips (persists nothing) when the window has NO tool-error signal, then scores once one arrives", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  // Asset used, but no tool errors at all → rescore must NOT write a wall of fabricated 100s.
  await assetUse(orgId, "rs1", "skill", "quiet");
  const r1 = await api(ctx, "/quality/rescore", { method: "POST", token: adminToken, body: { days: 30 } });
  assert.equal(r1.status, 201);
  assert.equal(r1.body.scored, 0, "no error signal → nothing scored");
  assert.equal(r1.body.skipped, "no-error-signal");
  const s1 = await api(ctx, "/quality/scores?subjectType=asset", { token: adminToken });
  assert.equal(s1.body.length, 0, "no fabricated asset scores persisted while the beacon is silent");

  // A real tool error appears → rescore now persists the deterministic scores.
  await toolError(orgId, "rs1");
  const r2 = await api(ctx, "/quality/rescore", { method: "POST", token: adminToken, body: { days: 30 } });
  assert.equal(r2.body.scored, 1, "error signal present → the asset is scored");
  const s2 = await api(ctx, "/quality/scores?subjectType=asset", { token: adminToken });
  assert.equal(s2.body.length, 1);
  assert.equal(s2.body[0].subjectId, "skill:quiet");
});

test("quality overview is org-admin only (a member is 403)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const memberTok = token(ctx, { userId: randomUUID(), orgId, role: "member", username: "member" });
  const r = await api(ctx, "/quality/overview", { token: memberTok });
  assert.equal(r.status, 403);
});

test("quality overview is org-scoped — another org's activity never leaks in", async () => {
  const a = await seedOrgAdmin(ctx);
  const b = await seedOrgAdmin(ctx);
  await seedScenario(a.orgId);               // org A: 3 sessions
  for (const s of ["x1", "x2", "x3", "x4", "x5"]) await assetUse(b.orgId, s, "skill", "other"); // org B: 5
  const ra = await api(ctx, "/quality/overview", { token: a.adminToken });
  assert.equal(ra.body.sessionHealth.sessions, 3, "org A sees only its own 3 sessions");
  assert.ok(!ra.body.assetReliability.some((x) => x.name === "other"), "org B's asset never appears for org A");
});
