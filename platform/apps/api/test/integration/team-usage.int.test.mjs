// Integration test — the TEAM-LEAD usage dashboard endpoint (GET /inventory/team-usage). A team lead sees
// their team's first-party asset-usage as a per-day trend + day×hour heatmap + a per-member breakdown that
// INCLUDES idle members (0 usage), scoped to teams they lead and nothing outside them. Boots the real app.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/team-usage.int.test.mjs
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
    { replacements: { id, o: orgId, n: name, s: name.toLowerCase() + "-" + randomBytes(3).toString("hex"), l: leadUserId } });
  return id;
}
async function seedMember(orgId, { key, teamId = null }) {
  const id = randomUUID();
  const email = `${key}-${randomBytes(3).toString("hex")}@int.test`;
  await ctx.seq.query("INSERT INTO users (id,username,email,role,org_id,team_id,api_token_hash,created_at) VALUES (:id,:u,:e,'member',:o,:tm,:h,now())",
    { replacements: { id, u: key, e: email, o: orgId, tm: teamId, h: randomBytes(8).toString("hex") } });
  return { id, username: key, email };
}
async function setLead(teamId, userId) { await ctx.seq.query("UPDATE teams SET lead_user_id=:u WHERE id=:t", { replacements: { u: userId, t: teamId } }); }
async function seedUsage(orgId, u, kind, name, ts) {
  await ctx.seq.query("INSERT INTO asset_usage_events (id,org_id,user_id,user_email,kind,name,source,ts) VALUES (:id,:o,:uid,:e,:k,:n,'claude-code',:ts)",
    { replacements: { id: "au_" + randomBytes(8).toString("hex"), o: orgId, uid: u.id, e: u.email, k: kind, n: name, ts } });
}
const jwt = (orgId, userId) => token(ctx, { userId, orgId, role: "member", username: "u" });
const sum = (arr, k = "value") => arr.reduce((a, r) => a + Number(r[k] || 0), 0);

test("team lead sees per-day trend + day×hour heatmap + per-member breakdown (incl. idle members), team-scoped", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const teamId = await seedTeam(orgId, "Payments");
  const lead = await seedMember(orgId, { key: "lead", teamId });
  await setLead(teamId, lead.id);
  const alice = await seedMember(orgId, { key: "alice", teamId });
  const bob = await seedMember(orgId, { key: "bob", teamId });        // idle — no usage
  // A member of ANOTHER team must never appear in this team's rollup.
  const otherTeam = await seedTeam(orgId, "Other");
  const outsider = await seedMember(orgId, { key: "outsider", teamId: otherTeam });

  const day = (n, h) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10) + `T${String(h).padStart(2, "0")}:00:00Z`;
  await seedUsage(orgId, alice, "skill", "pptx", day(2, 10));
  await seedUsage(orgId, alice, "skill", "pptx", day(2, 10));
  await seedUsage(orgId, alice, "skill", "pptx", day(5, 14)); // a different day
  await seedUsage(orgId, alice, "mcp", "github", day(2, 10));
  await seedUsage(orgId, outsider, "skill", "secret", day(1, 9)); // other team → must be excluded

  const { status, body } = await api(ctx, `/inventory/team-usage?days=30`, { token: jwt(orgId, lead.id) });
  assert.equal(status, 200);
  // Totals — alice's 4 events only; the outsider's is scoped out.
  assert.equal(body.totals.events, 4, "only this team's events counted");
  assert.equal(body.totals.activeUsers, 1, "only alice was active");
  assert.equal(body.totals.members, 3, "team roster = lead + alice + bob");
  // Time-series: per-day + day×hour both sum to the team's event count.
  assert.equal(sum(body.daily), 4, "daily trend sums to total events");
  assert.ok(body.daily.length >= 2, "activity on at least two distinct days");
  assert.equal(sum(body.heatmap), 4, "day×hour heatmap sums to total events");
  assert.ok(body.heatmap.every((c) => c.dow >= 0 && c.dow < 7 && c.hour >= 0 && c.hour < 24), "heatmap cells are valid dow/hour");
  // Per-member — EVERY member present, idle ones included with 0 so a lead can spot them; outsider excluded.
  const byUser = Object.fromEntries(body.members.map((m) => [m.user, m]));
  assert.ok(byUser.alice && byUser.lead && byUser.bob, "all three team members present");
  assert.ok(!body.members.some((m) => m.user === "outsider" || String(m.email).startsWith("outsider")), "another team's member never leaks");
  assert.equal(byUser.alice.invocations, 4);
  assert.equal(byUser.alice.activeDays, 2, "alice active on 2 distinct days");
  assert.equal(byUser.bob.invocations, 0, "idle member included with zero usage");
  assert.ok(Array.isArray(byUser.alice.daily) && byUser.alice.daily.length >= 1, "per-member daily sparkline data");
  // Busiest first.
  assert.equal(body.members[0].user, "alice");
  // Top assets.
  const byAsset = Object.fromEntries(body.byAsset.map((a) => [a.name, a]));
  assert.equal(byAsset.pptx.invocations, 3);
  assert.equal(byAsset.github.invocations, 1);
  assert.equal(body.byKind.skill, 3);
  assert.equal(body.byKind.mcp, 1);
});

test("authz: a plain member (even of the team) and an unauthenticated caller are rejected", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const teamId = await seedTeam(orgId, "Ops");
  const lead = await seedMember(orgId, { key: "lead", teamId });
  await setLead(teamId, lead.id);
  const member = await seedMember(orgId, { key: "member", teamId }); // a member, not a lead

  assert.equal((await api(ctx, `/inventory/team-usage`, { token: jwt(orgId, lead.id) })).status, 200);
  assert.equal((await api(ctx, `/inventory/team-usage`, { token: jwt(orgId, member.id) })).status, 403, "a non-lead member cannot read team usage");
  assert.equal((await api(ctx, `/inventory/team-usage`, { token: null })).status, 401);
});

test("a lead can only scope to a team they lead; ?team= to another team is forbidden", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const mine = await seedTeam(orgId, "Mine");
  const notMine = await seedTeam(orgId, "NotMine");
  const lead = await seedMember(orgId, { key: "lead", teamId: mine });
  await setLead(mine, lead.id);

  assert.equal((await api(ctx, `/inventory/team-usage?team=${mine}`, { token: jwt(orgId, lead.id) })).status, 200);
  assert.equal((await api(ctx, `/inventory/team-usage?team=${notMine}`, { token: jwt(orgId, lead.id) })).status, 403);
});

test("an org admin can read team usage for a team in their org", async () => {
  const a = await seedOrgAdmin(ctx);
  const teamId = await seedTeam(a.orgId, "A-Team");
  await seedMember(a.orgId, { key: "am", teamId });
  const { status, body } = await api(ctx, `/inventory/team-usage?team=${teamId}`, { token: a.adminToken });
  assert.equal(status, 200);
  assert.equal(body.totals.members, 1);
});
