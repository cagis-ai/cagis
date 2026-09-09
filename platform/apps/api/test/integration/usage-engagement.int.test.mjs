// TEMPLATE integration test — the pattern every controller int-test follows. Boots the REAL Nest app
// (createApp, exact prod wiring: JwtGuard, scope(), Sequelize) against the docker test Postgres, seeds
// via SQL, and drives it over HTTP. Proves the auth boundary AND the business logic end-to-end, which
// the pure-unit controller tests (mocked services) cannot.
//
// Run: from platform/apps/api, with the app already built (npm run build) and the test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/*.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestApp, seedOrgAdmin, seedUser, api } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

// --- Auth boundary: the guard rejects before any handler logic runs. ---
test("GET /usage/engagement without a token → 401", async () => {
  const { status } = await api(ctx, "/usage/engagement");
  assert.equal(status, 401);
});

test("GET /usage/engagement with a forged/garbage bearer → 401", async () => {
  const { status } = await api(ctx, "/usage/engagement", { token: "not.a.jwt" });
  assert.equal(status, 401);
});

// --- Health: unauthenticated, reports the commit the deploy pins/verifies against. ---
test("GET /healthz is public and carries { ok, commit }", async () => {
  const { status, body } = await api(ctx, "/healthz");
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(typeof body.commit, "string");
});

// --- Core logic end-to-end: roster + usage_events → idle/light/moderate/heavy classification. ---
test("engagement classifies every provisioned seat into the right tier", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  // idle: provisioned, zero usage. light: active on 2 distinct days (≤ lightMaxDays=3 for a 30d window).
  // heavy vs moderate: both active on 5 distinct days, split by token VOLUME (heavy = top quartile).
  await seedUser(ctx, orgId, { key: "idle", events: [] });
  await seedUser(ctx, orgId, { key: "light", events: [{ daysAgo: 1, inputTokens: 10, outputTokens: 10 }, { daysAgo: 2, inputTokens: 10, outputTokens: 10 }] });
  await seedUser(ctx, orgId, { key: "heavy", events: [1, 2, 3, 4, 5].map((d) => ({ daysAgo: d, inputTokens: 100000, outputTokens: 100000 })) });
  await seedUser(ctx, orgId, { key: "moderate", events: [1, 2, 3, 4, 5].map((d) => ({ daysAgo: d, inputTokens: 50, outputTokens: 50 })) });
  // Un-provisioned (no agent token) — must NOT count toward provisioned seats.
  await seedUser(ctx, orgId, { key: "notoken", tokened: false, events: [{ daysAgo: 1, inputTokens: 999, outputTokens: 999 }] });

  const { status, body } = await api(ctx, "/usage/engagement?days=30", { token: adminToken });
  assert.equal(status, 200);
  assert.equal(body.suppressed, undefined, "org-admin (non-team) scope is never k-anon suppressed");
  assert.equal(body.provisioned, 4, "only the 4 tokened members are provisioned seats");
  assert.deepEqual(body.counts, { idle: 1, light: 1, moderate: 1, heavy: 1 });

  const byUser = Object.fromEntries(body.users.map((u) => [u.user, u]));
  assert.equal(byUser.idle.tier, "idle");
  assert.equal(byUser.idle.events, 0);
  assert.equal(byUser.light.tier, "light");
  assert.equal(byUser.light.activeDays, 2);
  assert.equal(byUser.heavy.tier, "heavy");
  assert.equal(byUser.moderate.tier, "moderate");
  // Heavy actually reports the larger token volume, and tokens are summed correctly.
  assert.equal(byUser.heavy.inputTokens, 500000);
  assert.ok(byUser.heavy.inputTokens > byUser.moderate.inputTokens);
  // The un-provisioned member never appears in the per-user rows.
  assert.ok(!body.users.some((u) => u.user.startsWith("notoken")));
});

// --- Isolation: an admin only ever sees their OWN org's seats. ---
test("engagement is org-scoped — no cross-org leakage", async () => {
  const a = await seedOrgAdmin(ctx);
  const b = await seedOrgAdmin(ctx);
  await seedUser(ctx, a.orgId, { key: "orgA", events: [{ daysAgo: 1, inputTokens: 5, outputTokens: 5 }] });
  await seedUser(ctx, b.orgId, { key: "orgB", events: [{ daysAgo: 1, inputTokens: 5, outputTokens: 5 }] });

  const { body } = await api(ctx, "/usage/engagement", { token: a.adminToken });
  assert.equal(body.provisioned, 1);
  assert.ok(body.users.every((u) => u.user.startsWith("orgA")), "org A admin must not see org B users");
});

// Isolation of USAGE ATTRIBUTION, not just the roster. usage_events key on (org_id, user_email) and
// user_email is unique only WITHIN an org — so seed the SAME email in both orgs with DIFFERENT token
// volumes. If usageByEmail's orgId filter regressed to email-only, org A's row would show A+B tokens.
// This is the assertion that actually exercises the attribution filter (the roster test above does not).
test("engagement never attributes another org's usage to a shared email", async () => {
  const a = await seedOrgAdmin(ctx);
  const b = await seedOrgAdmin(ctx);
  const shared = `shared-${Math.random().toString(36).slice(2, 8)}@int.test`;
  await seedUser(ctx, a.orgId, { key: "orgA", email: shared, events: [{ daysAgo: 1, inputTokens: 111, outputTokens: 0 }] });
  await seedUser(ctx, b.orgId, { key: "orgB", email: shared, events: [{ daysAgo: 1, inputTokens: 999, outputTokens: 0 }] });

  const { body } = await api(ctx, "/usage/engagement", { token: a.adminToken });
  assert.equal(body.provisioned, 1);
  assert.equal(body.users.length, 1);
  assert.equal(body.users[0].inputTokens, 111, "org A must see ONLY its own tokens for the shared email — never 111+999");
  assert.equal(body.totals.inputTokens, 111, "org-level totals are org-scoped too");
});
