// MCP gateway unit tests — runs on `node --test` (no DB, no tsc).
import { test } from "node:test";
import assert from "node:assert/strict";
import { seal, unseal, allowedRedirect } from "./server.mjs";

test("seal/unseal round-trips the agent token, opaquely", () => {
  const tok = "cagis_EXAMPLE_fake_token_for_unit_tests_only";
  const sealed = seal(tok);
  assert.notEqual(sealed, tok, "sealed token must not be the raw token");
  assert.ok(sealed.length > tok.length, "sealed is iv+tag+ct");
  assert.equal(unseal(sealed), tok, "unseal recovers the token");
});

test("seal is non-deterministic (random IV) but both unseal", () => {
  const a = seal("x"); const b = seal("x");
  assert.notEqual(a, b);
  assert.equal(unseal(a), "x"); assert.equal(unseal(b), "x");
});

test("unseal rejects garbage / tampered / empty → null (forces re-auth)", () => {
  assert.equal(unseal("not-a-sealed-token"), null);
  assert.equal(unseal(""), null);
  assert.equal(unseal(null), null);
  const sealed = seal("secret");
  assert.equal(unseal(sealed.slice(0, -3) + "AAA"), null, "tampered ciphertext/tag must fail GCM auth");
});

test("allowedRedirect: only claude.ai / anthropic.com (and real subdomains)", () => {
  assert.equal(allowedRedirect("https://claude.ai/api/mcp/auth_callback"), true);
  assert.equal(allowedRedirect("https://console.anthropic.com/cb"), true);
  assert.equal(allowedRedirect("https://evil.example.com/cb"), false);
  assert.equal(allowedRedirect("https://claude.ai.evil.com/cb"), false); // suffix-spoof must fail
  assert.equal(allowedRedirect("https://notclaude.ai/cb"), false);
  assert.equal(allowedRedirect("garbage"), false);
});
