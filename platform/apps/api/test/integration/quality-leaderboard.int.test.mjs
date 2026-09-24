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

// Seed a team with two devs (alice clean, bob rough) and a non-admin team lead.
async function seedTeam(orgId) {
  const teamId = randomUUID(), alice = randomUUID(), bob = randomUUID(), lead = randomUUID();
  const q = (sql, replacements) => ctx.seq.query(sql, { replacements });
  await q(`INSERT INTO teams (id, org_id, name, slug, lead_user_id, created_at) VALUES (:id,:org,'Core','core',:lead, now())`, { id: teamId, org: orgId, lead });
  for (const [id, username] of [[alice, "alice"], [bob, "bob"], [lead, "lead"]]) {
    await q(`INSERT INTO users (id, username, email, role, org_id, team_id, created_at) VALUES (:id,:u,:email,'member',:org,:team, now())`,
      { id, u: username, email: `${username}@x.test`, org: orgId, team: username === "lead" ? null : teamId });
  }
  // alice: one clean session (an allowed approval, no tool errors).
  await q(`INSERT INTO approvals (id, org_id, user_id, session_id, status, created_at) VALUES (:id,:org,:uid,'sA','allow', now())`, { id: randomUUID(), org: orgId, uid: alice });
  // bob: one rough session — a denial AND a tool error.
  await q(`INSERT INTO approvals (id, org_id, user_id, session_id, status, created_at) VALUES (:id,:org,:uid,'sB','deny', now())`, { id: randomUUID(), org: orgId, uid: bob });
  await q(`INSERT INTO tool_outcomes (id, org_id, user_id, tool_name, outcome, session_id, ts) VALUES (:id,:org,:uid,'Bash','error','sB', now())`, { id: randomUUID(), org: orgId, uid: bob });
  return { teamId, alice, bob, lead };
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

test("manager scope: a team lead sees only their team; a plain member is 403", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const { lead } = await seedTeam(orgId);
  const leadTok = token(ctx, { userId: lead, orgId, role: "member", username: "lead" });
  const asLead = await api(ctx, "/quality/leaderboard?groupBy=user", { token: leadTok });
  assert.equal(asLead.status, 200);
  const labels = asLead.body.rows.map((r) => r.label).sort();
  assert.deepEqual(labels, ["alice", "bob"], "scoped to the led team's members");

  const strangerTok = token(ctx, { userId: randomUUID(), orgId, role: "member", username: "nobody" });
  assert.equal((await api(ctx, "/quality/leaderboard", { token: strangerTok })).status, 403);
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
