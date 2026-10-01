// Integration test — email DLP allowlist, end to end against the REAL app + docker Postgres.
// Proves: (1) an admin can PUT/GET the org's email allowlist (domains + addresses), with validation +
// normalization; (2) the agent policy endpoint (/v1/dlp/policy) serves the allowlist to the hooks;
// (3) the server-side forensic scan honors it — an allowlisted internal email is NOT recorded as a PII
// detection, while an external address on the same body still is; (4) the allowlist is org-scoped.
//
// Run: from platform/apps/api, app built (npm run build) + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/dlp-allowlist.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { startTestApp, seedOrgAdmin, api } from "../helpers/harness.mjs";

let ctx;
before(async () => {
  ctx = await startTestApp();
  // DB_SYNC creates missing tables but never ALTERs an existing one — ensure the additive column exists
  // (mirrors prod's migrate.sql). No-op on a freshly synced orgs table that already has it.
  await ctx.seq.query("ALTER TABLE orgs ADD COLUMN IF NOT EXISTS dlp_allowlist jsonb");
});
after(async () => { await ctx?.close(); });

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

async function seedAgent(orgId, key) {
  const id = randomUUID();
  const username = key;
  const email = `${key}-${randomBytes(3).toString("hex")}@int.test`;
  const raw = "cagis_" + randomBytes(24).toString("hex");
  await ctx.seq.query(
    "INSERT INTO users (id,username,email,role,org_id,api_token_hash,created_at) VALUES (:id,:u,:e,'member',:o,:h,now())",
    { replacements: { id, u: username, e: email, o: orgId, h: sha256(raw) } },
  );
  return { id, username, email, agentToken: raw };
}

const agentPost = (path, agentToken, body) =>
  fetch(ctx.url + path, {
    method: "POST",
    headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const otlpBody = (text, eventName = "claude_code.api_request") => ({
  resourceLogs: [{ scopeLogs: [{ logRecords: [{ eventName, body: { stringValue: text } }] }] }],
});

test("admin sets + reads the email allowlist; input is normalized (trim/@/case, dedupe)", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);

  const empty = await api(ctx, "/dlp/allowlist", { token: adminToken });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { domains: [], addresses: [] }, "a fresh org allowlists nothing");

  const put = await api(ctx, "/dlp/allowlist", {
    token: adminToken, method: "PUT",
    body: { domains: ["  @Astrolabs.COM ", "astrolabs.com", "eng.acme.io"], addresses: ["CEO@Partner.com"] },
  });
  assert.equal(put.status, 200);
  assert.deepEqual(put.body.allowlist.domains, ["astrolabs.com", "eng.acme.io"], "normalized + de-duped");
  assert.deepEqual(put.body.allowlist.addresses, ["ceo@partner.com"], "address lowercased");

  const get = await api(ctx, "/dlp/allowlist", { token: adminToken });
  assert.deepEqual(get.body, { domains: ["astrolabs.com", "eng.acme.io"], addresses: ["ceo@partner.com"] });
});

test("admin allowlist rejects malformed domains/addresses (fail loud, never widen silently)", async () => {
  const { adminToken } = await seedOrgAdmin(ctx);
  const badDomain = await api(ctx, "/dlp/allowlist", { token: adminToken, method: "PUT", body: { domains: ["not a domain"] } });
  assert.equal(badDomain.status, 400, "a bad domain is rejected");
  const badAddr = await api(ctx, "/dlp/allowlist", { token: adminToken, method: "PUT", body: { addresses: ["nope"] } });
  assert.equal(badAddr.status, 400, "a bad address is rejected");
});

test("agent policy endpoint (/v1/dlp/policy) serves the allowlist to the hooks", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "agent");
  await api(ctx, "/dlp/allowlist", { token: adminToken, method: "PUT", body: { domains: ["astrolabs.com"] } });

  const policy = await agentPost("/v1/dlp/policy", agent.agentToken, {});
  assert.equal(policy.status, 201);
  assert.deepEqual(policy.body.allowlist, { domains: ["astrolabs.com"], addresses: [] }, "hooks receive the org allowlist");
  assert.ok(policy.body.overrides && Array.isArray(policy.body.customDetectors), "existing policy fields still present");
});

test("server forensic scan honors the allowlist — internal email NOT flagged, external still flagged", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "agent");
  await api(ctx, "/dlp/allowlist", { token: adminToken, method: "PUT", body: { domains: ["astrolabs.com"] } });

  const text = `contact dinesh@astrolabs.com and outsider@gmail.com`;
  const res = await agentPost("/v1/otlp/v1/logs", agent.agentToken, otlpBody(text));
  assert.equal(res.status, 201, "OTLP ingest accepted");

  const list = await api(ctx, `/detections?pageSize=100`, { token: adminToken });
  const emailRows = list.body.rows.filter((r) => r.userEmail === agent.username && r.detector === "email");
  assert.equal(emailRows.length, 1, "exactly one email detection row was recorded (the external one)");
  // Only ONE email match survived the allowlist (the external gmail address), not two.
  assert.equal(emailRows[0].count, 1, "only the external address counted; the internal one was allowlisted");
  // The operator sample must NOT mask the allowlisted internal email (the reported "arsa***om" symptom):
  // it stays cleartext, while the external address is still masked.
  assert.ok(emailRows[0].sample, "detection row carries a redacted sample");
  assert.ok(emailRows[0].sample.includes("dinesh@astrolabs.com"), "internal (allowlisted) email shows cleartext in the sample — not flagged");
  assert.ok(!emailRows[0].sample.includes("outsider@gmail.com"), "the external email is still masked in the sample");
});

test("allowlist is org-scoped — one org's allowlist never affects another", async () => {
  const a = await seedOrgAdmin(ctx);
  const b = await seedOrgAdmin(ctx);
  await api(ctx, "/dlp/allowlist", { token: a.adminToken, method: "PUT", body: { domains: ["astrolabs.com"] } });

  const bView = await api(ctx, "/dlp/allowlist", { token: b.adminToken });
  assert.deepEqual(bView.body, { domains: [], addresses: [] }, "org B is unaffected by org A's allowlist");

  const agentB = await seedAgent(b.orgId, "agentB");
  const res = await agentPost("/v1/otlp/v1/logs", agentB.agentToken, otlpBody("mail dinesh@astrolabs.com"));
  assert.equal(res.status, 201);
  const list = await api(ctx, `/detections?pageSize=100`, { token: b.adminToken });
  const row = list.body.rows.find((r) => r.userEmail === agentB.username && r.detector === "email");
  assert.ok(row, "org B still flags that email because ITS allowlist is empty");
});
