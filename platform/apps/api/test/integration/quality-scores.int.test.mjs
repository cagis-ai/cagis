// Integration test — the persisted quality_scores path (Phase 1a): POST /quality/rescore writes
// deterministic per-asset reliability scores; GET /quality/scores reads the latest-per-subject scoreboard
// and a subject's trend. Plus org-admin authz and org-scoping.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis CAGIS_DEV=1 node --test test/integration/quality-scores.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

let ctx;
before(async () => {
  ctx = await startTestApp();
  // DB_SYNC creates missing tables but never ALTERs; ensure the new table exists (mirrors migrate.sql).
  await ctx.seq.query(`CREATE TABLE IF NOT EXISTS quality_scores (
    id text PRIMARY KEY, org_id uuid NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL,
    session_id text, score_type text NOT NULL, value numeric(6,2), value_text text, confidence numeric(5,4),
    rubric_id text, rubric_version integer, rationale text, evaluator text, evidence jsonb,
    ts timestamptz NOT NULL DEFAULT now(), expires_at timestamptz)`);
});
after(async () => { await ctx?.close(); });

const assetUse = (orgId, sessionId, name) =>
  ctx.seq.query("INSERT INTO asset_usage_events (id,org_id,kind,name,source,session_id,ts) VALUES (:id,:o,'skill',:n,'claude-code',:s,now())",
    { replacements: { id: randomUUID(), o: orgId, n: name, s: sessionId } });
const toolError = (orgId, sessionId) =>
  ctx.seq.query("INSERT INTO tool_outcomes (id,org_id,tool_name,outcome,source,session_id,ts) VALUES (:id,:o,'Bash','error','claude-code',:s,now())",
    { replacements: { id: randomUUID(), o: orgId, s: sessionId } });

test("rescore persists per-asset reliability scores; scores endpoint returns the scoreboard", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  // 'good' used in 1 clean session; 'flaky' used in 2 sessions, one of which errors → reliability 50.
  await assetUse(orgId, "s1", "good");
  await assetUse(orgId, "s2", "flaky"); await assetUse(orgId, "s3", "flaky"); await toolError(orgId, "s3");

  const rc = await api(ctx, "/quality/rescore", { token: adminToken, method: "POST", body: { days: 30 } });
  assert.equal(rc.status, 201);
  assert.equal(rc.body.scored, 2, "one score per asset");

  const list = await api(ctx, "/quality/scores?subjectType=asset", { token: adminToken });
  assert.equal(list.status, 200);
  const byId = Object.fromEntries(list.body.map((r) => [r.subjectId, r]));
  assert.equal(byId["skill:good"].value, 100, "clean asset scores 100");
  assert.equal(byId["skill:flaky"].value, 50, "flaky asset scores 50 (1 of 2 sessions errored)");
  assert.equal(byId["skill:flaky"].evaluator, "rule:reliability@v1");
  assert.equal(byId["skill:flaky"].evidence.errorSessions, 1);
});

test("scores endpoint returns a subject's trend (append-only): two rescores → two rows, newest first", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  await assetUse(orgId, "s1", "good");
  await toolError(orgId, "sErr"); // error signal in the window so rescore actually scores (it now no-ops without it)
  await api(ctx, "/quality/rescore", { token: adminToken, method: "POST", body: {} });
  await api(ctx, "/quality/rescore", { token: adminToken, method: "POST", body: {} });
  const trend = await api(ctx, "/quality/scores?subjectType=asset&subjectId=skill:good", { token: adminToken });
  assert.equal(trend.status, 200);
  assert.equal(trend.body.length, 2, "append-only: each rescore is a snapshot");
  assert.ok(trend.body[0].ts >= trend.body[1].ts, "newest first");
});

test("session scoreboard recommendation is DYNAMIC — names the session's real failing + denied tools", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const q = (sql, r) => ctx.seq.query(sql, { replacements: r });
  // A judged session score (low) + that session's REAL signals: 2 Bash errors + 1 WebFetch denial.
  await q(`INSERT INTO quality_scores (id,org_id,subject_type,subject_id,session_id,score_type,value,rubric_id,rubric_version,evaluator,evidence,ts)
           VALUES (:id,:o,'session','sessX','sessX','score',40,'session_quality',1,'jev:systemone','{"turns":10}',now())`, { id: randomUUID(), o: orgId });
  await toolError(orgId, "sessX"); await toolError(orgId, "sessX");
  await q(`INSERT INTO approvals (id,org_id,session_id,status,tool_name,created_at) VALUES (:id,:o,'sessX','deny','WebFetch',now())`, { id: randomUUID(), o: orgId });

  const res = await api(ctx, "/quality/scores?subjectType=session", { token: adminToken });
  assert.equal(res.status, 200);
  const row = res.body.find((r) => r.subjectId === "sessX");
  assert.ok(row?.recommendation, "session row carries a recommendation");
  assert.match(row.recommendation.detail, /Bash/, "names the actual failing tool");
  assert.match(row.recommendation.detail, /WebFetch/, "names the actual denied tool");
  assert.doesNotMatch(row.recommendation.detail, /usually repeated/i, "not the static generic line");
});

test("quality/rescore + /quality/scores are org-admin only (member 403)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const memberTok = token(ctx, { userId: randomUUID(), orgId, role: "member", username: "member" });
  assert.equal((await api(ctx, "/quality/scores", { token: memberTok })).status, 403);
  assert.equal((await api(ctx, "/quality/rescore", { token: memberTok, method: "POST", body: {} })).status, 403);
});

test("persisted scores are org-scoped — one org never sees another's", async () => {
  const a = await seedOrgAdmin(ctx);
  const b = await seedOrgAdmin(ctx);
  await assetUse(a.orgId, "s1", "a-only"); await toolError(a.orgId, "sErrA"); // error signal so rescore scores
  await assetUse(b.orgId, "s9", "b-only"); await toolError(b.orgId, "sErrB");
  await api(ctx, "/quality/rescore", { token: a.adminToken, method: "POST", body: {} });
  await api(ctx, "/quality/rescore", { token: b.adminToken, method: "POST", body: {} });
  const aList = await api(ctx, "/quality/scores?subjectType=asset", { token: a.adminToken });
  assert.ok(aList.body.some((r) => r.subjectId === "skill:a-only"));
  assert.ok(!aList.body.some((r) => r.subjectId === "skill:b-only"), "org A never sees org B's scores");
});
