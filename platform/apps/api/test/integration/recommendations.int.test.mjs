// Integration test — the interaction advisor's first signals (GET /recommendations). Personal,
// self-scoped, metadata-only: it turns data CAGIS already collects into "here's how to work better
// with your agent" nudges. Phase 1 covers the two capability nudges:
//   • team_skill    — a skill/plugin your teammates use that you haven't (falls back to org-popular)
//   • unused_install— something installed under your name that you've never run
// Boots the REAL app + service against docker Postgres.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/recommendations.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { startTestApp, seedOrgAdmin, api, token } from "../helpers/harness.mjs";

const require = createRequire(import.meta.url);
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { RecommendationsService } = require(join(API_DIR, "dist", "recommendations", "recommendations.service.js"));

let ctx, svc;
before(async () => { ctx = await startTestApp(); svc = ctx.app.get(RecommendationsService); });
after(async () => { await ctx?.close(); });

async function member(orgId, key, teamId = null) {
  const id = randomUUID();
  const email = `${key}-${randomBytes(3).toString("hex")}@int.test`;
  await ctx.seq.query("INSERT INTO users (id,username,email,role,org_id,team_id,created_at) VALUES (:id,:u,:e,'member',:o,:t,now())",
    { replacements: { id, u: key, e: email, o: orgId, t: teamId } });
  return { id, email, username: key };
}
async function seedTeam(orgId, name) {
  const id = randomUUID();
  await ctx.seq.query("INSERT INTO teams (id,org_id,name,created_at) VALUES (:id,:o,:n,now())", { replacements: { id, o: orgId, n: name } });
  return id;
}
async function use(orgId, user, kind, name, n = 1) {
  for (let i = 0; i < n; i++)
    await ctx.seq.query("INSERT INTO asset_usage_events (id,org_id,user_id,user_email,kind,name,ts) VALUES (:id,:o,:uid,:e,:k,:n,now())",
      { replacements: { id: randomUUID(), o: orgId, uid: user.id, e: user.email, k: kind, n: name } });
}
async function install(orgId, ownerEmail, type, name) {
  await ctx.seq.query(
    "INSERT INTO assets (id,org_id,device_id,type,name,owner_email,source,risk_level,first_seen_at,last_seen_at,created_at) VALUES (:id,:o,'d1',:ty,:n,:oe,'plugin','low',now(),now(),now())",
    { replacements: { id: randomUUID(), o: orgId, ty: type, n: name, oe: ownerEmail } });
}
async function deny(orgId, user, tool, n = 1) {
  for (let i = 0; i < n; i++)
    await ctx.seq.query("INSERT INTO approvals (id,org_id,user_id,tool_name,status,session_id,created_at) VALUES (:id,:o,:uid,:t,'deny',:sid,now())",
      { replacements: { id: randomUUID(), o: orgId, uid: user.id, t: tool, sid: `s-${randomBytes(2).toString("hex")}` } });
}
async function spend(orgId, user, teamId, costUsd) {
  await ctx.seq.query("INSERT INTO usage_events (id,org_id,ts,source,user_email,user_id,team_id,cost_usd) VALUES (:id,:o,now(),'gateway',:e,:uid,:t,:c)",
    { replacements: { id: randomUUID(), o: orgId, e: user.email, uid: user.id, t: teamId, c: costUsd } });
}
async function fail(orgId, user, tool, n = 1) {
  for (let i = 0; i < n; i++)
    await ctx.seq.query("INSERT INTO tool_outcomes (id,org_id,user_id,tool_name,outcome,session_id,ts) VALUES (:id,:o,:uid,:t,'error',:sid,now())",
      { replacements: { id: randomUUID(), o: orgId, uid: user.id, t: tool, sid: `s-${randomBytes(2).toString("hex")}` } });
}

test("team_skill: recommends what teammates use that I haven't; excludes what I already use", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const team = await seedTeam(orgId, "Payments");
  const alice = await member(orgId, "alice", team);
  const bob = await member(orgId, "bob", team);
  const dave = await member(orgId, "dave", team); // "me"

  // alice + bob both use pptx(skill) and github(mcp). dave uses only docx(skill).
  await use(orgId, alice, "skill", "pptx", 3); await use(orgId, alice, "mcp", "github", 2);
  await use(orgId, bob, "skill", "pptx", 1); await use(orgId, bob, "mcp", "github", 1);
  await use(orgId, dave, "skill", "docx", 2);

  const r = await svc.forUser(orgId, dave.id, 30);
  const team_ = r.recommendations.filter((x) => x.kind === "team_skill");
  const names = team_.map((x) => x.asset.name).sort();
  assert.deepEqual(names, ["github", "pptx"], "recommends both teammate-adopted assets");
  const pptx = team_.find((x) => x.asset.name === "pptx");
  assert.equal(pptx.evidence.adopters, 2, "counts distinct teammate adopters");
  assert.equal(pptx.evidence.scope, "team");
  assert.ok(!team_.some((x) => x.asset.name === "docx"), "does not recommend what I already use");
  assert.ok(pptx.priority > 40, "team nudges outrank unused-install nudges");
});

test("unused_install: flags something installed under my name that I never run", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const dave = await member(orgId, "dave");
  await install(orgId, dave.email, "skill", "code-reviewer");   // installed, never used
  await install(orgId, dave.email, "skill", "pptx");            // installed AND used → not flagged
  await use(orgId, dave, "skill", "pptx", 1);

  const r = await svc.forUser(orgId, dave.id, 30);
  const unused = r.recommendations.filter((x) => x.kind === "unused_install");
  const names = unused.map((x) => x.asset.name);
  assert.ok(names.includes("code-reviewer"), "flags the never-used install");
  assert.ok(!names.includes("pptx"), "does not flag an install I actually use");

  // HTTP surface: self-scoped from the token, any authenticated member.
  const res = await api(ctx, `/recommendations`, { token: token(ctx, { userId: dave.id, orgId, role: "member", username: "dave" }) });
  assert.equal(res.status, 200);
  assert.ok(res.body.recommendations.some((x) => x.kind === "unused_install" && x.asset.name === "code-reviewer"));
});

test("org-popular fallback when I'm on no team; and tenant isolation", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const a = await member(orgId, "a"); const b = await member(orgId, "b"); const c = await member(orgId, "c");
  const solo = await member(orgId, "solo"); // no team
  // 3 distinct org users use "gh-mcp"; solo hasn't → org-popular (needs >=3 adopters org-wide)
  for (const u of [a, b, c]) await use(orgId, u, "mcp", "gh-mcp", 1);
  const r = await svc.forUser(orgId, solo.id, 30);
  const rec = r.recommendations.find((x) => x.kind === "team_skill" && x.asset.name === "gh-mcp");
  assert.ok(rec, "org-popular asset surfaces for a teamless user");
  assert.equal(rec.evidence.scope, "org");

  // cross-org: another org's popular asset must not leak into this org's recommendations
  const other = await seedOrgAdmin(ctx);
  const o1 = await member(other.orgId, "o1"); const o2 = await member(other.orgId, "o2"); const o3 = await member(other.orgId, "o3");
  for (const u of [o1, o2, o3]) await use(other.orgId, u, "skill", "secretskill", 1);
  const r2 = await svc.forUser(orgId, solo.id, 30);
  assert.ok(!r2.recommendations.some((x) => x.asset && x.asset.name === "secretskill"), "no cross-org leakage");
});

test("used_not_inventoried: flags a skill/plugin the user runs that isn't in the governed inventory", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const dave = await member(orgId, "dave");
  await use(orgId, dave, "skill", "rogue-skill", 4);   // used, NOT inventoried → flagged
  await use(orgId, dave, "skill", "pptx", 2);           // used AND inventoried → not flagged
  await install(orgId, dave.email, "skill", "pptx");

  const r = await svc.forUser(orgId, dave.id, 30);
  const off = r.recommendations.filter((x) => x.kind === "used_not_inventoried");
  const names = off.map((x) => x.asset.name);
  assert.ok(names.includes("rogue-skill"), "flags the off-inventory asset");
  assert.ok(!names.includes("pptx"), "does not flag an inventoried asset the user runs");
  assert.equal(off.find((x) => x.asset.name === "rogue-skill").evidence.invocations, 4);
});

test("repeated_denial: flags a tool the user is repeatedly blocked on (>=3), not one-offs", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const dave = await member(orgId, "dave");
  await deny(orgId, dave, "Bash", 3);       // repeated → flagged
  await deny(orgId, dave, "WebFetch", 1);   // one-off → not flagged

  const r = await svc.forUser(orgId, dave.id, 30);
  const denials = r.recommendations.filter((x) => x.kind === "repeated_denial");
  assert.equal(denials.length, 1, "only the repeatedly-blocked tool");
  assert.equal(denials[0].asset.name, "Bash");
  assert.equal(denials[0].evidence.denials, 3);
  assert.ok(denials[0].priority > 40 && denials[0].priority < 80, "friction ranks between team nudges and unused-install");
});

test("repeated_failure: flags a tool whose calls errored >=3 times", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const dave = await member(orgId, "dave");
  await fail(orgId, dave, "WebFetch", 4);   // repeated errors → flagged
  await fail(orgId, dave, "Bash", 1);        // one-off → not flagged

  const r = await svc.forUser(orgId, dave.id, 30);
  const fails = r.recommendations.filter((x) => x.kind === "repeated_failure");
  assert.equal(fails.length, 1, "only the repeatedly-failing tool");
  assert.equal(fails[0].asset.name, "WebFetch");
  assert.equal(fails[0].evidence.failures, 4);
});

test("recordOutcome persists only real errors, and only feeds the signal for them", async () => {
  const require2 = createRequire(import.meta.url);
  const { AssetUsageService } = require2(join(API_DIR, "dist", "inventory", "asset-usage.service.js"));
  const usage = ctx.app.get(AssetUsageService);
  const { orgId } = await seedOrgAdmin(ctx);
  const dave = await member(orgId, "dave");
  for (let i = 0; i < 3; i++) assert.deepEqual(await usage.recordOutcome(orgId, dave.id, { toolName: "Bash", outcome: "error" }), { ok: true });
  assert.deepEqual(await usage.recordOutcome(orgId, dave.id, { toolName: "Bash", outcome: "success" }), { ok: false }, "non-errors are not recorded");
  assert.deepEqual(await usage.recordOutcome(orgId, dave.id, { toolName: "", outcome: "error" }), { ok: false }, "needs a tool name");

  const r = await svc.forUser(orgId, dave.id, 30);
  assert.ok(r.recommendations.some((x) => x.kind === "repeated_failure" && x.asset.name === "Bash"), "recorded errors feed the signal");
});

test("costly_vs_peers: fires when I spend >=2x team median, and is k-anonymized (>=3 peers)", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const team = await seedTeam(orgId, "Platform");
  const dave = await member(orgId, "dave", team);
  const alice = await member(orgId, "alice", team);
  const bob = await member(orgId, "bob", team);
  await spend(orgId, alice, team, 10); await spend(orgId, bob, team, 10); await spend(orgId, dave, team, 50); // median 10, dave 50 = 5x

  const r = await svc.forUser(orgId, dave.id, 30);
  const cost = r.recommendations.find((x) => x.kind === "costly_vs_peers");
  assert.ok(cost, "fires when well above the team median");
  assert.ok(cost.evidence.multiple >= 2, "reports the multiple");
  assert.equal(cost.evidence.peers, 3);

  // Below the k-anonymity floor (only 2 peers with cost) → suppressed.
  const org2 = await seedOrgAdmin(ctx);
  const t2 = await seedTeam(org2.orgId, "Tiny");
  const x = await member(org2.orgId, "x", t2); const y = await member(org2.orgId, "y", t2);
  await spend(org2.orgId, x, t2, 10); await spend(org2.orgId, y, t2, 90);
  const r2 = await svc.forUser(org2.orgId, y.id, 30);
  assert.ok(!r2.recommendations.some((z) => z.kind === "costly_vs_peers"), "suppressed under 3 peers (k-anon)");
});

test("fail-safe: junk / unknown user id returns an empty list, never throws", async () => {
  const { orgId } = await seedOrgAdmin(ctx);
  const junk = await svc.forUser(orgId, "not-a-uuid", 30);
  assert.deepEqual(junk.recommendations, []);
  const missing = await svc.forUser(orgId, randomUUID(), 30);
  assert.deepEqual(missing.recommendations, []);
});
