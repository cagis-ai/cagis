// Integration test — raw-body OTLP audit ingest must accept REAL Claude Code bodies (routinely >100KB,
// often >1MB). Regression guard for the 413 bug: the global express JSON parser is 100kb, so before the
// per-route override (main.ts mounts json({limit:"8mb"}) on /v1/otlp BEFORE the global parser) every
// realistic raw body was rejected in middleware, otlpLogs never ran, and Forensic Review stayed empty even
// though small hook payloads (agent_sessions, asset_usage) kept flowing. Proves a >100KB flagged body is
// accepted AND retained (an audit_bodies row is written).
//
// Run: from platform/apps/api, app built (npm run build) + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/otlp-large-body.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { startTestApp, seedOrgAdmin } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

async function seedAgent(orgId, key) {
  const id = randomUUID();
  const raw = "cagis_" + randomBytes(24).toString("hex");
  await ctx.seq.query(
    "INSERT INTO users (id,username,email,role,org_id,api_token_hash,created_at) VALUES (:id,:u,:e,'member',:o,:h,now())",
    { replacements: { id, u: key, e: `${key}@int.test`, o: orgId, h: sha256(raw) } },
  );
  return { id, username: key, agentToken: raw };
}
const otlpBody = (text, eventName = "claude_code.api_request") => ({
  resourceLogs: [{ scopeLogs: [{ logRecords: [{ eventName, body: { stringValue: text } }] }] }],
});
const agentPost = (path, agentToken, body) =>
  fetch(ctx.url + path, {
    method: "POST",
    headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const RAW_AWS = "AKIAIOSFODNN7EXAMPLE";

test("a >100KB raw OTLP body is accepted (not 413) and a flagged body is retained to audit_bodies", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "bigagent");

  // ~180KB — comfortably past the global 100kb parser limit — with a real secret so it is flagged and, under
  // the default 'flagged' capture mode, retained. Before the per-route 8mb parser this POST 413'd in
  // middleware and no row was ever written.
  const padding = "lorem ipsum ".repeat(16 * 1024); // ~180KB
  const text = `POST /v1/messages\n{"messages":[{"role":"user","content":"deploy with ${RAW_AWS} — ${padding}"}]}`;
  assert.ok(Buffer.byteLength(text) > 150 * 1024, "fixture body is >150KB (exceeds the 100kb global limit)");

  const res = await agentPost("/v1/otlp/v1/logs", agent.agentToken, otlpBody(text));
  assert.equal(res.status, 201, "large OTLP ingest accepted (would be 413 before the per-route parser)");

  const [rows] = await ctx.seq.query("SELECT count(*)::int c FROM audit_bodies WHERE org_id=:o", { replacements: { o: orgId } });
  assert.ok(Number(rows[0].c) >= 1, "the flagged >100KB body was retained as an audit_bodies row");
});

test("a small OTLP body still works (regression: the override did not break the normal path)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "smallagent");
  const res = await agentPost("/v1/otlp/v1/logs", agent.agentToken, otlpBody(`hello ${RAW_AWS}`));
  assert.equal(res.status, 201, "small OTLP ingest still accepted");
  const [rows] = await ctx.seq.query("SELECT count(*)::int c FROM audit_bodies WHERE org_id=:o", { replacements: { o: orgId } });
  assert.ok(Number(rows[0].c) >= 1, "small flagged body retained too");
});

// Build a multi-record OTLP/logs batch from [eventName, text] pairs.
const otlpBatch = (records) => ({
  resourceLogs: [{ scopeLogs: [{ logRecords: records.map(([eventName, text]) => ({ eventName, body: { stringValue: text } })) }] }],
});

test("Capture=All retains only real API bodies (labeled request/response), not telemetry events", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, "capallagent");
  await ctx.seq.query("UPDATE orgs SET forensics_policy='{\"mode\":\"all\"}' WHERE id=:o", { replacements: { o: orgId } });

  // A realistic mix: one request body, one response body, and three telemetry events (the flood). None
  // carry a secret, so retention is driven purely by mode=all + isApiBody — the telemetry events must drop.
  const res = await agentPost("/v1/otlp/v1/logs", agent.agentToken, otlpBatch([
    ["claude_code.api_request", '{"model":"claude","messages":[{"role":"user","content":"hi"}]}'],
    ["claude_code.api_response", '{"stop_reason":"end_turn","output_tokens":5,"content":[]}'],
    ["claude_code.internal_error", "AxiosError ERR_BAD_REQUEST"],
    ["claude_code.hook_registered", "PostToolUse command userSettings"],
    ["claude_code.user_prompt", "reply with just: ok"],
  ]));
  assert.equal(res.status, 201);

  const [rows] = await ctx.seq.query("SELECT surface FROM audit_bodies WHERE org_id=:o", { replacements: { o: orgId } });
  const surfaces = rows.map((r) => r.surface).sort();
  assert.deepEqual(surfaces, ["otel:request", "otel:response"],
    "only the 2 API bodies retained + correctly labeled; internal_error/hook_registered/user_prompt dropped");
});
