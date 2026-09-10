// UsersController unit tests — run on `node --test` against the COMPILED controller (dist/), with
// mocked UsersService + AuditService. No DB / no Nest DI: this exercises the IN-HANDLER authz
// scoping (isOrgAdmin / resolveOrg / cross-org / self / super_admin guards), boundary validation,
// audit recording on writes, and the per-target token-reveal throttle. The @UseGuards(JwtGuard)
// decorator is NOT executed when we call the methods directly — the live e2e covers that.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const { UsersController } = require("../dist/users/users.controller.js");
const { hashPassword } = require("../dist/common/crypto.js");

// --- fixtures ------------------------------------------------------------------------------------
const admin = { role: "tenant_admin", orgId: "org1", sub: "admin1", username: "admin" };
const superAdmin = { role: "super_admin", orgId: "org0", sub: "super1", username: "root" };
const member = { role: "member", orgId: "org1", sub: "u2", username: "bob" };
// An admin with NO orgId → resolveOrg() returns null (drives the "org required" BadRequest paths).
const orglessAdmin = { role: "tenant_admin", sub: "admin-no-org", username: "adminX" };

// Audit spy: records every (org, actor, action, target, meta) call for assertions.
function auditSpy() {
  const calls = [];
  return { calls, record: async (org, actor, action, target, meta) => { calls.push({ org, actor, action, target, meta }); } };
}
const noAudit = { record: async () => {} };

// req factory for JWT routes.
const jwt = (user, extra = {}) => ({ user, ...extra });

// Assert a thrown Nest HttpException carries the expected status code.
async function rejectsStatus(fn, status, msg) {
  await assert.rejects(fn, (e) => {
    const s = e?.status ?? e?.getStatus?.();
    assert.equal(s, status, `${msg || ""} expected status ${status}, got ${s} (${e?.message})`);
    return true;
  });
}

// ================================================================================================
// list / create / update users
// ================================================================================================
test("list: non-admin → 403; missing org → 400; happy calls listByOrg(orgId)", async () => {
  let listedOrg = null;
  const svc = { listByOrg: async (o) => { listedOrg = o; return [{ id: "u" }]; } };
  const c = new UsersController(svc, noAudit);
  await rejectsStatus(() => c.list(jwt(member)), 403, "member");
  await rejectsStatus(() => c.list(jwt(orglessAdmin)), 400, "no org");
  const r = await c.list(jwt(admin));
  assert.equal(listedOrg, "org1");
  assert.deepEqual(r, [{ id: "u" }]);
});

test("list: super_admin may target another org via ?org=", async () => {
  let listedOrg = null;
  const c = new UsersController({ listByOrg: async (o) => { listedOrg = o; return []; } }, noAudit);
  await c.list(jwt(superAdmin), "orgZ");
  assert.equal(listedOrg, "orgZ");
});

test("create: non-admin → 403; missing org → 400; missing username/password → 400; happy coerces role", async () => {
  let created = null;
  const svc = { create: async (org, dto) => { created = { org, dto }; return { id: "new" }; } };
  const c = new UsersController(svc, noAudit);
  await rejectsStatus(() => c.create(jwt(member), { username: "a", password: "b" }), 403);
  await rejectsStatus(() => c.create(jwt(orglessAdmin), { username: "a", password: "b" }), 400, "no org");
  await rejectsStatus(() => c.create(jwt(admin), { username: "a" }), 400, "no password");
  await rejectsStatus(() => c.create(jwt(admin), { password: "b" }), 400, "no username");
  // unknown role must be coerced to "member"
  const r = await c.create(jwt(admin), { username: "a", password: "b", email: "e@x", role: "hacker" });
  assert.deepEqual(created, { org: "org1", dto: { username: "a", password: "b", email: "e@x", role: "member" } });
  assert.deepEqual(r, { id: "new" });
  // explicit tenant_admin role is preserved
  await c.create(jwt(admin), { username: "a", password: "b", role: "tenant_admin" });
  assert.equal(created.dto.role, "tenant_admin");
});

test("update: 403 non-admin, 404 missing/super_admin target, 403 cross-org, 400 nothing-to-update, happy", async () => {
  const target = { id: "t", role: "member", orgId: "org1" };
  const foreign = { id: "t", role: "member", orgId: "org2" };
  const svc = {
    findById: async () => target,
    setEmail: async (id, e) => ({ id, email: e }),
    updateRole: async (id, role) => ({ id, role }),
  };
  const c = new UsersController(svc, noAudit);
  await rejectsStatus(() => c.update(jwt(member), "t", { email: "x" }), 403);
  // not found (findById → null)
  const cNull = new UsersController({ findById: async () => null }, noAudit);
  await rejectsStatus(() => cNull.update(jwt(admin), "t", { email: "x" }), 404, "null target");
  // super_admin target is invisible → 404
  const c404 = new UsersController({ findById: async () => ({ id: "t", role: "super_admin", orgId: "org1" }) }, noAudit);
  await rejectsStatus(() => c404.update(jwt(admin), "t", { email: "x" }), 404, "super_admin");
  // cross-org
  const cCross = new UsersController({ findById: async () => foreign }, noAudit);
  await rejectsStatus(() => cCross.update(jwt(admin), "t", { email: "x" }), 403, "cross-org");
  // nothing to update
  const cOk = new UsersController(svc, noAudit);
  await rejectsStatus(() => cOk.update(jwt(admin), "t", {}), 400, "empty body");
  // happy: email then role (role wins as the last-set view)
  const r = await cOk.update(jwt(admin), "t", { email: "e@x", role: "tenant_admin" });
  assert.deepEqual(r, { id: "t", role: "tenant_admin" });
  // email-only path
  const r2 = await cOk.update(jwt(admin), "t", { email: "e@x" });
  assert.deepEqual(r2, { id: "t", email: "e@x" });
  // role coercion on update
  const r3 = await cOk.update(jwt(admin), "t", { role: "hacker" });
  assert.deepEqual(r3, { id: "t", role: "member" });
});

test("update: super_admin bypasses the cross-org check", async () => {
  const foreign = { id: "t", role: "member", orgId: "org2" };
  const c = new UsersController({ findById: async () => foreign, setEmail: async (id, e) => ({ id, email: e }) }, noAudit);
  const r = await c.update(jwt(superAdmin), "t", { email: "e@x" });
  assert.deepEqual(r, { id: "t", email: "e@x" });
});

// ================================================================================================
// teams CRUD + assignTeam (all audit-logged writes)
// ================================================================================================
test("listTeams: 403 non-admin, 400 no org, happy", async () => {
  const c = new UsersController({ listTeams: async (o) => [{ o }] }, noAudit);
  await rejectsStatus(() => c.listTeams(jwt(member)), 403);
  await rejectsStatus(() => c.listTeams(jwt(orglessAdmin)), 400);
  assert.deepEqual(await c.listTeams(jwt(admin)), [{ o: "org1" }]);
});

test("createTeam: 403/400 guards + happy records team.create audit", async () => {
  const audit = auditSpy();
  const c = new UsersController({ createTeam: async (org, name, lead) => ({ id: "team9", name, org, lead }) }, audit);
  await rejectsStatus(() => c.createTeam(jwt(member), { name: "T" }), 403);
  await rejectsStatus(() => c.createTeam(jwt(orglessAdmin), { name: "T" }), 400);
  const r = await c.createTeam(jwt(admin), { name: "Growth", leadUserId: "L1" });
  assert.equal(r.id, "team9");
  assert.equal(r.lead, "L1");
  assert.equal(audit.calls.length, 1);
  assert.equal(audit.calls[0].action, "team.create");
  assert.equal(audit.calls[0].org, "org1");
  assert.equal(audit.calls[0].target, "team9");
  assert.deepEqual(audit.calls[0].actor, { id: "admin1", username: "admin" });
});

test("createTeam: leadUserId defaults to null when omitted", async () => {
  let seenLead = "unset";
  const c = new UsersController({ createTeam: async (_o, _n, lead) => { seenLead = lead; return { id: "t", name: "n" }; } }, noAudit);
  await c.createTeam(jwt(admin), { name: "n" });
  assert.equal(seenLead, null);
});

test("updateTeam: 403/400 guards + happy records team.update audit", async () => {
  const audit = auditSpy();
  const c = new UsersController({ updateTeam: async (_o, id, patch) => ({ id, name: patch.name }) }, audit);
  await rejectsStatus(() => c.updateTeam(jwt(member), "t", { name: "N" }), 403);
  await rejectsStatus(() => c.updateTeam(jwt(orglessAdmin), "t", { name: "N" }), 400);
  await c.updateTeam(jwt(admin), "t1", { name: "Renamed" });
  assert.equal(audit.calls[0].action, "team.update");
  assert.equal(audit.calls[0].target, "t1");
  assert.deepEqual(audit.calls[0].meta.fields, ["name"]);
});

test("deleteTeam: 403/400 guards + happy records team.delete audit", async () => {
  const audit = auditSpy();
  const c = new UsersController({ deleteTeam: async (_o, id) => ({ ok: true, id }) }, audit);
  await rejectsStatus(() => c.deleteTeam(jwt(member), "t"), 403);
  await rejectsStatus(() => c.deleteTeam(jwt(orglessAdmin), "t"), 400);
  const r = await c.deleteTeam(jwt(admin), "t3");
  assert.deepEqual(r, { ok: true, id: "t3" });
  assert.equal(audit.calls[0].action, "team.delete");
  assert.equal(audit.calls[0].target, "t3");
});

test("assignTeam: 403/400 guards + happy records user.team audit (teamId defaults null)", async () => {
  const audit = auditSpy();
  const c = new UsersController({ assignUserTeam: async (_o, id, teamId) => ({ id, teamId }) }, audit);
  await rejectsStatus(() => c.assignTeam(jwt(member), "u", { teamId: "t" }), 403);
  await rejectsStatus(() => c.assignTeam(jwt(orglessAdmin), "u", { teamId: "t" }), 400);
  await c.assignTeam(jwt(admin), "u5", {}); // no teamId → null (unassign)
  assert.equal(audit.calls[0].action, "user.team");
  assert.equal(audit.calls[0].target, "u5");
  assert.equal(audit.calls[0].meta.teamId, null);
});

// ================================================================================================
// org capabilities / plan / permissions
// ================================================================================================
test("getOrgCaps: 403/400 guards + happy returns capabilities + plan", async () => {
  const c = new UsersController({ getOrgCapabilities: async () => ({ gate: true }), getPlan: async () => "team" }, noAudit);
  await rejectsStatus(() => c.getOrgCaps(jwt(member)), 403);
  await rejectsStatus(() => c.getOrgCaps(jwt(orglessAdmin)), 400);
  assert.deepEqual(await c.getOrgCaps(jwt(admin)), { capabilities: { gate: true }, plan: "team" });
});

test("setPlan: 403/400 guards + happy records org.plan audit + coerces default", async () => {
  const audit = auditSpy();
  const c = new UsersController({ setPlan: async (_o, p) => p }, audit);
  await rejectsStatus(() => c.setPlan(jwt(member), { plan: "enterprise" }), 403);
  await rejectsStatus(() => c.setPlan(jwt(orglessAdmin), { plan: "enterprise" }), 400);
  const r = await c.setPlan(jwt(admin), { plan: "enterprise" });
  assert.deepEqual(r, { ok: true, plan: "enterprise" });
  assert.equal(audit.calls[0].action, "org.plan");
  // missing plan → defaults to "team"
  const r2 = await c.setPlan(jwt(admin), {});
  assert.equal(r2.plan, "team");
});

test("getPerms / setPerms: 403/400 guards + happy records org.permissions audit", async () => {
  const audit = auditSpy();
  const svc = {
    getPermissions: async () => ({ allow: [], deny: [], ask: [] }),
    setPermissions: async (_o, b) => ({ allow: b.allow || [], deny: [], ask: [] }),
  };
  const c = new UsersController(svc, audit);
  await rejectsStatus(() => c.getPerms(jwt(member)), 403);
  await rejectsStatus(() => c.getPerms(jwt(orglessAdmin)), 400);
  await rejectsStatus(() => c.setPerms(jwt(member), {}), 403);
  await rejectsStatus(() => c.setPerms(jwt(orglessAdmin), {}), 400);
  assert.deepEqual(await c.getPerms(jwt(admin)), { allow: [], deny: [], ask: [] });
  const r = await c.setPerms(jwt(admin), { allow: ["Bash(ls)"] });
  assert.equal(r.ok, true);
  assert.equal(audit.calls[0].action, "org.permissions");
  assert.equal(audit.calls[0].meta.allow, 1);
});

// ================================================================================================
// org routing / budget
// ================================================================================================
test("getRouting / setRouting: 403/400 guards + happy audits providers metadata only", async () => {
  const audit = auditSpy();
  const svc = {
    getRoutingPolicy: async () => ({ enabled: true }),
    setRoutingPolicy: async (_o, b) => ({ enabled: b.enabled, primary: "openai", providers: { openai: { hasKey: true } } }),
  };
  const c = new UsersController(svc, audit);
  await rejectsStatus(() => c.getRouting(jwt(member)), 403);
  await rejectsStatus(() => c.getRouting(jwt(orglessAdmin)), 400);
  await rejectsStatus(() => c.setRouting(jwt(member), {}), 403);
  await rejectsStatus(() => c.setRouting(jwt(orglessAdmin), {}), 400);
  assert.deepEqual(await c.getRouting(jwt(admin)), { enabled: true });
  const r = await c.setRouting(jwt(admin), { enabled: true });
  assert.equal(r.ok, true);
  assert.equal(audit.calls[0].action, "org.routing");
  assert.deepEqual(audit.calls[0].meta.providers, ["openai"]);
  assert.equal(audit.calls[0].meta.primary, "openai");
});

test("getBudget / setBudget: 403/400 guards + happy records org.budget audit", async () => {
  const audit = auditSpy();
  const svc = { getBudgetPolicy: async () => ({ monthlyUsd: 100 }), setBudgetPolicy: async (_o, b) => ({ monthlyUsd: b.monthlyUsd }) };
  const c = new UsersController(svc, audit);
  await rejectsStatus(() => c.getBudget(jwt(member)), 403);
  await rejectsStatus(() => c.getBudget(jwt(orglessAdmin)), 400);
  await rejectsStatus(() => c.setBudget(jwt(member), {}), 403);
  await rejectsStatus(() => c.setBudget(jwt(orglessAdmin), {}), 400);
  assert.deepEqual(await c.getBudget(jwt(admin)), { monthlyUsd: 100 });
  const r = await c.setBudget(jwt(admin), { monthlyUsd: 250 });
  assert.deepEqual(r, { ok: true, monthlyUsd: 250 });
  assert.equal(audit.calls[0].action, "org.budget");
});

// ================================================================================================
// team routing / budget
// ================================================================================================
test("team routing get/set: 403/400 guards + happy records team.routing audit", async () => {
  const audit = auditSpy();
  const svc = {
    getTeamRoutingPolicy: async (_o, id) => ({ id, inherits: true }),
    setTeamRoutingPolicy: async (_o, id, b) => ({ id, enabled: b.enabled, inherits: false, providers: {} }),
  };
  const c = new UsersController(svc, audit);
  await rejectsStatus(() => c.getTeamRouting(jwt(member), "t"), 403);
  await rejectsStatus(() => c.getTeamRouting(jwt(orglessAdmin), "t"), 400);
  await rejectsStatus(() => c.setTeamRouting(jwt(member), "t", {}), 403);
  await rejectsStatus(() => c.setTeamRouting(jwt(orglessAdmin), "t", {}), 400);
  assert.deepEqual(await c.getTeamRouting(jwt(admin), "t7"), { id: "t7", inherits: true });
  const r = await c.setTeamRouting(jwt(admin), "t7", { enabled: true });
  assert.equal(r.ok, true);
  assert.equal(audit.calls[0].action, "team.routing");
  assert.equal(audit.calls[0].target, "t7");
});

test("team budget get/set: 403/400 guards + happy records team.budget audit", async () => {
  const audit = auditSpy();
  const svc = {
    getTeamBudgetPolicy: async (_o, id) => ({ id }),
    setTeamBudgetPolicy: async (_o, id, b) => ({ id, monthlyUsd: b.monthlyUsd }),
  };
  const c = new UsersController(svc, audit);
  await rejectsStatus(() => c.getTeamBudget(jwt(member), "t"), 403);
  await rejectsStatus(() => c.getTeamBudget(jwt(orglessAdmin), "t"), 400);
  await rejectsStatus(() => c.setTeamBudget(jwt(member), "t", {}), 403);
  await rejectsStatus(() => c.setTeamBudget(jwt(orglessAdmin), "t", {}), 400);
  assert.deepEqual(await c.getTeamBudget(jwt(admin), "t2"), { id: "t2" });
  const r = await c.setTeamBudget(jwt(admin), "t2", { monthlyUsd: 50 });
  assert.equal(r.ok, true);
  assert.equal(audit.calls[0].action, "team.budget");
});

// ================================================================================================
// user routing / budget (admin acting on a member's own policy)
// ================================================================================================
test("user routing get/set: 403/400 guards + happy records user.routing audit", async () => {
  const audit = auditSpy();
  const svc = {
    getUserRoutingPolicy: async (_o, id) => ({ id }),
    setUserRoutingPolicy: async (_o, id, b) => ({ id, enabled: b.enabled, providers: {} }),
  };
  const c = new UsersController(svc, audit);
  await rejectsStatus(() => c.getUserRouting(jwt(member), "u"), 403);
  await rejectsStatus(() => c.getUserRouting(jwt(orglessAdmin), "u"), 400);
  await rejectsStatus(() => c.setUserRouting(jwt(member), "u", {}), 403);
  await rejectsStatus(() => c.setUserRouting(jwt(orglessAdmin), "u", {}), 400);
  assert.deepEqual(await c.getUserRouting(jwt(admin), "u9"), { id: "u9" });
  const r = await c.setUserRouting(jwt(admin), "u9", { enabled: false });
  assert.equal(r.ok, true);
  assert.equal(audit.calls[0].action, "user.routing");
  assert.equal(audit.calls[0].target, "u9");
});

test("user budget get/set: 403/400 guards + happy records user.budget audit", async () => {
  const audit = auditSpy();
  const svc = {
    getUserBudgetPolicy: async (_o, id) => ({ id }),
    setUserBudgetPolicy: async (_o, id, b) => ({ id, monthlyUsd: b.monthlyUsd }),
  };
  const c = new UsersController(svc, audit);
  await rejectsStatus(() => c.getUserBudget(jwt(member), "u"), 403);
  await rejectsStatus(() => c.getUserBudget(jwt(orglessAdmin), "u"), 400);
  await rejectsStatus(() => c.setUserBudget(jwt(member), "u", {}), 403);
  await rejectsStatus(() => c.setUserBudget(jwt(orglessAdmin), "u", {}), 400);
  assert.deepEqual(await c.getUserBudget(jwt(admin), "u4"), { id: "u4" });
  const r = await c.setUserBudget(jwt(admin), "u4", { monthlyUsd: 20 });
  assert.equal(r.ok, true);
  assert.equal(audit.calls[0].action, "user.budget");
});

// ================================================================================================
// /me routing + budget (self-service; scoped to req.user, no admin check)
// ================================================================================================
test("me routing: get/set are scoped to req.user (orgId, sub) — no admin needed", async () => {
  const audit = auditSpy();
  let getArgs = null, setArgs = null;
  const svc = {
    getUserRoutingPolicy: async (o, u) => { getArgs = { o, u }; return { self: true }; },
    setUserRoutingPolicy: async (o, u, b) => { setArgs = { o, u, b }; return { enabled: b.enabled, providers: {} }; },
  };
  const c = new UsersController(svc, audit);
  // a plain member can call it — reads their OWN row
  const g = await c.getMyRouting(jwt(member));
  assert.deepEqual(g, { self: true });
  assert.deepEqual(getArgs, { o: "org1", u: "u2" });
  const r = await c.setMyRouting(jwt(member), { enabled: true });
  assert.equal(r.ok, true);
  assert.deepEqual(setArgs.o, "org1");
  assert.equal(setArgs.u, "u2"); // NOT any id from the body — always their own sub
  assert.equal(audit.calls[0].action, "me.routing");
  assert.equal(audit.calls[0].target, "u2");
});

test("me budget: get/set are scoped to req.user (orgId, sub)", async () => {
  const audit = auditSpy();
  let setArgs = null;
  const svc = {
    getUserBudgetPolicy: async (o, u) => ({ o, u }),
    setUserBudgetPolicy: async (o, u, b) => { setArgs = { o, u, b }; return { monthlyUsd: b.monthlyUsd }; },
  };
  const c = new UsersController(svc, audit);
  assert.deepEqual(await c.getMyBudget(jwt(member)), { o: "org1", u: "u2" });
  const r = await c.setMyBudget(jwt(member), { monthlyUsd: 5 });
  assert.deepEqual(r, { ok: true, monthlyUsd: 5 });
  assert.equal(setArgs.u, "u2");
  assert.equal(audit.calls[0].action, "me.budget");
});

// ================================================================================================
// org/capabilities set + per-user setCapability
// ================================================================================================
test("setOrgCaps: 403/400 guards + missing capability → 400 + happy audit + enabled default true", async () => {
  const audit = auditSpy();
  let seen = null;
  const c = new UsersController({ setOrgCapability: async (_o, cap, en) => { seen = { cap, en }; return { [cap]: en }; } }, audit);
  await rejectsStatus(() => c.setOrgCaps(jwt(member), { capability: "gate" }), 403);
  await rejectsStatus(() => c.setOrgCaps(jwt(orglessAdmin), { capability: "gate" }), 400, "no org");
  await rejectsStatus(() => c.setOrgCaps(jwt(admin), {}), 400, "no capability");
  const r = await c.setOrgCaps(jwt(admin), { capability: "dlp" }); // enabled omitted → true
  assert.equal(r.ok, true);
  assert.deepEqual(seen, { cap: "dlp", en: true });
  assert.equal(audit.calls[0].action, "org.capability");
  assert.equal(audit.calls[0].meta.enabled, true);
  // explicit enabled:false is honored
  await c.setOrgCaps(jwt(admin), { capability: "dlp", enabled: false });
  assert.equal(seen.en, false);
});

test("setCapability: 403 non-admin, 404 missing/super_admin, 403 cross-org, 400 no capability, happy audit", async () => {
  const audit = auditSpy();
  const target = { id: "t", role: "member", orgId: "org1" };
  const svc = { findById: async () => target, setCapability: async (id, cap, en) => ({ id, cap, en }) };
  const c = new UsersController(svc, audit);
  await rejectsStatus(() => c.setCapability(jwt(member), "t", { capability: "gate" }), 403);
  // missing target
  const cNull = new UsersController({ findById: async () => null }, audit);
  await rejectsStatus(() => cNull.setCapability(jwt(admin), "t", { capability: "gate" }), 404);
  // super_admin target
  const cSa = new UsersController({ findById: async () => ({ id: "t", role: "super_admin", orgId: "org1" }) }, audit);
  await rejectsStatus(() => cSa.setCapability(jwt(admin), "t", { capability: "gate" }), 404);
  // cross-org
  const cX = new UsersController({ findById: async () => ({ id: "t", role: "member", orgId: "org2" }) }, audit);
  await rejectsStatus(() => cX.setCapability(jwt(admin), "t", { capability: "gate" }), 403);
  // missing capability (passes authz first)
  await rejectsStatus(() => c.setCapability(jwt(admin), "t", {}), 400);
  // happy — audit against the TARGET's org, not the actor's
  const r = await c.setCapability(jwt(admin), "t", { capability: "gate", enabled: false });
  assert.equal(r.ok, true);
  assert.equal(audit.calls[0].action, "user.capability");
  assert.equal(audit.calls[0].org, "org1");
  assert.deepEqual(audit.calls[0].meta, { capability: "gate", enabled: false });
});

// ================================================================================================
// resetPassword (admin) — min length 8
// ================================================================================================
test("resetPassword: 403/404/403 authz guards + <8 chars → 400 + happy audit", async () => {
  const audit = auditSpy();
  const target = { id: "t", role: "member", orgId: "org1" };
  let saved = null;
  const svc = { findById: async () => target, setPassword: async (id, pw) => { saved = { id, pw }; } };
  const c = new UsersController(svc, audit);
  await rejectsStatus(() => c.resetPassword(jwt(member), "t", { newPassword: "longenough" }), 403);
  const cNull = new UsersController({ findById: async () => null }, audit);
  await rejectsStatus(() => cNull.resetPassword(jwt(admin), "t", { newPassword: "longenough" }), 404);
  const cX = new UsersController({ findById: async () => ({ id: "t", role: "member", orgId: "org2" }) }, audit);
  await rejectsStatus(() => cX.resetPassword(jwt(admin), "t", { newPassword: "longenough" }), 403);
  // too short (7) and empty both rejected
  await rejectsStatus(() => c.resetPassword(jwt(admin), "t", { newPassword: "short12" }), 400, "7 chars");
  await rejectsStatus(() => c.resetPassword(jwt(admin), "t", {}), 400, "missing");
  // exactly 8 passes
  const r = await c.resetPassword(jwt(admin), "t", { newPassword: "eightchr" });
  assert.equal(r.ok, true);
  assert.equal(saved.pw, "eightchr");
  assert.equal(audit.calls[0].action, "user.password.reset");
});

// ================================================================================================
// remove — can't delete self, super_admin invisible, cross-org
// ================================================================================================
test("remove: 403 non-admin, 400 self-delete, 404 missing/super_admin, 403 cross-org, happy audit", async () => {
  const audit = auditSpy();
  const target = { id: "t", role: "member", orgId: "org1", username: "victim" };
  const svc = { findById: async () => target, remove: async () => {} };
  const c = new UsersController(svc, audit);
  await rejectsStatus(() => c.remove(jwt(member), "t"), 403);
  // self-delete guard fires BEFORE the findById lookup
  await rejectsStatus(() => c.remove(jwt(admin), "admin1"), 400, "self");
  const cNull = new UsersController({ findById: async () => null }, audit);
  await rejectsStatus(() => cNull.remove(jwt(admin), "t"), 404);
  const cSa = new UsersController({ findById: async () => ({ id: "t", role: "super_admin", orgId: "org1" }) }, audit);
  await rejectsStatus(() => cSa.remove(jwt(admin), "t"), 404, "super_admin protected");
  const cX = new UsersController({ findById: async () => ({ id: "t", role: "member", orgId: "org2" }) }, audit);
  await rejectsStatus(() => cX.remove(jwt(admin), "t"), 403);
  // happy
  const r = await c.remove(jwt(admin), "t");
  assert.equal(r.ok, true);
  assert.equal(audit.calls[0].action, "user.remove");
  assert.equal(audit.calls[0].meta.username, "victim");
});

// ================================================================================================
// token: rotate / reveal (self + admin) + throttle
// ================================================================================================
test("rotate: returns a freshly-rotated token for the caller's own sub", async () => {
  let rotatedFor = null;
  const c = new UsersController({ rotateToken: async (sub) => { rotatedFor = sub; return "cagis_new"; } }, noAudit);
  const r = await c.rotate(jwt(member));
  assert.deepEqual(r, { token: "cagis_new" });
  assert.equal(rotatedFor, "u2");
});

test("revealMyToken: per-target throttle → ~5 allowed then 429; audits each allowed reveal", async () => {
  const audit = auditSpy();
  const c = new UsersController({ revealToken: async () => "cagis_secret" }, audit);
  // unique sub keeps the static per-target limiter isolated from other tests
  const self = { role: "member", orgId: "org1", sub: "reveal-self-unique-A", username: "z" };
  let ok = 0, throttled = 0;
  for (let i = 0; i < 12; i++) {
    try { await c.revealMyToken(jwt(self)); ok++; } catch (e) {
      const s = e?.status ?? e?.getStatus?.();
      assert.equal(s, 429, "throttled reveal must be a 429");
      throttled++;
    }
  }
  assert.ok(ok >= 1 && ok <= 5, `at most 5 reveals per target before throttle, got ${ok}`);
  assert.ok(throttled >= 1, "reveals beyond the cap must be throttled");
  // each allowed reveal recorded a user.token.reveal audit line
  assert.ok(audit.calls.length >= 1);
  assert.equal(audit.calls[0].action, "user.token.reveal");
  assert.equal(audit.calls[0].meta.found, true);
});

test("revealMyToken: returns { token: null } when there's no revealable copy", async () => {
  const audit = auditSpy();
  const c = new UsersController({ revealToken: async () => null }, audit);
  const self = { role: "member", orgId: "org1", sub: "reveal-self-unique-B", username: "z" };
  const r = await c.revealMyToken(jwt(self));
  assert.deepEqual(r, { token: null });
  assert.equal(audit.calls[0].meta.found, false);
});

test("revealUserToken: 403 non-admin, 404 missing/super_admin, 403 cross-org, happy reveals + audits", async () => {
  const audit = auditSpy();
  const target = { id: "rev-target-unique-C", role: "member", orgId: "org1" };
  const c = new UsersController({ findById: async () => target, revealToken: async () => "cagis_x" }, audit);
  await rejectsStatus(() => c.revealUserToken(jwt(member), "rev-target-unique-C"), 403);
  const cNull = new UsersController({ findById: async () => null }, audit);
  await rejectsStatus(() => cNull.revealUserToken(jwt(admin), "x"), 404);
  const cSa = new UsersController({ findById: async () => ({ id: "x", role: "super_admin", orgId: "org1" }) }, audit);
  await rejectsStatus(() => cSa.revealUserToken(jwt(admin), "x"), 404);
  const cX = new UsersController({ findById: async () => ({ id: "x", role: "member", orgId: "org2" }) }, audit);
  await rejectsStatus(() => cX.revealUserToken(jwt(admin), "x"), 403);
  // happy (unique actor + target so the static limiter has headroom)
  const r = await c.revealUserToken(jwt({ role: "tenant_admin", orgId: "org1", sub: "reveal-actor-unique-D", username: "a" }), "rev-target-unique-C");
  assert.deepEqual(r, { token: "cagis_x" });
  assert.equal(audit.calls[0].action, "user.token.reveal");
  assert.equal(audit.calls[0].target, "rev-target-unique-C");
});

// ================================================================================================
// me/password — self change with current-password verification
// ================================================================================================
test("me/password: missing fields → 400, wrong current pw → 400, short new pw → 400, happy", async () => {
  const stored = hashPassword("currentPW1");
  let saved = null;
  const svc = {
    findById: async () => ({ id: "u2", passwordHash: stored }),
    setPassword: async (id, pw) => { saved = { id, pw }; },
  };
  const c = new UsersController(svc, noAudit);
  await rejectsStatus(() => c.password(jwt(member), { newPassword: "longenough" }), 400, "no current");
  await rejectsStatus(() => c.password(jwt(member), { currentPassword: "x" }), 400, "no new");
  await rejectsStatus(() => c.password(jwt(member), { currentPassword: "wrongPW", newPassword: "longenough" }), 400, "wrong current");
  // correct current pw but new too short (7)
  await rejectsStatus(() => c.password(jwt(member), { currentPassword: "currentPW1", newPassword: "short12" }), 400, "short new");
  // happy
  const r = await c.password(jwt(member), { currentPassword: "currentPW1", newPassword: "brandNewPass" });
  assert.equal(r.ok, true);
  assert.deepEqual(saved, { id: "u2", pw: "brandNewPass" });
});

test("me/password: 400 when the user row is not found (findById → null)", async () => {
  const c = new UsersController({ findById: async () => null }, noAudit);
  await rejectsStatus(() => c.password(jwt(member), { currentPassword: "x", newPassword: "longenough" }), 400);
});
