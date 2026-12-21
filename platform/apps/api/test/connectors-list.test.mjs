// Unit tests for the ConnectorsService list views' from/to date filters, against the COMPILED service (dist/)
// with mocked models. Regression: listEvents (ts) and listCcAnalytics / listUserActivity / listEngagement
// (date) built the range with Symbol keys (Op.gte / Op.lte) and gated it on Object.keys(range).length — which
// skips Symbols — so the filter never reached the where and the Activity / Claude Code / Adoption views
// ignored their date range. Each must apply it (ANDed with the other filters, org-scoped) and refuse an
// unparseable bound with an actionable 400 before any query.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ConnectorsService } = require("../dist/connectors/connectors.service.js");
const { Op } = require("sequelize");

const FROM = "2026-12-01T00:00:00.000Z";
const TO = "2026-12-07T23:59:59.999Z";
const bounds = (r) => ({ gte: r?.[Op.gte]?.toISOString(), lte: r?.[Op.lte]?.toISOString() });
const is400 = (field) => (e) => e?.getStatus?.() === 400 && new RegExp(`invalid ${field}`).test(e.message);

// Every model records the queries it receives; reads return empty results.
function mk() {
  const queries = [];
  const model = (name) => ({
    findAndCountAll: async (arg) => { queries.push({ model: name, op: "page", ...arg }); return { rows: [], count: 0 }; },
    findAll: async (arg) => { queries.push({ model: name, op: "all", ...arg }); return []; },
    findOne: async (arg) => { queries.push({ model: name, op: "one", ...arg }); return null; },
  });
  // constructor order: connectors, events, compliance, ccDays, engagement, userActivity, orgs, users
  const svc = new ConnectorsService(model("connectors"), model("events"), model("compliance"), model("ccDays"), model("engagement"), model("userActivity"), model("orgs"), model("users"));
  return { svc, queries };
}

// [method, model it pages through, the column the range applies to, the query op that carries the filter]
const CASES = [
  ["listEvents", "compliance", "ts", "page"],
  ["listCcAnalytics", "ccDays", "date", "page"],
  ["listUserActivity", "userActivity", "date", "page"],
  ["listEngagement", "engagement", "date", "all"],
];

for (const [method, modelName, col, op] of CASES) {
  test(`${method}: from/to narrows on where.${col}; one bound alone sets only that side; none sets no ${col}`, async () => {
    const { svc, queries } = mk();
    await svc[method]("o1", { from: FROM, to: TO });
    await svc[method]("o1", { from: FROM });
    await svc[method]("o1", { to: TO });
    await svc[method]("o1", {});
    const filtered = queries.filter((q) => q.model === modelName && q.op === op && !q.group);
    assert.equal(filtered.length, 4);
    assert.deepEqual(bounds(filtered[0].where[col]), { gte: FROM, lte: TO });
    assert.deepEqual(bounds(filtered[1].where[col]), { gte: FROM, lte: undefined });
    assert.deepEqual(bounds(filtered[2].where[col]), { gte: undefined, lte: TO });
    assert.equal(col in filtered[3].where, false, `no from/to → no ${col} filter at all`);
    for (const q of queries) assert.equal(q.where.orgId, "o1", "every query (page, totals, facets) stays org-scoped");
  });

  test(`${method}: an unparseable from/to is a 400 naming the field, before any query`, async () => {
    const { svc, queries } = mk();
    await assert.rejects(() => svc[method]("o1", { from: "sometime last week" }), is400("from"));
    await assert.rejects(() => svc[method]("o1", { from: FROM, to: "2026-12-07T25:61:00Z" }), is400("to"));
    assert.equal(queries.length, 0, "no Invalid Date ever reaches the database");
  });
}

test("listEvents: the range ANDs with the employee and action filters", async () => {
  const { svc, queries } = mk();
  await svc.listEvents("o1", { from: FROM, to: TO, employee: "alice", action: "file_uploaded" });
  const page = queries.find((q) => q.op === "page");
  assert.deepEqual(bounds(page.where.ts), { gte: FROM, lte: TO });
  assert.equal(page.where.actorEmail, "alice");
  assert.equal(page.where.action, "file_uploaded");
});

test("listCcAnalytics: the totals tiles use the same windowed where as the page", async () => {
  const { svc, queries } = mk();
  await svc.listCcAnalytics("o1", { from: FROM, to: TO, employee: "alice" });
  const page = queries.find((q) => q.model === "ccDays" && q.op === "page");
  const totals = queries.find((q) => q.model === "ccDays" && q.op === "one");
  for (const q of [page, totals]) {
    assert.deepEqual(bounds(q.where.date), { gte: FROM, lte: TO });
    assert.equal(q.where.actorEmail, "alice");
  }
});
