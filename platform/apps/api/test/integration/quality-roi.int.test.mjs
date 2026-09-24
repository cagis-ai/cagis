// Integration test — GET /quality/roi against the REAL app + Postgres. Proves the exec ROI summary reads
// real, org-scoped governance + quality counts (risky actions blocked/escalated from approvals, DLP
// detections SUM(count), threat findings, session health) and produces the directional value estimate.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

let ctx;
before(async () => {
  ctx = await startTestApp();
  await ctx.seq.query(`CREATE TABLE IF NOT EXISTS quality_scores (
    id text PRIMARY KEY, org_id uuid NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL,
    session_id text, score_type text NOT NULL, value numeric(6,2), value_text text, confidence numeric(5,4),
    rubric_id text, rubric_version integer, rationale text, evaluator text, evidence jsonb,
    ts timestamptz NOT NULL DEFAULT now(), expires_at timestamptz)`);
});
after(async () => { await ctx?.close(); });

test("GET /quality/roi: real governance + quality counts + a directional hours estimate", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const q = (sql, replacements) => ctx.seq.query(sql, { replacements });
  // Governance in the CURRENT window (now): 2 blocked (deny), 1 escalated (ask), across sessions s1/s2/s3.
  await q(`INSERT INTO approvals (id, org_id, session_id, status, created_at) VALUES (:id,:org,'s1','deny', now())`, { id: randomUUID(), org: orgId });
  await q(`INSERT INTO approvals (id, org_id, session_id, status, created_at) VALUES (:id,:org,'s2','deny', now())`, { id: randomUUID(), org: orgId });
  await q(`INSERT INTO approvals (id, org_id, session_id, status, created_at) VALUES (:id,:org,'s3','ask',  now())`, { id: randomUUID(), org: orgId });
  // A tool error in s1 → s1 is a rough session; s3 (only an ask, no deny/error) is clean.
  await q(`INSERT INTO tool_outcomes (id, org_id, tool_name, outcome, session_id, ts) VALUES (:id,:org,'Bash','error','s1', now())`, { id: randomUUID(), org: orgId });
  // DLP detections: 3 redacted + 2 masked = 5 auto-redacted; 4 merely logged (report-only). So all
  // detections SUM(count) = 9, but only 5 count as auto-handled redactions.
  await q(`INSERT INTO detections (id, org_id, ts, detector, action, count) VALUES (:id,:org, now(),'aws_key','redact',3)`, { id: randomUUID(), org: orgId });
  await q(`INSERT INTO detections (id, org_id, ts, detector, action, count) VALUES (:id,:org, now(),'email','mask',2)`, { id: randomUUID(), org: orgId });
  await q(`INSERT INTO detections (id, org_id, ts, detector, action, count) VALUES (:id,:org, now(),'phone','logged',4)`, { id: randomUUID(), org: orgId });
  // Threat findings: one injection + one mcp → COUNT(*) = 2.
  await q(`INSERT INTO security_findings (id, org_id, ts, kind, count) VALUES (:id,:org, now(),'injection',1)`, { id: randomUUID(), org: orgId });
  await q(`INSERT INTO security_findings (id, org_id, ts, kind, count) VALUES (:id,:org, now(),'mcp',1)`, { id: randomUUID(), org: orgId });

  const res = await api(ctx, "/quality/roi?days=30", { token: adminToken });
  assert.equal(res.status, 200);
  const h = res.body.headline, v = res.body.estimatedValue;
  assert.equal(h.deniedActions, 2, "risky actions blocked");
  assert.equal(h.escalatedActions, 1, "escalated for review");
  assert.equal(h.dlpDetections, 9, "SUM of ALL DLP match counts (3+2+4)");
  assert.equal(h.dlpRedactions, 5, "only the auto-redacted subset (redact 3 + mask 2)");
  assert.equal(h.threats, 2, "injection + mcp findings");
  assert.equal(h.sessions, 3);
  assert.equal(h.sessionHealth, 33, "1 of 3 sessions clean");
  // Only machine-resolved events are monetized: 2 denied + 5 redacted = 7 (NOT the escalation, the logged
  // detections, or the threats).
  assert.equal(v.autoHandledEvents, 7);
  assert.equal(v.estGovernanceHoursSaved, 0.6, "7 events × 5 min / 60, round1");
  assert.equal(v.directional, true);
  // No prior-window data → no invented trend/savings.
  assert.equal(h.sessionHealthTrendPts, null);
  assert.equal(v.reworkSessionsAvoided, 0);
});

test("GET /quality/roi is org-admin only (member 403)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const memberTok = token(ctx, { userId: randomUUID(), orgId, role: "member", username: "member" });
  assert.equal((await api(ctx, "/quality/roi", { token: memberTok })).status, 403);
});
