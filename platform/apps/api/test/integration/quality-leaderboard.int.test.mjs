// Integration test — Phase 3 team-lead leaderboard + per-person Coach against the REAL app + Postgres.
// Proves: (1) the leaderboard rolls per-user session health up by developer and by team, worst-first,
// from deterministic governance rows (approvals + tool_outcomes); (2) manager scope is enforced — an org
// admin sees the whole org, a team LEAD sees only their team, a plain member is 403; (3) /quality/coach
// is self-service and returns the caller's own actionable nudges.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

// Seed team Core (alice clean, bob rough) with a non-admin lead, a SECOND team Other with an
// out-of-scope but session-bearing dev (carol), and an EMPTY team with only a lead. carol is the
// regression guard for the authz leak: a Core lead must NOT see her; the empty team guards fail-closed.
async function seedTeam(orgId) {
  const core = randomUUID(), other = randomUUID(), empty = randomUUID();
  const alice = randomUUID(), bob = randomUUID(), lead = randomUUID(), carol = randomUUID(), emptyLead = randomUUID();
  const q = (sql, replacements) => ctx.seq.query(sql, { replacements });
  await q(`INSERT INTO teams (id, org_id, name, slug, lead_user_id, created_at) VALUES (:id,:org,'Core','core',:lead, now())`, { id: core, org: orgId, lead });
  await q(`INSERT INTO teams (id, org_id, name, slug, lead_user_id, created_at) VALUES (:id,:org,'Other','other',NULL, now())`, { id: other, org: orgId });
  await q(`INSERT INTO teams (id, org_id, name, slug, lead_user_id, created_at) VALUES (:id,:org,'Empty','empty',:lead, now())`, { id: empty, org: orgId, lead: emptyLead });
  const users = [[alice, "alice", core], [bob, "bob", core], [lead, "lead", null], [carol, "carol", other], [emptyLead, "emptylead", null]];
  for (const [id, username, team] of users) {
    await q(`INSERT INTO users (id, username, email, role, org_id, team_id, created_at) VALUES (:id,:u,:email,'member',:org,:team, now())`,
      { id, u: username, email: `${username}@x.test`, org: orgId, team });
  }
  // alice: one clean session (an allowed approval, no tool errors).
  await q(`INSERT INTO approvals (id, org_id, user_id, session_id, status, created_at) VALUES (:id,:org,:uid,'sA','allow', now())`, { id: randomUUID(), org: orgId, uid: alice });
  // bob: one rough session — a denial AND a tool error.
  await q(`INSERT INTO approvals (id, org_id, user_id, session_id, status, created_at) VALUES (:id,:org,:uid,'sB','deny', now())`, { id: randomUUID(), org: orgId, uid: bob });
  await q(`INSERT INTO tool_outcomes (id, org_id, user_id, tool_name, outcome, session_id, ts) VALUES (:id,:org,:uid,'Bash','error','sB', now())`, { id: randomUUID(), org: orgId, uid: bob });
  // carol: an OUT-OF-CORE session-bearing dev — a Core lead must never see her.
  await q(`INSERT INTO approvals (id, org_id, user_id, session_id, status, created_at) VALUES (:id,:org,:uid,'sC','allow', now())`, { id: randomUUID(), org: orgId, uid: carol });
  await q(`INSERT INTO tool_outcomes (id, org_id, user_id, tool_name, outcome, session_id, ts) VALUES (:id,:org,:uid,'Bash','error','sC', now())`, { id: randomUUID(), org: orgId, uid: carol });
  return { core, other, empty, alice, bob, lead, carol, emptyLead };
}

test("leaderboard(user): rolls up per developer, worst-first, org admin sees the whole org", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const { bob } = await seedTeam(orgId);
  const res = await api(ctx, "/quality/leaderboard?groupBy=user&days=30", { token: adminToken });
  assert.equal(res.status, 200);
  assert.equal(res.body.groupBy, "user");
  const alice = res.body.rows.find((r) => r.label === "alice");
  const bobRow = res.body.rows.find((r) => r.label === "bob");
  assert.ok(alice && bobRow);
  assert.equal(alice.score, 100);          // clean
  assert.equal(bobRow.score, 0);           // 0/1 clean
  assert.equal(bobRow.avgErrors, 1);
  assert.equal(res.body.rows[0].label, "bob"); // worst first
});

test("leaderboard(team): sums the team into one row", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  await seedTeam(orgId);
  const res = await api(ctx, "/quality/leaderboard?groupBy=team", { token: adminToken });
  assert.equal(res.status, 200);
  const core = res.body.rows.find((r) => r.label === "Core");
  assert.equal(core.members, 2);
  assert.equal(core.sessions, 2);
  assert.equal(core.score, 50);            // 1 of 2 clean
});

test("manager scope: a team lead sees ONLY their team — an out-of-team active dev is excluded; a plain member is 403", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const { lead } = await seedTeam(orgId);
  const leadTok = token(ctx, { userId: lead, orgId, role: "member", username: "lead" });
  const asLead = await api(ctx, "/quality/leaderboard?groupBy=user", { token: leadTok });
  assert.equal(asLead.status, 200);
  const labels = asLead.body.rows.map((r) => r.label).sort();
  assert.deepEqual(labels, ["alice", "bob"], "scoped to the led team's members — carol (team Other) must NOT leak");
  assert.equal(asLead.body.rows.some((r) => r.label === "carol"), false, "no cross-team PII leak");

  const strangerTok = token(ctx, { userId: randomUUID(), orgId, role: "member", username: "nobody" });
  assert.equal((await api(ctx, "/quality/leaderboard", { token: strangerTok })).status, 403);
});

test("manager scope fail-closed: a lead of a member-less team gets an empty leaderboard (200, not 500, not the whole org)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const { emptyLead } = await seedTeam(orgId);
  const emptyTok = token(ctx, { userId: emptyLead, orgId, role: "member", username: "emptylead" });
  const res = await api(ctx, "/quality/leaderboard?groupBy=user", { token: emptyTok });
  assert.equal(res.status, 200, "empty team must not 500");
  assert.deepEqual(res.body.rows, [], "empty team scope matches nobody — never the whole org");
});

test("admin ?team= actually scopes to that team", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const { other } = await seedTeam(orgId);
  const res = await api(ctx, `/quality/leaderboard?groupBy=user&team=${other}`, { token: adminToken });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.rows.map((r) => r.label), ["carol"], "?team=Other returns only carol, not alice/bob");
});

test("coach: self-service; the rough dev gets tool-error + denial nudges", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const { bob } = await seedTeam(orgId);
  const bobTok = token(ctx, { userId: bob, orgId, role: "member", username: "bob" });
  const res = await api(ctx, "/quality/coach?days=30", { token: bobTok });
  assert.equal(res.status, 200);
  assert.equal(res.body.subject, "bob");
  assert.equal(res.body.score, 0);
  const ids = res.body.nudges.map((n) => n.id);
  assert.ok(ids.includes("tool-errors"));
  assert.ok(ids.includes("gate-denials"));
});

const usageSrc = (orgId, userId, email, source, model, tokens, cost, saved = 0) =>
  ctx.seq.query(
    `INSERT INTO usage_events (id,org_id,ts,provider,source,user_email,user_id,model,input_tokens,output_tokens,cost_usd,saved_usd)
     VALUES (:id,:o,now(),'anthropic',:src,:email,:uid,:m,:it,0,:c,:sv)`,
    { replacements: { id: randomUUID(), o: orgId, src: source, email, uid: userId, m: model, it: tokens, c: cost, sv: saved } });
const usage = (orgId, userId, email, model, tokens, cost) => usageSrc(orgId, userId, email, "otel", model, tokens, cost);

test("coach: model efficiency — a clean, premium-heavy dev is nudged toward a cheaper tier (used vs. suggested)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const { alice } = await seedTeam(orgId); // alice = one clean session (score 100, 0 errors)
  await usage(orgId, alice, "alice@x.test", "claude-opus-4-8", 900000, 90); // premium-heavy spend
  await usage(orgId, alice, "alice@x.test", "claude-sonnet-5", 100000, 10);
  const aliceTok = token(ctx, { userId: alice, orgId, role: "member", username: "alice" });
  const res = await api(ctx, "/quality/coach?days=30", { token: aliceTok });
  assert.equal(res.status, 200);
  const me = res.body.modelEfficiency;
  assert.ok(me, "coach returns model efficiency");
  assert.ok(me.premiumShare > 0.6, "premium dominates the token volume");
  assert.match(me.used, /premium/i);
  assert.ok(me.suggestion, "clean + premium-heavy → a downgrade suggestion");
  assert.match(me.suggestion.detail, /cheaper|Sonnet|Haiku|routine|standard|economy/i);
});

test("coach: model efficiency counts each call once — overlapping sources are NOT double-counted", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const { alice } = await seedTeam(orgId);
  // gateway (authoritative): 20% premium by tokens. otel (overlaps the same calls): 100% premium.
  // Summing both would inflate premiumShare to ~0.58; the fix picks the authoritative source (gateway)
  // only, so premiumShare must be ~0.2.
  await usageSrc(orgId, alice, "alice@x.test", "gateway", "claude-opus-4-8", 200000, 20, 5);
  await usageSrc(orgId, alice, "alice@x.test", "gateway", "claude-sonnet-5", 800000, 40, 0);
  await usageSrc(orgId, alice, "alice@x.test", "otel", "claude-opus-4-8", 900000, 90);
  const tok = token(ctx, { userId: alice, orgId, role: "member", username: "alice" });
  const me = (await api(ctx, "/quality/coach?days=30", { token: tok })).body.modelEfficiency;
  assert.ok(me.premiumShare <= 0.25, `premium share from gateway only (~0.2), not the ~0.58 of summed sources — got ${me.premiumShare}`);
  assert.equal(me.savedUsd, 5, "routing savings summed from gateway rows only");
});
