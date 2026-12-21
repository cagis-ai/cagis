// Integration test — the dashboard's from/to date filters on the DLP detections, forensic bodies, forensic
// sessions and security findings lists. Regression: each service built the range with Symbol keys
// (Op.gte / Op.lte) and gated it on Object.keys(range).length — which skips Symbols — so the filter was never
// applied and every request returned the whole history. Boots the real app against Postgres; seeds rows at
// fixed timestamps straddling the window (1 ms outside each bound, exactly on each bound, and inside), plus an
// in-window row in a second org that must never surface. Deterministic: fixed timestamps, no wall clock.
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

// Each row carries its label in a column the list endpoint echoes back, so assertions name rows, not counts.
async function seedDetection(orgId, label, email) {
  await ctx.seq.query(
    "INSERT INTO detections (id,org_id,ts,source,channel,detector,action,count,user_email) VALUES (:id,:o,:ts,:l,:l,'email','logged',1,:e)",
    { replacements: { id: rid("det_"), o: orgId, ts: new Date(AT[label]), l: label, e: email } },
  );
}
// Avoid the `::jsonb` cast — it collides with Sequelize's `:name` replacement parser (use CAST(... AS jsonb)).
async function seedBody(orgId, label, email) {
  await ctx.seq.query(
    `INSERT INTO audit_bodies (id,org_id,user_email,ts,surface,form,body_encrypted,detections,session_id,created_at,expires_at)
     VALUES (:id,:o,:e,:ts,:l,'redacted','ciphertext-dummy',CAST('[]' AS jsonb),:sid,now(),:exp)`,
    { replacements: { id: rid("ab_"), o: orgId, e: email, ts: new Date(AT[label]), l: label, sid: `sess-${label}`, exp: FAR_FUTURE } },
  );
}
async function seedFinding(orgId, label, email) {
  await ctx.seq.query(
    "INSERT INTO security_findings (id,org_id,ts,kind,surface,rule_id,category,severity,count,user_email) VALUES (:id,:o,:ts,'injection','prompt',:l,'injection','high',1,:e)",
    { replacements: { id: rid("sf_"), o: orgId, ts: new Date(AT[label]), l: label, e: email } },
  );
}

// Two orgs: org1 has one row per label in every table; org2 has an in-window row in every table (and a second,
// differently-labelled employee in org1 proves the range ANDs with the other filters).
async function world() {
  const o1 = await seedOrgAdmin(ctx);
  const o2 = await seedOrgAdmin(ctx);
  for (const l of LABELS) {
    await seedDetection(o1.orgId, l, "alice@int.test");
    await seedBody(o1.orgId, l, "alice@int.test");
    await seedFinding(o1.orgId, l, "alice@int.test");
  }
  await seedDetection(o1.orgId, "mid", "bob@int.test");
  await seedDetection(o1.orgId, "after", "bob@int.test");
  await seedDetection(o2.orgId, "mid", "eve@int.test");
  await seedBody(o2.orgId, "mid", "eve@int.test");
  await seedFinding(o2.orgId, "mid", "eve@int.test");
  return { o1, o2 };
}

// Each endpoint, and how to read a row's label back from its response.
const ENDPOINTS = [
  { name: "GET /detections", path: "/detections", label: (r) => r.source, extra: { employee: "alice@int.test" } },
  { name: "GET /audit-bodies", path: "/audit-bodies", label: (r) => r.surface },
  { name: "GET /audit-bodies/sessions", path: "/audit-bodies/sessions", label: (r) => r.sessionId.replace(/^sess-/, "") },
  { name: "GET /security/findings", path: "/security/findings", label: (r) => r.ruleId, extra: { employee: "alice@int.test" } },
];

for (const ep of ENDPOINTS) {
  test(`${ep.name}: from+to narrows to the inclusive window`, async () => {
    const { o1 } = await world();
    const { status, body } = await api(ctx, `${ep.path}?${qs({ ...ep.extra, from: FROM, to: TO, pageSize: 100 })}`, { token: o1.adminToken });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(sorted(body.rows.map(ep.label)), sorted(IN_WINDOW), "exactly the rows on/inside the bounds");
    assert.equal(body.total, IN_WINDOW.length, "the total honours the window too (pagination stays right)");
  });

  test(`${ep.name}: a single bound narrows only that side; no bounds returns everything`, async () => {
    const { o1 } = await world();
    const get = async (q) => (await api(ctx, `${ep.path}?${qs({ ...ep.extra, ...q, pageSize: 100 })}`, { token: o1.adminToken })).body;
    assert.deepEqual(sorted((await get({ from: FROM })).rows.map(ep.label)), sorted([...IN_WINDOW, "after"]), "from only");
    assert.deepEqual(sorted((await get({ to: TO })).rows.map(ep.label)), sorted(["before", ...IN_WINDOW]), "to only");
    assert.deepEqual(sorted((await get({})).rows.map(ep.label)), sorted(LABELS), "no range → unfiltered");
  });

  test(`${ep.name}: the window stays org-scoped — another org's in-window row never appears`, async () => {
    const { o1, o2 } = await world();
    const mine = await api(ctx, `${ep.path}?${qs({ from: FROM, to: TO, pageSize: 100 })}`, { token: o1.adminToken });
    assert.equal(mine.status, 200);
    assert.ok(mine.body.rows.every((r) => r.employee !== "eve@int.test" && r.userEmail !== "eve@int.test"), "no org2 row");
    const theirs = await api(ctx, `${ep.path}?${qs({ from: FROM, to: TO, pageSize: 100 })}`, { token: o2.adminToken });
    assert.equal(theirs.body.total, 1, "org2 sees only its own single in-window row");
  });

  test(`${ep.name}: an unparseable bound is a 400 that names the field and the expected format`, async () => {
    const { o1 } = await world();
    const bad = await api(ctx, `${ep.path}?${qs({ from: "last week", to: TO })}`, { token: o1.adminToken });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.match(String(bad.body?.message), /invalid from.*ISO-8601/);
  });
}

test("GET /detections: the window ANDs with the employee filter", async () => {
  const { o1 } = await world();
  const { body } = await api(ctx, `/detections?${qs({ from: FROM, to: TO, employee: "bob@int.test" })}`, { token: o1.adminToken });
  assert.deepEqual(body.rows.map((r) => [r.source, r.userEmail]), [["mid", "bob@int.test"]]);
});

test("date-filtered lists still require org-admin — a member is forbidden", async () => {
  const { o1 } = await world();
  const memberTok = token(ctx, { userId: randomUUID(), orgId: o1.orgId, role: "member", username: "m" });
  assert.equal((await api(ctx, `/audit-bodies/sessions?${qs({ from: FROM, to: TO })}`, { token: memberTok })).status, 403);
  assert.equal((await api(ctx, `/security/findings?${qs({ from: FROM, to: TO })}`, { token: memberTok })).status, 403);
  assert.equal((await api(ctx, `/detections?${qs({ from: FROM, to: TO })}`, { token: memberTok })).status, 403);
});
