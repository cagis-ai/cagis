// Unit tests for ApprovalsService — the per-org tamper-evident governance-decision chain.
// Runs on `node --test` against the COMPILED service (dist/), with MOCK Sequelize models injected
// via the constructor (approvals, users, chainHeads, webhooks). No DB, no network. Focus: chain
// integrity corner cases — logAuto appends a valid chained row, verifyChain catches tamper / gap /
// reorder / tail-truncation / checkpoint divergence, and list/scoping honour tenancy + bounds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// Chain hashing reads the signing key from the env at call time; pin it so recomputed hashes match.
process.env.SESSION_SECRET = "unit-test-secret";
delete process.env.CAGIS_CHAIN_KEY;
delete process.env.AUDIT_ALLOW_LEGACY_SHA256;

const require = createRequire(import.meta.url);
const { ApprovalsService, computeRowHash, checkpointSig, CHAIN_ALG } = require("../dist/approvals/approvals.service.js");

const GENESIS = "0".repeat(64);

// ---------- helpers: build a genuinely valid chained row / chain ----------
function makeRow(seq, prevHash, overrides = {}) {
  const base = {
    id: "ap_" + seq, orgId: "o1", userId: "u1", source: "claude-code", toolName: "Bash",
    summary: null, subject: "s" + seq, risk: "low", status: "allow", decidedBy: "policy",
    reason: null, cwd: null, sessionId: null, matchedRuleId: null, policyHash: null,
    contentVer: 2, createdAt: new Date("2026-08-20T00:00:00.000Z"),
    resolvedAt: new Date("2026-08-20T00:00:00.000Z"),
  };
  const r = { ...base, ...overrides, seq, prevHash };
  r.rowHash = computeRowHash(CHAIN_ALG, prevHash, seq, r);
  r.hashAlg = CHAIN_ALG;
  return r;
}
function buildChain(n) {
  const rows = [];
  let prev = GENESIS;
  for (let i = 1; i <= n; i++) { const r = makeRow(i, prev); rows.push(r); prev = r.rowHash; }
  return rows;
}

// A verifyChain-shaped mock: count(total/chained), findAll(batched, ordered), chainHeads.findByPk.
function verifyMocks(rows, { total, anchor } = {}) {
  const chained = rows.length;
  const approvals = {
    count: async ({ where }) => (where && where.seq !== undefined ? chained : (total ?? chained)),
    findAll: async ({ offset }) => (offset === 0 ? rows : []),
  };
  const chainHeads = { findByPk: async () => (anchor === undefined ? null : anchor) };
  return new ApprovalsService(approvals, {}, chainHeads, { deliver: async () => {} });
}
function anchorFor(rows) {
  const last = rows[rows.length - 1];
  return { orgId: "o1", headSeq: last.seq, headHash: last.rowHash };
}

// =================== verifyChain ===================
test("verifyChain: a valid, anchored chain passes", async () => {
  const rows = buildChain(4);
  const svc = verifyMocks(rows, { anchor: anchorFor(rows) });
  const r = await svc.verifyChain("o1");
  assert.equal(r.ok, true);
  assert.equal(r.chained, 4);
  assert.equal(r.throughSeq, 4);
  assert.equal(r.head, rows[3].rowHash);
});

test("verifyChain: empty chain with no checkpoint is ok (nothing to walk)", async () => {
  const svc = verifyMocks([], { total: 0 });
  const r = await svc.verifyChain("o1");
  assert.equal(r.ok, true);
  assert.equal(r.chained, 0);
});

test("verifyChain: empty chain but an archived checkpoint expects a row → erased", async () => {
  const svc = verifyMocks([], { total: 0 });
  const r = await svc.verifyChain("o1", { sinceSeq: 3, sinceHash: "abc" });
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtSeq, 3);
  assert.match(r.reason, /erased/);
});

test("verifyChain: legacy unchained-only rows (total>0, chained=0) report ok/unchained", async () => {
  const svc = verifyMocks([], { total: 5 });
  const r = await svc.verifyChain("o1");
  assert.equal(r.ok, true);
  assert.equal(r.unchained, 5);
  assert.equal(r.total, 5);
});

test("verifyChain: a mutated field (content edit) fails the hash check", async () => {
  const rows = buildChain(3);
  rows[1].status = "deny"; // flip a decision WITHOUT recomputing the hash
  const svc = verifyMocks(rows, { anchor: anchorFor(rows) });
  const r = await svc.verifyChain("o1");
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtSeq, 2);
  assert.match(r.reason, /keyed|tampered|downgraded/);
});

test("verifyChain: a mutated reason at the tail is caught", async () => {
  const rows = buildChain(2);
  const anchor = anchorFor(rows);
  rows[1].reason = "post-hoc note"; // tamper after anchor recorded
  const svc = verifyMocks(rows, { anchor });
  const r = await svc.verifyChain("o1");
  assert.equal(r.ok, false);
});

test("verifyChain: an interior deletion (seq gap) is caught", async () => {
  const rows = buildChain(4);
  rows.splice(1, 1); // remove seq 2 → seqs become 1,3,4
  const svc = verifyMocks(rows, { anchor: { orgId: "o1", headSeq: 4, headHash: rows[rows.length - 1].rowHash } });
  const r = await svc.verifyChain("o1");
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtSeq, 2); // expected seq 2 not present
  assert.match(r.reason, /sequence gap/);
});

test("verifyChain: a reorder / broken prev-hash link is caught", async () => {
  const rows = buildChain(3);
  rows[2].prevHash = GENESIS; // break the link into row 3 (recompute its hash so the LINK, not the hash, is what fails)
  rows[2].rowHash = computeRowHash(CHAIN_ALG, GENESIS, 3, rows[2]);
  const svc = verifyMocks(rows, { anchor: anchorFor(rows) });
  const r = await svc.verifyChain("o1");
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtSeq, 3);
  assert.match(r.reason, /previous-hash link mismatch/);
});

test("verifyChain: tail truncation (anchor ahead of last row) is caught", async () => {
  const full = buildChain(5);
  const anchor = { orgId: "o1", headSeq: 5, headHash: full[4].rowHash };
  const truncated = full.slice(0, 3); // newest 2 deleted, but anchor still says 5
  const svc = verifyMocks(truncated, { anchor });
  const r = await svc.verifyChain("o1");
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtSeq, 5);
  assert.match(r.reason, /truncated/);
});

test("verifyChain: head-hash mismatch (last row altered, seq intact) is caught", async () => {
  const rows = buildChain(3);
  // anchor recorded the authentic head; now replace the last row's hash with a valid-looking but
  // different one at the same seq (its prevHash link still holds, so we reach the anchor comparison).
  const anchor = anchorFor(rows);
  const forged = makeRow(3, rows[1].rowHash, { subject: "tampered-subject" });
  rows[2] = forged;
  const svc = verifyMocks(rows, { anchor });
  const r = await svc.verifyChain("o1");
  assert.equal(r.ok, false);
  assert.match(r.reason, /head-hash mismatch/);
});

test("verifyChain: matches an archived checkpoint that agrees", async () => {
  const rows = buildChain(4);
  const svc = verifyMocks(rows, { anchor: anchorFor(rows) });
  const r = await svc.verifyChain("o1", { sinceSeq: 2, sinceHash: rows[1].rowHash });
  assert.equal(r.ok, true);
});

test("verifyChain: diverges from an archived checkpoint at a good seq → rewritten", async () => {
  const rows = buildChain(4);
  const svc = verifyMocks(rows, { anchor: anchorFor(rows) });
  const r = await svc.verifyChain("o1", { sinceSeq: 2, sinceHash: "deadbeef-not-the-real-hash" });
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtSeq, 2);
  assert.match(r.reason, /rewritten/);
});

test("verifyChain: server policy pins HMAC — a sha256-relabelled chain is rejected", async () => {
  // A DB actor recomputes UNKEYED sha256 hashes and relabels every row hashAlg=sha256. Because verify
  // fixes the algorithm to HMAC by policy (ignores the row's hashAlg), the forgery is caught.
  const rows = buildChain(3).map((r) => {
    const forged = { ...r, hashAlg: "sha256" };
    forged.rowHash = computeRowHash("sha256", r.prevHash, r.seq, forged);
    return forged;
  });
  // rebuild links so prevHash chains the forged sha256 hashes (so we fail on the HMAC check, not the link)
  let prev = GENESIS;
  for (const r of rows) { r.prevHash = prev; r.rowHash = computeRowHash("sha256", prev, r.seq, r); prev = r.rowHash; }
  const svc = verifyMocks(rows, { anchor: { orgId: "o1", headSeq: 3, headHash: rows[2].rowHash } });
  const r = await svc.verifyChain("o1");
  assert.equal(r.ok, false);
  assert.equal(r.brokenAtSeq, 1);
  assert.match(r.reason, /keyed|HMAC|downgraded/i);
});

test("verifyChain: legacy sha256 mode (opt-in) accepts a genuine sha256 chain", async () => {
  process.env.AUDIT_ALLOW_LEGACY_SHA256 = "1";
  try {
    let prev = GENESIS;
    const rows = [];
    for (let i = 1; i <= 3; i++) {
      const r = makeRow(i, prev);
      r.hashAlg = "sha256";
      r.rowHash = computeRowHash("sha256", prev, i, r);
      rows.push(r); prev = r.rowHash;
    }
    const svc = verifyMocks(rows, { anchor: { orgId: "o1", headSeq: 3, headHash: rows[2].rowHash } });
    const r = await svc.verifyChain("o1");
    assert.equal(r.ok, true);
  } finally {
    delete process.env.AUDIT_ALLOW_LEGACY_SHA256;
  }
});

// =================== logAuto ===================
function logAutoMocks({ head = null, throwInTxn = false } = {}) {
  const created = [];
  const upserts = [];
  const delivered = [];
  const queries = [];
  const approvals = {
    sequelize: {
      transaction: async (fn) => {
        if (throwInTxn) throw new Error("advisory lock failed");
        return fn("TX");
      },
      query: async (sql, opts) => { queries.push({ sql, opts }); },
    },
    findOne: async () => head,
    create: async (r) => { created.push(r); return r; },
  };
  const chainHeads = { upsert: async (v) => { upserts.push(v); } };
  const webhooks = { deliver: async (...a) => { delivered.push(a); } };
  const svc = new ApprovalsService(approvals, {}, chainHeads, webhooks);
  return { svc, created, upserts, delivered, queries };
}

test("logAuto: first decision → seq 1, prevHash GENESIS, valid rowHash, head advanced, checkpoint emitted", async () => {
  const { svc, created, upserts, delivered, queries } = logAutoMocks({ head: null });
  await svc.logAuto({ orgId: "o1", userId: "u1", toolName: "Bash", subject: "rm -rf", decision: "deny", reason: "risky" });
  assert.equal(created.length, 1);
  const row = created[0];
  assert.equal(row.seq, 1);
  assert.equal(row.prevHash, GENESIS);
  assert.equal(row.status, "deny");
  assert.equal(row.decidedBy, "policy");
  assert.equal(row.contentVer, 2);
  assert.equal(row.hashAlg, CHAIN_ALG);
  // the persisted rowHash is the genuine keyed hash of its own content
  assert.equal(row.rowHash, computeRowHash(CHAIN_ALG, GENESIS, 1, row));
  // advisory lock taken before reading the head
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /pg_advisory_xact_lock/);
  // head anchor advanced to this row
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].headSeq, 1);
  assert.equal(upserts[0].headHash, row.rowHash);
  // continuous checkpoint delivered with a valid signature
  assert.equal(delivered.length, 1);
  const [org, evt, cp] = delivered[0];
  assert.equal(org, "o1");
  assert.equal(evt, "audit.checkpoint");
  assert.equal(cp.throughSeq, 1);
  assert.equal(cp.headHash, row.rowHash);
  assert.equal(cp.sig, checkpointSig("o1", 1, row.rowHash, cp.ts));
});

test("logAuto: appends after an existing head (seq+1, prevHash = head.rowHash)", async () => {
  const head = { seq: 7, rowHash: "prevheadhash" };
  const { svc, created, upserts } = logAutoMocks({ head });
  await svc.logAuto({ orgId: "o1", userId: "u1", decision: "allow" });
  const row = created[0];
  assert.equal(row.seq, 8);
  assert.equal(row.prevHash, "prevheadhash");
  assert.equal(row.rowHash, computeRowHash(CHAIN_ALG, "prevheadhash", 8, row));
  assert.equal(upserts[0].headSeq, 8);
});

test("logAuto: bounds/coerces cwd and sessionId at the boundary", async () => {
  const { svc, created } = logAutoMocks({ head: null });
  const longCwd = "/" + "a".repeat(1000);
  const longSess = "S".repeat(500);
  await svc.logAuto({ orgId: "o1", userId: "u1", decision: "ask", cwd: longCwd, sessionId: longSess });
  const row = created[0];
  assert.equal(row.cwd.length, 500);
  assert.equal(row.sessionId.length, 200);
});

test("logAuto: chain failure falls back to an UNCHAINED insert and never throws / no checkpoint", async () => {
  const { svc, created, upserts, delivered } = logAutoMocks({ throwInTxn: true });
  await assert.doesNotReject(() => svc.logAuto({ orgId: "o1", userId: "u1", decision: "allow" }));
  // the decision is still recorded, but without seq/prevHash/rowHash
  assert.equal(created.length, 1);
  assert.equal(created[0].seq, undefined);
  assert.equal(created[0].prevHash, undefined);
  assert.equal(created[0].status, "allow");
  assert.equal(upserts.length, 0);
  assert.equal(delivered.length, 0); // committedSeq stayed 0 → no checkpoint stampede on failure
});

test("logAuto: a null decision-metadata still produces a well-formed row (defaults applied)", async () => {
  const { svc, created } = logAutoMocks({ head: null });
  await svc.logAuto({ orgId: "o1", userId: "u1", decision: "allow" });
  const row = created[0];
  assert.equal(row.toolName, null);
  assert.equal(row.subject, null);
  assert.equal(row.risk, null);
  assert.equal(row.cwd, null);
  assert.equal(row.sessionId, null);
  assert.equal(row.matchedRuleId, null);
  assert.equal(row.policyHash, null);
  assert.match(row.id, /^ap_[0-9a-f]{24}$/);
});

// =================== checkpoint ===================
test("checkpoint: no anchor → seq 0, GENESIS head, signed", async () => {
  const svc = new ApprovalsService({}, {}, { findByPk: async () => null }, { deliver: async () => {} });
  const cp = await svc.checkpoint("o1");
  assert.equal(cp.throughSeq, 0);
  assert.equal(cp.headHash, GENESIS);
  assert.equal(cp.alg, CHAIN_ALG);
  assert.equal(cp.sig, checkpointSig("o1", 0, GENESIS, cp.ts));
});

test("checkpoint: with an anchor reflects its head + valid signature", async () => {
  const svc = new ApprovalsService({}, {}, { findByPk: async () => ({ headSeq: 42, headHash: "abc123" }) }, { deliver: async () => {} });
  const cp = await svc.checkpoint("o1");
  assert.equal(cp.throughSeq, 42);
  assert.equal(cp.headHash, "abc123");
  assert.equal(cp.sig, checkpointSig("o1", 42, "abc123", cp.ts));
});

// =================== list / scoping ===================
function listMocks({ findAndCount, users } = {}) {
  const calls = { where: null, limit: null, offset: null, counts: [] };
  const approvals = {
    findAndCountAll: async (arg) => {
      calls.where = arg.where; calls.limit = arg.limit; calls.offset = arg.offset;
      return findAndCount || { rows: [], count: 0 };
    },
    count: async ({ where }) => { calls.counts.push(where); return 0; },
  };
  const usersModel = users || { findAll: async () => [], findOne: async () => null };
  const svc = new ApprovalsService(approvals, usersModel, {}, { deliver: async () => {} });
  return { svc, calls };
}

test("list: member scope pins userId into the where clause", async () => {
  const { svc, calls } = listMocks();
  await svc.list({ userId: "u2" });
  assert.equal(calls.where.userId, "u2");
});

test("list: pageSize is clamped to [1,100] and page floored at 1", async () => {
  const { svc, calls } = listMocks();
  await svc.list({ orgId: "o1", pageSize: 9999, page: -3 });
  assert.equal(calls.limit, 100);
  assert.equal(calls.offset, 0); // page floored to 1 → offset 0
});

test("list: default paging is 25/page-1", async () => {
  const { svc, calls } = listMocks();
  await svc.list({ orgId: "o1" });
  assert.equal(calls.limit, 25);
  assert.equal(calls.offset, 0);
});

test("list: page 3 computes the right offset", async () => {
  const { svc, calls } = listMocks();
  await svc.list({ orgId: "o1", pageSize: 10, page: 3 });
  assert.equal(calls.offset, 20);
});

test("list: an unmatched employee filter yields IN([]) → zero rows, not the whole org", async () => {
  const users = { findAll: async () => [], findOne: async () => null };
  const { svc, calls } = listMocks({ users });
  await svc.list({ orgId: "o1", employee: "ghost" });
  // base.userId is an Op.in over an empty id list
  const inVals = Object.getOwnPropertySymbols(calls.where.userId).map((s) => calls.where.userId[s]);
  assert.deepEqual(inVals[0], []);
});

test("list: employee filter resolves matching users to their ids (scoped)", async () => {
  const users = { findAll: async () => [{ id: "u5" }, { id: "u6" }], findOne: async () => null };
  const { svc, calls } = listMocks({ users });
  await svc.list({ orgId: "o1", employee: "ali" });
  const inVals = Object.getOwnPropertySymbols(calls.where.userId).map((s) => calls.where.userId[s]);
  assert.deepEqual(inVals[0], ["u5", "u6"]);
});

test("list: member scope (userId present) IGNORES the employee filter (no privilege widening)", async () => {
  const users = { findAll: async () => [{ id: "other" }], findOne: async () => null };
  const { svc, calls } = listMocks({ users });
  await svc.list({ userId: "u2", employee: "someone-else" });
  assert.equal(calls.where.userId, "u2"); // stays pinned, not overwritten by employee resolution
});

test("list: a canonical UUID employee resolves via findOne (id column), not substring", async () => {
  let sawId = null;
  const uuid = "12345678-1234-1234-1234-1234567890ab";
  const users = {
    findOne: async ({ where }) => { sawId = where.id; return { id: "u9" }; },
    findAll: async () => { throw new Error("should not use substring branch for a canonical uuid"); },
  };
  const { svc, calls } = listMocks({ users });
  await svc.list({ orgId: "o1", employee: uuid });
  assert.equal(sawId, uuid);
  const inVals = Object.getOwnPropertySymbols(calls.where.userId).map((s) => calls.where.userId[s]);
  assert.deepEqual(inVals[0], ["u9"]);
});

test("list: free-text q builds an escaped iLike OR over subject/summary", async () => {
  const { svc, calls } = listMocks();
  await svc.list({ orgId: "o1", q: "50%_off\\x" });
  const orSym = Object.getOwnPropertySymbols(calls.where).find((s) => s.toString().includes("or"));
  assert.ok(orSym, "an Op.or clause is present for the search");
  const clauses = calls.where[orSym];
  // wildcards escaped so a literal % / _ / \ isn't treated as a pattern metacharacter
  const likeSym = Object.getOwnPropertySymbols(clauses[0].subject)[0];
  const like = clauses[0].subject[likeSym];
  assert.ok(like.includes("\\%"), "literal % is escaped");
  assert.ok(like.includes("\\_"), "literal _ is escaped");
  assert.ok(like.includes("\\\\"), "literal backslash is escaped");
});

test("list: status filter only honours allow/deny/ask; anything else is ignored", async () => {
  const { svc, calls } = listMocks();
  await svc.list({ orgId: "o1", status: "allow" });
  assert.equal(calls.where.status, "allow");
  const { svc: svc2, calls: calls2 } = listMocks();
  await svc2.list({ orgId: "o1", status: "bogus" });
  assert.equal(calls2.where.status, undefined);
});

test("list: rowView resolves identities and returns null name/email for a since-deleted user", async () => {
  const rows = [
    { id: "a1", userId: "u1", source: "claude-code", toolName: "Bash", summary: null, subject: "x", risk: "low", cwd: null, sessionId: null, status: "allow", decidedBy: "policy", reason: null, createdAt: new Date(), resolvedAt: new Date() },
    { id: "a2", userId: "gone", source: "claude-code", toolName: "Read", summary: null, subject: "y", risk: "low", cwd: null, sessionId: null, status: "deny", decidedBy: "policy", reason: null, createdAt: new Date(), resolvedAt: new Date() },
  ];
  const users = {
    findAll: async () => [{ id: "u1", username: "alice", email: "alice@x.com" }],
    findOne: async () => null,
  };
  const { svc } = listMocks({ findAndCount: { rows, count: 2 }, users });
  const out = await svc.list({ orgId: "o1" });
  assert.equal(out.total, 2);
  const r1 = out.rows.find((r) => r.id === "a1");
  const r2 = out.rows.find((r) => r.id === "a2");
  assert.equal(r1.userName, "alice");
  assert.equal(r1.userEmail, "alice@x.com");
  assert.equal(r2.userName, null); // deleted user → no identity leaked, row still shown
  assert.equal(r2.userEmail, null);
});

// =================== get ===================
test("get: delegates to findByPk with the id", async () => {
  let asked = null;
  const svc = new ApprovalsService({ findByPk: async (id) => { asked = id; return { id }; } }, {}, {}, { deliver: async () => {} });
  const r = await svc.get("ap_abc");
  assert.equal(asked, "ap_abc");
  assert.equal(r.id, "ap_abc");
});

// =================== agent attribution (source) ===================
// `source` is the self-reported agent id. logAuto must record the NORMALISED id (closed vocabulary) and
// it must be part of the chained row hash (contentString binds it), so the label is tamper-evident.
test("logAuto: records the normalised agent id and binds it into the row hash", async () => {
  const { svc, created } = logAutoMocks({ head: null });
  await svc.logAuto({ orgId: "o1", userId: "u1", toolName: "Bash", decision: "allow", source: "  Codex " });
  const row = created[0];
  assert.equal(row.source, "codex");
  assert.equal(row.rowHash, computeRowHash(CHAIN_ALG, GENESIS, 1, row), "hash computed over the normalised id");
  // Relabelling the agent after the fact breaks the hash → caught by verify.
  assert.notEqual(computeRowHash(CHAIN_ALG, GENESIS, 1, { ...row, source: "claude-code" }), row.rowHash);
});

test("logAuto: missing source → claude-code (old plugins); alias → canonical; garbage → other", async () => {
  const cases = [[undefined, "claude-code"], ["", "claude-code"], ["gemini", "gemini-cli"], ["grok-build", "cursor"], ["opencode", "other"], [{ evil: 1 }, "other"], ["x".repeat(5000), "other"]];
  for (const [input, want] of cases) {
    const { svc, created } = logAutoMocks({ head: null });
    await svc.logAuto({ orgId: "o1", userId: "u1", decision: "deny", source: input });
    assert.equal(created[0].source, want, `source ${JSON.stringify(input)?.slice(0, 30)}`);
  }
});

test("logAuto: an unchained fallback row still carries the normalised agent id", async () => {
  const { svc, created } = logAutoMocks({ throwInTxn: true });
  await svc.logAuto({ orgId: "o1", userId: "u1", decision: "allow", source: "cursor" });
  assert.equal(created[0].source, "cursor");
});

test("logAuto: toolName is bounded and coerced to a string at the boundary", async () => {
  const { svc, created } = logAutoMocks({ head: null });
  await svc.logAuto({ orgId: "o1", userId: "u1", decision: "ask", toolName: "T".repeat(1000) });
  assert.equal(created[0].toolName.length, 200);
  const m2 = logAutoMocks({ head: null });
  await m2.svc.logAuto({ orgId: "o1", userId: "u1", decision: "ask", toolName: 12345 });
  assert.equal(m2.created[0].toolName, "12345");
});

// What Postgres hands back for a row logAuto wrote: text columns hold strings (a number is stored as its
// digits), a lone UTF-16 surrogate arrives as U+FFFD, and Sequelize escapes NUL to a backslash + "0".
// verifyChain recomputes each row hash over THIS, so every hashed value must already be a fixed point.
const TEXT_COLS = ["source", "toolName", "subject", "risk", "status", "decidedBy", "reason", "matchedRuleId", "policyHash", "cwd", "sessionId"];
const pgText = (s) =>
  s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD").replace(/\u0000/g, "\\0");
const readBack = (row) => {
  const out = { ...row };
  for (const k of TEXT_COLS) if (out[k] != null) out[k] = pgText(String(out[k]));
  return out;
};

test("logAuto: every chained text value reads back from Postgres exactly as hashed (emoji cut at 200, lone surrogates, NUL, numeric risk)", async () => {
  const { svc, created } = logAutoMocks({ head: null });
  await svc.logAuto({
    orgId: "o1", userId: "u1", decision: "ask", source: "codex",
    toolName: "A".repeat(199) + "\u{1F600}x",   // the 200-unit cut lands inside the emoji
    subject: "echo \u0000 then \uD83D",          // NUL + a lone high surrogate, as a JSON body can carry
    risk: 5,                                    // stored as "5" — hashed as the number 5 it would never verify
    reason: "DLP: aws\u0000key → review",        // detector names from the client reach the reason
    matchedRuleId: "rule\uDE00", policyHash: "ph1",
    cwd: "/w\u0000", sessionId: "s\uD83D",
  });
  const row = created[0];
  assert.equal(row.rowHash, computeRowHash(CHAIN_ALG, GENESIS, 1, row));
  assert.equal(computeRowHash(CHAIN_ALG, GENESIS, 1, readBack(row)), row.rowHash, "verify recomputes the same hash over the stored row");
  assert.equal(row.toolName, "A".repeat(199), "the half emoji is dropped, not stored as a lone surrogate");
  assert.equal(row.subject, "echo \uFFFD then \uFFFD");
  assert.equal(row.risk, "5");
  assert.equal(row.reason, "DLP: aws\uFFFDkey → review");
  assert.equal(row.matchedRuleId, "rule\uFFFD");
  for (const k of TEXT_COLS) if (row[k] != null) assert.equal(readBack(row)[k], row[k], `${k} is stored unchanged`);
});

test("logAuto: a non-scalar risk is dropped (not stringified, not a failed insert that loses the decision)", async () => {
  const { svc, created } = logAutoMocks({ head: null });
  await svc.logAuto({ orgId: "o1", userId: "u1", decision: "deny", toolName: "Bash", risk: { level: "high" } });
  assert.equal(created[0].risk, null);
  assert.equal(created[0].rowHash, computeRowHash(CHAIN_ALG, GENESIS, 1, readBack(created[0])));
});

test("logAuto: the unchained fallback row is made storable the same way", async () => {
  const { svc, created } = logAutoMocks({ throwInTxn: true });
  await svc.logAuto({ orgId: "o1", userId: "u1", decision: "allow", toolName: "T\u0000", subject: "s\uDE00" });
  assert.equal(created[0].toolName, "T\uFFFD");
  assert.equal(created[0].subject, "s\uFFFD");
});

test("verifyChain: a chain of MIXED-agent rows verifies (the agent id is ordinary chained content)", async () => {
  const sources = ["claude-code", "codex", "cursor", "other", "gemini-cli"];
  const rows = [];
  let prev = GENESIS;
  sources.forEach((source, i) => { const r = makeRow(i + 1, prev, { source }); rows.push(r); prev = r.rowHash; });
  const svc = verifyMocks(rows, { anchor: anchorFor(rows) });
  const r = await svc.verifyChain("o1");
  assert.equal(r.ok, true);
  assert.equal(r.chained, 5);
  // and a relabelled agent on an interior row is caught
  const tampered = rows.map((x) => ({ ...x }));
  tampered[2].source = "claude-code";
  const bad = await verifyMocks(tampered, { anchor: anchorFor(rows) }).verifyChain("o1");
  assert.equal(bad.ok, false);
  assert.equal(bad.brokenAtSeq, 3);
});

test("list: a source filter narrows BOTH the rows and the tab counts", async () => {
  const { svc, calls } = listMocks();
  await svc.list({ orgId: "o1", source: "cursor" });
  assert.equal(calls.where.source, "cursor");
  assert.equal(calls.counts.length, 4);
  for (const w of calls.counts) assert.equal(w.source, "cursor", "every count honours the agent filter");
});

test("list: claude-code also matches legacy rows with no recorded source (missing ≡ claude-code)", async () => {
  const { svc, calls } = listMocks();
  await svc.list({ orgId: "o1", source: "claude-code" });
  const orSym = Object.getOwnPropertySymbols(calls.where.source).find((s) => s.toString().includes("or"));
  assert.ok(orSym, "an Op.or over the source column");
  const alts = calls.where.source[orSym];
  assert.ok(alts.includes("claude-code"));
  assert.ok(alts.includes(null), "NULL (unattributed legacy) rows count as claude-code");
});

test("list: source=other is the 'anything unrecognised' bucket: every non-NULL source that is not another known id", async () => {
  // Legacy rows from the removed /v1/approvals endpoint stored the client's raw source ("opencode", …).
  // No exact-match filter could reach them; `other` must, so the per-agent buckets partition the log.
  const { Op } = require("sequelize");
  const { AGENT_IDS } = require("../dist/common/agent-source.js");
  const { svc, calls } = listMocks();
  await svc.list({ orgId: "o1", source: "other" });
  const w = calls.where.source;
  assert.deepEqual(w[Op.notIn], AGENT_IDS.filter((id) => id !== "other"), "the literal 'other' and free text both match");
  assert.ok(Op.not in w);
  assert.equal(w[Op.not], null, "NULL rows are filed under claude-code, never other");
  assert.equal(calls.counts.length, 4);
  for (const c of calls.counts) assert.equal(c.source, w, "the tab counts honour it too");
});

test("list: a source value outside the vocabulary matches NOTHING (defence in depth — never widens)", async () => {
  const { svc, calls } = listMocks();
  await svc.list({ orgId: "o1", source: "bogus" });
  const inVals = Object.getOwnPropertySymbols(calls.where.source).map((s) => calls.where.source[s]);
  assert.deepEqual(inVals[0], []);
  for (const w of calls.counts) assert.deepEqual(Object.getOwnPropertySymbols(w.source).map((s) => w.source[s])[0], []);
});

test("list: no source filter leaves the source column unconstrained", async () => {
  const { svc, calls } = listMocks();
  await svc.list({ orgId: "o1" });
  assert.equal(calls.where.source, undefined);
  await svc.list({ orgId: "o1", source: null });
  assert.equal(calls.where.source, undefined);
});

test("list: a member's source filter stays pinned to their own rows", async () => {
  const { svc, calls } = listMocks();
  await svc.list({ userId: "u2", source: "codex" });
  assert.equal(calls.where.userId, "u2");
  assert.equal(calls.where.source, "codex");
});
