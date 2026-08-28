// Evidence-plane hardening (#1 admin-audit chain · #10 separable chain key · #2 replay binding).
// Pure crypto/canonicalization — no DB. Runs on `node --test` against dist/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { computeAuditRowHash } from "../dist/audit/audit.service.js";
import { computeRowHash } from "../dist/approvals/approvals.service.js";
import { canonical } from "../dist/policy/policy.service.js";

const AUDIT_ROW = {
  id: "a1", orgId: "o1", actorId: "u1", actorUsername: "admin",
  action: "policy.killswitch.disarm", resource: null, detail: { reason: "x" },
  ts: new Date("2026-01-01T00:00:00.000Z"),
};

// #1 — the admin/config-change audit chain is keyed (HMAC) and tamper-evident, like the approvals chain.
test("#1 audit rowHash is a keyed HMAC and detects any tampering", () => {
  process.env.SESSION_SECRET = "test-secret-abcdefghij"; // gitleaks:allow (test fixture, not a real secret)
  delete process.env.CAGIS_CHAIN_KEY;
  const base = computeAuditRowHash("hmac-sha256", "prev", 5, AUDIT_ROW);
  assert.notEqual(base, computeAuditRowHash("sha256", "prev", 5, AUDIT_ROW), "keyed ≠ unkeyed");
  assert.notEqual(base, computeAuditRowHash("hmac-sha256", "prev", 5, { ...AUDIT_ROW, action: "policy.killswitch.arm" }), "action flip");
  assert.notEqual(base, computeAuditRowHash("hmac-sha256", "prev", 5, { ...AUDIT_ROW, detail: { reason: "y" } }), "detail edit");
  assert.notEqual(base, computeAuditRowHash("hmac-sha256", "prevX", 5, AUDIT_ROW), "prev link");
  assert.notEqual(base, computeAuditRowHash("hmac-sha256", "prev", 6, AUDIT_ROW), "seq");
  assert.equal(base, computeAuditRowHash("hmac-sha256", "prev", 5, AUDIT_ROW), "deterministic");
});

test("#1 a DB actor without the signing secret cannot reproduce the audit hash", () => {
  process.env.SESSION_SECRET = "the-real-secret-0123456789"; // gitleaks:allow (test fixture, not a real secret)
  delete process.env.CAGIS_CHAIN_KEY;
  const authentic = computeAuditRowHash("hmac-sha256", "prev", 7, AUDIT_ROW);
  process.env.SESSION_SECRET = "attacker-guess-0000000000"; // gitleaks:allow (test fixture, not a real secret)
  assert.notEqual(computeAuditRowHash("hmac-sha256", "prev", 7, AUDIT_ROW), authentic);
});

// #10 — the chain SIGNING key is CAGIS_CHAIN_KEY, separate from SESSION_SECRET (the at-rest key), and
// the SAME seam drives both the audit and approvals chains.
test("#10 chain signing key is separable from SESSION_SECRET (both chains)", () => {
  process.env.SESSION_SECRET = "session-key-1234567890"; // gitleaks:allow (test fixture, not a real secret)
  delete process.env.CAGIS_CHAIN_KEY;
  const auditWithSession = computeAuditRowHash("hmac-sha256", "p", 1, AUDIT_ROW);
  const apWithSession = computeRowHash("hmac-sha256", "p", 1, { orgId: "o1", id: "d1" });
  process.env.CAGIS_CHAIN_KEY = "distinct-chain-key-9876543"; // gitleaks:allow (test fixture, not a real secret)
  assert.notEqual(computeAuditRowHash("hmac-sha256", "p", 1, AUDIT_ROW), auditWithSession, "audit chain uses CAGIS_CHAIN_KEY when set");
  assert.notEqual(computeRowHash("hmac-sha256", "p", 1, { orgId: "o1", id: "d1" }), apWithSession, "approvals chain uses CAGIS_CHAIN_KEY when set");
  delete process.env.CAGIS_CHAIN_KEY;
});

// #2 — content_ver=2 binds the matched rule + policy-snapshot hash into the approvals row hash so the
// decision's "why" is tamper-evident; legacy v1 rows are byte-identical to the original formula and do
// NOT include those fields (so pre-existing chains still verify).
test("#2 content_ver=2 binds matchedRuleId + policyHash into the row hash; v1 unaffected", () => {
  process.env.SESSION_SECRET = "test-secret-abcdefghij"; // gitleaks:allow (test fixture, not a real secret)
  delete process.env.CAGIS_CHAIN_KEY;
  const v1 = { orgId: "o1", id: "d1", status: "allow", matchedRuleId: "r1", policyHash: "h1" }; // no contentVer → v1
  const v1hash = computeRowHash("hmac-sha256", "p", 1, v1);
  assert.equal(v1hash, computeRowHash("hmac-sha256", "p", 1, { ...v1, matchedRuleId: "rX", policyHash: "hX" }), "v1 ignores the new fields");
  const v2 = { ...v1, contentVer: 2 };
  const v2hash = computeRowHash("hmac-sha256", "p", 1, v2);
  assert.notEqual(v2hash, v1hash, "v2 formula differs from v1");
  assert.notEqual(v2hash, computeRowHash("hmac-sha256", "p", 1, { ...v2, matchedRuleId: "rX" }), "v2 binds matchedRuleId");
  assert.notEqual(v2hash, computeRowHash("hmac-sha256", "p", 1, { ...v2, policyHash: "hX" }), "v2 binds policyHash");
});

// #2 — policy snapshots are content-addressed with a key-order-independent canonical form, so the same
// effective policy always hashes the same (stable) and any change hashes differently (replayable).
test("#2 canonical() gives stable, key-order-independent snapshot hashing", () => {
  const h = (o) => createHash("sha256").update(JSON.stringify(canonical(o))).digest("hex");
  assert.equal(
    JSON.stringify(canonical({ b: 1, a: { y: 2, x: [3, { q: 1, p: 2 }] } })),
    JSON.stringify(canonical({ a: { x: [3, { p: 2, q: 1 }], y: 2 }, b: 1 })),
    "recursive key-sort is order-independent",
  );
  assert.equal(h({ a: 1, b: 2 }), h({ b: 2, a: 1 }), "same policy → same hash");
  assert.notEqual(h({ rules: [{ id: "r1", effect: "allow" }] }), h({ rules: [{ id: "r1", effect: "deny" }] }), "changed rule → different hash");
});
