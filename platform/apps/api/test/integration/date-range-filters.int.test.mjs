// Integration test — the dashboard's from/to date filters on every list view that takes one: DLP detections,
// forensic bodies + sessions, security findings, the change-history audit log, and the connector views
// (hosted activity, Claude Code analytics, per-user activity, engagement). Regression: each service built the
// range with Symbol keys (Op.gte / Op.lte) and gated it on Object.keys(range).length — which skips Symbols —
// so the filter was never applied and every request returned the whole history. Boots the real app against
// Postgres; seeds rows at fixed timestamps straddling the window (1 ms outside each bound, exactly on each
// bound, and inside), plus an in-window row in a second org that must never surface. Deterministic: fixed
// timestamps, no wall clock.
//
// Run: from platform/apps/api, app built + test DB up —
//   TEST_DATABASE_URL=postgres://cagis:cagis@127.0.0.1:55432/cagis node --test test/integration/date-range-filters.int.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { startTestApp, seedOrgAdmin, token, api } from "../helpers/harness.mjs";

let ctx;
before(async () => { ctx = await startTestApp(); });
after(async () => { await ctx?.close(); });

// The window the dashboard sends: start of the first day → last millisecond of the last day (inclusive).
const FROM = "2026-11-05T00:00:00.000Z";
const TO = "2026-11-20T23:59:59.999Z";
const AT = {
  before: "2026-11-04T23:59:59.999Z", // 1 ms before FROM → excluded
  atFrom: FROM,                       // exactly FROM     → included (gte)
  mid: "2026-11-12T12:00:00.000Z",    // inside            → included
  atTo: TO,                           // exactly TO       → included (lte)
  after: "2026-11-21T00:00:00.000Z",  // 1 ms after TO     → excluded
};
const LABELS = Object.keys(AT);
const IN_WINDOW = ["atFrom", "mid", "atTo"];
const FAR_FUTURE = new Date("2999-01-01T00:00:00.000Z"); // bodies past expires_at are hidden + purged

const rid = (p) => p + randomBytes(8).toString("hex");
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined)).toString();
const sorted = (xs) => [...xs].sort();
const run = (sql, replacements) => ctx.seq.query(sql, { replacements });

// Each row carries its label in a column the list endpoint echoes back, so assertions name rows, not counts.
// Avoid the `::jsonb` cast — it collides with Sequelize's `:name` replacement parser (use CAST(... AS jsonb)).
const SEED = {
  detection: (o, l, e) => run(
    "INSERT INTO detections (id,org_id,ts,source,channel,detector,action,count,user_email) VALUES (:id,:o,:ts,:l,:l,'email','logged',1,:e)",
    { id: rid("det_"), o, ts: new Date(AT[l]), l, e }),
  body: (o, l, e) => run(
    `INSERT INTO audit_bodies (id,org_id,user_email,ts,surface,form,body_encrypted,detections,session_id,created_at,expires_at)
     VALUES (:id,:o,:e,:ts,:l,'redacted','ciphertext-dummy',CAST('[]' AS jsonb),:sid,now(),:exp)`,
    { id: rid("ab_"), o, e, ts: new Date(AT[l]), l, sid: `sess-${l}`, exp: FAR_FUTURE }),
  finding: (o, l, e) => run(
    "INSERT INTO security_findings (id,org_id,ts,kind,surface,rule_id,category,severity,count,user_email) VALUES (:id,:o,:ts,'injection','prompt',:l,'injection','high',1,:e)",
    { id: rid("sf_"), o, ts: new Date(AT[l]), l, e }),
  auditLog: (o, l) => run(
    "INSERT INTO audit_logs (id,org_id,actor_username,action,ts) VALUES (:id,:o,'admin',:l,:ts)",
    { id: rid("al_"), o, l, ts: new Date(AT[l]) }),
  compliance: (o, l, e) => run(
    "INSERT INTO compliance_events (id,org_id,external_id,provider,ts,actor_email,action,resource_type,created_at) VALUES (:id,:o,:ext,:l,:ts,:e,'file_uploaded','file',now())",
    { id: rid("ce_"), o, ext: rid("ext_"), l, ts: new Date(AT[l]), e }),
  ccDay: (o, l, e) => run(
    `INSERT INTO cc_analytics_days (id,org_id,provider,date,actor_email,num_sessions,lines_added,lines_removed,commits,pull_requests,cost_usd,created_at)
     VALUES (:id,:o,:l,:d,:e,1,10,2,1,0,0,now())`,
    { id: rid("cc_"), o, l, d: new Date(AT[l]), e }),
  engagementDay: (o, l) => run(
    "INSERT INTO engagement_days (id,org_id,provider,date,assigned_seats,dau,wau,mau,created_at) VALUES (:id,:o,:l,:d,10,1,1,1,now())",
    { id: rid("ed_"), o, l, d: new Date(AT[l]) }),
  userActivityDay: (o, l, e) => run(
    "INSERT INTO user_activity_days (id,org_id,provider,date,actor_email,chat_messages,created_at) VALUES (:id,:o,:l,:d,:e,1,now())",
    { id: rid("ua_"), o, l, d: new Date(AT[l]), e }),
};

// Two orgs: org1 has one row per label in every table; org2 has one in-window ("mid") row in every table.
// org1 also has a second employee (bob) with detections inside and outside the window, to prove the range
// ANDs with the other filters.
async function world() {
  const o1 = await seedOrgAdmin(ctx);
  const o2 = await seedOrgAdmin(ctx);
  for (const seed of Object.values(SEED)) {
    for (const l of LABELS) await seed(o1.orgId, l, "alice@int.test");
    await seed(o2.orgId, "mid", "eve@int.test");
  }
  await SEED.detection(o1.orgId, "mid", "bob@int.test");
  await SEED.detection(o1.orgId, "after", "bob@int.test");
  return { o1, o2 };
}

// Each endpoint, and how to read a row's label back from its response. `extra` pins org1's rows to alice
// where org1 has other rows too. /connectors/engagement returns { rows, latest } (no total/paging).
const ENDPOINTS = [
  { name: "GET /detections", path: "/detections", label: (r) => r.source, extra: { employee: "alice@int.test" } },
  { name: "GET /audit-bodies", path: "/audit-bodies", label: (r) => r.surface },
  { name: "GET /audit-bodies/sessions", path: "/audit-bodies/sessions", label: (r) => r.sessionId.replace(/^sess-/, "") },
  { name: "GET /security/findings", path: "/security/findings", label: (r) => r.ruleId },
  { name: "GET /audit-log", path: "/audit-log", label: (r) => r.action },
  { name: "GET /connectors/activity", path: "/connectors/activity", label: (r) => r.provider },
  { name: "GET /connectors/cc-analytics", path: "/connectors/cc-analytics", label: (r) => r.provider },
  { name: "GET /connectors/user-activity", path: "/connectors/user-activity", label: (r) => r.provider },
  { name: "GET /connectors/engagement", path: "/connectors/engagement", label: (r) => r.provider },
];
const get = (ep, tok, q) => api(ctx, `${ep.path}?${qs({ ...ep.extra, pageSize: 100, ...q })}`, { token: tok });

for (const ep of ENDPOINTS) {
  test(`${ep.name}: from+to narrows to the inclusive window`, async () => {
    const { o1 } = await world();
    const { status, body } = await get(ep, o1.adminToken, { from: FROM, to: TO });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(sorted(body.rows.map(ep.label)), sorted(IN_WINDOW), "exactly the rows on/inside the bounds");
    if ("total" in body) assert.equal(body.total, IN_WINDOW.length, "the total honours the window too (pagination stays right)");
  });

  test(`${ep.name}: a single bound narrows only that side; no bounds returns everything`, async () => {
    const { o1 } = await world();
    const labels = async (q) => sorted((await get(ep, o1.adminToken, q)).body.rows.map(ep.label));
    assert.deepEqual(await labels({ from: FROM }), sorted([...IN_WINDOW, "after"]), "from only");
    assert.deepEqual(await labels({ to: TO }), sorted(["before", ...IN_WINDOW]), "to only");
    assert.deepEqual(await labels({}), sorted(LABELS), "no range → unfiltered");
  });

  test(`${ep.name}: the window stays org-scoped — each org sees only its own in-window rows`, async () => {
    const { o1, o2 } = await world();
    const mine = await get(ep, o1.adminToken, { from: FROM, to: TO });
    assert.deepEqual(sorted(mine.body.rows.map(ep.label)), sorted(IN_WINDOW), "org2's in-window row never appears for org1");
    const theirs = await get({ ...ep, extra: {} }, o2.adminToken, { from: FROM, to: TO });
    assert.deepEqual(theirs.body.rows.map(ep.label), ["mid"], "org2 sees only its own single in-window row");
  });

  test(`${ep.name}: an unparseable bound is a 400 that names the field and the expected format`, async () => {
    const { o1 } = await world();
    const bad = await get(ep, o1.adminToken, { from: "last week", to: TO });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.match(String(bad.body?.message), /invalid from.*ISO-8601/);
  });
}

test("GET /detections: the window ANDs with the employee filter", async () => {
  const { o1 } = await world();
  const { body } = await api(ctx, `/detections?${qs({ from: FROM, to: TO, employee: "bob@int.test" })}`, { token: o1.adminToken });
  assert.deepEqual(body.rows.map((r) => [r.source, r.userEmail]), [["mid", "bob@int.test"]]);
});

test("GET /connectors/cc-analytics: the totals tiles honour the window", async () => {
  const { o1 } = await world();
  const windowed = await api(ctx, `/connectors/cc-analytics?${qs({ from: FROM, to: TO })}`, { token: o1.adminToken });
  assert.equal(windowed.body.totals.sessions, IN_WINDOW.length, "one session per in-window day");
  assert.equal(windowed.body.totals.linesAdded, 10 * IN_WINDOW.length);
  const all = await api(ctx, "/connectors/cc-analytics", { token: o1.adminToken });
  assert.equal(all.body.totals.sessions, LABELS.length, "unfiltered totals cover every day");
});

test("date-filtered lists still require org-admin — a member is forbidden", async () => {
  const { o1 } = await world();
  const memberTok = token(ctx, { userId: randomUUID(), orgId: o1.orgId, role: "member", username: "m" });
  for (const ep of ENDPOINTS) {
    assert.equal((await get(ep, memberTok, { from: FROM, to: TO })).status, 403, `${ep.name} is admin-only`);
  }
});
