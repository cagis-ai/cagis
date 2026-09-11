// Integration test — drill-down detail for the first-party "Skill & plugin usage" section
// (/inventory/usage/detail). The dashboard makes the per-asset "Users" count and each By-user row
// clickable; this endpoint returns the underlying rows in two modes, org-scoped and fail-safe:
//   • asset mode  ?name=<n>&kind=<k>&days=N  → WHICH users ran that asset  [{userId,user,invocations,lastUsed}]
//   • user  mode  ?userId=<uuid>&days=N      → WHAT that user runs          [{kind,name,invocations,lastUsed}]
// Boots the REAL app + service against docker Postgres.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/usage-detail.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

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

test("asset mode: returns which users ran an asset, ranked by invocations", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const alice = await seedMember(orgId, "alice");
  const bob = await seedMember(orgId, "bob");
  // pptx: alice×3, bob×1. github(mcp): alice×1. docx(skill): bob×2.
  for (let i = 0; i < 3; i++) await svc.record(orgId, alice.id, alice.email, { kind: "skill", name: "pptx" });
  await svc.record(orgId, bob.id, bob.email, { kind: "skill", name: "pptx" });
  await svc.record(orgId, alice.id, alice.email, { kind: "mcp", name: "github" });
  for (let i = 0; i < 2; i++) await svc.record(orgId, bob.id, bob.email, { kind: "skill", name: "docx" });

  const d = await svc.usageDetail(orgId, 30, { name: "pptx", kind: "skill" });
  assert.equal(d.mode, "asset");
  assert.equal(d.rows.length, 2, "two users ran pptx");
  assert.equal(d.rows[0].user, "alice", "ranked by invocations desc → alice first");
  assert.equal(d.rows[0].invocations, 3);
  assert.equal(d.rows[0].userId, alice.id, "carries userId");
  assert.ok(d.rows[0].lastUsed, "carries last-used");
  assert.equal(d.rows[1].user, "bob");
  assert.equal(d.rows[1].invocations, 1);
  assert.equal(d.total, 2);

  // kind disambiguates a name that exists under two kinds — asking for pptx as mcp yields nobody.
  const none = await svc.usageDetail(orgId, 30, { name: "pptx", kind: "mcp" });
  assert.equal(none.rows.length, 0, "kind filter applied");

  // name match is case-insensitive (matches the rollup + gap joins).
  const ci = await svc.usageDetail(orgId, 30, { name: "PPTX", kind: "skill" });
  assert.equal(ci.rows.length, 2, "case-insensitive name match");
});

test("asset mode over HTTP scopes to the org and honors a user filter", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const alice = await seedMember(orgId, "alice");
  const bob = await seedMember(orgId, "bob");
  for (let i = 0; i < 2; i++) await svc.record(orgId, alice.id, alice.email, { kind: "skill", name: "shared" });
  await svc.record(orgId, bob.id, bob.email, { kind: "skill", name: "shared" });

  const res = await api(ctx, `/inventory/usage/detail?days=30&kind=skill&name=shared`, { token: adminToken });
  assert.equal(res.status, 200);
  assert.equal(res.body.rows.length, 2, "both users over HTTP");

  // A user filter narrows the asset detail to that employee (matches the page's scoped byAsset table).
  const scoped = await api(ctx, `/inventory/usage/detail?days=30&kind=skill&name=shared&user=${alice.id}`, { token: adminToken });
  assert.equal(scoped.body.rows.length, 1, "user filter applied");
  assert.equal(scoped.body.rows[0].user, "alice");
});

test("user mode: returns what one user runs, ranked by invocations", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const alice = await seedMember(orgId, "alice");
  for (let i = 0; i < 4; i++) await svc.record(orgId, alice.id, alice.email, { kind: "skill", name: "pptx" });
  await svc.record(orgId, alice.id, alice.email, { kind: "mcp", name: "github" });

  const d = await svc.usageDetail(orgId, 30, { userId: alice.id });
  assert.equal(d.mode, "user");
  assert.equal(d.rows.length, 2, "two assets");
  assert.equal(d.rows[0].name, "pptx", "ranked by invocations → pptx first");
  assert.equal(d.rows[0].kind, "skill");
  assert.equal(d.rows[0].invocations, 4);
  assert.equal(d.rows[1].name, "github");

  const res = await api(ctx, `/inventory/usage/detail?days=30&userId=${alice.id}`, { token: adminToken });
  assert.equal(res.status, 200);
  assert.equal(res.body.rows.length, 2);
});

test("fail-safe & tenant isolation: junk params, missing selector, cross-org", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const alice = await seedMember(orgId, "alice");
  await svc.record(orgId, alice.id, alice.email, { kind: "skill", name: "pptx" });
  const other = await seedOrgAdmin(ctx);
  const outsider = await seedMember(other.orgId, "outsider");
  await svc.record(other.orgId, outsider.id, outsider.email, { kind: "skill", name: "secretskill" });

  // No selector (neither name nor userId) → empty, not an error.
  const empty = await svc.usageDetail(orgId, 30, {});
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.total, 0);

  // A junk (non-UUID) userId is dropped by the boundary → empty user-mode view, never a 500 uuid compare.
  const junk = await api(ctx, `/inventory/usage/detail?days=30&userId=${encodeURIComponent("not-a-uuid'; DROP TABLE users;--")}`, { token: adminToken });
  assert.equal(junk.status, 200, "junk userId → 200, not 500");
  assert.equal(junk.body.rows.length, 0);

  // Another org's user in THIS org's detail → nothing (org_id clause guards it).
  const iso = await svc.usageDetail(orgId, 30, { userId: outsider.id });
  assert.equal(iso.rows.length, 0, "no cross-org leakage in user mode");

  // Another org's asset name in THIS org → nothing.
  const isoAsset = await svc.usageDetail(orgId, 30, { name: "secretskill", kind: "skill" });
  assert.equal(isoAsset.rows.length, 0, "no cross-org leakage in asset mode");

  // A member (non-admin) cannot read the detail endpoint (org-admin only, like the rollup).
  const memberTok = token(ctx, { userId: alice.id, orgId, role: "member", username: "alice" });
  const forbidden = await api(ctx, `/inventory/usage/detail?days=30&kind=skill&name=pptx`, { token: memberTok });
  assert.equal(forbidden.status, 403, "org-admin only");
});
