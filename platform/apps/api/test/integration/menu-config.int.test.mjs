// Integration test — per-tenant dashboard menu visibility, set by a SUPER ADMIN. A super admin toggles
// which menu items each tenant sees (orgs.menuConfig); every user in that tenant then receives the
// config in /auth/me and the web layout renders accordingly. Boots the real app.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/*.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

// A platform super admin (requireSuper only checks the role; its own org is irrelevant here).
const superToken = () => token(ctx, { userId: randomUUID(), orgId: randomUUID(), role: "super_admin", username: "root" });

test("super admin hides menus for a tenant; the tenant's users see it in /auth/me", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const su = superToken();
  // Hide routing + threats; explicitly SHOW dlp. Since a package tier can now set a menu baseline, an
  // explicit true is a meaningful override (re-show a package-hidden menu) and IS persisted (tri-state).
  const put = await api(ctx, `/orgs/${orgId}/menu-config`, { token: su, method: "PUT", body: { config: { routing: false, threats: false, dlp: true } } });
  assert.equal(put.status, 200);

  const got = await api(ctx, `/orgs/${orgId}/menu-config`, { token: su });
  assert.equal(got.status, 200);
  assert.equal(got.body.menuConfig.routing, false);
  assert.equal(got.body.menuConfig.threats, false);
  assert.equal(got.body.menuConfig.dlp, true, "an explicit visible (true) override IS persisted now (tri-state)");

  // Every user in the tenant receives the config so the layout can gate.
  const me = await api(ctx, "/auth/me", { token: adminToken });
  assert.equal(me.status, 200);
  assert.equal(me.body.menuConfig.routing, false);
  assert.equal(me.body.menuConfig.threats, false);
});

test("only a super admin may read/write a tenant's menu config", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  assert.equal((await api(ctx, `/orgs/${orgId}/menu-config`, { token: adminToken, method: "PUT", body: { config: { routing: false } } })).status, 403);
  assert.equal((await api(ctx, `/orgs/${orgId}/menu-config`, { token: adminToken })).status, 403);
  assert.equal((await api(ctx, `/orgs/${orgId}/menu-config`, { token: null })).status, 401);
});

test("values coerce to booleans (tri-state), keys are validated", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const su = superToken();
  await api(ctx, `/orgs/${orgId}/menu-config`, { token: su, method: "PUT", body: { config: { "agent-inventory": 0, "usage": "", "adoption": "yes", "policy": true, "": false, "bad key!": false } } });
  const got = await api(ctx, `/orgs/${orgId}/menu-config`, { token: su });
  assert.equal(got.body.menuConfig["agent-inventory"], false, "0 → hidden");
  assert.equal(got.body.menuConfig.usage, false, "'' → hidden");
  assert.equal(got.body.menuConfig.adoption, true, "'yes' is truthy → stored as a visible override");
  assert.equal(got.body.menuConfig.policy, true, "true → stored as a visible override");
  assert.ok(!("" in got.body.menuConfig), "empty key rejected");
  assert.ok(!("bad key!" in got.body.menuConfig), "non-slug key rejected");
});

test("menu config is tenant-scoped — one tenant's hidden menus never affect another", async () => {
  const a = await seedOrgAdmin(ctx);
  const b = await seedOrgAdmin(ctx);
  await api(ctx, `/orgs/${a.orgId}/menu-config`, { token: superToken(), method: "PUT", body: { config: { routing: false } } });
  const meB = await api(ctx, "/auth/me", { token: b.adminToken });
  assert.ok(!("routing" in (meB.body.menuConfig || {})), "org B is unaffected by org A's config");
});

test("clearing the config makes everything visible again", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const su = superToken();
  await api(ctx, `/orgs/${orgId}/menu-config`, { token: su, method: "PUT", body: { config: { routing: false } } });
  await api(ctx, `/orgs/${orgId}/menu-config`, { token: su, method: "PUT", body: { config: {} } });
  const me = await api(ctx, "/auth/me", { token: adminToken });
  assert.deepEqual(me.body.menuConfig, {}, "an empty config re-shows every menu");
});
