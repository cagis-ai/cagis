// Integration test — Super-Admin Tenant Package Configuration. A package is a NAMED TIER that sets a
// baseline for BOTH functionality (capabilities, server-ENFORCED) and UI (menu visibility). A default
// package applies to every tenant unless one is assigned; per-tenant overrides win over the tier. Boots
// the real app + service against docker Postgres.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/packages.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

const require = createRequire(import.meta.url);
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { UsersService } = require(join(API_DIR, "dist", "users", "users.service.js"));

let ctx, users;
before(async () => {
  ctx = await startTestApp();
  users = ctx.app.get(UsersService);
  // Clean any packages left by a prior run so the single-default index + resolution are deterministic.
  await ctx.seq.query("DELETE FROM packages");
});
after(async () => { await ctx?.close(); });

const superToken = () => token(ctx, { userId: randomUUID(), orgId: randomUUID(), role: "super_admin", username: "root" });
const caps = (orgId) => users.effectiveCapabilities({ orgId, capabilities: null });

test("a package disables a feature + hides a menu; an assigned tenant is enforced + gated", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const su = superToken();

  // Super-admin creates a "Starter" tier: forensics OFF, and hide the LLM-routing menu.
  const created = await api(ctx, "/packages", { token: su, method: "POST", body: { name: "Starter", capabilities: { forensics: false }, menuConfig: { "llm-routing": false } } });
  assert.equal(created.status, 201);
  const pkgId = created.body.id;
  assert.equal(created.body.capabilities.forensics, false);

  // Before assignment: the tenant is all-on (no default package).
  assert.equal((await caps(orgId)).forensics, true, "unassigned + no default → forensics on");

  // Assign Starter to the tenant.
  const assigned = await api(ctx, `/packages/assign/${orgId}`, { token: su, method: "PUT", body: { packageId: pkgId } });
  assert.equal(assigned.status, 200);

  // Functionality is ENFORCED server-side (not just hidden): forensics is off for this tenant's users.
  assert.equal((await caps(orgId)).forensics, false, "assigned Starter → forensics enforced off");
  assert.equal((await caps(orgId)).dlp, true, "unrelated capability stays on");

  // UI: the tenant's users get the package's hidden menu in /auth/me.
  const me = await api(ctx, "/auth/me", { token: adminToken });
  assert.equal(me.body.menuConfig["llm-routing"], false, "package-hidden menu is hidden for the tenant");
});

test("a per-tenant override WINS over the package baseline (re-enable a tier-disabled feature)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const su = superToken();
  const pkg = await api(ctx, "/packages", { token: su, method: "POST", body: { name: "Locked", capabilities: { forensics: false, audit: false } } });
  await api(ctx, `/packages/assign/${orgId}`, { token: su, method: "PUT", body: { packageId: pkg.body.id } });
  assert.equal((await caps(orgId)).forensics, false, "tier disables forensics");

  // The tenant explicitly overrides forensics back ON — the override wins over the tier.
  await users.setOrgCapability(orgId, "forensics", true);
  assert.equal((await caps(orgId)).forensics, true, "tenant override re-enables forensics");
  assert.equal((await caps(orgId)).audit, false, "audit still disabled by the tier (no override)");
});

test("the default package applies to tenants with no explicit assignment", async () => {
  const su = superToken();
  const def = await api(ctx, "/packages", { token: su, method: "POST", body: { name: "PlatformDefault", capabilities: { inventory: false }, isDefault: true } });
  assert.equal(def.body.isDefault, true);
  const { orgId } = await seedOrgAdmin(ctx); // brand-new tenant, no package assigned
  assert.equal((await caps(orgId)).inventory, false, "default package's inventory-off applies to the unassigned tenant");
});

test("only one default package exists; setting a new default clears the old", async () => {
  const su = superToken();
  const a = await api(ctx, "/packages", { token: su, method: "POST", body: { name: "DefA", isDefault: true } });
  const b = await api(ctx, "/packages", { token: su, method: "POST", body: { name: "DefB", isDefault: true } });
  const list = await api(ctx, "/packages", { token: su });
  const defaults = list.body.filter((p) => p.isDefault);
  assert.equal(defaults.length, 1, "exactly one default");
  assert.equal(defaults[0].id, b.body.id, "the most recently set default wins");
});

test("packages are super-admin only", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  assert.equal((await api(ctx, "/packages", { token: adminToken })).status, 403, "tenant admin can't list");
  assert.equal((await api(ctx, "/packages", { token: adminToken, method: "POST", body: { name: "x" } })).status, 403, "tenant admin can't create");
  assert.equal((await api(ctx, `/packages/assign/${orgId}`, { token: adminToken, method: "PUT", body: {} })).status, 403, "tenant admin can't assign");
  assert.equal((await api(ctx, "/packages", { token: null })).status, 401, "unauthenticated rejected");
});
