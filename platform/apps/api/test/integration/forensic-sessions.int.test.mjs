// Integration test — forensic session grouping. Every retained body carries the Claude Code sessionId, so an
// admin can group a whole conversation by session and read it as an ordered thread. Covers: the grouped
// /audit-bodies/sessions list (turn counts + time range, newest session first, NULL-session & expired rows
// excluded), the /audit-bodies/session/:id thread (ordered turns, metadata only, org-scoped), the ?session=
// filter on /audit-bodies, sessionId echoed by /audit-bodies/:id, org isolation, and admin-only access.
// Boots the real app.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/forensic-sessions.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { startTestApp, seedOrgAdmin, token, api } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

// A provisioned agent (has an api token) so we can drive the real capture path — the only way to store a
// genuinely-encrypted body, which the chat view then decrypts back.
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
async function seedAgent(orgId, key) {
  const raw = "cagis_" + randomBytes(24).toString("hex");
  await ctx.seq.query(
    "INSERT INTO users (id,username,email,role,org_id,api_token_hash,created_at) VALUES (:id,:u,:e,'member',:o,:h,now())",
    { replacements: { id: randomUUID(), u: key, e: `${key}@int.test`, o: orgId, h: sha256(raw) } },
  );
  return raw;
}

const FUTURE = () => new Date(Date.now() + 86_400_000);
const PAST = () => new Date(Date.now() - 60_000);

// Insert one retained body directly (bypassing capture) so ts/session/employee/expiry are exact. Avoid the
// `::jsonb` cast operator — it collides with Sequelize's `:name` replacement parser (use CAST(... AS jsonb)).
async function seedBody(orgId, { email = "alice@int.test", surface = "transcript:request", sessionId = null, uuid = null, ts, expiresAt = FUTURE() }) {
  const id = "ab_" + randomBytes(8).toString("hex");
  await ctx.seq.query(
    `INSERT INTO audit_bodies (id,org_id,user_email,ts,surface,form,body_encrypted,detections,session_id,ext_id,created_at,expires_at)
     VALUES (:id,:o,:e,:ts,:s,'redacted',:b,CAST(:det AS jsonb),:sid,:ext,now(),:exp)`,
    { replacements: { id, o: orgId, e: email, ts, s: surface, b: "ciphertext-dummy", det: "[]",
      sid: sessionId, ext: sessionId && uuid ? `${sessionId}:${uuid}` : null, exp: expiresAt } },
  );
  return id;
}

// A two-org world: org1 has two live sessions (A: 3 turns/alice, B: 2 turns/bob, B newer), plus a NULL-session
// row and an expired session that must NOT surface; org2 has its own session, invisible to org1's admin.
async function world() {
  const o1 = await seedOrgAdmin(ctx);
  const o2 = await seedOrgAdmin(ctx);
  const t = (ms) => new Date(Date.now() - ms);
  const firstA = await seedBody(o1.orgId, { sessionId: "sessA", uuid: "u1", surface: "transcript:request", ts: t(5000), email: "alice@int.test" });
  await seedBody(o1.orgId, { sessionId: "sessA", uuid: "a1", surface: "transcript:response", ts: t(4000), email: "alice@int.test" });
  await seedBody(o1.orgId, { sessionId: "sessA", uuid: "u2", surface: "transcript:request", ts: t(3000), email: "alice@int.test" });
  await seedBody(o1.orgId, { sessionId: "sessB", uuid: "u1", surface: "transcript:request", ts: t(2000), email: "bob@int.test" });
  await seedBody(o1.orgId, { sessionId: "sessB", uuid: "a1", surface: "transcript:response", ts: t(1000), email: "bob@int.test" });
  await seedBody(o1.orgId, { sessionId: null, surface: "otel:request", ts: t(500), email: "alice@int.test" }); // no session → not a "session"
  await seedBody(o1.orgId, { sessionId: "sessExpired", uuid: "u1", ts: t(6000), email: "alice@int.test", expiresAt: PAST() }); // past retention → hidden
  await seedBody(o2.orgId, { sessionId: "sessX", uuid: "u1", ts: t(1500), email: "carol@int.test" }); // other org
  return { o1, o2, firstA };
}

test("GET /audit-bodies/sessions groups turns by session — counts, time range, newest first, org-scoped", async () => {
  const { o1 } = await world();
  const { status, body } = await api(ctx, "/audit-bodies/sessions", { token: o1.adminToken });
  assert.equal(status, 200);
  assert.equal(body.total, 2, "only the two live, non-null sessions (expired + NULL-session excluded)");
  assert.deepEqual(body.rows.map((r) => r.sessionId), ["sessB", "sessA"], "newest session (by last turn) first");
  const a = body.rows.find((r) => r.sessionId === "sessA");
  assert.equal(a.turns, 3, "sessA turn count");
  assert.equal(a.employee, "alice@int.test");
  assert.equal(body.rows.find((r) => r.sessionId === "sessB").turns, 2);
  assert.ok(!body.rows.some((r) => r.sessionId === "sessExpired" || r.sessionId === "sessX" || r.sessionId == null), "no expired / other-org / null sessions");
});

test("GET /audit-bodies/session/:sessionId returns the conversation as ordered turns (metadata only)", async () => {
  const { o1 } = await world();
  const { status, body } = await api(ctx, "/audit-bodies/session/sessA", { token: o1.adminToken });
  assert.equal(status, 200);
  assert.equal(body.sessionId, "sessA");
  assert.equal(body.turns.length, 3);
  assert.deepEqual(body.turns.map((r) => r.surface), ["transcript:request", "transcript:response", "transcript:request"], "ordered oldest→newest");
  assert.ok(body.turns.every((r) => r.sessionId === "sessA"));
  assert.ok(body.turns.every((r) => !("bodyEncrypted" in r)), "never ship the ciphertext in the thread list");
});

test("GET /audit-bodies?session= filters the flat list to one session", async () => {
  const { o1 } = await world();
  const { status, body } = await api(ctx, "/audit-bodies?session=sessA", { token: o1.adminToken });
  assert.equal(status, 200);
  assert.equal(body.total, 3);
  assert.ok(body.rows.every((r) => r.sessionId === "sessA"));
});

test("GET /audit-bodies/:id echoes the sessionId so a single body links back to its conversation", async () => {
  const { o1, firstA } = await world();
  const { status, body } = await api(ctx, `/audit-bodies/${firstA}`, { token: o1.adminToken });
  assert.equal(status, 200);
  assert.equal(body.sessionId, "sessA");
});

test("session views are org-scoped — one tenant never sees another's conversations", async () => {
  const { o1 } = await world();
  const thread = await api(ctx, "/audit-bodies/session/sessX", { token: o1.adminToken });
  assert.equal(thread.status, 200);
  assert.equal(thread.body.turns.length, 0, "other org's session is empty from here");
});

test("session views require org-admin — a member is forbidden", async () => {
  const { o1 } = await world();
  const memberTok = token(ctx, { userId: "00000000-0000-0000-0000-0000000000aa", orgId: o1.orgId, role: "member", username: "m" });
  assert.equal((await api(ctx, "/audit-bodies/sessions", { token: memberTok })).status, 403);
  assert.equal((await api(ctx, "/audit-bodies/session/sessA", { token: memberTok })).status, 403);
});

test("thread with ?bodies=1 returns the decrypted (redacted) content inline — the chat view", async () => {
  const { orgId, adminToken } = await seedOrgAdmin(ctx);
  const agentTok = await seedAgent(orgId, "cagent");
  await ctx.seq.query("UPDATE orgs SET forensics_policy=CAST(:p AS jsonb) WHERE id=:o", { replacements: { p: '{"mode":"all"}', o: orgId } });
  const ingest = await api(ctx, "/v1/forensic/transcript", { token: agentTok, method: "POST", body: {
    sessionId: "sChat",
    records: [
      { kind: "request", text: "deploy the payments service", uuid: "u1" },
      { kind: "response", text: "done, deployed to prod", uuid: "a1" },
    ],
  } });
  assert.equal(ingest.status, 201);

  // Default thread stays metadata-only (no body).
  const meta = await api(ctx, "/audit-bodies/session/sChat", { token: adminToken });
  assert.equal(meta.status, 200);
  assert.ok(meta.body.turns.every((t) => !("body" in t)), "metadata thread carries no decrypted body");

  // ?bodies=1 decrypts each turn inline, in order.
  const chat = await api(ctx, "/audit-bodies/session/sChat?bodies=1", { token: adminToken });
  assert.equal(chat.status, 200);
  assert.equal(chat.body.turns.length, 2);
  assert.deepEqual(chat.body.turns.map((t) => t.surface), ["transcript:request", "transcript:response"]);
  assert.equal(chat.body.turns[0].body, "deploy the payments service");
  assert.equal(chat.body.turns[1].body, "done, deployed to prod");
  assert.ok(chat.body.turns.every((t) => !("bodyEncrypted" in t)), "never ship the ciphertext");
});
