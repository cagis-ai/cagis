// Extends test/policy-service.test.mjs — same mock-model injection pattern, one layer down.
// The existing file covers evaluate()'s decision branches; this file targets the CRUD/admin helpers
// that were uncovered (custom-threat rules, get(), updateRule/deleteRule/setDefault) plus a few
// remaining evaluate() corners. Runs on `node --test` against COMPILED dist/, services mocked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PolicyService } from "../dist/policy/policy.service.js";

// A capturing mock harness: records every orgs.update / rules.update / rules.destroy call so a test
// can assert the exact fields/where a helper writes (the boundary-validation + org-scoping contract).
function mkService({ org = {}, rules = [] } = {}) {
  const calls = { orgUpdate: [], rulesUpdate: [], rulesDestroy: [], rulesCreate: [] };
  const orgs = {
    findByPk: async () => org,
    update: async (fields, opts) => { calls.orgUpdate.push({ fields, opts }); return [1]; },
  };
  const rulesModel = {
    findAll: async () => rules,
    max: async () => (rules.length ? Math.max(...rules.map((r) => r.position || 0)) : 0),
    create: async (r) => { calls.rulesCreate.push(r); return { id: r.id }; },
    update: async (fields, opts) => { calls.rulesUpdate.push({ fields, opts }); return [1]; },
    destroy: async (opts) => { calls.rulesDestroy.push(opts); return 1; },
  };
  const svc = new PolicyService(orgs, rulesModel, {});
  svc.__calls = calls;
  return svc;
}

// --- customThreats() read ----------------------------------------------------------------------
test("customThreats returns the org's array, or [] when absent/non-array", async () => {
  const list = [{ id: "ct_x", pattern: "x" }];
  assert.deepEqual(await mkService({ org: { customThreats: list } }).customThreats("o1"), list);
  assert.deepEqual(await mkService({ org: {} }).customThreats("o1"), []);
  assert.deepEqual(await mkService({ org: { customThreats: "not-an-array" } }).customThreats("o1"), []);
  assert.deepEqual(await mkService({ org: null }).customThreats("o1"), []);
});

// --- addCustomThreat: boundary validation ------------------------------------------------------
test("addCustomThreat requires both name and pattern", async () => {
  const svc = mkService({ org: {} });
  await assert.rejects(() => svc.addCustomThreat("o1", { name: "", pattern: "x" }), /name and pattern required/);
  await assert.rejects(() => svc.addCustomThreat("o1", { name: "n", pattern: "" }), /name and pattern required/);
  await assert.rejects(() => svc.addCustomThreat("o1", {}), /name and pattern required/);
});

test("addCustomThreat rejects an oversized pattern (>200 chars)", async () => {
  const svc = mkService({ org: {} });
  await assert.rejects(() => svc.addCustomThreat("o1", { name: "big", pattern: "a".repeat(201) }), /pattern too long/);
});

test("addCustomThreat rejects an RE2-incompatible pattern (lookahead)", async () => {
  const svc = mkService({ org: {} });
  await assert.rejects(() => svc.addCustomThreat("o1", { name: "bad", pattern: "(?=secret)x" }), /valid RE2-compatible regex/);
});

test("addCustomThreat: happy path persists a normalized rule and returns it", async () => {
  const svc = mkService({ org: { customThreats: [] } });
  const rule = await svc.addCustomThreat("o1", { name: "Deploy Tool", category: "Ops!!", severity: "high", pattern: "deploy-tool" });
  assert.equal(rule.id, "ct_deploy_tool");        // name slugified into a stable id
  assert.equal(rule.name, "Deploy Tool");
  assert.equal(rule.category, "ops");             // lowercased + stripped of non-[a-z0-9_]
  assert.equal(rule.severity, "high");
  assert.equal(rule.pattern, "deploy-tool");
  // persisted via orgs.update, org-scoped by id
  const w = svc.__calls.orgUpdate.at(-1);
  assert.deepEqual(w.opts, { where: { id: "o1" } });
  assert.deepEqual(w.fields.customThreats, [rule]);
});

test("addCustomThreat: invalid severity defaults to 'medium'; blank category falls back to 'custom'", async () => {
  const svc = mkService({ org: { customThreats: [] } });
  const rule = await svc.addCustomThreat("o1", { name: "R", severity: "apocalyptic", category: "!!!", pattern: "abc" });
  assert.equal(rule.severity, "medium"); // not in the allow-list → default
  assert.equal(rule.category, "custom"); // sanitized to empty → fallback
});

test("addCustomThreat: id collisions get a numeric suffix (no silent overwrite)", async () => {
  const svc = mkService({ org: { customThreats: [{ id: "ct_dup" }, { id: "ct_dup_2" }] } });
  const rule = await svc.addCustomThreat("o1", { name: "dup", pattern: "abc" });
  assert.equal(rule.id, "ct_dup_3"); // ct_dup + ct_dup_2 taken → ct_dup_3
});

test("addCustomThreat: a name with no [a-z0-9] slugs to the 'ct_rule' fallback id", async () => {
  const svc = mkService({ org: { customThreats: [] } });
  const rule = await svc.addCustomThreat("o1", { name: "!!!", pattern: "abc" });
  assert.equal(rule.id, "ct_rule");
});

test("addCustomThreat enforces the 50-rule ceiling", async () => {
  const full = Array.from({ length: 50 }, (_, i) => ({ id: `ct_${i}` }));
  const svc = mkService({ org: { customThreats: full } });
  await assert.rejects(() => svc.addCustomThreat("o1", { name: "one-too-many", pattern: "abc" }), /too many custom threat rules/);
});

// --- removeCustomThreat ------------------------------------------------------------------------
test("removeCustomThreat drops the matching id and rewrites the org-scoped list", async () => {
  const svc = mkService({ org: { customThreats: [{ id: "ct_a" }, { id: "ct_b" }] } });
  await svc.removeCustomThreat("o1", "ct_a");
  const w = svc.__calls.orgUpdate.at(-1);
  assert.deepEqual(w.fields.customThreats, [{ id: "ct_b" }]);
  assert.deepEqual(w.opts, { where: { id: "o1" } });
});

test("removeCustomThreat on an org with no custom threats writes an empty list (no throw)", async () => {
  const svc = mkService({ org: {} });
  await svc.removeCustomThreat("o1", "ct_missing");
  assert.deepEqual(svc.__calls.orgUpdate.at(-1).fields.customThreats, []);
});

// --- get() -------------------------------------------------------------------------------------
test("get() projects org policy + rules, defaulting missing fields", async () => {
  const rows = [
    { id: "r1", position: 1, description: "d1", toolPattern: "Bash", subjectPattern: "s", maxRisk: "high", effect: "deny", riskEffects: { high: "deny" }, enabled: true },
    { id: "r2", position: 2, description: null, toolPattern: "*", subjectPattern: null, maxRisk: null, effect: "ask", riskEffects: null, enabled: false },
  ];
  const svc = mkService({ org: { defaultEffect: "deny", riskPolicy: { high: "deny" }, threatPolicy: { mode: "observe" } }, rules: rows });
  const out = await svc.get("o1");
  assert.equal(out.defaultEffect, "deny");
  assert.deepEqual(out.riskPolicy, { high: "deny" });
  assert.deepEqual(out.threatPolicy, { mode: "observe" });
  assert.equal(out.rules.length, 2);
  assert.deepEqual(out.rules[0], { id: "r1", position: 1, description: "d1", toolPattern: "Bash", subjectPattern: "s", maxRisk: "high", effect: "deny", riskEffects: { high: "deny" }, enabled: true });
  assert.equal(out.rules[1].riskEffects, null); // falsy riskEffects → null in the projection
});

test("get() supplies safe defaults when the org has no policy fields", async () => {
  const svc = mkService({ org: {}, rules: [] });
  const out = await svc.get("o1");
  assert.equal(out.defaultEffect, "ask");
  assert.deepEqual(out.riskPolicy, {});
  assert.deepEqual(out.threatPolicy, {});
  assert.deepEqual(out.rules, []);
});

// --- updateRule --------------------------------------------------------------------------------
test("updateRule writes only the provided fields, org+id scoped", async () => {
  const svc = mkService({});
  await svc.updateRule("o1", "r1", { effect: "deny", enabled: false });
  const w = svc.__calls.rulesUpdate.at(-1);
  assert.deepEqual(w.fields, { effect: "deny", enabled: false });
  assert.deepEqual(w.opts, { where: { id: "r1", orgId: "o1" } });
});

test("updateRule with riskEffects nulls maxRisk and keeps only valid levels", async () => {
  const svc = mkService({});
  await svc.updateRule("o1", "r1", { riskEffects: { low: "allow", medium: "bogus", high: "deny" } });
  const w = svc.__calls.rulesUpdate.at(-1);
  assert.deepEqual(w.fields.riskEffects, { low: "allow", high: "deny" }); // 'bogus' dropped
  assert.equal(w.fields.maxRisk, null); // per-risk supersedes maxRisk
});

test("updateRule with empty riskEffects stores null and does NOT force maxRisk", async () => {
  const svc = mkService({});
  await svc.updateRule("o1", "r1", { riskEffects: { high: "nonsense" } }); // nothing valid → null
  const w = svc.__calls.rulesUpdate.at(-1);
  assert.equal(w.fields.riskEffects, null);
  assert.ok(!("maxRisk" in w.fields), "maxRisk untouched when riskEffects clean to null");
});

test("updateRule validates a bad toolPattern at write time (before any update)", async () => {
  const svc = mkService({});
  await assert.rejects(() => svc.updateRule("o1", "r1", { toolPattern: "(?=x)y" }), /valid RE2-compatible regex/);
  assert.equal(svc.__calls.rulesUpdate.length, 0); // rejected before persisting
});

test("updateRule validates a bad subjectPattern at write time", async () => {
  const svc = mkService({});
  await assert.rejects(() => svc.updateRule("o1", "r1", { subjectPattern: "a".repeat(201) }), /subjectPattern too long/);
});

test("updateRule with no recognized fields performs no write", async () => {
  const svc = mkService({});
  await svc.updateRule("o1", "r1", { notAField: 1 });
  assert.equal(svc.__calls.rulesUpdate.length, 0);
});

// --- deleteRule / setDefault -------------------------------------------------------------------
test("deleteRule destroys the row scoped by id AND orgId (no cross-org delete)", async () => {
  const svc = mkService({});
  await svc.deleteRule("o1", "r1");
  assert.deepEqual(svc.__calls.rulesDestroy.at(-1), { where: { id: "r1", orgId: "o1" } });
});

test("setDefault updates only defaultEffect, org-scoped", async () => {
  const svc = mkService({});
  await svc.setDefault("o1", "deny");
  const w = svc.__calls.orgUpdate.at(-1);
  assert.deepEqual(w.fields, { defaultEffect: "deny" });
  assert.deepEqual(w.opts, { where: { id: "o1" } });
});

// --- addRule: default effect derived from riskEffects (uncovered branch) ------------------------
test("addRule with riskEffects but no explicit effect derives effect from the risk map", async () => {
  const svc = mkService({ rules: [{ position: 4 }] });
  await svc.addRule("o1", { toolPattern: "Bash", riskEffects: { medium: "deny" } });
  const created = svc.__calls.rulesCreate.at(-1);
  assert.equal(created.effect, "deny");      // effect falls back to re.medium||re.low||re.high
  assert.equal(created.maxRisk, null);       // riskEffects present → maxRisk cleared
  assert.deepEqual(created.riskEffects, { medium: "deny" });
  assert.equal(created.position, 5);         // max(4)+1
});

test("addRule with no rules yet starts positions at 1 and defaults toolPattern to '*'", async () => {
  const svc = mkService({ rules: [] });
  await svc.addRule("o1", { effect: "allow" });
  const created = svc.__calls.rulesCreate.at(-1);
  assert.equal(created.position, 1);
  assert.equal(created.toolPattern, "*");
  assert.equal(created.effect, "allow");
  assert.equal(created.enabled, true); // enabled !== false → true
});

// --- evaluate(): remaining corners -------------------------------------------------------------
test("evaluate: a null org falls back to an 'ask' default and null matched rule", async () => {
  const svc = mkService({ org: null, rules: [] });
  const d = await svc.evaluate("o1", { toolName: "Bash", subject: "ls", risk: "low" });
  assert.equal(d.decision, "ask");
  assert.equal(d.matchedRule, null);
  assert.match(d.policyHash, /^[0-9a-f]{64}$/); // snapshot/hash still constructed
});

test("evaluate: a rule with an explicit effect and no riskEffects/maxRisk applies at any risk", async () => {
  const rules = [{ id: "r1", position: 1, toolPattern: "Bash", subjectPattern: null, maxRisk: null, effect: "deny", riskEffects: null, enabled: true }];
  const svc = mkService({ org: { defaultEffect: "allow" }, rules });
  const d = await svc.evaluate("o1", { toolName: "Bash", subject: "x", risk: "high" });
  assert.equal(d.decision, "deny");
  assert.equal(d.matchedRule.id, "r1");
});
