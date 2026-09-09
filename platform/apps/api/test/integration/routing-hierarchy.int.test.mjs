// Integration test — LLM routing + budget hierarchy (org → team → user, most-specific wins).
// Boots the REAL Nest app (createApp) against the docker test Postgres, configures routing/budget at
// each level over HTTP (admin + self endpoints), then resolves them through the GATEWAY-facing
// /v1/routing surface exactly as the LLM gateway would — proving the cascade end-to-end.
//
// Run: from platform/apps/api, app built (npm run build) + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/*.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

// The gateway presents this shared secret on /v1/routing + /v1/llm/usage; set it BEFORE the app boots
// so assertGatewayService (reads process.env at request time) accepts our probes.
const SVC = "svc-secret-routing-hier";
process.env.CAGIS_GATEWAY_SECRET = SVC;

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// Insert a provisioned member with a KNOWN raw agent token (so we can call /v1/routing as them),
// optionally on a team. Returns { id, email, agentToken }.
async function seedAgent(orgId, { key, teamId = null } = {}) {
  const id = randomUUID();
  const email = `${key}-${randomBytes(3).toString("hex")}@int.test`;
  const raw = "cagis_" + randomBytes(24).toString("hex");
  await ctx.seq.query(
    "INSERT INTO users (id,username,email,role,org_id,team_id,api_token_hash,created_at) VALUES (:id,:u,:e,'member',:o,:tm,:h,now())",
    { replacements: { id, u: key, e: email, o: orgId, tm: teamId, h: sha256(raw) } },
  );
  return { id, email, agentToken: raw, memberJwt: token(ctx, { userId: id, orgId, role: "member", username: key }) };
}

// A gateway usage_events row (source='gateway' = budget-authoritative) for this month.
async function seedGatewayCost(orgId, { userId = null, email = null, teamId = null, costUsd }) {
  await ctx.seq.query(
    "INSERT INTO usage_events (id,org_id,user_id,user_email,team_id,source,provider,cost_usd,ts) VALUES (:id,:o,:uid,:e,:tm,'gateway','anthropic',:c,now())",
    { replacements: { id: "ue_" + randomBytes(8).toString("hex"), o: orgId, uid: userId, e: email, tm: teamId, c: costUsd } },
  );
}

// Fetch the gateway-facing resolved routing/budget for an agent token (what the LLM gateway pulls).
const routingFor = (agentToken) =>
  fetch(ctx.url + "/v1/routing", {
    method: "POST",
    headers: { authorization: `Bearer ${agentToken}`, "x-cagis-service": SVC, "content-type": "application/json" },
    body: "{}",
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const routingBody = (primary, key) => ({ enabled: true, primary, providers: { [primary]: { type: "anthropic", baseUrl: "https://api.anthropic.com", key } } });

// ── The core cascade: user > team > org, whole policy, resolved off the agent token ──────────────
test("routing resolves to the most-specific configured level (user > team > org)", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const team = await api(ctx, "/teams", { token: adminToken, method: "POST", body: { name: "Platform" } });
  assert.equal(team.status, 201, "team created");
  const teamId = team.body.id;
  const agent = await seedAgent(orgId, { key: "dev", teamId });

  // Configure all three levels with distinct provider keys.
  assert.equal((await api(ctx, "/org/routing", { token: adminToken, method: "PUT", body: routingBody("o", "sk-ORG-000000") })).status, 200);
  assert.equal((await api(ctx, `/teams/${teamId}/routing`, { token: adminToken, method: "PUT", body: routingBody("t", "sk-TEAM-000000") })).status, 200);
  assert.equal((await api(ctx, `/users/${agent.id}/routing`, { token: adminToken, method: "PUT", body: routingBody("u", "sk-USER-000000") })).status, 200);

  // Gateway view decrypts the winning level's key. User is most specific → sk-USER.
  let g = await routingFor(agent.agentToken);
  assert.equal(g.status, 201);
  assert.equal(g.body.enabled, true);
  assert.equal(g.body.primary, "u");
  assert.equal(g.body.providers.u.key, "sk-USER-000000", "user-level key wins");

  // Clear the user level → falls back to the TEAM policy (whole policy, not a merge).
  assert.equal((await api(ctx, `/users/${agent.id}/routing`, { token: adminToken, method: "PUT", body: { inherit: true } })).status, 200);
  g = await routingFor(agent.agentToken);
  assert.equal(g.body.primary, "t");
  assert.equal(g.body.providers.t.key, "sk-TEAM-000000", "team-level key wins once user inherits");
  assert.equal(g.body.providers.u, undefined, "no leftover user provider — whole policy replaced, not merged");

  // Clear the team level → falls back to ORG.
  assert.equal((await api(ctx, `/teams/${teamId}/routing`, { token: adminToken, method: "PUT", body: { inherit: true } })).status, 200);
  g = await routingFor(agent.agentToken);
  assert.equal(g.body.primary, "o");
  assert.equal(g.body.providers.o.key, "sk-ORG-000000", "org is the base once team + user inherit");
});

// ── Masked reads never leak keys; the gateway view is the only decrypted surface ─────────────────
test("admin + self reads mask keys; only /v1/routing decrypts", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, { key: "byok" });
  // Developer self-serves their own key (BYOK) — no admin role.
  const put = await api(ctx, "/me/routing", { token: agent.memberJwt, method: "PUT", body: routingBody("self", "sk-SELF-999999") });
  assert.equal(put.status, 200);
  assert.equal(put.body.providers.self.hasKey, true);
  assert.equal(put.body.providers.self.key, undefined, "self read is masked — no raw key");

  // Admin read of the same user is masked too.
  const adminRead = await api(ctx, `/users/${agent.id}/routing`, { token: adminToken });
  assert.equal(adminRead.status, 200);
  assert.equal(adminRead.body.providers.self.hasKey, true);
  assert.equal(adminRead.body.providers.self.key, undefined);

  // Gateway view for this user's token → decrypted (self level wins over the empty org).
  const g = await routingFor(agent.agentToken);
  assert.equal(g.body.primary, "self");
  assert.equal(g.body.providers.self.key, "sk-SELF-999999");
});

// ── A tighter user sub-cap fires on the user's own spend while the org cap isn't breached ────────
test("user-level budget blocks on the user's own spend (tighter sub-cap fires)", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, { key: "spender" });
  // Org routing so the gateway has providers to resolve; org budget generous, user budget tight.
  await api(ctx, "/org/routing", { token: adminToken, method: "PUT", body: routingBody("o", "sk-ORG-000000") });
  await api(ctx, "/org/budget", { token: adminToken, method: "PUT", body: { enabled: true, monthlyUsdLimit: 1000, onExceed: "block" } });
  await api(ctx, `/users/${agent.id}/budget`, { token: adminToken, method: "PUT", body: { enabled: true, monthlyUsdLimit: 5, onExceed: "block" } });
  // The user has spent $6 this month via the gateway (> their $5 cap, << org $1000).
  await seedGatewayCost(orgId, { userId: agent.id, email: agent.email, costUsd: 6 });

  const g = await routingFor(agent.agentToken);
  assert.equal(g.body.budget.enabled, true);
  assert.equal(g.body.budget.blocked, true, "user's own $5 budget is exceeded even though org budget isn't");
  assert.equal(g.body.budget.scope, "user");
  assert.match(g.body.budget.reason, /your monthly llm budget/i);
});

// ── Team-level budget checks TEAM spend (sum across the team) ─────────────────────────────────────
test("team-level budget blocks on the team's aggregate spend", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const team = await api(ctx, "/teams", { token: adminToken, method: "POST", body: { name: "Cost Center" } });
  const teamId = team.body.id;
  const a = await seedAgent(orgId, { key: "ta", teamId });
  const b = await seedAgent(orgId, { key: "tb", teamId });
  await api(ctx, "/org/routing", { token: adminToken, method: "PUT", body: routingBody("o", "sk-ORG-000000") });
  await api(ctx, `/teams/${teamId}/budget`, { token: adminToken, method: "PUT", body: { enabled: true, monthlyUsdLimit: 10, onExceed: "block" } });
  // Neither member alone exceeds $10, but together the team has spent $12.
  await seedGatewayCost(orgId, { userId: a.id, email: a.email, teamId, costUsd: 7 });
  await seedGatewayCost(orgId, { userId: b.id, email: b.email, teamId, costUsd: 5 });

  const g = await routingFor(a.agentToken);
  assert.equal(g.body.budget.blocked, true, "team spend $12 exceeds the $10 team cap");
  assert.equal(g.body.budget.scope, "team");
  assert.match(g.body.budget.reason, /team monthly llm budget/i);
});

// ── Safety: budgets STACK — a generous personal budget can't defeat the org ceiling ──────────────
test("a large user budget cannot loosen the org cap (budgets stack, tightest wins)", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const agent = await seedAgent(orgId, { key: "greedy" });
  await api(ctx, "/org/routing", { token: adminToken, method: "PUT", body: routingBody("o", "sk-ORG-000000") });
  await api(ctx, "/org/budget", { token: adminToken, method: "PUT", body: { enabled: true, monthlyUsdLimit: 10, onExceed: "block" } });
  // The developer sets themselves a huge personal cap — it must NOT override the org's $10 ceiling.
  await api(ctx, "/me/budget", { token: agent.memberJwt, method: "PUT", body: { enabled: true, monthlyUsdLimit: 1000000000, onExceed: "warn" } });
  await seedGatewayCost(orgId, { userId: agent.id, email: agent.email, costUsd: 15 });

  const g = await routingFor(agent.agentToken);
  assert.equal(g.body.budget.blocked, true, "org cap still blocks despite the huge personal budget");
  assert.equal(g.body.budget.scope, "org", "the breach is reported at the org level");
  assert.match(g.body.budget.reason, /org monthly llm budget/i);
});

// ── Authz: team + admin-user routing is admin-only; self endpoints are self-only ──────────────────
test("team/user routing require an admin; a member can only touch their own", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const team = await api(ctx, "/teams", { token: adminToken, method: "POST", body: { name: "Locked" } });
  const teamId = team.body.id;
  const agent = await seedAgent(orgId, { key: "m1" });
  const other = await seedAgent(orgId, { key: "m2" });

  // A member cannot set team routing, nor another user's routing, nor the org's.
  assert.equal((await api(ctx, `/teams/${teamId}/routing`, { token: agent.memberJwt, method: "PUT", body: routingBody("t", "sk-x-000000") })).status, 403);
  assert.equal((await api(ctx, `/users/${other.id}/routing`, { token: agent.memberJwt, method: "PUT", body: routingBody("u", "sk-x-000000") })).status, 403);
  assert.equal((await api(ctx, "/org/routing", { token: agent.memberJwt, method: "PUT", body: routingBody("o", "sk-x-000000") })).status, 403);
  // But they CAN set their own.
  assert.equal((await api(ctx, "/me/routing", { token: agent.memberJwt, method: "PUT", body: routingBody("self", "sk-ok-000000") })).status, 200);
});

// ── Tenancy: a team/user policy is never resolvable across orgs ───────────────────────────────────
test("cross-org isolation — an admin can't configure another org's team/user", async () => {
  const a = await seedOrgAdmin(ctx);
  const b = await seedOrgAdmin(ctx);
  const teamB = await api(ctx, "/teams", { token: b.adminToken, method: "POST", body: { name: "B-Team" } });
  const userB = await seedAgent(b.orgId, { key: "buser" });
  // Org A admin resolves to org A; targeting org B's team/user → 404 (not found in A's scope).
  assert.equal((await api(ctx, `/teams/${teamB.body.id}/routing`, { token: a.adminToken, method: "PUT", body: routingBody("t", "sk-x-000000") })).status, 404);
  assert.equal((await api(ctx, `/users/${userB.id}/routing`, { token: a.adminToken, method: "PUT", body: routingBody("u", "sk-x-000000") })).status, 404);
});
