import { test } from "node:test";
import assert from "node:assert/strict";
import {
  generateId,
  hashPassword,
  verifyPassword,
  generateAgentToken,
  hashToken,
  encryptSecret,
  decryptSecret,
} from "../dist/common/crypto.js";

// ---- hashPassword / verifyPassword ----

test("hashPassword produces scrypt$salt$hash shape", () => {
  const h = hashPassword("hunter2");
  const parts = h.split("$");
  assert.equal(parts.length, 3);
  assert.equal(parts[0], "scrypt");
  assert.match(parts[1], /^[0-9a-f]{32}$/); // 16-byte salt hex
  assert.match(parts[2], /^[0-9a-f]{128}$/); // 64-byte hash hex
});

test("verifyPassword true on round-trip", () => {
  const h = hashPassword("correct horse battery staple");
  assert.equal(verifyPassword("correct horse battery staple", h), true);
});

test("verifyPassword false on wrong password", () => {
  const h = hashPassword("s3cret");
  assert.equal(verifyPassword("S3cret", h), false);
  assert.equal(verifyPassword("s3cret ", h), false);
  assert.equal(verifyPassword("", h), false);
});

test("verifyPassword false on malformed stored hash", () => {
  assert.equal(verifyPassword("pw", "bcrypt$salt$hash"), false); // wrong scheme
  assert.equal(verifyPassword("pw", "scrypt$$hash"), false); // empty salt
  assert.equal(verifyPassword("pw", "scrypt$salt$"), false); // empty hash
  assert.equal(verifyPassword("pw", "scrypt$salt"), false); // missing part
  assert.equal(verifyPassword("pw", "garbage"), false);
});

test("verifyPassword false on empty/null stored", () => {
  assert.equal(verifyPassword("pw", ""), false);
  assert.equal(verifyPassword("pw", null), false);
  assert.equal(verifyPassword("pw", undefined), false);
});

test("verifyPassword false when hash hex length mismatches (guards timingSafeEqual)", () => {
  // scheme + salt present, but hash decodes to != 64 bytes
  assert.equal(verifyPassword("pw", "scrypt$deadbeef$00"), false);
});

test("hashPassword salts: two hashes of same password differ", () => {
  const a = hashPassword("same");
  const b = hashPassword("same");
  assert.notEqual(a, b);
  assert.equal(verifyPassword("same", a), true);
  assert.equal(verifyPassword("same", b), true);
});

test("hashPassword handles unicode and long input", () => {
  const pw = "ünïçödé🔐" + "x".repeat(5000);
  const h = hashPassword(pw);
  assert.equal(verifyPassword(pw, h), true);
  assert.equal(verifyPassword(pw + "!", h), false);
});

// ---- generateAgentToken / hashToken ----

test("generateAgentToken has cagis_ prefix and expected length", () => {
  const t = generateAgentToken();
  assert.ok(t.startsWith("cagis_"));
  const hex = t.slice("cagis_".length);
  assert.equal(hex.length, 48); // 24 bytes -> 48 hex chars
  assert.match(hex, /^[0-9a-f]{48}$/);
});

test("generateAgentToken is unique across calls", () => {
  const set = new Set();
  for (let i = 0; i < 200; i++) set.add(generateAgentToken());
  assert.equal(set.size, 200);
});

test("hashToken is stable, hex, and 64 chars (sha256)", () => {
  const t = "cagis_abc123";
  const a = hashToken(t);
  const b = hashToken(t);
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
});

test("hashToken differs for different tokens", () => {
  assert.notEqual(hashToken("token-a"), hashToken("token-b"));
});

test("hashToken matches a known sha256 vector", () => {
  // sha256("") known value
  assert.equal(
    hashToken(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
});

// ---- generateId ----

test("generateId returns a v4-shaped uuid", () => {
  const id = generateId();
  assert.match(
    id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test("generateId is unique across many calls", () => {
  const set = new Set();
  for (let i = 0; i < 500; i++) set.add(generateId());
  assert.equal(set.size, 500);
});

// ---- encryptSecret / decryptSecret ----

test("encrypt/decrypt round-trips a plain string", () => {
  const secret = "sk-abc-123-DEF";
  assert.equal(decryptSecret(encryptSecret(secret)), secret);
});

test("empty string does NOT round-trip (GCM ct is empty -> empty 3rd part)", () => {
  // Documented src limitation: encrypting "" yields a zero-length ciphertext,
  // so the blob's 3rd part is empty and decryptSecret's !data guard throws.
  const blob = encryptSecret("");
  assert.equal(blob.split(":")[2], "");
  assert.throws(() => decryptSecret(blob), /malformed encrypted blob/);
});

test("encrypt/decrypt round-trips unicode", () => {
  const s = "clé-secrète-🔑-日本語";
  assert.equal(decryptSecret(encryptSecret(s)), s);
});

test("encrypt/decrypt round-trips a very long string", () => {
  const s = "A".repeat(100000);
  assert.equal(decryptSecret(encryptSecret(s)), s);
});

test("encryptSecret blob is iv:tag:ct with three base64 parts", () => {
  const blob = encryptSecret("hello");
  const parts = blob.split(":");
  assert.equal(parts.length, 3);
  for (const p of parts) {
    assert.ok(p.length > 0);
    // base64 decodes without throwing
    assert.doesNotThrow(() => Buffer.from(p, "base64"));
  }
});

test("two encrypts of same plaintext differ (random IV) yet both decrypt", () => {
  const s = "same-plaintext";
  const a = encryptSecret(s);
  const b = encryptSecret(s);
  assert.notEqual(a, b);
  assert.equal(decryptSecret(a), s);
  assert.equal(decryptSecret(b), s);
});

test("decryptSecret throws on wrong-format blob (missing parts)", () => {
  assert.throws(() => decryptSecret("not-a-blob"), /malformed encrypted blob/);
  assert.throws(() => decryptSecret("iv:tag"), /malformed encrypted blob/);
  assert.throws(() => decryptSecret(""), /malformed encrypted blob/);
  assert.throws(() => decryptSecret(null), /malformed encrypted blob/);
  assert.throws(() => decryptSecret("iv::ct"), /malformed encrypted blob/);
});

test("decryptSecret throws on tampered ciphertext (GCM auth fails)", () => {
  const blob = encryptSecret("integrity-matters");
  const [iv, tag, ct] = blob.split(":");
  // flip a byte in the ciphertext
  const buf = Buffer.from(ct, "base64");
  buf[0] ^= 0xff;
  const tampered = [iv, tag, buf.toString("base64")].join(":");
  assert.throws(() => decryptSecret(tampered));
});

test("decryptSecret throws on tampered auth tag", () => {
  const blob = encryptSecret("integrity-matters");
  const [iv, tag, ct] = blob.split(":");
  const buf = Buffer.from(tag, "base64");
  buf[0] ^= 0xff;
  const tampered = [iv, buf.toString("base64"), ct].join(":");
  assert.throws(() => decryptSecret(tampered));
});

test("decryptSecret throws on truncated ciphertext", () => {
  const blob = encryptSecret("some-longer-secret-value");
  const [iv, tag, ct] = blob.split(":");
  const buf = Buffer.from(ct, "base64").subarray(0, 3);
  const truncated = [iv, tag, buf.toString("base64")].join(":");
  assert.throws(() => decryptSecret(truncated));
});

test("decryptSecret throws when IV is swapped for another blob's IV", () => {
  const a = encryptSecret("value-a");
  const b = encryptSecret("value-b");
  const [, tagA, ctA] = a.split(":");
  const [ivB] = b.split(":");
  const frankenblob = [ivB, tagA, ctA].join(":");
  assert.throws(() => decryptSecret(frankenblob));
});
