// Integration test — the TEAM LEAD persona: a team lead (member with teams.lead_user_id = them) can see
// EVERYTHING about their team's members (identity, capabilities, usage/cost, last-seen) + the team's
// budget/routing posture — scoped to teams they lead, and NOTHING outside them. Boots the real app.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/*.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

async function seedTeam(orgId, name, leadUserId = null) {
  const id = randomUUID();
  await ctx.seq.query("INSERT INTO teams (id,org_id,name,slug,lead_user_id,created_at) VALUES (:id,:o,:n,:s,:l,now())",
    { replacements: { id, o: orgId, n: name, s: name.toLowerCase().replace(/\W+/g, "-") + "-" + randomBytes(3).toString("hex"), l: leadUserId } });
  return id;
}
async function seedMember(orgId, { key, teamId = null, role = "member", capabilities = null, costUsd = 0 }) {
  const id = randomUUID();
  const email = `${key}-${randomBytes(3).toString("hex")}@int.test`;
  await ctx.seq.query(
    "INSERT INTO users (id,username,email,role,org_id,team_id,api_token_hash,capabilities,created_at) VALUES (:id,:u,:e,:r,:o,:tm,:h,:caps,now())",
    { replacements: { id, u: key, e: email, r: role, o: orgId, tm: teamId, h: randomBytes(8).toString("hex"), caps: capabilities ? JSON.stringify(capabilities) : null } });
  if (costUsd > 0) {
    await ctx.seq.query(
      "INSERT INTO usage_events (id,org_id,user_id,user_email,team_id,source,provider,cost_usd,input_tokens,output_tokens,ts) VALUES (:id,:o,:uid,:e,:tm,'gateway','anthropic',:c,100,50,now())",
      { replacements: { id: "ue_" + randomBytes(8).toString("hex"), o: orgId, uid: id, e: email, tm: teamId, c: costUsd } });
  }
  return { id, email };
}
async function setTeamLead(teamId, userId) {
  await ctx.seq.query("UPDATE teams SET lead_user_id=:u WHERE id=:t", { replacements: { u: userId, t: teamId } });
}
const memberJwt = (orgId, userId, username = "lead") => token(ctx, { userId, orgId, role: "member", username });

// ── /auth/me exposes the teams a user leads, so the nav can render a "My team" area + switcher ──
test("/auth/me returns leadsTeamIds for a team lead", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const teamId = await seedTeam(orgId, "Platform");
  const lead = await seedMember(orgId, { key: "lead", teamId });
  await setTeamLead(teamId, lead.id);

  const { status, body } = await api(ctx, "/auth/me", { token: memberJwt(orgId, lead.id) });
  assert.equal(status, 200);
  assert.equal(body.leadsTeams, true);
  assert.ok(Array.isArray(body.leadsTeamIds), "leadsTeamIds is an array");
  assert.equal(body.leadsTeamIds.length, 1);
  assert.equal(body.leadsTeamIds[0].id, teamId);
  assert.equal(body.leadsTeamIds[0].name, "Platform");
});

test("/auth/me leadsTeamIds is empty for a non-lead member", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const m = await seedMember(orgId, { key: "plain" });
  const { body } = await api(ctx, "/auth/me", { token: memberJwt(orgId, m.id) });
  assert.equal(body.leadsTeams, false);
  assert.deepEqual(body.leadsTeamIds, []);
});

// ── A team lead sees EVERYTHING about their team's members, scoped to the team they lead ──
test("team lead sees full member detail (identity, capabilities, usage) for their team", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const teamId = await seedTeam(orgId, "Payments");
  const lead = await seedMember(orgId, { key: "lead", teamId, costUsd: 3 });
  await setTeamLead(teamId, lead.id);
  const alice = await seedMember(orgId, { key: "alice", teamId, capabilities: { dlp: false }, costUsd: 7 });
  await seedMember(orgId, { key: "bob", teamId, costUsd: 5 });
  // A member of ANOTHER team must never appear.
  const otherTeam = await seedTeam(orgId, "Other");
  await seedMember(orgId, { key: "outsider", teamId: otherTeam, costUsd: 99 });

  const { status, body } = await api(ctx, `/teams/${teamId}/members`, { token: memberJwt(orgId, lead.id) });
  assert.equal(status, 200);
  assert.equal(body.team.id, teamId);
  assert.equal(body.team.name, "Payments");
  // Team spend = sum of this team's gateway cost (3+7+5), never the other team's 99.
  assert.equal(Math.round(body.team.spendUsd), 15);
  const byName = Object.fromEntries(body.members.map((m) => [m.username, m]));
  assert.ok(byName.lead && byName.alice && byName.bob, "all three team members present");
  assert.ok(!body.members.some((m) => m.username === "outsider"), "another team's member never leaks");
  // Full detail per member: identity, role, capability overrides, and metered cost.
  assert.equal(byName.alice.email.startsWith("alice-"), true);
  assert.equal(byName.alice.role, "member");
  assert.equal(byName.alice.capabilities.dlp, false, "alice's DLP-off override is visible to the lead");
  assert.equal(byName.lead.capabilities.dlp, true, "default capability shows enabled");
  assert.equal(Math.round(byName.alice.costUsd), 7);
  assert.ok("lastSeen" in byName.alice && "activeDays" in byName.alice, "activity fields present");
});

// ── Last-seen must reflect first-party activity, not just LLM-gateway metering (gateway-less orgs) ──
test("member last-seen comes from agent-session activity even with NO usage_events (no LLM gateway)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const teamId = await seedTeam(orgId, "Ops");
  const lead = await seedMember(orgId, { key: "opslead", teamId });
  await setTeamLead(teamId, lead.id);
  // The exact prod situation: a member with ZERO usage_events (org runs no LLM gateway) but a FRESH agent
  // session. Before the fix, member.lastSeen came from MAX(usage_events.ts) only → always null → "—".
  const dev = await seedMember(orgId, { key: "opsdev", teamId }); // costUsd 0 → no usage_events row
  const seenAt = new Date(Date.now() - 3600 * 1000).toISOString(); // 1h ago
  await ctx.seq.query(
    "INSERT INTO agent_sessions (id,org_id,user_id,session_id,started_at,last_seen_at,decision_count) VALUES (:id,:o,:uid,:s,:st,:ls,1)",
    { replacements: { id: randomUUID(), o: orgId, uid: dev.id, s: "sess-" + randomBytes(4).toString("hex"), st: seenAt, ls: seenAt } },
  );

  const { status, body } = await api(ctx, `/teams/${teamId}/members`, { token: memberJwt(orgId, lead.id) });
  assert.equal(status, 200);
  const row = body.members.find((m) => m.username === "opsdev");
  assert.ok(row, "the member is listed");
  assert.equal(Math.round(row.costUsd), 0, "no gateway usage (usage_events empty)");
  assert.ok(row.lastSeen, "last-seen is populated from the agent session, not the empty usage_events");
  assert.ok(Math.abs(new Date(row.lastSeen).getTime() - new Date(seenAt).getTime()) < 2000, "last-seen ≈ the agent session's last_seen_at");
});

// ── Authz: a lead can't read a team they don't lead; a plain member can't read any team ──
test("team lead cannot read a team they don't lead; a non-lead member is forbidden", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const mine = await seedTeam(orgId, "Mine");
  const notMine = await seedTeam(orgId, "NotMine");
  const lead = await seedMember(orgId, { key: "lead", teamId: mine });
  await setTeamLead(mine, lead.id);
  await seedMember(orgId, { key: "x", teamId: notMine });
  const plain = await seedMember(orgId, { key: "plain" });

  assert.equal((await api(ctx, `/teams/${mine}/members`, { token: memberJwt(orgId, lead.id) })).status, 200);
  assert.equal((await api(ctx, `/teams/${notMine}/members`, { token: memberJwt(orgId, lead.id) })).status, 403);
  assert.equal((await api(ctx, `/teams/${mine}/members`, { token: memberJwt(orgId, plain.id) })).status, 403);
  assert.equal((await api(ctx, `/teams/${mine}/members`, { token: null })).status, 401);
});

// ── An org admin can read any team's members; cross-org is isolated ──
test("admin reads any team in their org; cross-org is denied", async () => {
  const a = await seedOrgAdmin(ctx);
  const b = await seedOrgAdmin(ctx);
  const teamA = await seedTeam(a.orgId, "A-Team");
  await seedMember(a.orgId, { key: "am", teamId: teamA });
  assert.equal((await api(ctx, `/teams/${teamA}/members`, { token: a.adminToken })).status, 200);
  // Org B admin resolves to org B → team A is not in scope.
  const rBad = await api(ctx, `/teams/${teamA}/members`, { token: b.adminToken });
  assert.ok(rBad.status === 403 || rBad.status === 404, `cross-org read denied (got ${rBad.status})`);
});
