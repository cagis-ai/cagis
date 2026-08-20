// Hash-chain keying + checkpoint signature — runs on `node --test` against dist/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeRowHash, checkpointSig, CHAIN_ALG } from "../dist/approvals/approvals.service.js";

const row = { id: "ap_1", orgId: "o1", userId: "u1", source: "claude-code", toolName: "Bash", subject: "ls", risk: "low", status: "allow", decidedBy: "policy", reason: null, createdAt: new Date("2026-08-20T00:00:00.000Z") };

test("current chain algorithm is the keyed HMAC", () => {
  assert.equal(CHAIN_ALG, "hmac-sha256");
});

test("HMAC-keyed rowHash differs from the unkeyed sha256 (keying is in effect)", () => {
  process.env.SESSION_SECRET = "server-secret-A";
  const hmac = computeRowHash("hmac-sha256", "prev", 1, row);
  const sha = computeRowHash("sha256", "prev", 1, row);
  assert.match(hmac, /^[0-9a-f]{64}$/);
  assert.notEqual(hmac, sha, "keyed hash must not equal the plain digest");
});

test("a DB actor WITHOUT the server secret cannot reproduce the row hash", () => {
  process.env.SESSION_SECRET = "the-real-secret";
  const authentic = computeRowHash("hmac-sha256", "prev", 7, row);
  // attacker guesses / uses a different (or empty) key
  process.env.SESSION_SECRET = "attacker-guess";
  const forged = computeRowHash("hmac-sha256", "prev", 7, row);
  assert.notEqual(forged, authentic, "different key must yield a different hash — forgery is detectable");
  // restore + confirm determinism under the same key
  process.env.SESSION_SECRET = "the-real-secret";
  assert.equal(computeRowHash("hmac-sha256", "prev", 7, row), authentic);
});

test("tampering any protected field changes the keyed hash", () => {
  process.env.SESSION_SECRET = "s";
  const base = computeRowHash("hmac-sha256", "prev", 3, row);
  assert.notEqual(computeRowHash("hmac-sha256", "prev", 3, { ...row, status: "deny" }), base); // decision flipped
  assert.notEqual(computeRowHash("hmac-sha256", "prev", 3, { ...row, reason: "x" }), base);
  assert.notEqual(computeRowHash("hmac-sha256", "prevX", 3, row), base); // link
  assert.notEqual(computeRowHash("hmac-sha256", "prev", 4, row), base);  // seq
});

test("checkpoint signature is keyed + deterministic and covers seq/head/ts", () => {
  process.env.SESSION_SECRET = "s1";
  const a = checkpointSig("o1", 10, "deadbeef", "2026-08-20T00:00:00.000Z");
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(checkpointSig("o1", 10, "deadbeef", "2026-08-20T00:00:00.000Z"), a); // deterministic
  assert.notEqual(checkpointSig("o1", 11, "deadbeef", "2026-08-20T00:00:00.000Z"), a); // seq
  assert.notEqual(checkpointSig("o1", 10, "cafe", "2026-08-20T00:00:00.000Z"), a);     // head
  process.env.SESSION_SECRET = "s2";
  assert.notEqual(checkpointSig("o1", 10, "deadbeef", "2026-08-20T00:00:00.000Z"), a); // key
});
