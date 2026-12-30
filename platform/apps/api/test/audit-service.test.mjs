// AuditService unit tests — run on `node --test` against the COMPILED service (dist/), with MOCK
// Sequelize models (no DB). Covers record()'s tamper-evident chain linkage (seq/prevHash/rowHash via
// common/chain), the redacted change-summary row (metadata only, never secret values), the
// unchained-fallback path when chaining fails, checkpoint(), verifyChain()'s break/truncation/
// divergence branches, and list()'s clamping + projection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

// Deterministic chain key so HMAC row hashes are stable across the run.
process.env.CAGIS_CHAIN_KEY = "unit-test-chain-key-000";
delete process.env.AUDIT_ALLOW_LEGACY_SHA256;

const { AuditService, computeAuditRowHash, auditDroppedWrites } = require("../dist/audit/audit.service.js");
const { GENESIS, CHAIN_ALG } = require("../dist/common/chain.js");

// A mock model pair. logs.sequelize.transaction runs the callback with a sentinel txn; query resolves.
function makeModels(opts = {}) {
  const created = [];
  const upserts = [];
  const st = {
    headRow: opts.headRow ?? null,
    txnThrows: opts.txnThrows ?? false,
    createThrows: opts.createThrows ?? false,
    queries: [],
  };
  const logs = {
    sequelize: {
      query: async (sql, o) => { st.queries.push({ sql, bind: o?.bind, transaction: o?.transaction }); return []; },
      transaction: async (fn) => {
        if (st.txnThrows) throw new Error("db exploded mid-transaction");
        return fn("TXN");
      },
    },
    findOne: async () => st.headRow,
    create: async (r, o) => {
      created.push({ r, opts: o });
      if (st.createThrows) throw new Error("unchained insert failed too");
      return r;
    },
  };
  const heads = {
    upsert: async (r, o) => { upserts.push({ r, opts: o }); },
    findByPk: async () => opts.anchor ?? null,
  };
  return { logs, heads, created, upserts, st };
}

// ── record(): guard ─────────────────────────────────────────────────────────
test("record: no orgId is a no-op (never writes an unscoped audit row)", async () => {
  const m = makeModels();
  const svc = new AuditService(m.logs, m.heads);
  await svc.record("", { id: "u1", username: "a" }, "policy.set");
  await svc.record(null, { id: "u1" }, "policy.set");
  assert.equal(m.created.length, 0);
  assert.equal(m.upserts.length, 0);
});

// ── record(): happy chained path — genesis link ──────────────────────────────
test("record: first row links to GENESIS at seq 1 with a valid keyed rowHash", async () => {
  const m = makeModels({ headRow: null });
  const svc = new AuditService(m.logs, m.heads);
  await svc.record("org1", { id: "u1", username: "admin" }, "policy.set", "rule/42", { changed: "effect" });

  assert.equal(m.created.length, 1);
  const row = m.created[0].r;
  assert.equal(m.created[0].opts.transaction, "TXN", "chained write runs inside the txn");
  assert.equal(row.orgId, "org1");
  assert.equal(row.actorId, "u1");
  assert.equal(row.actorUsername, "admin");
  assert.equal(row.action, "policy.set");
  assert.equal(row.resource, "rule/42");
  assert.equal(row.seq, 1);
  assert.equal(row.prevHash, GENESIS);
  assert.equal(row.hashAlg, CHAIN_ALG);
  // rowHash must equal the independently-recomputed keyed hash over the row's immutable fields.
  const expected = computeAuditRowHash(CHAIN_ALG, GENESIS, 1, row);
  assert.equal(row.rowHash, expected);
});

test("record: head anchor is upserted to the new seq/hash", async () => {
  const m = makeModels({ headRow: null });
  const svc = new AuditService(m.logs, m.heads);
  await svc.record("org1", { id: "u1", username: "admin" }, "policy.set");
  assert.equal(m.upserts.length, 1);
  const head = m.upserts[0].r;
  assert.equal(head.orgId, "org1");
  assert.equal(head.headSeq, 1);
  assert.equal(head.headHash, m.created[0].r.rowHash);
  assert.equal(m.upserts[0].opts.transaction, "TXN");
});

// ── record(): chain linkage to an existing head ──────────────────────────────
test("record: continues the chain — seq increments, prevHash = prior rowHash", async () => {
  const priorHash = "a".repeat(64);
  const m = makeModels({ headRow: { seq: 5, rowHash: priorHash } });
  const svc = new AuditService(m.logs, m.heads);
  await svc.record("org1", { id: "u9", username: "root" }, "user.plan");
  const row = m.created[0].r;
  assert.equal(row.seq, 6);
  assert.equal(row.prevHash, priorHash);
  assert.equal(row.rowHash, computeAuditRowHash(CHAIN_ALG, priorHash, 6, row));
});

// ── record(): the per-org advisory lock is taken with the :audit namespace ───
test("record: serializes via a per-org ':audit' advisory lock inside the txn", async () => {
  const m = makeModels({ headRow: null });
  const svc = new AuditService(m.logs, m.heads);
  await svc.record("org7", { id: "u1" }, "policy.set");
  assert.equal(m.st.queries.length, 1);
  assert.match(m.st.queries[0].sql, /pg_advisory_xact_lock/);
  assert.deepEqual(m.st.queries[0].bind, ["org7:audit"]);
  assert.equal(m.st.queries[0].transaction, "TXN");
});

// ── record(): the row is metadata only — no secret values injected ───────────
test("record: stored row carries only metadata fields — no secret material added", async () => {
  const m = makeModels({ headRow: null });
  const svc = new AuditService(m.logs, m.heads);
  // Caller passes a redacted change summary; record must store it verbatim, adding nothing.
  const detail = { field: "token", from: "***", to: "***", detector: "aws-key", matches: 2 };
  await svc.record("org1", { id: "u1", username: "admin" }, "secret.rotate", "conn/1", detail);
  const row = m.created[0].r;
  assert.deepEqual(row.detail, detail, "detail preserved verbatim");
  // Exactly the expected key set — record injects no extra/secret fields.
  assert.deepEqual(
    Object.keys(row).sort(),
    ["action", "actorId", "actorUsername", "detail", "hashAlg", "id", "orgId", "prevHash", "resource", "rowHash", "seq", "ts"].sort(),
  );
});

test("record: null actor + no resource/detail → null fields (not undefined)", async () => {
  const m = makeModels({ headRow: null });
  const svc = new AuditService(m.logs, m.heads);
  await svc.record("org1", null, "config.change");
  const row = m.created[0].r;
  assert.equal(row.actorId, null);
  assert.equal(row.actorUsername, null);
  assert.equal(row.resource, null);
  assert.equal(row.detail, null);
});

test("record: falsy actor id/username coerce to null", async () => {
  const m = makeModels({ headRow: null });
  const svc = new AuditService(m.logs, m.heads);
  await svc.record("org1", { id: "", username: "" }, "x");
  const row = m.created[0].r;
  assert.equal(row.actorId, null);
  assert.equal(row.actorUsername, null);
});

// ── record(): boundary clamps on action/resource ─────────────────────────────
test("record: action is bounded to 80 chars, resource to 200", async () => {
  const m = makeModels({ headRow: null });
  const svc = new AuditService(m.logs, m.heads);
  await svc.record("org1", { id: "u1" }, "A".repeat(500), "R".repeat(500), { k: "v" });
  const row = m.created[0].r;
  assert.equal(row.action.length, 80);
  assert.equal(row.resource.length, 200);
});

test("record: unicode action is stored and its rowHash stays self-consistent", async () => {
  const m = makeModels({ headRow: null });
  const svc = new AuditService(m.logs, m.heads);
  await svc.record("org1", { id: "u1", username: "管理者" }, "策略.更新", "资源/①", { emoji: "🔐" });
  const row = m.created[0].r;
  assert.equal(row.actorUsername, "管理者");
  assert.equal(row.rowHash, computeAuditRowHash(CHAIN_ALG, GENESIS, 1, row));
});

// ── record(): unchained fallback when chaining fails ─────────────────────────
test("record: chain failure falls back to an UNCHAINED write + bumps dropped counter", async () => {
  const before = auditDroppedWrites();
  const m = makeModels({ txnThrows: true });
  const svc = new AuditService(m.logs, m.heads);
  await svc.record("org1", { id: "u1", username: "admin" }, "policy.set", "r", { d: 1 });
  // The record is never lost: written without seq/prevHash/rowHash and without a txn.
  assert.equal(m.created.length, 1);
  assert.equal(m.created[0].opts, undefined, "unchained write is not inside a txn");
  const row = m.created[0].r;
  assert.equal(row.seq, undefined);
  assert.equal(row.rowHash, undefined);
  assert.equal(row.detail.d, 1);
  assert.equal(m.upserts.length, 0, "head anchor not advanced on failure");
  assert.equal(auditDroppedWrites(), before + 1, "gap is made loud via a monotonic counter");
});

test("record: even a failed unchained write is swallowed — record never throws into the caller", async () => {
  const before = auditDroppedWrites();
  const m = makeModels({ txnThrows: true, createThrows: true });
  const svc = new AuditService(m.logs, m.heads);
  await assert.doesNotReject(() => svc.record("org1", { id: "u1" }, "policy.set"));
  assert.equal(auditDroppedWrites(), before + 1);
});

// ── computeAuditRowHash: chain-primitive invariants ──────────────────────────
test("computeAuditRowHash: deterministic, keyed, and sensitive to every field", async () => {
  const base = { id: "i", orgId: "o", actorId: "a", actorUsername: "u", action: "act", resource: "res", detail: { x: 1 }, ts: new Date(0) };
  const h = computeAuditRowHash(CHAIN_ALG, GENESIS, 1, base);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(h, computeAuditRowHash(CHAIN_ALG, GENESIS, 1, base), "same input → same hash");
  // Any change in linkage or content changes the hash (tamper detection basis).
  assert.notEqual(h, computeAuditRowHash(CHAIN_ALG, GENESIS, 2, base), "seq matters");
  assert.notEqual(h, computeAuditRowHash(CHAIN_ALG, "b".repeat(64), 1, base), "prevHash matters");
  assert.notEqual(h, computeAuditRowHash(CHAIN_ALG, GENESIS, 1, { ...base, detail: { x: 2 } }), "detail matters");
  assert.notEqual(h, computeAuditRowHash(CHAIN_ALG, GENESIS, 1, { ...base, action: "act2" }), "action matters");
});

test("computeAuditRowHash: HMAC (keyed) differs from legacy unkeyed sha256", async () => {
  const r = { id: "i", orgId: "o", actorId: null, actorUsername: null, action: "a", resource: null, detail: null, ts: new Date(0) };
  assert.notEqual(computeAuditRowHash("hmac-sha256", GENESIS, 1, r), computeAuditRowHash("sha256", GENESIS, 1, r));
});

// ── checkpoint(): signed head statement ──────────────────────────────────────
test("checkpoint: empty chain → seq 0 / GENESIS head, still signed", async () => {
  const m = makeModels({ anchor: null });
  const svc = new AuditService(m.logs, m.heads);
  const cp = await svc.checkpoint("org1");
  assert.equal(cp.orgId, "org1");
  assert.equal(cp.chain, "audit");
  assert.equal(cp.throughSeq, 0);
  assert.equal(cp.headHash, GENESIS);
  assert.equal(cp.alg, CHAIN_ALG);
  assert.match(cp.sig, /^[0-9a-f]{64}$/);
});

test("checkpoint: reflects the stored anchor head", async () => {
  const headHash = "c".repeat(64);
  const m = makeModels({ anchor: { headSeq: 12, headHash } });
  const svc = new AuditService(m.logs, m.heads);
  const cp = await svc.checkpoint("org1");
  assert.equal(cp.throughSeq, 12);
  assert.equal(cp.headHash, headHash);
});

// ── verifyChain(): helpers to build a valid keyed row ────────────────────────
function chainedRow(seq, prevHash, over) {
  const r = { id: "row" + seq, orgId: "org1", actorId: "u1", actorUsername: "admin", action: "a" + seq, resource: null, detail: null, ts: new Date(seq * 1000), seq, prevHash, hashAlg: CHAIN_ALG, ...over };
  r.rowHash = computeAuditRowHash(CHAIN_ALG, prevHash, seq, r);
  return r;
}
// A logs mock backed by an in-memory array of chained rows.
function verifyModels(rows, anchor) {
  return {
    logs: {
      count: async ({ where }) => (where && where.seq ? rows.filter((r) => r.seq != null).length : rows.length),
      findAll: async ({ offset = 0, limit }) => rows.slice(offset, offset + limit),
    },
    heads: { findByPk: async () => anchor ?? null },
  };
}

test("verifyChain: empty chain, no checkpoint → ok with 0 chained", async () => {
  const m = verifyModels([]);
  const svc = new AuditService(m.logs, m.heads);
  const r = await svc.verifyChain("org1");
  assert.equal(r.ok, true);
  assert.equal(r.chained, 0);
});

test("verifyChain: empty chain but an archived checkpoint expects rows → fails (history erased)", async () => {
  const m = verifyModels([]);
  const svc = new AuditService(m.logs, m.heads);
  const r = await svc.verifyChain("org1", { sinceSeq: 3, sinceHash: "d".repeat(64) });
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtSeq, 3);
  assert.match(r.reason, /erased/);
});

test("verifyChain: an intact multi-row chain matching the anchor verifies ok", async () => {
  const r1 = chainedRow(1, GENESIS);
  const r2 = chainedRow(2, r1.rowHash);
  const r3 = chainedRow(3, r2.rowHash);
  const m = verifyModels([r1, r2, r3], { headSeq: 3, headHash: r3.rowHash });
  const svc = new AuditService(m.logs, m.heads);
  const res = await svc.verifyChain("org1");
  assert.equal(res.ok, true);
  assert.equal(res.chained, 3);
  assert.equal(res.throughSeq, 3);
  assert.equal(res.head, r3.rowHash);
});

test("verifyChain: a sequence gap (deleted/inserted row) is caught", async () => {
  const r1 = chainedRow(1, GENESIS);
  const r3 = chainedRow(3, r1.rowHash); // seq 2 missing
  const m = verifyModels([r1, r3]);
  const svc = new AuditService(m.logs, m.heads);
  const res = await svc.verifyChain("org1");
  assert.equal(res.ok, false);
  assert.equal(res.brokenAtSeq, 2);
  assert.match(res.reason, /sequence gap/);
});

test("verifyChain: a broken prev-hash link (reorder/alter) is caught", async () => {
  const r1 = chainedRow(1, GENESIS);
  const r2 = chainedRow(2, "f".repeat(64)); // wrong prevHash
  const m = verifyModels([r1, r2]);
  const svc = new AuditService(m.logs, m.heads);
  const res = await svc.verifyChain("org1");
  assert.equal(res.ok, false);
  assert.equal(res.brokenAtSeq, 2);
  assert.match(res.reason, /previous-hash link mismatch/);
});

test("verifyChain: a tampered row (rowHash no longer matches content) is caught", async () => {
  const r1 = chainedRow(1, GENESIS);
  r1.action = "TAMPERED-after-hash"; // mutate content without recomputing rowHash
  const m = verifyModels([r1]);
  const svc = new AuditService(m.logs, m.heads);
  const res = await svc.verifyChain("org1");
  assert.equal(res.ok, false);
  assert.equal(res.brokenAtSeq, 1);
  assert.match(res.reason, /HMAC|tampered|downgraded/i);
});

test("verifyChain: tail truncation (anchor ahead of last row) is caught", async () => {
  const r1 = chainedRow(1, GENESIS);
  const m = verifyModels([r1], { headSeq: 4, headHash: "e".repeat(64) });
  const svc = new AuditService(m.logs, m.heads);
  const res = await svc.verifyChain("org1");
  assert.equal(res.ok, false);
  assert.equal(res.brokenAtSeq, 4);
  assert.match(res.reason, /truncated/);
});

test("verifyChain: head-hash mismatch (latest row altered) is caught", async () => {
  const r1 = chainedRow(1, GENESIS);
  const m = verifyModels([r1], { headSeq: 1, headHash: "9".repeat(64) });
  const svc = new AuditService(m.logs, m.heads);
  const res = await svc.verifyChain("org1");
  assert.equal(res.ok, false);
  assert.equal(res.brokenAtSeq, 1);
  assert.match(res.reason, /head-hash mismatch/);
});

test("verifyChain: divergence from an archived checkpoint is caught", async () => {
  const r1 = chainedRow(1, GENESIS);
  const r2 = chainedRow(2, r1.rowHash);
  const m = verifyModels([r1, r2], { headSeq: 2, headHash: r2.rowHash });
  const svc = new AuditService(m.logs, m.heads);
  const res = await svc.verifyChain("org1", { sinceSeq: 1, sinceHash: "0".repeat(63) + "1" });
  assert.equal(res.ok, false);
  assert.equal(res.brokenAtSeq, 1);
  assert.match(res.reason, /diverges/);
});

test("verifyChain: matching archived checkpoint verifies ok", async () => {
  const r1 = chainedRow(1, GENESIS);
  const r2 = chainedRow(2, r1.rowHash);
  const m = verifyModels([r1, r2], { headSeq: 2, headHash: r2.rowHash });
  const svc = new AuditService(m.logs, m.heads);
  const res = await svc.verifyChain("org1", { sinceSeq: 1, sinceHash: r1.rowHash });
  assert.equal(res.ok, true);
});

// ── list(): projection + pagination clamps ───────────────────────────────────
test("list: clamps page≥1 and pageSize≤200, projects a metadata-only view", async () => {
  let capturedWhere = null, capturedLimit = null, capturedOffset = null;
  const logs = {
    findAndCountAll: async ({ where, limit, offset }) => {
      capturedWhere = where; capturedLimit = limit; capturedOffset = offset;
      return { rows: [{ id: "1", ts: new Date(0), actorUsername: "admin", action: "policy.set", resource: "r", detail: { a: 1 }, rowHash: "SECRET-ish" }], count: 1 };
    },
  };
  const svc = new AuditService(logs, {});
  const out = await svc.list("org1", { page: 0, pageSize: 9999, action: "policy.set" });
  assert.equal(capturedLimit, 200, "pageSize clamped to 200");
  assert.equal(capturedOffset, 0, "page clamped to 1 → offset 0");
  assert.equal(capturedWhere.orgId, "org1");
  assert.equal(capturedWhere.action, "policy.set");
  assert.equal(out.page, 1);
  assert.equal(out.pageSize, 200);
  assert.equal(out.total, 1);
  // Projection exposes actor username as `actor` and drops chain internals (rowHash etc).
  assert.deepEqual(Object.keys(out.rows[0]).sort(), ["action", "actor", "detail", "id", "resource", "ts"].sort());
  assert.equal(out.rows[0].actor, "admin");
});

test("list: page>1 advances the offset by pageSize", async () => {
  let capturedOffset = null;
  const logs = { findAndCountAll: async ({ offset }) => { capturedOffset = offset; return { rows: [], count: 0 }; } };
  const svc = new AuditService(logs, {});
  await svc.list("org1", { page: 3, pageSize: 25 });
  assert.equal(capturedOffset, 50, "offset = (page-1)*pageSize");
});

// Regression — this test used to PIN a real bug: list() built the ts range with Sequelize SYMBOL keys
// (ts[Op.gte]/ts[Op.lte]) and guarded it with `if (Object.keys(ts).length)`, which ignores symbol keys, so
// `where.ts` was never set and the from/to filter silently did nothing. Now the range must reach the where.
const { Op } = require("sequelize");
test("list: from/to narrows the change history on where.ts; one bound alone sets only that side; none sets no ts", async () => {
  const wheres = [];
  const logs = { findAndCountAll: async ({ where }) => { wheres.push(where); return { rows: [], count: 0 }; } };
  const svc = new AuditService(logs, {});
  await svc.list("org1", { from: "2020-01-01", to: "2020-12-31T23:59:59.999Z", action: "policy.set" });
  await svc.list("org1", { from: "2020-01-01" });
  await svc.list("org1", { to: "2020-12-31T23:59:59.999Z" });
  await svc.list("org1", {});
  assert.equal(wheres[0].ts[Op.gte].toISOString(), "2020-01-01T00:00:00.000Z");
  assert.equal(wheres[0].ts[Op.lte].toISOString(), "2020-12-31T23:59:59.999Z");
  assert.equal(wheres[0].action, "policy.set", "the range ANDs with the action filter");
  assert.deepEqual(Object.getOwnPropertySymbols(wheres[1].ts), [Op.gte]);
  assert.deepEqual(Object.getOwnPropertySymbols(wheres[2].ts), [Op.lte]);
  assert.equal("ts" in wheres[3], false, "no from/to → no ts filter at all");
  for (const w of wheres) assert.equal(w.orgId, "org1", "always org-scoped");
});

test("list: an unparseable from/to is a 400 naming the field, before any query", async () => {
  let queried = 0;
  const logs = { findAndCountAll: async () => { queried++; return { rows: [], count: 0 }; } };
  const svc = new AuditService(logs, {});
  const is400 = (field) => (e) => e?.getStatus?.() === 400 && new RegExp(`invalid ${field}`).test(e.message);
  await assert.rejects(() => svc.list("org1", { from: "the dawn of time" }), is400("from"));
  await assert.rejects(() => svc.list("org1", { to: "2020-12-32" }), is400("to"));
  assert.equal(queried, 0, "no Invalid Date ever reaches the database");
});
