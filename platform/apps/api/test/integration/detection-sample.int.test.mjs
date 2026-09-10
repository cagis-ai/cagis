// Integration test — #3 masked detection samples, end to end against the REAL app + docker Postgres.
// Proves: (1) the OTEL body-audit path captures a REDACTED sample of the flagged content (secrets →
// CGS_ tokens, PII → masked) on the detection row — never the raw value; (2) the metadata-only hook path
// (/v1/dlp/event) leaves the sample null because the matched value never reaches the server; (3) the
// dashboard list surfaces the sample so a row-click detail can show it.
//
// Run: from platform/apps/api, app built (npm run build) + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/detection-sample.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { startTestApp, seedOrgAdmin, api } from "../helpers/harness.mjs";

let ctx;
before(async () => {
  ctx = await startTestApp();
  // DB_SYNC's sync() creates missing tables but never ALTERs an existing one, so a `detections` table
  // left over from an older run (before this column) would lack `sample`. Ensure it — mirrors prod's
  // additive migrate.sql. No-op on a freshly synced table that already has it.
  await ctx.seq.query("ALTER TABLE detections ADD COLUMN IF NOT EXISTS sample text");
});
after(async () => { await ctx?.close(); });

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// A provisioned agent with a KNOWN raw token (dlp + audit capabilities are default-on for a fresh org).
async function seedAgent(orgId, key) {
  const id = randomUUID();
  const username = key;
  const email = `${key}-${randomBytes(3).toString("hex")}@int.test`;
  const raw = "cagis_" + randomBytes(24).toString("hex");
  await ctx.seq.query(
    "INSERT INTO users (id,username,email,role,org_id,api_token_hash,created_at) VALUES (:id,:u,:e,'member',:o,:h,now())",
    { replacements: { id, u: username, e: email, o: orgId, h: sha256(raw) } },
  );
  // NOTE: the DLP record() paths store req.agent.username in the detection's user_email column (its
  // display identity for agent seats), so detections are keyed by `username`, not the email address.
  return { id, username, email, agentToken: raw };
}

const agentPost = (path, agentToken, body) =>
  fetch(ctx.url + path, {
    method: "POST",
    headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

// Build a minimal OTLP/logs payload whose single record's body carries `text`.
const otlpBody = (text, eventName = "claude_code.api_request") => ({
  resourceLogs: [{ scopeLogs: [{ logRecords: [{ eventName, body: { stringValue: text } }] }] }],
});

const RAW_AWS = "AKIAIOSFODNN7EXAMPLE";
const RAW_EMAIL = "alice.secret@example.com";

test("OTEL body-audit path stores a REDACTED sample (token for the secret, mask for PII) — never the raw value", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "agent");

  const text = `POST /v1/messages\n{"messages":[{"role":"user","content":"deploy with ${RAW_AWS} and email ${RAW_EMAIL}"}]}`;
  const res = await agentPost("/v1/otlp/v1/logs", agent.agentToken, otlpBody(text));
  assert.equal(res.status, 201, "OTLP ingest accepted");

  const list = await api(ctx, `/detections?pageSize=100`, { token: adminToken });
  assert.equal(list.status, 200);
  const rows = list.body.rows.filter((r) => r.userEmail === agent.username);
  assert.ok(rows.length >= 2, "both the secret and the PII detection were recorded");

  const aws = rows.find((r) => r.detector === "aws_key");
  const email = rows.find((r) => r.detector === "email");
  assert.ok(aws, "aws_key detection present");
  assert.ok(email, "email detection present");

  // The sample exists and is REDACTED — the raw secret/PII must be absent from it.
  assert.ok(aws.sample, "aws_key row carries a sample");
  assert.match(aws.sample, /CGS_[0-9a-f]{10}/, "secret is shown as a stable token");
  assert.ok(!aws.sample.includes(RAW_AWS), "the raw AWS key is NOT in the sample");
  assert.ok(!aws.sample.includes(RAW_EMAIL), "the raw email is NOT in the sample");
  assert.match(email.sample, /\*\*\*/, "PII appears masked in the sample");
  assert.ok(!email.sample.includes(RAW_EMAIL), "the raw email is NOT in the sample");
});

test("metadata-only hook path (/v1/dlp/event) records the detection with a NULL sample", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "agent2");

  // The hook sends only {detector,count} — the matched value never reaches the server, so there is
  // nothing to sample. The row must still be recorded (proof the detector fired), sample null.
  const res = await agentPost("/v1/dlp/event", agent.agentToken, {
    source: "prompt",
    action: "logged",
    dlp: [{ detector: "aws_key", count: 1 }],
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.recorded, 1);

  const list = await api(ctx, `/detections?pageSize=100&source=prompt`, { token: adminToken });
  const row = list.body.rows.find((r) => r.userEmail === agent.username && r.detector === "aws_key");
  assert.ok(row, "metadata-only detection recorded");
  assert.equal(row.sample, null, "no sample on the metadata-only path");
});
