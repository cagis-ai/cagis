// Integration test — Phase 1b Jev judge config + judging path against the REAL app + Postgres.
// Proves: (1) /quality/policy defaults OFF, round-trips enable/endpoint/sampleRate, the API key is
// WRITE-ONLY (never returned), https is required, org-admin only; (2) the judge is a no-op until enabled;
// (3) judgeSessions() over a seeded REDACTED session persists a session-quality score. The live TypeSafe
// call is NOT made — a fake evaluator is injected (the live call is verified at deploy, per the poller
// convention).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";
import { QualityService } from "../../dist/quality/quality.service.js";
import { DlpService } from "../../dist/dlp/dlp.service.js";
import { DETECTORS } from "../../dist/dlp/detectors.js";

let ctx;
before(async () => {
  ctx = await startTestApp();
  await ctx.seq.query("ALTER TABLE orgs ADD COLUMN IF NOT EXISTS quality_policy jsonb");
  await ctx.seq.query(`CREATE TABLE IF NOT EXISTS quality_scores (
    id text PRIMARY KEY, org_id uuid NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL,
    session_id text, score_type text NOT NULL, value numeric(6,2), value_text text, confidence numeric(5,4),
    rubric_id text, rubric_version integer, rationale text, evaluator text, evidence jsonb,
    ts timestamptz NOT NULL DEFAULT now(), expires_at timestamptz)`);
});
after(async () => { await ctx?.close(); });

test("quality/policy: defaults OFF; sets enable/endpoint/sampleRate; API key is WRITE-ONLY", async () => {
  const { adminToken } = await seedOrgAdmin(ctx);
  const def = await api(ctx, "/quality/policy", { token: adminToken });
  assert.equal(def.status, 200);
  assert.deepEqual(def.body, { enabled: false, endpoint: "", sampleRate: 1, retentionDays: 0, hasKey: false });

  const put = await api(ctx, "/quality/policy", { token: adminToken, method: "PUT", body: { enabled: true, endpoint: "https://api.typesafe.ai/v1/systemone", apiKey: "sk-ant-api01-secret", sampleRate: 0.5 } });
  assert.equal(put.status, 200);
  assert.equal(put.body.enabled, true);
  assert.equal(put.body.endpoint, "https://api.typesafe.ai/v1/systemone");
  assert.equal(put.body.sampleRate, 0.5);
  assert.equal(put.body.hasKey, true);
  assert.equal(put.body.apiKey, undefined, "the API key is NEVER returned");
  assert.equal(put.body.apiKeyEnc, undefined);

  const bad = await api(ctx, "/quality/policy", { token: adminToken, method: "PUT", body: { endpoint: "http://insecure" } });
  assert.equal(bad.status, 400, "endpoint must be https");
});

test("fail-closed: cannot enable the judge with no endpoint (no silent 'not-configured')", async () => {
  const { adminToken } = await seedOrgAdmin(ctx);
  // Enabling alone, with no endpoint ever set, must be rejected — not persisted as enabled+empty.
  const bad = await api(ctx, "/quality/policy", { token: adminToken, method: "PUT", body: { enabled: true } });
  assert.equal(bad.status, 400, "enabling without an endpoint is rejected");
  // Enabling WITH an endpoint in the same request is fine.
  const okRes = await api(ctx, "/quality/policy", { token: adminToken, method: "PUT", body: { enabled: true, endpoint: "https://api.typesafe.ai/v1/systemone" } });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.enabled, true);
  // …and you can't then clear the endpoint while still enabled.
  const clear = await api(ctx, "/quality/policy", { token: adminToken, method: "PUT", body: { endpoint: "" } });
  assert.equal(clear.status, 400, "cannot clear the endpoint while enabled");
});

test("quality/policy + /quality/judge are org-admin only (member 403)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const memberTok = token(ctx, { userId: randomUUID(), orgId, role: "member", username: "member" });
  assert.equal((await api(ctx, "/quality/policy", { token: memberTok })).status, 403);
  assert.equal((await api(ctx, "/quality/judge", { token: memberTok, method: "POST", body: {} })).status, 403);
});

test("judge is a no-op until enabled, then scores a seeded redacted session via the injected evaluator", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);

  // Off by default → skipped.
  const off = await api(ctx, "/quality/judge", { token: adminToken, method: "POST", body: {} });
  assert.equal(off.status, 201);
  assert.equal(off.body.skipped, "disabled");

  // Seed one REDACTED session in the forensic tier (encrypted at rest via storeBody).
  const dlp = ctx.app.get(DlpService);
  await dlp.storeBody(orgId, "dev@x.test", "transcript:request", "please fix the failing auth test", [], [], 30, "sessQ:m1", "sessQ");
  await dlp.storeBody(orgId, "dev@x.test", "transcript:response", "fixed it; the assertion was inverted", [], [], 30, "sessQ:m2", "sessQ");

  // Enable + judge with a FAKE evaluator (no live TypeSafe call).
  const quality = ctx.app.get(QualityService);
  await quality.setQualityPolicy(orgId, { enabled: true, endpoint: "https://api.typesafe.ai/v1/systemone", apiKey: "sk-x" });
  const fake = { name: "fake", evaluate: async () => ({ value: 80, valueText: null, confidence: 0.9, rationale: null, evaluator: "jev:test" }) };
  const res = await quality.judgeSessions(orgId, { days: 30 }, fake);
  assert.equal(res.judged, 1, "the one seeded session was judged");

  const scores = await api(ctx, "/quality/scores?subjectType=session", { token: adminToken });
  const row = scores.body.find((r) => r.subjectId === "sessQ");
  assert.ok(row, "a session-quality score was persisted");
  assert.equal(row.value, 80);
  assert.equal(row.evaluator, "jev:test");
  assert.equal(Number(row.confidence), 0.9);
});

test("when the judge errors on every session, the result is an actionable skip reason (not a silent judged:0)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const dlp = ctx.app.get(DlpService);
  await dlp.storeBody(orgId, "dev@x.test", "transcript:request", "fix the flaky test", [], [], 30, "sessErr:m1", "sessErr");

  const quality = ctx.app.get(QualityService);
  await quality.setQualityPolicy(orgId, { enabled: true, endpoint: "https://api.typesafe.ai/v1/systemone", apiKey: "sk-bad" });
  // A TypeSafe outage / bad key: the evaluator throws for every session (contract: `HTTP <status>`).
  const throwing = { name: "throwing", evaluate: async () => { throw new Error("HTTP 401"); } };
  const res = await quality.judgeSessions(orgId, { days: 30 }, throwing);
  assert.equal(res.judged, 0);
  assert.match(String(res.skipped), /error: HTTP 401/, "the failure is surfaced, not swallowed into a bare count");
});

test("the transcript the judge sends to Jev has PII + secrets fully TOKENIZED — no raw value or fragment egresses", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const dlp = ctx.app.get(DlpService);
  // Capture a body with real PII + a secret, using the built-in detector set (as production does).
  await dlp.storeBody(orgId, "dev@x.test", "transcript:request",
    "email the report to john.smith@acme.com and use key sk-abcdef0123456789XY", [], DETECTORS, 30, "sessPII:m1", "sessPII");
  // The judge assembles its Jev payload from exactly this — getSessionThread(withBodies).
  const thread = await dlp.getSessionThread(orgId, "sessPII", { withBodies: true });
  const egress = (thread.turns || []).map((t) => t.body || "").join("\n");
  assert.ok(!egress.includes("john.smith@acme.com"), "raw email never leaves");
  assert.ok(!egress.includes("john"), "not even a partial-mask PII fragment leaves");
  assert.ok(!egress.includes("sk-abcdef0123456789XY"), "raw secret never leaves");
  assert.ok(!egress.includes("***"), "no partial mask — PII is tokenized, not masked");
  assert.match(egress, /CGS_[0-9a-f]{10}/, "PII + secret are stable CGS_ tokens");
});
