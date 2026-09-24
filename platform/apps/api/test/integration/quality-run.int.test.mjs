// Integration test — POST /quality/run: the single entry point an external cron hits to refresh ALL
// quality scores for an org (deterministic rescore + Jev judge + GitHub sync). Matches the codebase's
// connector-sync model (org-admin, opt-in pieces no-op when disabled, best-effort — one job failing
// never blocks the others). There is no in-process scheduler by design; this endpoint is what a cron drives.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

let ctx;
before(async () => {
  ctx = await startTestApp();
  await ctx.seq.query("ALTER TABLE orgs ADD COLUMN IF NOT EXISTS quality_policy jsonb");
  await ctx.seq.query("ALTER TABLE orgs ADD COLUMN IF NOT EXISTS github_policy jsonb");
  await ctx.seq.query(`CREATE TABLE IF NOT EXISTS quality_scores (
    id text PRIMARY KEY, org_id uuid NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL,
    session_id text, score_type text NOT NULL, value numeric(6,2), value_text text, confidence numeric(5,4),
    rubric_id text, rubric_version integer, rationale text, evaluator text, evidence jsonb,
    ts timestamptz NOT NULL DEFAULT now(), expires_at timestamptz)`);
});
after(async () => { await ctx?.close(); });

test("POST /quality/run: runs rescore always; judge + github no-op (skipped:disabled) when unconfigured; best-effort", async () => {
  const { adminToken } = await seedOrgAdmin(ctx);
  const res = await api(ctx, "/quality/run", { token: adminToken, method: "POST", body: { days: 30 } });
  assert.equal(res.status, 201);
  assert.ok(res.body.rescore, "rescore always runs (deterministic)");
  assert.equal(typeof res.body.rescore.scored, "number");
  assert.equal(res.body.judge.skipped, "disabled", "judge off by default");
  assert.equal(res.body.github.skipped, "disabled", "github off by default");
  assert.deepEqual(res.body.errors, [], "nothing errored");
});

test("POST /quality/run is org-admin only (member 403)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const memberTok = token(ctx, { userId: randomUUID(), orgId, role: "member", username: "member" });
  assert.equal((await api(ctx, "/quality/run", { token: memberTok, method: "POST", body: {} })).status, 403);
});
