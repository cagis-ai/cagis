// UsersService unit tests — run on `node --test` against the COMPILED service (dist/), with
// MOCK Sequelize models injected via the constructor. No DB. Exercises the branchy PURE logic:
// capability toggles, routing mask/gateway-decrypt/setter (incl. inherit collapse, masked-key
// preservation, https validation), budget clamping + inherit, policy precedence (user→team→org),
// team validation errors, permission defaults + kill switch. Requires `npm run build` (dist/ exists).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// SESSION_SECRET keys the AES envelope used by encrypt/decryptSecret; set it before importing crypto.
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret-users-service-0123456789";

const require = createRequire(import.meta.url);
const { UsersService, CAPABILITIES, effectiveCaps } = require("../dist/users/users.service.js");
const { encryptSecret } = require("../dist/common/crypto.js");

// ---- mock model factory: a plain object whose methods return canned promises ----
function makeModel(overrides = {}) {
  return {
    findByPk: async () => null,
    findOne: async () => null,
    findAll: async () => [],
    create: async (v) => v,
    update: async () => [1],
    destroy: async () => 1,
    count: async () => 0,
    ...overrides,
  };
}
// Construct the service with the models (users, orgs, teams, packages). The packages mock defaults to
// "no package" (findByPk/findOne → null) → the all-on tier baseline, so capability tests are unaffected.
function svc({ users = {}, orgs = {}, teams = {}, packages = {} } = {}) {
  return new UsersService(makeModel(users), makeModel(orgs), makeModel(teams), makeModel(packages));
}

// ─────────────────────────── effectiveCaps + CAPABILITIES ───────────────────────────
test("CAPABILITIES: exports the expected governance toggle set", () => {
  assert.deepEqual(CAPABILITIES, ["gate", "dlp", "audit", "ask", "inventory", "forensics", "hosted_visibility"]);
});

test("effectiveCaps: absent/undefined stored → every cap defaults enabled (true)", () => {
  const caps = effectiveCaps(undefined);
  assert.equal(Object.keys(caps).length, CAPABILITIES.length);
  for (const c of CAPABILITIES) assert.equal(caps[c], true, `${c} should default true`);
});

test("effectiveCaps: only an explicit false disables; other truthy/absent stays enabled", () => {
  const caps = effectiveCaps({ gate: false, dlp: true, audit: 0, ask: null });
  assert.equal(caps.gate, false, "explicit false disables");
  assert.equal(caps.dlp, true, "true stays enabled");
  assert.equal(caps.audit, true, "0 is not === false → enabled");
  assert.equal(caps.ask, true, "null is not === false → enabled");
  assert.equal(caps.inventory, true, "absent → enabled");
});

test("effectiveCaps: ignores unknown keys, only reports the known CAPABILITIES", () => {
  const caps = effectiveCaps({ bogus: false, gate: false });
  assert.equal("bogus" in caps, false);
  assert.equal(caps.gate, false);
});

// ─────────────────────────── getCapabilities / setCapability ───────────────────────────
test("getCapabilities: unknown user id → all defaults enabled", async () => {
  const s = svc({ users: { findByPk: async () => null } });
  const caps = await s.getCapabilities("nope");
  for (const c of CAPABILITIES) assert.equal(caps[c], true);
});

test("setCapability: rejects an unknown capability with BadRequest", async () => {
  const s = svc();
  await assert.rejects(() => s.setCapability("u1", "telepathy", false), /unknown capability/);
});

test("setCapability(disable): stores an explicit false override and returns it disabled", async () => {
  let saved = null;
  const s = svc({ users: { findByPk: async () => ({ capabilities: {} }), update: async (patch) => { saved = patch; return [1]; } } });
  const caps = await s.setCapability("u1", "gate", false);
  assert.equal(saved.capabilities.gate, false);
  assert.equal(caps.gate, false);
  assert.equal(caps.dlp, true);
});

test("setCapability(enable): DROPS the override key (enabled = default), not stores true", async () => {
  let saved = null;
  const s = svc({ users: { findByPk: async () => ({ capabilities: { gate: false } }), update: async (patch) => { saved = patch; return [1]; } } });
  const caps = await s.setCapability("u1", "gate", true);
  assert.equal("gate" in saved.capabilities, false, "enabling removes the override entirely");
  assert.equal(caps.gate, true);
});

// ─────────────────────────── org capabilities ───────────────────────────
test("setOrgCapability: rejects unknown capability", async () => {
  const s = svc();
  await assert.rejects(() => s.setOrgCapability("org1", "nope", true), /unknown capability/);
});

test("setOrgCapability(disable then result): persists false and reflects it", async () => {
  let saved = null;
  const s = svc({ orgs: { findByPk: async () => ({ capabilities: {} }), update: async (patch) => { saved = patch; return [1]; } } });
  const caps = await s.setOrgCapability("org1", "dlp", false);
  assert.equal(saved.capabilities.dlp, false);
  assert.equal(caps.dlp, false);
});

test("getOrgCapabilities: null org → defaults enabled", async () => {
  const s = svc({ orgs: { findByPk: async () => null } });
  const caps = await s.getOrgCapabilities("org1");
  assert.equal(caps.audit, true);
});

// ─────────────────────────── effectiveCapabilities (org AND user) ───────────────────────────
test("effectiveCapabilities: a cap is on only if BOTH org and user allow it", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ capabilities: { gate: false } }) } });
  const user = { orgId: "org1", capabilities: { dlp: false } };
  const caps = await s.effectiveCapabilities(user);
  assert.equal(caps.gate, false, "org-disabled → off");
  assert.equal(caps.dlp, false, "user-disabled → off");
  assert.equal(caps.audit, true, "both allow → on");
});

// ─────────────────────────── getPlan / setPlan ───────────────────────────
test("getPlan: absent plan → 'team'; explicit enterprise → 'enterprise'", async () => {
  assert.equal(await svc({ orgs: { findByPk: async () => ({}) } }).getPlan("o"), "team");
  assert.equal(await svc({ orgs: { findByPk: async () => ({ plan: "enterprise" }) } }).getPlan("o"), "enterprise");
  assert.equal(await svc({ orgs: { findByPk: async () => null } }).getPlan("o"), "team");
});

test("setPlan: coerces anything but 'enterprise' to 'team'", async () => {
  let saved = null;
  const s = svc({ orgs: { update: async (p) => { saved = p; return [1]; } } });
  assert.equal(await s.setPlan("o", "gold"), "team");
  assert.equal(saved.plan, "team");
  assert.equal(await s.setPlan("o", "enterprise"), "enterprise");
});

// ─────────────────────────── getPermissions defaults + kill switch ───────────────────────────
test("getPermissions: never-customized org → ships the sensible defaults, flagged isDefault", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ permissionPolicy: null }) } });
  const p = await s.getPermissions("org1");
  assert.equal(p.isDefault, true);
  assert.ok(p.allow.length > 10, "defaults are populated");
  assert.ok(p.allow.includes("Bash(ls:*)"));
  assert.ok(!p.allow.some((s) => s.includes("npm install")), "no write/install commands in defaults");
  assert.deepEqual(p.deny, []);
});

test("getPermissions: customized org → their explicit lists win, no isDefault, non-strings dropped/trimmed", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ permissionPolicy: { allow: ["  Bash(git push:*) ", 42, "", "Bash(ls:*)"], deny: ["Write"], ask: null } }) } });
  const p = await s.getPermissions("org1");
  assert.equal(p.isDefault, undefined);
  assert.deepEqual(p.allow, ["Bash(git push:*)", "Bash(ls:*)"], "trimmed, non-strings dropped");
  assert.deepEqual(p.deny, ["Write"]);
  assert.deepEqual(p.ask, [], "null ask coerces to empty array");
});

test("getPermissions: an empty saved policy is honored (admin chose empty), NOT the defaults", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ permissionPolicy: { allow: [], deny: [], ask: [] } }) } });
  const p = await s.getPermissions("org1");
  assert.equal(p.isDefault, undefined);
  assert.deepEqual(p.allow, []);
});

test("getPermissions: armed kill switch → deny-all, high-impact tools hard-denied, no allows", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ permissionPolicy: { allow: ["Bash(ls:*)"], deny: ["CustomDeny"], ask: [] }, killSwitch: { armed: true } }) } });
  const p = await s.getPermissions("org1");
  assert.equal(p.killSwitch, true);
  assert.deepEqual(p.allow, [], "kill switch clears all allows");
  for (const tool of ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "Task"]) {
    assert.ok(p.deny.includes(tool), `${tool} hard-denied`);
  }
  assert.ok(p.deny.includes("CustomDeny"), "existing denies preserved");
  assert.equal(new Set(p.deny).size, p.deny.length, "deny list is deduped");
});

test("getPermissions: kill switch armed even on a never-customized org still denies all", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ permissionPolicy: null, killSwitch: { armed: true } }) } });
  const p = await s.getPermissions("org1");
  assert.equal(p.killSwitch, true);
  assert.deepEqual(p.allow, []);
  assert.ok(p.deny.includes("Bash"));
});

test("setPermissions: dedupes, trims, drops non-strings, persists the normalized shape", async () => {
  let saved = null;
  const s = svc({ orgs: { update: async (p) => { saved = p; return [1]; } } });
  const out = await s.setPermissions("org1", { allow: [" Bash(ls:*)", "Bash(ls:*)", 7, ""], deny: ["Write", "Write"], ask: undefined });
  assert.deepEqual(out.allow, ["Bash(ls:*)"], "trimmed + deduped");
  assert.deepEqual(out.deny, ["Write"]);
  assert.deepEqual(out.ask, []);
  assert.deepEqual(saved.permissionPolicy, out);
});

// ─────────────────────────── routing: mask view ───────────────────────────
test("getRoutingPolicy (mask): reports hasKey, never the raw/enc key; normalizes fields", async () => {
  const enc = encryptSecret("sk-real-secret");
  const stored = { enabled: true, primary: "anthropic", fallback: ["openai"], rateLimitPerMin: "13",
    providers: { anthropic: { type: "anthropic", baseUrl: "https://api.anthropic.com", keyEnc: enc }, openai: { baseUrl: "", keyEnc: "" } },
    aliases: { fast: "haiku" } };
  const s = svc({ orgs: { findByPk: async () => ({ routingPolicy: stored }) } });
  const p = await s.getRoutingPolicy("org1");
  assert.equal(p.enabled, true);
  assert.equal(p.primary, "anthropic");
  assert.deepEqual(p.fallback, ["openai"]);
  assert.equal(p.rateLimitPerMin, 13, "intOrZero coerces numeric string");
  assert.equal(p.providers.anthropic.hasKey, true);
  assert.equal("keyEnc" in p.providers.anthropic, false, "never leaks the enc blob");
  assert.equal("key" in p.providers.anthropic, false, "mask view has no raw key");
  assert.equal(p.providers.openai.hasKey, false, "empty keyEnc → no key");
  assert.equal(p.providers.openai.type, "anthropic", "missing type defaults to anthropic");
  assert.deepEqual(p.aliases, { fast: "haiku" });
});

test("getRoutingPolicy (mask): null/absent policy → disabled empty shape", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ routingPolicy: null }) } });
  const p = await s.getRoutingPolicy("org1");
  assert.equal(p.enabled, false);
  assert.deepEqual(p.providers, {});
  assert.deepEqual(p.fallback, []);
  assert.equal(p.rateLimitPerMin, 0);
});

// ─────────────────────────── routing: gateway decrypt view ───────────────────────────
test("getRoutingForGateway: decrypts real keys for an enabled policy (org level)", async () => {
  const enc = encryptSecret("sk-live-xyz");
  const s = svc({ orgs: { findByPk: async () => ({ routingPolicy: { enabled: true, primary: "anthropic", providers: { anthropic: { type: "anthropic", keyEnc: enc } } } }) } });
  const g = await s.getRoutingForGateway("org1", null, null);
  assert.equal(g.enabled, true);
  assert.equal(g.providers.anthropic.key, "sk-live-xyz", "gateway view returns the decrypted key");
});

test("getRoutingForGateway: disabled/absent policy → {enabled:false} only", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ routingPolicy: { enabled: false, providers: { x: { keyEnc: "junk" } } } }) } });
  const g = await s.getRoutingForGateway("org1");
  assert.deepEqual(g, { enabled: false });
});

test("getRoutingForGateway: undecryptable keyEnc → key left empty, does not throw", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ routingPolicy: { enabled: true, providers: { anthropic: { keyEnc: "not-a-valid-blob" } } } }) } });
  const g = await s.getRoutingForGateway("org1");
  assert.equal(g.enabled, true);
  assert.equal(g.providers.anthropic.key, "", "bad blob decrypt swallowed → empty key");
});

// ─────────────────────────── routing: precedence (user → team → org) ───────────────────────────
test("getRoutingForGateway precedence: user policy wins wholesale over team + org", async () => {
  const userEnc = encryptSecret("user-key"), teamEnc = encryptSecret("team-key"), orgEnc = encryptSecret("org-key");
  const s = svc({
    users: { findOne: async () => ({ id: "u1", routingPolicy: { enabled: true, providers: { p: { keyEnc: userEnc } } } }) },
    teams: { findOne: async () => ({ id: "t1", routingPolicy: { enabled: true, providers: { p: { keyEnc: teamEnc } } } }) },
    orgs: { findByPk: async () => ({ routingPolicy: { enabled: true, providers: { p: { keyEnc: orgEnc } } } }) },
  });
  const g = await s.getRoutingForGateway("org1", "u1", "t1");
  assert.equal(g.providers.p.key, "user-key");
});

test("getRoutingForGateway precedence: falls to team when user policy is null", async () => {
  const teamEnc = encryptSecret("team-key");
  const s = svc({
    users: { findOne: async () => ({ id: "u1", routingPolicy: null }) },
    teams: { findOne: async () => ({ id: "t1", routingPolicy: { enabled: true, providers: { p: { keyEnc: teamEnc } } } }) },
    orgs: { findByPk: async () => ({ routingPolicy: { enabled: true, providers: { p: {} } } }) },
  });
  const g = await s.getRoutingForGateway("org1", "u1", "t1");
  assert.equal(g.providers.p.key, "team-key");
});

test("getRoutingForGateway precedence: falls all the way to org when user+team null", async () => {
  const orgEnc = encryptSecret("org-key");
  const s = svc({
    users: { findOne: async () => ({ id: "u1", routingPolicy: null }) },
    teams: { findOne: async () => ({ id: "t1", routingPolicy: null }) },
    orgs: { findByPk: async () => ({ routingPolicy: { enabled: true, providers: { p: { keyEnc: orgEnc } } } }) },
  });
  const g = await s.getRoutingForGateway("org1", "u1", "t1");
  assert.equal(g.providers.p.key, "org-key");
});

// ─────────────────────────── routing: setter (nextRouting) ───────────────────────────
test("setRoutingPolicy (org/base): stores object, encrypts a fresh key, validates https", async () => {
  let saved = null;
  const s = svc({ orgs: { findByPk: async () => ({ routingPolicy: null }), update: async (p) => { saved = p.routingPolicy; return [1]; } } });
  await s.setRoutingPolicy("org1", { enabled: true, primary: "anthropic", providers: { anthropic: { type: "anthropic", baseUrl: "https://api.x.com", key: "sk-new" } } });
  assert.equal(saved.enabled, true);
  assert.ok(saved.providers.anthropic.keyEnc, "fresh key encrypted to keyEnc");
  assert.equal("key" in saved.providers.anthropic, false, "raw key not stored");
});

test("setRoutingPolicy: rejects a non-https baseUrl with an actionable BadRequest", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ routingPolicy: null }) } });
  await assert.rejects(
    () => s.setRoutingPolicy("org1", { enabled: true, providers: { evil: { baseUrl: "http://insecure.example" } } }),
    /baseUrl must be https/,
  );
});

test("setRoutingPolicy: a masked (••••) key re-submit PRESERVES the existing encrypted key", async () => {
  const existingEnc = encryptSecret("original-key");
  let saved = null;
  const s = svc({ orgs: {
    findByPk: async () => ({ routingPolicy: { providers: { anthropic: { type: "anthropic", keyEnc: existingEnc } } } }),
    update: async (p) => { saved = p.routingPolicy; return [1]; },
  } });
  await s.setRoutingPolicy("org1", { enabled: true, providers: { anthropic: { type: "anthropic", key: "••••••••" } } });
  assert.equal(saved.providers.anthropic.keyEnc, existingEnc, "masked resubmit keeps the old keyEnc");
});

test("nextRouting: invalid provider type coerces to anthropic; blank provider names skipped", async () => {
  let saved = null;
  const s = svc({ orgs: { findByPk: async () => ({ routingPolicy: null }), update: async (p) => { saved = p.routingPolicy; return [1]; } } });
  await s.setRoutingPolicy("org1", { enabled: true, providers: { good: { type: "weird" }, "   ": { type: "openai" } } });
  assert.equal(saved.providers.good.type, "anthropic", "unknown type → anthropic");
  assert.equal("   " in saved.providers, false, "blank provider name skipped");
  assert.equal(Object.keys(saved.providers).length, 1);
});

test("setTeamRoutingPolicy: explicit inherit → stores null (re-inherits from org)", async () => {
  let saved = "unset";
  const s = svc({ teams: {
    findOne: async () => ({ id: "t1", routingPolicy: { enabled: true, providers: {} } }),
    update: async (p) => { saved = p.routingPolicy; return [1]; },
  } });
  await s.setTeamRoutingPolicy("org1", "t1", { inherit: true });
  assert.equal(saved, null, "team inherit collapses to null");
});

test("setTeamRoutingPolicy: empty override (no providers, not enabled) collapses to null", async () => {
  let saved = "unset";
  const s = svc({ teams: {
    findOne: async () => ({ id: "t1", routingPolicy: { enabled: true, providers: {} } }),
    update: async (p) => { saved = p.routingPolicy; return [1]; },
  } });
  await s.setTeamRoutingPolicy("org1", "t1", { enabled: false, primary: "", providers: {} });
  assert.equal(saved, null, "empty non-base override → inherit (null)");
});

test("setRoutingPolicy (org/base): empty policy is STORED as an object, never collapsed to null", async () => {
  let saved = "unset";
  const s = svc({ orgs: { findByPk: async () => ({ routingPolicy: null }), update: async (p) => { saved = p.routingPolicy; return [1]; } } });
  await s.setRoutingPolicy("org1", { enabled: false, providers: {} });
  assert.notEqual(saved, null, "base level always stores an object");
  assert.equal(saved.enabled, false);
});

test("setTeamRoutingPolicy: a real override at team level is stored (not collapsed)", async () => {
  let saved = "unset";
  const s = svc({ teams: {
    findOne: async () => ({ id: "t1", routingPolicy: null }),
    update: async (p) => { saved = p.routingPolicy; return [1]; },
  } });
  await s.setTeamRoutingPolicy("org1", "t1", { enabled: true, primary: "anthropic", providers: { a: { type: "anthropic" } } });
  assert.notEqual(saved, null);
  assert.equal(saved.enabled, true);
});

// ─────────────────────────── budget: normBudget + nextBudget ───────────────────────────
test("getBudgetPolicy (normBudget): clamps non-positive/NaN limits to null, defaults onExceed=block", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ budgetPolicy: { enabled: true, monthlyUsdLimit: -5, perUserMonthlyUsdLimit: "abc" } }) } });
  const b = await s.getBudgetPolicy("org1");
  assert.equal(b.enabled, true);
  assert.equal(b.monthlyUsdLimit, null, "negative → null");
  assert.equal(b.perUserMonthlyUsdLimit, null, "non-numeric → null");
  assert.equal(b.onExceed, "block", "default onExceed");
});

test("getBudgetPolicy: numeric-string positive limit is coerced; onExceed=warn honored", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ budgetPolicy: { enabled: true, monthlyUsdLimit: "250.5", onExceed: "warn" } }) } });
  const b = await s.getBudgetPolicy("org1");
  assert.equal(b.monthlyUsdLimit, 250.5);
  assert.equal(b.onExceed, "warn");
});

test("getBudgetPolicy: absent policy → disabled, null limits", async () => {
  const s = svc({ orgs: { findByPk: async () => ({ budgetPolicy: null }) } });
  const b = await s.getBudgetPolicy("org1");
  assert.equal(b.enabled, false);
  assert.equal(b.monthlyUsdLimit, null);
});

test("setBudgetPolicy (org/base): empty budget stored as object (block default), not null", async () => {
  let saved = "unset";
  const s = svc({ orgs: { update: async (p) => { saved = p.budgetPolicy; return [1]; } } });
  await s.setBudgetPolicy("org1", { enabled: false });
  assert.notEqual(saved, null);
  assert.equal(saved.onExceed, "block");
});

test("setUserBudgetPolicy: inherit true → null", async () => {
  let saved = "unset";
  const s = svc({ users: {
    findOne: async () => ({ id: "u1", role: "member", budgetPolicy: { enabled: true } }),
    update: async (p) => { saved = p.budgetPolicy; return [1]; },
  } });
  await s.setUserBudgetPolicy("org1", "u1", { inherit: true });
  assert.equal(saved, null);
});

test("setUserBudgetPolicy: empty override (disabled, no limits) collapses to null", async () => {
  let saved = "unset";
  const s = svc({ users: {
    findOne: async () => ({ id: "u1", role: "member", budgetPolicy: null }),
    update: async (p) => { saved = p.budgetPolicy; return [1]; },
  } });
  await s.setUserBudgetPolicy("org1", "u1", { enabled: false });
  assert.equal(saved, null, "empty non-base budget → inherit");
});

test("setUserBudgetPolicy: a real cap is stored at user level", async () => {
  let saved = "unset";
  const s = svc({ users: {
    findOne: async () => ({ id: "u1", role: "member", budgetPolicy: null }),
    update: async (p) => { saved = p.budgetPolicy; return [1]; },
  } });
  await s.setUserBudgetPolicy("org1", "u1", { enabled: true, monthlyUsdLimit: 100 });
  assert.notEqual(saved, null);
  assert.equal(saved.monthlyUsdLimit, 100);
});

// ─────────────────────────── overrideBudgets (stacking) ───────────────────────────
test("overrideBudgets: returns normalized team + user overrides, null where unset", async () => {
  const s = svc({
    users: { findOne: async () => ({ id: "u1", budgetPolicy: { enabled: true, monthlyUsdLimit: 50 } }) },
    teams: { findOne: async () => ({ id: "t1", budgetPolicy: null }) },
  });
  const o = await s.overrideBudgets("org1", "u1", "t1");
  assert.equal(o.user.monthlyUsdLimit, 50);
  assert.equal(o.team, null, "team level had no override");
});

test("overrideBudgets: no ids → both null", async () => {
  const o = await svc().overrideBudgets("org1", null, null);
  assert.deepEqual(o, { team: null, user: null });
});

// ─────────────────────────── userRow: super_admin is invisible ───────────────────────────
test("getUserRoutingPolicy: a super_admin row is treated as not-found (never a policy target)", async () => {
  const s = svc({ users: { findOne: async () => ({ id: "u1", role: "super_admin", routingPolicy: null }) } });
  await assert.rejects(() => s.getUserRoutingPolicy("org1", "u1"), /user not found/);
});

test("getUserRoutingPolicy: missing user → NotFound", async () => {
  const s = svc({ users: { findOne: async () => null } });
  await assert.rejects(() => s.getUserRoutingPolicy("org1", "nope"), /user not found/);
});

test("getUserRoutingPolicy: normal user with null policy → inherits:true masked shape", async () => {
  const s = svc({ users: { findOne: async () => ({ id: "u1", role: "member", routingPolicy: null }) } });
  const p = await s.getUserRoutingPolicy("org1", "u1");
  assert.equal(p.inherits, true);
  assert.equal(p.enabled, false);
});

// ─────────────────────────── team rows + getTeamOverview ───────────────────────────
test("getTeamRoutingPolicy: unknown team → NotFound", async () => {
  const s = svc({ teams: { findOne: async () => null } });
  await assert.rejects(() => s.getTeamRoutingPolicy("org1", "t404"), /team not found/);
});

test("getTeamOverview: summarizes routing to hasOwnKey (masked), lists provider names, budget inherits flag", async () => {
  const enc = encryptSecret("team-secret");
  const s = svc({ teams: { findOne: async () => ({
    id: "t1", name: "Payments",
    routingPolicy: { enabled: true, primary: "anthropic", providers: { anthropic: { type: "anthropic", keyEnc: enc }, openai: {} } },
    budgetPolicy: null,
  }) } });
  const o = await s.getTeamOverview("org1", "t1");
  assert.equal(o.id, "t1");
  assert.equal(o.name, "Payments");
  assert.equal(o.routing.enabled, true);
  assert.equal(o.routing.primary, "anthropic");
  assert.deepEqual(o.routing.providers.sort(), ["anthropic", "openai"]);
  assert.equal(o.routing.hasOwnKey, true, "some provider has a key");
  assert.equal(o.routing.inherits, false);
  assert.equal(o.budget.inherits, true, "null budget → inherits");
  assert.equal("key" in JSON.parse(JSON.stringify(o.routing)), false, "no raw key anywhere in the overview");
});

test("getTeamOverview: no provider keys → hasOwnKey false", async () => {
  const s = svc({ teams: { findOne: async () => ({ id: "t1", name: "T", routingPolicy: { enabled: true, providers: { openai: {} } }, budgetPolicy: { enabled: true, monthlyUsdLimit: 10 } }) } });
  const o = await s.getTeamOverview("org1", "t1");
  assert.equal(o.routing.hasOwnKey, false);
  assert.equal(o.budget.inherits, false);
});

// ─────────────────────────── team CRUD validation ───────────────────────────
test("createTeam: blank name → BadRequest", async () => {
  const s = svc();
  await assert.rejects(() => s.createTeam("org1", "   "), /team name required/);
});

test("createTeam: slugifies name, caps name length, defaults memberCount 0", async () => {
  let created = null;
  const s = svc({ teams: { create: async (v) => { created = v; return { ...v }; } } });
  const out = await s.createTeam("org1", "  Platform & Infra!!  ");
  assert.equal(created.slug, "platform-infra", "slugify strips symbols + collapses dashes");
  assert.equal(out.memberCount, 0);
  assert.equal(created.orgId, "org1");
});

test("createTeam: a lead must belong to the org (assertUserInOrg) — missing → NotFound", async () => {
  const s = svc({ users: { findOne: async () => null } });
  await assert.rejects(() => s.createTeam("org1", "Team", "ghost-user"), /user not found in org/);
});

test("createTeam: unique-constraint violation → Conflict (friendly message)", async () => {
  const s = svc({ teams: { create: async () => { throw { name: "SequelizeUniqueConstraintError" }; } } });
  await assert.rejects(() => s.createTeam("org1", "Dup"), /similar name already exists/);
});

test("createTeam: a non-unique DB error is re-thrown, not masked as Conflict", async () => {
  const s = svc({ teams: { create: async () => { throw new Error("disk on fire"); } } });
  await assert.rejects(() => s.createTeam("org1", "X"), /disk on fire/);
});

test("updateTeam: unknown team → NotFound", async () => {
  const s = svc({ teams: { findOne: async () => null } });
  await assert.rejects(() => s.updateTeam("org1", "t404", { name: "New" }), /team not found/);
});

test("updateTeam: renames re-slugify; clearing lead to null is allowed without an org check", async () => {
  let patch = null;
  const s = svc({ teams: { findOne: async () => ({ id: "t1", orgId: "org1" }), update: async (p) => { patch = p; return [1]; } } });
  const out = await s.updateTeam("org1", "t1", { name: "Growth Team", leadUserId: null });
  assert.equal(patch.slug, "growth-team");
  assert.equal(patch.leadUserId, null);
  assert.equal(out.id, "t1");
});

test("updateTeam: setting a lead validates org membership (missing → NotFound)", async () => {
  const s = svc({ teams: { findOne: async () => ({ id: "t1", orgId: "org1" }) }, users: { findOne: async () => null } });
  await assert.rejects(() => s.updateTeam("org1", "t1", { leadUserId: "ghost" }), /user not found in org/);
});

test("updateTeam: unique clash on rename → Conflict", async () => {
  const s = svc({ teams: { findOne: async () => ({ id: "t1", orgId: "org1" }), update: async () => { throw { original: { code: "23505" } }; } } });
  await assert.rejects(() => s.updateTeam("org1", "t1", { name: "Dup" }), /similar name already exists/);
});

test("deleteTeam: unknown team → NotFound (no destroy attempted)", async () => {
  let destroyed = false;
  const s = svc({ teams: { findOne: async () => null, destroy: async () => { destroyed = true; return 1; } } });
  await assert.rejects(() => s.deleteTeam("org1", "t404"), /team not found/);
  assert.equal(destroyed, false);
});

test("deleteTeam: unassigns members then destroys, org-scoped", async () => {
  let unassign = null, destroyWhere = null;
  const s = svc({
    teams: { findOne: async () => ({ id: "t1", orgId: "org1" }), destroy: async (o) => { destroyWhere = o.where; return 1; } },
    users: { update: async (patch, o) => { unassign = { patch, where: o.where }; return [2]; } },
  });
  const out = await s.deleteTeam("org1", "t1");
  assert.deepEqual(out, { ok: true });
  assert.equal(unassign.patch.teamId, null, "members unassigned");
  assert.deepEqual(unassign.where, { orgId: "org1", teamId: "t1" });
  assert.deepEqual(destroyWhere, { id: "t1", orgId: "org1" });
});

test("assignUserTeam: assigning to an unknown team → NotFound", async () => {
  const s = svc({ users: { findOne: async () => ({ id: "u1", orgId: "org1" }) }, teams: { findOne: async () => null } });
  await assert.rejects(() => s.assignUserTeam("org1", "u1", "t404"), /team not found/);
});

test("assignUserTeam: unassign (null team) skips the team lookup and updates", async () => {
  let patch = null;
  const s = svc({ users: { findOne: async () => ({ id: "u1", orgId: "org1" }), update: async (p, o) => { patch = { p, where: o.where }; return [1]; } } });
  const out = await s.assignUserTeam("org1", "u1", null);
  assert.deepEqual(out, { ok: true });
  assert.equal(patch.p.teamId, null);
  assert.deepEqual(patch.where, { id: "u1", orgId: "org1" });
});

test("assignUserTeam: user not in org → NotFound", async () => {
  const s = svc({ users: { findOne: async () => null } });
  await assert.rejects(() => s.assignUserTeam("org1", "ghost", "t1"), /user not found in org/);
});

// ─────────────────────────── listTeams shape + member counts ───────────────────────────
test("listTeams: joins member counts + lead email, org-scoped shape", async () => {
  const teams = [{ id: "t1", name: "A", slug: "a", leadUserId: "u1" }, { id: "t2", name: "B", slug: "b", leadUserId: null }];
  const members = [{ id: "m1", teamId: "t1" }, { id: "m2", teamId: "t1" }, { id: "m3", teamId: "t2" }];
  const leads = [{ id: "u1", email: "lead@x.com", username: "lead" }];
  let leadQuery = null;
  const s = svc({
    teams: { findAll: async () => teams },
    users: { findAll: async (q) => {
      if (q?.attributes?.includes("teamId")) return members;
      leadQuery = q; return leads;
    } },
  });
  const out = await s.listTeams("org1");
  const a = out.find((t) => t.id === "t1");
  assert.equal(a.memberCount, 2);
  assert.equal(a.leadEmail, "lead@x.com");
  const b = out.find((t) => t.id === "t2");
  assert.equal(b.memberCount, 1);
  assert.equal(b.leadEmail, null, "no lead → null email");
});

test("teamsLedBy: returns the ids of teams this user leads", async () => {
  const s = svc({ teams: { findAll: async () => [{ id: "t1" }, { id: "t2" }] } });
  assert.deepEqual(await s.teamsLedBy("org1", "u1"), ["t1", "t2"]);
});

test("teamMemberEmails: empty teamIds short-circuits to [] (no query)", async () => {
  let queried = false;
  const s = svc({ users: { findAll: async () => { queried = true; return []; } } });
  assert.deepEqual(await s.teamMemberEmails("org1", []), []);
  assert.equal(queried, false);
});

test("teamMemberEmails: filters out null emails", async () => {
  const s = svc({ users: { findAll: async () => [{ email: "a@x.com" }, { email: null }, { email: "b@x.com" }] } });
  assert.deepEqual(await s.teamMemberEmails("org1", ["t1"]), ["a@x.com", "b@x.com"]);
});

// ─────────────────────────── user create + email validation ───────────────────────────
test("create: duplicate username → Conflict", async () => {
  const s = svc({ users: { findOne: async () => ({ id: "exists" }) } });
  await assert.rejects(() => s.create("org1", { username: "bob", password: "pw", role: "member" }), /Username already taken/);
});

test("create: invalid email → BadRequest (validated at the boundary)", async () => {
  const s = svc({ users: { findOne: async () => null } });
  await assert.rejects(() => s.create("org1", { username: "bob", password: "pw", email: "not-an-email", role: "member" }), /Invalid email address/);
});

test("create: trims username, empty email → null, returns public view (no password hash)", async () => {
  let created = null;
  const s = svc({ users: { findOne: async () => null, create: async (v) => { created = v; return v; } } });
  const out = await s.create("org1", { username: "  neo  ", password: "pw", email: "  ", role: "member" });
  assert.equal(created.username, "neo");
  assert.equal(created.email, null, "blank email → null");
  assert.equal(out.email, null);
  assert.equal("passwordHash" in out, false, "public view omits the hash");
  assert.equal(out.hasToken, false);
});

// ─────────────────────────── token reveal ───────────────────────────
test("revealToken: no encrypted copy → null (predates the feature)", async () => {
  const s = svc({ users: { findByPk: async () => ({ apiTokenEnc: null }) } });
  assert.equal(await s.revealToken("u1"), null);
});

test("revealToken: round-trips the encrypted token back to plaintext", async () => {
  const enc = encryptSecret("cagis_secrettoken123");
  const s = svc({ users: { findByPk: async () => ({ apiTokenEnc: enc }) } });
  assert.equal(await s.revealToken("u1"), "cagis_secrettoken123");
});

test("revealToken: corrupt ciphertext → null (decrypt failure swallowed)", async () => {
  const s = svc({ users: { findByPk: async () => ({ apiTokenEnc: "garbage" }) } });
  assert.equal(await s.revealToken("u1"), null);
});

// ─────────────────────────── listByOrg hides super_admin ───────────────────────────
test("listByOrg: filters out super_admin rows, maps to public view", async () => {
  const s = svc({ users: { findAll: async () => [
    { id: "u1", username: "a", role: "member", capabilities: {} },
    { id: "u2", username: "root", role: "super_admin", capabilities: {} },
  ] } });
  const out = await s.listByOrg("org1");
  assert.equal(out.length, 1);
  assert.equal(out[0].username, "a");
});
