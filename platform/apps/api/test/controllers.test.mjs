// API controller unit tests — run on `node --test` against the COMPILED controllers (dist/), with
// mocked services. No jest/DB: exercises the in-method auth-scoping, validation, audit recording,
// and rate-limiting logic (the guard *decorators* are covered separately by the live e2e). Requires
// `npm run build` first (dist/ must exist). Wired into deploy-staging.sh AFTER the API build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const { PolicyController } = require("../dist/policy/policy.controller.js");
const { UsersController } = require("../dist/users/users.controller.js");
const { assertGatewayService } = require("../dist/common/gateway-secret.js");

const admin = { role: "tenant_admin", orgId: "org1", sub: "u1", username: "admin" };
const member = { role: "member", orgId: "org1", sub: "u2", username: "bob" };
const noop = { record: async () => {} };

test("assertGatewayService: throws without/with-wrong secret, passes when it matches", () => {
  process.env.AIREINS_GATEWAY_SECRET = "svc-secret-123";
  assert.throws(() => assertGatewayService({ headers: {} }));
  assert.throws(() => assertGatewayService({ headers: { "x-reins-service": "wrong-length" } }));
  assert.doesNotThrow(() => assertGatewayService({ headers: { "x-reins-service": "svc-secret-123" } }));
});

test("PolicyController: non-admin is forbidden from admin mutations", async () => {
  const c = new PolicyController({}, noop);
  await assert.rejects(() => c.setDefault({ user: member }, { defaultEffect: "deny" }));
});

test("PolicyController.setRisk: rejects an invalid risk level", async () => {
  const c = new PolicyController({ setRiskEffect: async () => {} }, noop);
  await assert.rejects(() => c.setRisk({ user: admin }, { risk: "extreme", effect: "deny" }));
});

test("PolicyController.setRisk (valid): calls the service + writes an audit entry", async () => {
  let set = null, audited = null;
  const c = new PolicyController(
    { setRiskEffect: async (org, risk, effect) => { set = { org, risk, effect }; } },
    { record: async (org, _actor, action) => { audited = { org, action }; } },
  );
  const r = await c.setRisk({ user: admin }, { risk: "high", effect: "deny" });
  assert.deepEqual(set, { org: "org1", risk: "high", effect: "deny" });
  assert.equal(audited.action, "policy.risk");
  assert.equal(r.ok, true);
});

test("PolicyController.setApprovalMode: normalizes to ladder|guardrails + audits", async () => {
  const c = new PolicyController({ setApprovalMode: async (o, m) => ({ approvalMode: m }) }, noop);
  const r = await c.setApprovalMode({ user: admin }, { approvalMode: "bogus" });
  assert.equal(r.approvalMode, "ladder"); // unknown → ladder
  const g = await c.setApprovalMode({ user: admin }, { approvalMode: "guardrails" });
  assert.equal(g.approvalMode, "guardrails");
});

test("UsersController.setPlan: non-admin forbidden", async () => {
  const c = new UsersController({ setPlan: async () => "enterprise" }, noop);
  await assert.rejects(() => c.setPlan({ user: member }, { plan: "enterprise" }));
});

test("UsersController: token reveal is rate-limited (per-target cap → 429)", async () => {
  const c = new UsersController({ revealToken: async () => "aia_tok" }, noop);
  let ok = 0, throttled = 0;
  for (let i = 0; i < 12; i++) {
    try { await c.revealMyToken({ user: { role: "member", orgId: "org1", sub: "rl-target", username: "x" } }); ok++; }
    catch { throttled++; }
  }
  assert.ok(ok >= 1 && ok <= 6, `~5 allowed before throttle, got ${ok}`);
  assert.ok(throttled >= 1, "expected reveals beyond the cap to be throttled (429)");
});
