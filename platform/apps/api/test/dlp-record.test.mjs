// Unit tests for DlpService.record — the single writer of `detections` rows — against the COMPILED service
// (dist/) with mocked models + webhooks. Focus: `source`/`channel` stay the SURFACE (prompt / output / a
// tool name), the reporting agent id goes to its own `agent` column, the sample is bounded, and the
// pii.detected webhook carries metadata only (+ the agent).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DlpService } = require("../dist/dlp/dlp.service.js");

function mk() {
  const created = [];
  const delivered = [];
  const detections = { bulkCreate: async (rows) => { created.push(...rows); } };
  const webhooks = { deliver: async (...a) => { delivered.push(a); } };
  return { svc: new DlpService(detections, {}, {}, webhooks), created, delivered };
}

test("record: writes the agent id to its own column; source/channel remain the surface", async () => {
  const { svc, created, delivered } = mk();
  await svc.record("o1", "prompt", "alice", [{ detector: "aws_key", count: 2 }, { detector: "email", count: 1 }], "logged", null, "cursor");
  assert.equal(created.length, 2);
  for (const r of created) {
    assert.equal(r.agent, "cursor");
    assert.equal(r.source, "prompt");
    assert.equal(r.channel, "prompt");
    assert.equal(r.orgId, "o1");
    assert.equal(r.userEmail, "alice");
    assert.equal(r.sample, null);
  }
  const [org, evt, payload] = delivered[0];
  assert.equal(org, "o1");
  assert.equal(evt, "pii.detected");
  assert.equal(payload.agent, "cursor");
  assert.equal(payload.source, "prompt");
  assert.deepEqual(payload.detectors, [{ detector: "aws_key", count: 2 }, { detector: "email", count: 1 }]);
});

test("record: no agent given (OTLP / transcript surfaces) → agent null and no agent key in the webhook", async () => {
  const { svc, created, delivered } = mk();
  await svc.record("o1", "otel:request", null, [{ detector: "aws_key", count: 1 }], "logged", "redacted …");
  assert.equal(created[0].agent, null);
  assert.equal(created[0].sample, "redacted …");
  assert.equal("agent" in delivered[0][2], false);
});

test("record: the sample is bounded; empty hits write nothing and emit nothing", async () => {
  const { svc, created, delivered } = mk();
  await svc.record("o1", "Bash", "bob", [{ detector: "email", count: 1 }], "escalated", "s".repeat(1000), "codex");
  assert.equal(created[0].sample.length, 280);
  assert.equal(created[0].action, "escalated");
  await svc.record("o1", "Bash", "bob", [], "logged", null, "codex");
  assert.equal(created.length, 1);
  assert.equal(delivered.length, 1);
});
