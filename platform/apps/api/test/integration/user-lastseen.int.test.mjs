// Integration test — the People list shows each user's LAST INTERACTION with an LLM/agent, so an admin can
// tell who is active. It's the freshest of three first-party signals (governed sessions, LLM usage, skill
// usage), all keyed by user_id. Boots the real app + service against docker Postgres.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/user-lastseen.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { startTestApp, seedOrgAdmin, api } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

async function seedMember(orgId, key) {
  const id = randomUUID();
  const email = `${key}-${randomBytes(3).toString("hex")}@int.test`;
  await ctx.seq.query("INSERT INTO users (id,username,email,role,org_id,created_at) VALUES (:id,:u,:e,'member',:o,now())",
    { replacements: { id, u: key, e: email, o: orgId } });
  return { id, email, username: key };
}
const at = (daysAgo) => new Date(Date.now() - daysAgo * 86400000);

test("GET /users reports lastSeenAt = the freshest activity across sessions / LLM usage / skill usage", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const alice = await seedMember(orgId, "alice");
  const bob = await seedMember(orgId, "bob");
  const carol = await seedMember(orgId, "carol"); // no activity → null

  // alice: an LLM usage event 5 days ago + a governed session 1 day ago → last-seen should be the session.
  await ctx.seq.query("INSERT INTO usage_events (id,org_id,user_id,user_email,source,cost_usd,ts) VALUES (:id,:o,:uid,:e,'otel',0,:ts)",
    { replacements: { id: "ue_" + randomBytes(6).toString("hex"), o: orgId, uid: alice.id, e: alice.email, ts: at(5) } });
  await ctx.seq.query("INSERT INTO agent_sessions (id,org_id,user_id,session_id,started_at,last_seen_at,decision_count) VALUES (:id,:o,:uid,:s,:st,:ls,1)",
    { replacements: { id: `${orgId}:${alice.id}:s1`, o: orgId, uid: alice.id, s: "s1", st: at(1), ls: at(1) } });

  // bob: only skill usage, 2 days ago.
  await ctx.seq.query("INSERT INTO asset_usage_events (id,org_id,user_id,kind,name,ts) VALUES (:id,:o,:uid,'skill','pptx',:ts)",
    { replacements: { id: "au_" + randomBytes(6).toString("hex"), o: orgId, uid: bob.id, ts: at(2) } });

  const res = await api(ctx, `/users?org=${orgId}`, { token: adminToken });
  assert.equal(res.status, 200);
  const by = Object.fromEntries(res.body.map((u) => [u.username, u]));

  assert.ok(by.alice.lastSeenAt, "alice has a last-seen");
  const aliceAgeDays = (Date.now() - new Date(by.alice.lastSeenAt).getTime()) / 86400000;
  assert.ok(aliceAgeDays < 1.5, "alice's last-seen is the ~1-day-old session, NOT the 5-day-old LLM event");

  const bobAgeDays = (Date.now() - new Date(by.bob.lastSeenAt).getTime()) / 86400000;
  assert.ok(bobAgeDays > 1.5 && bobAgeDays < 2.5, "bob's last-seen is his ~2-day-old skill usage");

  assert.equal(by.carol.lastSeenAt, null, "a user with no activity has a null last-seen (idle)");
});

test("last-seen is org-scoped — another org's activity for the same user id never leaks", async () => {
  const a = await seedOrgAdmin(ctx);
  const b = await seedOrgAdmin(ctx);
  const u = await seedMember(a.orgId, "shared");
  // Activity recorded under org B for the same user id must not show on org A's list.
  await ctx.seq.query("INSERT INTO asset_usage_events (id,org_id,user_id,kind,name,ts) VALUES (:id,:o,:uid,'skill','x',now())",
    { replacements: { id: "au_" + randomBytes(6).toString("hex"), o: b.orgId, uid: u.id } });
  const res = await api(ctx, `/users?org=${a.orgId}`, { token: a.adminToken });
  const shared = res.body.find((x) => x.username === "shared");
  assert.equal(shared.lastSeenAt, null, "cross-org activity does not count");
});
