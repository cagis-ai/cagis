// DLP detector-engine unit tests — runs on `node --test` (pure, no deps).
// The privacy guarantee under test: scanText/process* report only metadata
// ({detector, category, count}) and NEVER the matched value off-box.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scanText, redact, maskValue, tokenFor, processOutput, processPrompt, tokenizeSecrets } from "./detectors.mjs";

const find = (hits, id) => hits.find((h) => h.detector === id);
const AWS = "AKIAIOSFODNN7EXAMPLE"; // canonical example AWS key (AKIA + 16)

test("scanText detects PII and secrets by category", () => {
  const hits = scanText(`email user@example.com and key ${AWS}`);
  assert.equal(find(hits, "email")?.category, "pii");
  assert.equal(find(hits, "aws_key")?.category, "secret");
});

test("scanText returns ONLY metadata — never the matched value (privacy guarantee)", () => {
  const hits = scanText(`leak ${AWS}`);
  const blob = JSON.stringify(hits);
  assert.ok(!blob.includes(AWS), "the raw secret must not appear in scan output");
  for (const h of hits) assert.deepEqual(Object.keys(h).sort(), ["category", "count", "detector"]);
});

test("scanText counts repeats and tolerates empty/garbage", () => {
  assert.equal(find(scanText("a@b.com c@d.com e@f.com"), "email").count, 3);
  assert.deepEqual(scanText(""), []);
  assert.deepEqual(scanText(null), []);
});

test("tokenFor: deterministic, opaque, no value leakage", () => {
  const t = tokenFor(AWS);
  assert.match(t, /^RNS_[0-9a-f]{10}$/);
  assert.equal(t, tokenFor(AWS), "same value → same token");
  assert.notEqual(t, tokenFor("other"));
  assert.ok(!t.includes(AWS));
});

test("maskValue keeps edges, hides middle; short values fully masked", () => {
  assert.equal(maskValue("abcdefghij"), "abcd***ij");
  assert.equal(maskValue("short"), "***");
});

test("redact: secrets → [REDACTED], PII left in place by default", () => {
  const { text, hits } = redact(`mail user@example.com key ${AWS}`);
  assert.ok(text.includes("user@example.com"), "PII not redacted by default");
  assert.ok(text.includes("[REDACTED:aws_key]"), "secret redacted");
  assert.ok(!text.includes(AWS));
  assert.ok(find(hits, "aws_key"));
});

test("processOutput: secrets tokenized + reversible via map; PII logged in place", () => {
  const { text, map, hits } = processOutput(`token ${AWS} mail a@b.com`);
  const tok = tokenFor(AWS);
  assert.ok(text.includes(tok) && !text.includes(AWS), "secret replaced by stable token");
  assert.equal(map[tok], AWS, "map round-trips token → real value");
  assert.ok(text.includes("a@b.com"), "PII left in place on output");
  assert.equal(find(hits, "aws_key")?.action, "tokenize");
  assert.equal(find(hits, "email")?.action, "log");
});

test("processOutput: block override flags without rewriting that detector", () => {
  const { block } = processOutput(`key ${AWS}`, { aws_key: "block" });
  assert.equal(block, true);
});

test("processPrompt: secret baseline blocks, PII only logs (cannot rewrite)", () => {
  assert.equal(processPrompt(`here is ${AWS}`).block, true);
  const pii = processPrompt("mail a@b.com");
  assert.equal(pii.block, false);
  assert.equal(find(pii.hits, "email")?.action, "logged");
});

test("tokenizeSecrets: secrets → tokens (+map), PII left in place", () => {
  const { text, map } = tokenizeSecrets(`${AWS} and a@b.com`);
  const tok = tokenFor(AWS);
  assert.equal(map[tok], AWS);
  assert.ok(text.includes("a@b.com"), "PII untouched");
  assert.ok(!text.includes(AWS));
});
