// Unit tests for DlpService.record — the single writer of `detections` rows — against the COMPILED service
// (dist/) with mocked models + webhooks. Focus: `source`/`channel` stay the SURFACE (prompt / output / a
// tool name), the reporting agent id goes to its own `agent` column, the sample is bounded, and the
// pii.detected webhook carries metadata only (+ the agent).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DlpService } = require("../dist/dlp/dlp.service.js");

function mk() {
  const created = [];
  const delivered = [];
  const detections = { bulkCreate: async (rows) => { created.push(...rows); } };
  const webhooks = { deliver: async (...a) => { delivered.push(a); } };
  return { svc: new DlpService(detections, {}, {}, webhooks), created, delivered };
}

test("record: writes the agent id to its own column; source/channel remain the surface", async () => {
  const { svc, created, delivered } = mk();
  await svc.record("o1", "prompt", "alice", [{ detector: "aws_key", count: 2 }, { detector: "email", count: 1 }], "logged", null, "cursor");
  assert.equal(created.length, 2);
  for (const r of created) {
    assert.equal(r.agent, "cursor");
    assert.equal(r.source, "prompt");
    assert.equal(r.channel, "prompt");
    assert.equal(r.orgId, "o1");
    assert.equal(r.userEmail, "alice");
    assert.equal(r.sample, null);
  }
  const [org, evt, payload] = delivered[0];
  assert.equal(org, "o1");
  assert.equal(evt, "pii.detected");
  assert.equal(payload.agent, "cursor");
  assert.equal(payload.source, "prompt");
  assert.deepEqual(payload.detectors, [{ detector: "aws_key", count: 2 }, { detector: "email", count: 1 }]);
});

test("record: no agent given (OTLP / transcript surfaces) → agent null and no agent key in the webhook", async () => {
  const { svc, created, delivered } = mk();
  await svc.record("o1", "otel:request", null, [{ detector: "aws_key", count: 1 }], "logged", "redacted …");
  assert.equal(created[0].agent, null);
  assert.equal(created[0].sample, "redacted …");
  assert.equal("agent" in delivered[0][2], false);
});

test("record: the sample is bounded; empty hits write nothing and emit nothing", async () => {
  const { svc, created, delivered } = mk();
  await svc.record("o1", "Bash", "bob", [{ detector: "email", count: 1 }], "escalated", "s".repeat(1000), "codex");
  assert.equal(created[0].sample.length, 280);
  assert.equal(created[0].action, "escalated");
  await svc.record("o1", "Bash", "bob", [], "logged", null, "codex");
  assert.equal(created.length, 1);
  assert.equal(delivered.length, 1);
});

// ======================= the rest of DlpService (characterisation) =======================
// Backfills coverage for the service DlpService.record lives in. These pin today's behaviour: per-org
// scoping, bounds, validation messages, and that bodies are stored tokenized + encrypted, never raw.
const { decryptSecret } = require("../dist/common/crypto.js");
const { DETECTORS } = require("../dist/dlp/detectors.js");

const EMAIL = ["bob", "example.com"].join("@");

function full({ org = {}, bodies = [], grouped = [], facetRows = {}, detRows = [] } = {}) {
  const calls = { orgUpdates: [], bodyCreates: [], bodyBulk: [], queries: [], destroyed: null, detQueries: [] };
  const orgs = {
    findByPk: async () => ({ ...org }),
    update: async (patch, opts) => { calls.orgUpdates.push({ patch, opts }); Object.assign(org, patch); },
  };
  const auditBodies = {
    create: async (r) => { calls.bodyCreates.push(r); },
    bulkCreate: async (rows, opts) => { calls.bodyBulk.push({ rows, opts }); },
    findAndCountAll: async (arg) => { calls.queries.push({ op: "page", ...arg }); return { rows: bodies, count: bodies.length }; },
    findAll: async (arg) => {
      calls.queries.push({ op: "all", ...arg });
      if (arg.group && arg.group[0] !== "sessionId") return (facetRows[arg.attributes[0]] || []).map((v) => ({ [arg.attributes[0]]: v }));
      if (arg.group) return grouped;
      return bodies;
    },
    count: async (arg) => { calls.queries.push({ op: "count", ...arg }); return grouped.length; },
    findOne: async ({ where }) => bodies.find((b) => b.id === where.id && b.orgId === where.orgId) || null,
    destroy: async (arg) => { calls.destroyed = arg; return 3; },
  };
  const detections = {
    bulkCreate: async () => {},
    findAndCountAll: async (arg) => { calls.detQueries.push({ op: "page", ...arg }); return { rows: detRows.map((r) => ({ ...r, toJSON: () => r })), count: detRows.length }; },
    findAll: async (arg) => { calls.detQueries.push({ op: "all", ...arg }); return (facetRows[arg.attributes[0]] || []).map((v) => ({ [arg.attributes[0]]: v })); },
  };
  return { svc: new DlpService(detections, orgs, auditBodies, { deliver: async () => {} }), calls, org };
}

test("forensics policy: defaults, normalisation, clamped retention", async () => {
  const { svc, calls, org } = full();
  assert.deepEqual(await svc.getForensicsPolicy("o1"), { mode: "flagged", form: "redacted", retentionDays: 30 });
  const p = await svc.setForensicsPolicy("o1", { mode: "all", retentionDays: 9999 });
  assert.deepEqual(p, { mode: "all", form: "redacted", retentionDays: 365 });
  assert.deepEqual(calls.orgUpdates[0].opts, { where: { id: "o1" } });
  await svc.setForensicsPolicy("o1", { mode: "weird", retentionDays: -4 });
  assert.equal(org.forensicsPolicy.mode, "flagged");
  assert.equal(org.forensicsPolicy.retentionDays, 1);
  await svc.setForensicsPolicy("o1", { retentionDays: "abc" });
  assert.equal(org.forensicsPolicy.retentionDays, 30);
  await svc.setForensicsPolicy("o1", {});
  assert.equal(org.forensicsPolicy.mode, "flagged", "untouched fields are kept");
});

test("storeBody: tokenized + encrypted (never raw); extId → idempotent bulk insert", async () => {
  const { svc, calls } = full();
  await svc.storeBody("o1", "alice", "otel:request", `ping ${EMAIL}`, [{ detector: "email" }], DETECTORS, 7);
  const row = calls.bodyCreates[0];
  assert.equal(row.form, "redacted");
  assert.ok(!row.bodyEncrypted.includes(EMAIL));
  const plain = decryptSecret(row.bodyEncrypted);
  assert.ok(!plain.includes(EMAIL), "the stored body is tokenized");
  assert.equal(row.expiresAt.getTime() - row.createdAt.getTime(), 7 * 86400000);
  assert.equal(row.extId, null);
  await svc.storeBody("o1", null, "transcript:request", "hi", [], DETECTORS, undefined, "s:u", "s");
  const { rows, opts } = calls.bodyBulk[0];
  assert.equal(rows[0].extId, "s:u");
  assert.equal(rows[0].sessionId, "s");
  assert.equal(rows[0].userEmail, null);
  assert.deepEqual(opts, { ignoreDuplicates: true });
});

test("listBodies / listSessions: org-scoped, non-expired, clamped paging, never the ciphertext", async () => {
  const { svc, calls } = full({ bodies: [{ id: "b1" }], grouped: [{ sessionId: "s1", turns: "3", firstTs: 1, lastTs: 2, employee: "e" }], facetRows: { userEmail: ["b", "a", null], surface: ["otel:request"] } });
  const out = await svc.listBodies("o1", { page: "x", pageSize: "1000", employee: "e", surface: "otel:request", session: "S".repeat(500) });
  const page = calls.queries.find((q) => q.op === "page");
  assert.equal(page.where.orgId, "o1");
  assert.equal(page.where.userEmail, "e");
  assert.equal(page.where.surface, "otel:request");
  assert.equal(page.where.sessionId.length, 200);
  assert.deepEqual(page.attributes, { exclude: ["bodyEncrypted"] });
  assert.equal(page.limit, 100);
  assert.deepEqual(out.facets.employees, ["a", "b"]);
  await svc.listBodies("o1");
  const s = await svc.listSessions("o1", { pageSize: "0", employee: "e" });
  assert.deepEqual(s.rows, [{ sessionId: "s1", turns: 3, firstTs: 1, lastTs: 2, employee: "e" }]);
  assert.equal(s.total, 1);
  assert.equal(s.pageSize, 25);
  await svc.listSessions("o1");
  for (const q of calls.queries) assert.equal(q.where.orgId, "o1");
});

test("getSessionThread / getBody: decrypt only when asked; undecryptable → placeholder; cross-org → null", async () => {
  const { encryptSecret } = require("../dist/common/crypto.js");
  const bodies = [
    { id: "b1", orgId: "o1", ts: 1, sessionId: "s1", bodyEncrypted: encryptSecret("hello") },
    { id: "b2", orgId: "o1", ts: 2, sessionId: "s1", bodyEncrypted: "garbage" },
  ];
  const { svc } = full({ bodies });
  assert.deepEqual(await svc.getSessionThread("o1", ""), { sessionId: "", turns: [] });
  const meta = await svc.getSessionThread("o1", "s1");
  assert.equal(meta.turns.length, 2);
  assert.equal("body" in meta.turns[0], false);
  const withB = await svc.getSessionThread("o1", "s1", { withBodies: true });
  assert.deepEqual(withB.turns.map((t) => t.body), ["hello", "(unable to decrypt)"]);
  assert.equal((await svc.getBody("o1", "b1")).body, "hello");
  assert.equal((await svc.getBody("o1", "b2")).body, "(unable to decrypt)");
  assert.equal(await svc.getBody("other-org", "b1"), null);
  assert.equal(await svc.purgeExpiredBodies(), 3);
});

test("custom detectors: validation, RE2-safety, unique ids, cap, removal", async () => {
  const { svc, org } = full({ org: { customDetectors: [{ id: "cd_emp_id", name: "Emp ID", category: "pii", pattern: "EMP-\\d+" }] } });
  await assert.rejects(() => svc.addCustomDetector("o1", { name: "", pattern: "x" }), /name and pattern required/);
  await assert.rejects(() => svc.addCustomDetector("o1", { name: "n", pattern: "x".repeat(201) }), /too long/);
  await assert.rejects(() => svc.addCustomDetector("o1", { name: "n", pattern: "(" }), /invalid regex/);
  await assert.rejects(() => svc.addCustomDetector("o1", { name: "n", pattern: "a(?=b)" }), /unsupported by the safe/);
  const d = await svc.addCustomDetector("o1", { name: "Emp ID", pattern: "EMP-[0-9]+", category: "secret" });
  assert.equal(d.id, "cd_emp_id_2", "collision → suffixed id");
  assert.equal(d.category, "secret");
  const all = await svc.allDetectorRx("o1");
  assert.ok(all.some((x) => x.id === "cd_emp_id_2" && x.re2));
  assert.equal((await svc.allDetectorRx()).length, DETECTORS.length);
  const view = await svc.detectorList("o1");
  assert.ok(view.find((x) => x.id === "cd_emp_id").custom);
  await svc.removeCustomDetector("o1", "cd_emp_id");
  assert.deepEqual(org.customDetectors.map((x) => x.id), ["cd_emp_id_2"]);
  org.customDetectors = Array.from({ length: 100 }, (_, i) => ({ id: "cd_" + i, pattern: "x" }));
  await assert.rejects(() => svc.addCustomDetector("o1", { name: "one more", pattern: "y" }), /too many custom detectors/);
  org.customDetectors = [{ id: "cd_legacy", pattern: "a(?=b)" }];
  assert.equal((await svc.allDetectorRx("o1")).length, DETECTORS.length, "an RE2-incompatible legacy pattern is skipped");
  org.customDetectors = "not-an-array";
  assert.deepEqual(await svc.customDetectors("o1"), []);
  await svc.removeCustomDetector("o1", "x");
});

test("detector actions: set / clear / reject unknown detector or action; policyView annotates", async () => {
  const { svc, org } = full({ org: { customDetectors: [{ id: "cd_x", name: "X", category: "pii", pattern: "x" }] } });
  await assert.rejects(() => svc.setDetectorAction("o1", "nope", "block"), /unknown detector/);
  await assert.rejects(() => svc.setDetectorAction("o1", "email", "explode"), /invalid action/);
  assert.deepEqual(await svc.setDetectorAction("o1", "email", "block"), { email: "block" });
  await svc.setDetectorAction("o1", "cd_x", "mask");
  const view = await svc.policyView("o1");
  assert.equal(view.find((d) => d.id === "email").action, "block");
  assert.equal(view.find((d) => d.id === "cd_x").action, "mask");
  assert.equal(view.find((d) => d.id === "aws_key").action, "default");
  assert.deepEqual(await svc.setDetectorAction("o1", "email", "default"), { cd_x: "mask" });
  await svc.setDetectorAction("o1", "cd_x", null);
  assert.deepEqual(org.dlpPolicy, {});
});

test("email allowlist: normalised, validated with actionable errors, deduped; scan honours it", async () => {
  const { svc, org } = full();
  assert.deepEqual(await svc.getEmailAllowlist("o1"), { domains: [], addresses: [] });
  assert.equal(await svc.emailAllowlistRx("o1"), null);
  assert.equal(await svc.emailAllowlistRx(), null);
  await assert.rejects(() => svc.setEmailAllowlist("o1", { domains: ["not a domain"] }), /invalid domain/);
  await assert.rejects(() => svc.setEmailAllowlist("o1", { addresses: ["nope"] }), /invalid email address/);
  const out = await svc.setEmailAllowlist("o1", { domains: [" @Example.COM ", "example.com", ""], addresses: ["", " Bob@Corp.Test "] });
  assert.deepEqual(out, { domains: ["example.com"], addresses: ["bob@corp.test"] });
  org.dlpAllowlist = { domains: ["example.com", 5], addresses: "x" };
  assert.deepEqual(await svc.getEmailAllowlist("o1"), { domains: ["example.com"], addresses: [] });
  assert.deepEqual(await svc.scan(`mail ${EMAIL}`, "o1"), [], "an allowlisted domain is not flagged");
  assert.ok((await svc.scan(`mail ${EMAIL}`)).some((h) => h.detector === "email"));
  assert.deepEqual(await svc.setEmailAllowlist("o1", null), { domains: [], addresses: [] });
});

test("list: org-scoped detection page with category annotation, category/detector filters, facets", async () => {
  const detRows = [{ id: "d1", detector: "email", agent: "codex" }, { id: "d2", detector: "cd_zz" }];
  const { svc, calls } = full({ detRows, facetRows: { source: ["prompt", null], detector: ["email"], userEmail: [], action: ["logged"] } });
  const out = await svc.list("o1", { page: "2", pageSize: "500", employee: "e", source: "prompt", action: "logged", category: "pii", detector: "email" });
  const page = calls.detQueries.find((q) => q.op === "page");
  assert.equal(page.where.orgId, "o1");
  assert.equal(page.where.userEmail, "e");
  assert.equal(page.where.source, "prompt");
  assert.equal(page.where.action, "logged");
  assert.deepEqual(Object.getOwnPropertySymbols(page.where.detector).map((s) => page.where.detector[s])[0], ["email"]);
  assert.equal(page.limit, 200);
  assert.equal(page.offset, 200);
  assert.equal(out.rows[0].category, "pii");
  assert.equal(out.rows[0].agent, "codex", "rows expose the agent column");
  assert.equal(out.rows[1].category, null, "unknown detector → no category");
  assert.deepEqual(out.facets.sources, ["prompt"]);
  await svc.list("o1", { category: "secret", detector: "email" });
  const p2 = calls.detQueries.filter((q) => q.op === "page")[1];
  assert.deepEqual(Object.getOwnPropertySymbols(p2.where.detector).map((s) => p2.where.detector[s])[0], ["__none__"], "detector outside the category → matches nothing");
  await svc.list("o1", { detector: "email" });
  assert.equal(calls.detQueries.filter((q) => q.op === "page")[2].where.detector, "email");
  await svc.list("o1");
  for (const q of calls.detQueries) assert.equal(q.where.orgId, "o1");
});

// ======================= from/to date range (regression) =======================
// list / listBodies / listSessions built the range with Symbol keys (Op.gte / Op.lte) and then gated it on
// Object.keys(ts).length — which skips Symbols — so `where.ts` was never set and the dashboard's date filters
// were silently ignored. Each method must put the range on `where.ts`, keep its org scoping, and refuse an
// unparseable bound with an actionable 400 before any query runs (never an Invalid Date sent to Postgres).
const { Op } = require("sequelize");
const FROM = "2026-12-01T00:00:00.000Z";
const TO = "2026-12-07T23:59:59.999Z";
// The [Op.gte] / [Op.lte] bounds of a where.ts, as ISO strings (undefined when that bound is absent).
const bounds = (ts) => ({ gte: ts?.[Op.gte]?.toISOString(), lte: ts?.[Op.lte]?.toISOString() });
const is400 = (field) => (e) => e?.getStatus?.() === 400 && new RegExp(`invalid ${field}`).test(e.message);

test("list: from/to narrows detections on where.ts; one bound alone sets only that side; none sets no ts", async () => {
  const { svc, calls } = full();
  await svc.list("o1", { from: FROM, to: TO });
  await svc.list("o1", { from: FROM });
  await svc.list("o1", { to: TO });
  await svc.list("o1", {});
  const pages = calls.detQueries.filter((q) => q.op === "page");
  assert.deepEqual(bounds(pages[0].where.ts), { gte: FROM, lte: TO });
  assert.deepEqual(bounds(pages[1].where.ts), { gte: FROM, lte: undefined });
  assert.deepEqual(bounds(pages[2].where.ts), { gte: undefined, lte: TO });
  assert.equal("ts" in pages[3].where, false, "no from/to → no ts filter at all");
  for (const q of calls.detQueries) assert.equal(q.where.orgId, "o1", "still org-scoped");
});

test("listBodies: from/to narrows retained bodies on where.ts, alongside the expiry + org scope", async () => {
  const { svc, calls } = full();
  await svc.listBodies("o1", { from: FROM, to: TO, employee: "e" });
  const page = calls.queries.find((q) => q.op === "page");
  assert.deepEqual(bounds(page.where.ts), { gte: FROM, lte: TO });
  assert.equal(page.where.orgId, "o1");
  assert.equal(page.where.userEmail, "e");
  assert.ok(page.where.expiresAt?.[Op.gt] instanceof Date, "expired bodies stay excluded");
});

test("listSessions: from/to narrows both the grouped page and the total on where.ts", async () => {
  const { svc, calls } = full();
  await svc.listSessions("o1", { from: FROM, to: TO });
  const grouped = calls.queries.find((q) => q.op === "all" && q.group?.[0] === "sessionId");
  const total = calls.queries.find((q) => q.op === "count");
  for (const q of [grouped, total]) {
    assert.deepEqual(bounds(q.where.ts), { gte: FROM, lte: TO });
    assert.equal(q.where.orgId, "o1");
    assert.ok(q.where.sessionId?.[Op.ne] === null, "NULL-session rows stay excluded");
  }
});

test("list / listBodies / listSessions: an unparseable from/to is a 400 naming the field, before any query", async () => {
  const { svc, calls } = full();
  await assert.rejects(() => svc.list("o1", { from: "last tuesday" }), is400("from"));
  await assert.rejects(() => svc.listBodies("o1", { to: "2026-13-45" }), is400("to"));
  await assert.rejects(() => svc.listSessions("o1", { from: FROM, to: "nope" }), is400("to"));
  assert.equal(calls.detQueries.length + calls.queries.length, 0, "no Invalid Date ever reaches the database");
});
