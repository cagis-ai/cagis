// PolicyController unit tests — run on `node --test` against the COMPILED controller (dist/), with
// mocked PolicyService + AuditService. Exercises the in-handler authz (isOrgAdmin), org resolution
// (resolveOrg), input validation/coercion, delegation args, and audit recording. Nest guard
// decorators are NOT run here (methods are called directly), so we assert the in-method checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const { PolicyController } = require("../dist/policy/policy.controller.js");

const admin = { role: "tenant_admin", orgId: "org1", sub: "u1", username: "admin" };
const superAdmin = { role: "super_admin", orgId: "org0", sub: "s1", username: "root" };
const member = { role: "member", orgId: "org1", sub: "u2", username: "bob" };
const noOrgAdmin = { role: "tenant_admin", orgId: null, sub: "u3", username: "orphan" };

// Records every audit.record(...) call for assertion.
function auditSpy() {
  const calls = [];
  return {
    calls,
    svc: { record: async (org, actor, action, target, meta) => { calls.push({ org, actor, action, target, meta }); } },
  };
}

// ---------- get ----------
test("get: delegates with the caller's org (happy path)", async () => {
  let gotOrg = null;
  const c = new PolicyController({ get: async (org) => { gotOrg = org; return { defaultEffect: "ask" }; } }, noopAudit());
  const r = await c.get({ user: admin });
  assert.equal(gotOrg, "org1");
  assert.deepEqual(r, { defaultEffect: "ask" });
});

test("get: non-admin member is forbidden", () => {
  // get() is synchronous (returns the service promise) — the orgId guard throws before that.
  const c = new PolicyController({ get: async () => ({}) }, noopAudit());
  assert.throws(() => c.get({ user: member }), /Forbidden/);
});

test("get: super admin may target another org via ?org=", async () => {
  let gotOrg = null;
  const c = new PolicyController({ get: async (org) => { gotOrg = org; return {}; } }, noopAudit());
  await c.get({ user: superAdmin }, "orgX");
  assert.equal(gotOrg, "orgX");
});

test("get: admin with no resolvable org → BadRequest 'org required'", () => {
  const c = new PolicyController({ get: async () => ({}) }, noopAudit());
  assert.throws(() => c.get({ user: noOrgAdmin }), /org required/);
});

test("get: tenant admin cannot escape own org even if ?org= is passed", async () => {
  let gotOrg = null;
  const c = new PolicyController({ get: async (org) => { gotOrg = org; return {}; } }, noopAudit());
  await c.get({ user: admin }, "someone-elses-org");
  assert.equal(gotOrg, "org1", "tenant admin is locked to their own org");
});

// ---------- snapshot ----------
test("snapshot: returns the snapshot for a hash", async () => {
  let args = null;
  const c = new PolicyController(
    { getSnapshot: async (org, hash) => { args = { org, hash }; return { hash, rules: [] }; } },
    noopAudit(),
  );
  const r = await c.snapshot({ user: admin }, "abc123");
  assert.deepEqual(args, { org: "org1", hash: "abc123" });
  assert.deepEqual(r, { hash: "abc123", rules: [] });
});

test("snapshot: coerces a missing hash to empty string", async () => {
  let gotHash = null;
  const c = new PolicyController(
    { getSnapshot: async (_org, hash) => { gotHash = hash; return { ok: 1 }; } },
    noopAudit(),
  );
  await c.snapshot({ user: admin }, undefined);
  assert.equal(gotHash, "");
});

test("snapshot: unknown hash → BadRequest", async () => {
  const c = new PolicyController({ getSnapshot: async () => null }, noopAudit());
  await assert.rejects(() => c.snapshot({ user: admin }, "nope"), /no policy snapshot/);
});

test("snapshot: non-admin forbidden", async () => {
  const c = new PolicyController({ getSnapshot: async () => ({}) }, noopAudit());
  await assert.rejects(() => c.snapshot({ user: member }, "h"), /Forbidden/);
});

// ---------- add rule ----------
test("add: delegates rule + audits policy.rule.add with tool/effect metadata", async () => {
  let ruleArgs = null;
  const a = auditSpy();
  const c = new PolicyController(
    { addRule: async (org, b) => { ruleArgs = { org, b }; return "rule-1"; } },
    a.svc,
  );
  const body = { toolPattern: "Bash*", effect: "deny", riskEffects: { high: "deny" } };
  const r = await c.add({ user: admin }, body);
  assert.deepEqual(r, { id: "rule-1" });
  assert.equal(ruleArgs.org, "org1");
  assert.deepEqual(ruleArgs.b, body);
  assert.equal(a.calls.length, 1);
  assert.equal(a.calls[0].action, "policy.rule.add");
  assert.equal(a.calls[0].target, "rule-1");
  assert.deepEqual(a.calls[0].meta, { toolPattern: "Bash*", effect: "deny", riskEffects: { high: "deny" } });
  assert.deepEqual(a.calls[0].actor, { id: "u1", username: "admin" });
});

test("add: passes org from body for a super admin", async () => {
  let gotOrg = null;
  const c = new PolicyController({ addRule: async (org) => { gotOrg = org; return "id"; } }, noopAudit());
  await c.add({ user: superAdmin }, { org: "target-org", toolPattern: "x" });
  assert.equal(gotOrg, "target-org");
});

test("add: null body still delegates (defaults to {})", async () => {
  let gotB = "unset";
  const c = new PolicyController({ addRule: async (_org, b) => { gotB = b; return "id"; } }, noopAudit());
  const r = await c.add({ user: admin }, null);
  assert.deepEqual(gotB, {});
  assert.deepEqual(r, { id: "id" });
});

test("add: non-admin forbidden (no rule created)", async () => {
  let called = false;
  const c = new PolicyController({ addRule: async () => { called = true; return "x"; } }, noopAudit());
  await assert.rejects(() => c.add({ user: member }, { toolPattern: "x" }), /Forbidden/);
  assert.equal(called, false);
});

// ---------- patch rule ----------
test("patch: updates + audits changed field keys (excluding org)", async () => {
  let upd = null;
  const a = auditSpy();
  const c = new PolicyController(
    { updateRule: async (org, id, b) => { upd = { org, id, b }; } },
    a.svc,
  );
  const r = await c.patch({ user: admin }, "rule-9", { org: "org1", effect: "allow", note: "x" });
  assert.deepEqual(r, { ok: true });
  assert.equal(upd.org, "org1");
  assert.equal(upd.id, "rule-9");
  assert.equal(a.calls[0].action, "policy.rule.update");
  assert.equal(a.calls[0].target, "rule-9");
  assert.deepEqual(a.calls[0].meta.fields.sort(), ["effect", "note"]);
});

test("patch: non-admin forbidden", async () => {
  const c = new PolicyController({ updateRule: async () => {} }, noopAudit());
  await assert.rejects(() => c.patch({ user: member }, "id", { effect: "allow" }), /Forbidden/);
});

// ---------- delete rule ----------
test("del: deletes + audits policy.rule.delete", async () => {
  let delArgs = null;
  const a = auditSpy();
  const c = new PolicyController({ deleteRule: async (org, id) => { delArgs = { org, id }; } }, a.svc);
  const r = await c.del({ user: admin }, "rule-3");
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(delArgs, { org: "org1", id: "rule-3" });
  assert.equal(a.calls[0].action, "policy.rule.delete");
  assert.equal(a.calls[0].target, "rule-3");
});

test("del: non-admin forbidden", async () => {
  const c = new PolicyController({ deleteRule: async () => {} }, noopAudit());
  await assert.rejects(() => c.del({ user: member }, "id"), /Forbidden/);
});

// ---------- setDefault ----------
test("setDefault: valid effect delegated + audited", async () => {
  let gotEffect = null;
  const a = auditSpy();
  const c = new PolicyController({ setDefault: async (_org, e) => { gotEffect = e; } }, a.svc);
  const r = await c.setDefault({ user: admin }, { defaultEffect: "deny" });
  assert.deepEqual(r, { ok: true, defaultEffect: "deny" });
  assert.equal(gotEffect, "deny");
  assert.equal(a.calls[0].action, "policy.default");
  assert.deepEqual(a.calls[0].meta, { defaultEffect: "deny" });
});

test("setDefault: invalid effect coerced to 'ask' (fail-safe)", async () => {
  let gotEffect = null;
  const c = new PolicyController({ setDefault: async (_org, e) => { gotEffect = e; } }, noopAudit());
  const r = await c.setDefault({ user: admin }, { defaultEffect: "nuke" });
  assert.equal(gotEffect, "ask");
  assert.deepEqual(r, { ok: true, defaultEffect: "ask" });
});

test("setDefault: non-admin forbidden", async () => {
  const c = new PolicyController({ setDefault: async () => {} }, noopAudit());
  await assert.rejects(() => c.setDefault({ user: member }, { defaultEffect: "deny" }), /Forbidden/);
});

// ---------- setRisk ----------
test("setRisk: valid risk+effect delegated + audited", async () => {
  let args = null;
  const a = auditSpy();
  const c = new PolicyController({ setRiskEffect: async (org, risk, effect) => { args = { org, risk, effect }; } }, a.svc);
  const r = await c.setRisk({ user: admin }, { risk: "high", effect: "deny" });
  assert.deepEqual(args, { org: "org1", risk: "high", effect: "deny" });
  assert.deepEqual(r, { ok: true, risk: "high", effect: "deny" });
  assert.equal(a.calls[0].action, "policy.risk");
  assert.equal(a.calls[0].target, "high");
  assert.deepEqual(a.calls[0].meta, { effect: "deny" });
});

test("setRisk: invalid risk → BadRequest, service untouched", async () => {
  let called = false;
  const c = new PolicyController({ setRiskEffect: async () => { called = true; } }, noopAudit());
  await assert.rejects(() => c.setRisk({ user: admin }, { risk: "extreme", effect: "deny" }), /risk must be low, medium, or high/);
  assert.equal(called, false);
});

test("setRisk: invalid effect clears it (null → 'default') and audits accordingly", async () => {
  let gotEffect = "unset";
  const a = auditSpy();
  const c = new PolicyController({ setRiskEffect: async (_o, _r, e) => { gotEffect = e; } }, a.svc);
  const r = await c.setRisk({ user: admin }, { risk: "low", effect: "bogus" });
  assert.equal(gotEffect, null);
  assert.deepEqual(r, { ok: true, risk: "low", effect: "default" });
  assert.deepEqual(a.calls[0].meta, { effect: "default" });
});

test("setRisk: non-admin forbidden", async () => {
  const c = new PolicyController({ setRiskEffect: async () => {} }, noopAudit());
  await assert.rejects(() => c.setRisk({ user: member }, { risk: "high", effect: "deny" }), /Forbidden/);
});

// ---------- setThreatMode ----------
test("setThreatMode: delegates body + audits resolved mode", async () => {
  let gotBody = null;
  const a = auditSpy();
  const c = new PolicyController(
    { setThreatPolicy: async (_org, b) => { gotBody = b; return { mode: "observe", minSeverity: "high" }; } },
    a.svc,
  );
  const r = await c.setThreatMode({ user: admin }, { mode: "observe", minSeverity: "high" });
  assert.deepEqual(gotBody, { mode: "observe", minSeverity: "high" });
  assert.deepEqual(r, { ok: true, threatPolicy: { mode: "observe", minSeverity: "high" } });
  assert.equal(a.calls[0].action, "policy.threat-mode");
  assert.equal(a.calls[0].target, "observe");
});

test("setThreatMode: audits 'enforce' when policy has no mode", async () => {
  const a = auditSpy();
  const c = new PolicyController({ setThreatPolicy: async () => ({ minSeverity: "low" }) }, a.svc);
  await c.setThreatMode({ user: admin }, {});
  assert.equal(a.calls[0].target, "enforce");
});

test("setThreatMode: non-admin forbidden", async () => {
  const c = new PolicyController({ setThreatPolicy: async () => ({}) }, noopAudit());
  await assert.rejects(() => c.setThreatMode({ user: member }, {}), /Forbidden/);
});

// ---------- kill switch ----------
test("killSwitch (get): delegates with org", async () => {
  let gotOrg = null;
  const c = new PolicyController({ getKillSwitch: async (org) => { gotOrg = org; return { armed: false }; } }, noopAudit());
  const r = await c.killSwitch({ user: admin });
  assert.equal(gotOrg, "org1");
  assert.deepEqual(r, { armed: false });
});

test("killSwitch (get): non-admin forbidden", () => {
  // killSwitch() is synchronous — the orgId guard throws before the service call.
  const c = new PolicyController({ getKillSwitch: async () => ({}) }, noopAudit());
  assert.throws(() => c.killSwitch({ user: member }), /Forbidden/);
});

test("setKillSwitch: arm coerces armed truthy, passes reason+actor, audits arm", async () => {
  let args = null;
  const a = auditSpy();
  const c = new PolicyController(
    { setKillSwitch: async (org, armed, reason, by) => { args = { org, armed, reason, by }; return { armed, reason }; } },
    a.svc,
  );
  const r = await c.setKillSwitch({ user: admin }, { armed: "yes", reason: "breach" });
  assert.deepEqual(args, { org: "org1", armed: true, reason: "breach", by: "admin" });
  assert.deepEqual(r, { ok: true, killSwitch: { armed: true, reason: "breach" } });
  assert.equal(a.calls[0].action, "policy.killswitch.arm");
  assert.deepEqual(a.calls[0].meta, { reason: "breach" });
});

test("setKillSwitch: disarm (falsy armed) audits disarm", async () => {
  const a = auditSpy();
  const c = new PolicyController({ setKillSwitch: async () => ({ armed: false, reason: null }) }, a.svc);
  await c.setKillSwitch({ user: admin }, { armed: false });
  assert.equal(a.calls[0].action, "policy.killswitch.disarm");
});

test("setKillSwitch: falls back to sub when username absent for 'by'", async () => {
  let by = "unset";
  const c = new PolicyController(
    { setKillSwitch: async (_o, _a, _r, b) => { by = b; return { armed: true }; } },
    noopAudit(),
  );
  await c.setKillSwitch({ user: { role: "tenant_admin", orgId: "org1", sub: "sub-only" } }, { armed: true });
  assert.equal(by, "sub-only");
});

test("setKillSwitch: non-admin forbidden", async () => {
  const c = new PolicyController({ setKillSwitch: async () => ({}) }, noopAudit());
  await assert.rejects(() => c.setKillSwitch({ user: member }, { armed: true }), /Forbidden/);
});

// ---------- custom threats ----------
test("listCustomThreats: wraps rules array", async () => {
  const c = new PolicyController({ customThreats: async (org) => [{ id: "t1", org }] }, noopAudit());
  const r = await c.listCustomThreats({ user: admin });
  assert.deepEqual(r, { rules: [{ id: "t1", org: "org1" }] });
});

test("listCustomThreats: non-admin forbidden", async () => {
  const c = new PolicyController({ customThreats: async () => [] }, noopAudit());
  await assert.rejects(() => c.listCustomThreats({ user: member }), /Forbidden/);
});

test("addCustomThreat: delegates body + audits rule metadata", async () => {
  let gotBody = null;
  const a = auditSpy();
  const c = new PolicyController(
    { addCustomThreat: async (_org, b) => { gotBody = b; return { id: "ct1", name: "exfil", severity: "high", category: "data" }; } },
    a.svc,
  );
  const body = { name: "exfil", severity: "high", category: "data" };
  const r = await c.addCustomThreat({ user: admin }, body);
  assert.deepEqual(gotBody, body);
  assert.equal(r.ok, true);
  assert.equal(r.rule.id, "ct1");
  assert.equal(a.calls[0].action, "policy.threat-rule.add");
  assert.equal(a.calls[0].target, "ct1");
  assert.deepEqual(a.calls[0].meta, { name: "exfil", severity: "high", category: "data" });
});

test("addCustomThreat: null body defaults to {}", async () => {
  let gotBody = "unset";
  const c = new PolicyController({ addCustomThreat: async (_o, b) => { gotBody = b; return { id: "x" }; } }, noopAudit());
  await c.addCustomThreat({ user: admin }, null);
  assert.deepEqual(gotBody, {});
});

test("addCustomThreat: non-admin forbidden", async () => {
  const c = new PolicyController({ addCustomThreat: async () => ({ id: "x" }) }, noopAudit());
  await assert.rejects(() => c.addCustomThreat({ user: member }, {}), /Forbidden/);
});

test("removeCustomThreat: deletes + audits", async () => {
  let args = null;
  const a = auditSpy();
  const c = new PolicyController({ removeCustomThreat: async (org, id) => { args = { org, id }; } }, a.svc);
  const r = await c.removeCustomThreat({ user: admin }, "ct9");
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(args, { org: "org1", id: "ct9" });
  assert.equal(a.calls[0].action, "policy.threat-rule.remove");
  assert.equal(a.calls[0].target, "ct9");
});

test("removeCustomThreat: non-admin forbidden", async () => {
  const c = new PolicyController({ removeCustomThreat: async () => {} }, noopAudit());
  await assert.rejects(() => c.removeCustomThreat({ user: member }, "id"), /Forbidden/);
});

function noopAudit() { return { record: async () => {} }; }
