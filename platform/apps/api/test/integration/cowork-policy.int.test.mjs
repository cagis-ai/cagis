// Integration test — Cowork transcript-capture policy + connector wiring, against the REAL app + Postgres.
// Proves: (1) /cowork/policy defaults OFF and round-trips enable/retention/captureLocal with clamping;
// (2) it is org-admin only (a member is 403); (3) it is org-scoped; (4) the cowork_transcripts connector
// is Enterprise-gated (Team plan → 400) and creatable on an Enterprise org. The live Anthropic fetch is
// out of scope here (needs a real Compliance Access Key) — the poller logic is unit-tested separately.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis CAGIS_DEV=1 node --test test/integration/cowork-policy.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

let ctx;
before(async () => {
  ctx = await startTestApp();
  await ctx.seq.query("ALTER TABLE orgs ADD COLUMN IF NOT EXISTS cowork_policy jsonb");
});
after(async () => { await ctx?.close(); });

test("cowork/policy defaults OFF for a fresh org", async () => {
  const { adminToken } = await seedOrgAdmin(ctx);
  const r = await api(ctx, "/cowork/policy", { token: adminToken });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { enabled: false, retentionDays: 30, captureLocal: false });
});

test("cowork/policy round-trips enable + captureLocal + retention, with clamping", async () => {
  const { adminToken } = await seedOrgAdmin(ctx);
  const put = await api(ctx, "/cowork/policy", { token: adminToken, method: "PUT", body: { enabled: true, captureLocal: true, retentionDays: 9999 } });
  assert.equal(put.status, 200);
  assert.deepEqual(put.body, { enabled: true, retentionDays: 365, captureLocal: true }, "retentionDays clamped to 365");
  const get = await api(ctx, "/cowork/policy", { token: adminToken });
  assert.deepEqual(get.body, { enabled: true, retentionDays: 365, captureLocal: true });
  // partial update leaves other fields intact
  const off = await api(ctx, "/cowork/policy", { token: adminToken, method: "PUT", body: { enabled: false } });
  assert.deepEqual(off.body, { enabled: false, retentionDays: 365, captureLocal: true });
});

test("cowork/policy is org-admin only — a member is forbidden", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const memberTok = token(ctx, { userId: randomUUID(), orgId, role: "member", username: "member" });
  const get = await api(ctx, "/cowork/policy", { token: memberTok });
  assert.equal(get.status, 403, "a member cannot read the capture policy");
  const put = await api(ctx, "/cowork/policy", { token: memberTok, method: "PUT", body: { enabled: true } });
  assert.equal(put.status, 403, "a member cannot change the capture policy");
});

test("cowork/policy is org-scoped — one org's setting never affects another", async () => {
  const a = await seedOrgAdmin(ctx);
  const b = await seedOrgAdmin(ctx);
  await api(ctx, "/cowork/policy", { token: a.adminToken, method: "PUT", body: { enabled: true, retentionDays: 7 } });
  const bView = await api(ctx, "/cowork/policy", { token: b.adminToken });
  assert.deepEqual(bView.body, { enabled: false, retentionDays: 30, captureLocal: false }, "org B unaffected");
});

test("cowork_transcripts connector is Enterprise-gated (Team → 400) and creatable on Enterprise", async () => {
  const team = await seedOrgAdmin(ctx, { plan: "team" });
  const denied = await api(ctx, "/connectors", { token: team.adminToken, method: "POST", body: { type: "cowork_transcripts", apiKey: "sk-ant-api01-teamtest" } });
  assert.equal(denied.status, 400, "Team plan cannot create the Enterprise-only cowork_transcripts connector");

  const ent = await seedOrgAdmin(ctx, { plan: "enterprise" });
  const ok = await api(ctx, "/connectors", { token: ent.adminToken, method: "POST", body: { type: "cowork_transcripts", apiKey: "sk-ant-api01-enttest" } });
  assert.equal(ok.status, 201, "Enterprise plan can create the connector");
  assert.equal(ok.body.type, "cowork_transcripts");
  const list = await api(ctx, "/connectors", { token: ent.adminToken });
  assert.ok(list.body.some((c) => c.type === "cowork_transcripts"), "connector appears in the list");
});
