// Integration test — #4 per-user filter on the first-party skill/plugin usage rollups
// (/inventory/usage). The rollups are built ENTIRELY from asset_usage_events (the CAGIS PostToolUse
// hook beacons) — no Enterprise Analytics dependency — so they work for every tenant. This proves the
// optional `userId` scopes totals + byAsset + byUser to one employee, and that byUser rows carry the
// userId the dashboard filter needs. Boots the REAL app + service against docker Postgres.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/usage-userfilter.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { startTestApp, seedOrgAdmin, api } from "../helpers/harness.mjs";

const require = createRequire(import.meta.url);
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { AssetUsageService } = require(join(API_DIR, "dist", "inventory", "asset-usage.service.js"));

let ctx, svc;
before(async () => { ctx = await startTestApp(); svc = ctx.app.get(AssetUsageService); });
after(async () => { await ctx?.close(); });

async function seedMember(orgId, key) {
  const id = randomUUID();
  const email = `${key}-${randomBytes(3).toString("hex")}@int.test`;
  await ctx.seq.query("INSERT INTO users (id,username,email,role,org_id,created_at) VALUES (:id,:u,:e,'member',:o,now())",
    { replacements: { id, u: key, e: email, o: orgId } });
  return { id, email, username: key };
}

test("usage(userId) scopes totals + byAsset + byUser to one employee; byUser carries userId", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const alice = await seedMember(orgId, "alice");
  const bob = await seedMember(orgId, "bob");

  // alice: pptx×3 (skill), github×1 (mcp). bob: docx×2 (skill).
  for (let i = 0; i < 3; i++) await svc.record(orgId, alice.id, alice.email, { kind: "skill", name: "pptx" });
  await svc.record(orgId, alice.id, alice.email, { kind: "mcp", name: "github" });
  for (let i = 0; i < 2; i++) await svc.record(orgId, bob.id, bob.email, { kind: "skill", name: "docx" });

  // --- org-wide (no filter) ---
  const all = await svc.usage(orgId, 30);
  assert.equal(all.totals.skills, 2, "two distinct skills org-wide (pptx, docx)");
  assert.equal(all.totals.activeUsers, 2, "two active users org-wide");
  assert.equal(all.byUser.length, 2, "byUser has both users");
  const aliceRow = all.byUser.find((r) => r.userId === alice.id);
  assert.ok(aliceRow, "byUser rows carry userId (drives the dashboard filter)");
  assert.equal(aliceRow.user, "alice", "and the display name");
  assert.ok(all.byAsset.some((a) => a.name === "docx"), "org-wide byAsset includes bob's docx");

  // --- scoped to alice ---
  const a = await svc.usage(orgId, 30, alice.id);
  assert.equal(a.totals.skills, 1, "alice has one distinct skill (pptx)");
  assert.equal(a.totals.mcp, 1, "alice has one mcp (github)");
  assert.equal(a.totals.activeUsers, 1, "one active user in the scoped view");
  assert.equal(a.byUser.length, 1, "byUser is just alice");
  assert.equal(a.byUser[0].userId, alice.id);
  assert.ok(a.byAsset.some((x) => x.name === "pptx"), "alice's pptx present");
  assert.ok(!a.byAsset.some((x) => x.name === "docx"), "bob's docx is NOT in alice's scoped byAsset");

  // --- HTTP surface honors ?user= ---
  const res = await api(ctx, `/inventory/usage?days=30&user=${alice.id}`, { token: adminToken });
  assert.equal(res.status, 200);
  assert.equal(res.body.totals.activeUsers, 1, "endpoint scopes to the requested user");
  assert.ok(!res.body.byAsset.some((x) => x.name === "docx"));
});

test("a non-UUID user param is ignored (falls back to org-wide), never 500s the uuid compare", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const carol = await seedMember(orgId, "carol");
  await svc.record(orgId, carol.id, carol.email, { kind: "skill", name: "pptx" });

  // A junk value (not a UUID) must be dropped by the boundary validation — the compare would otherwise
  // throw "invalid input syntax for type uuid" and 500. The rollup should come back org-wide.
  const scoped = await svc.usage(orgId, 30, "not-a-uuid'; DROP TABLE users;--");
  assert.ok(scoped.totals.events >= 1, "junk user filter falls back to org-wide, not an error");
  assert.equal(scoped.window.userId, null, "the invalid scope is reported as not applied");

  const res = await api(ctx, `/inventory/usage?days=30&user=${encodeURIComponent("not-a-uuid")}`, { token: adminToken });
  assert.equal(res.status, 200, "endpoint returns 200, not 500, for a junk user param");
});

test("a userId from another org returns an empty scoped view (tenant isolation)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const other = await seedOrgAdmin(ctx);
  const outsider = await seedMember(other.orgId, "outsider");
  await svc.record(other.orgId, outsider.id, outsider.email, { kind: "skill", name: "secretskill" });

  // Filtering org A by a user that only exists in org B yields nothing (org_id clause guards it).
  const scoped = await svc.usage(orgId, 30, outsider.id);
  assert.equal(scoped.totals.events, 0, "no cross-org leakage");
  assert.equal(scoped.byAsset.length, 0);
});
