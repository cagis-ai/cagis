// Pricing table + cost computation tests — `node --test`, pure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { priceFamily, costFor } from "./pricing.mjs";

test("priceFamily matches concrete model ids to families", () => {
  assert.equal(priceFamily("claude-opus-4-8"), "opus");
  assert.equal(priceFamily("claude-3-5-sonnet-20241022"), "sonnet");
  assert.equal(priceFamily("claude-sonnet-4-6"), "sonnet");
  assert.equal(priceFamily("claude-3-5-haiku-20241022"), "haiku-3.5");
  assert.equal(priceFamily("claude-haiku-4-5-20251001"), "haiku-3.5");
  assert.equal(priceFamily("claude-3-haiku-20240307"), "haiku-3");
  assert.equal(priceFamily("gpt-4o-mini"), "gpt-4o-mini");
  assert.equal(priceFamily("gpt-4o-2024-08-06"), "gpt-4o");
  assert.equal(priceFamily("totally-unknown-model"), null);
});

test("costFor computes USD from token counts (sonnet rates: $3/$15 per 1M)", () => {
  const r = costFor("claude-3-5-sonnet-20241022", { input_tokens: 1_000_000, output_tokens: 1_000_000 });
  assert.equal(r.matched, true);
  assert.equal(r.family, "sonnet");
  assert.equal(r.costUsd, 18); // 3 + 15
});

test("costFor prices cache read/write and accepts Anthropic field names", () => {
  // opus: in 15, out 75, cacheRead 1.5, cacheWrite 18.75 (per 1M)
  const r = costFor("claude-opus-4-8", { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 });
  assert.equal(r.costUsd, 20.25); // 1.5 + 18.75
});

test("costFor is 0 + matched:false for unknown models (never breaks metering)", () => {
  const r = costFor("mystery-model", { input_tokens: 5000, output_tokens: 5000 });
  assert.equal(r.matched, false);
  assert.equal(r.costUsd, 0);
});

test("costFor rounds to 6dp and ignores negative/garbage token counts", () => {
  const r = costFor("claude-3-haiku-20240307", { input_tokens: 100, output_tokens: -5, cache_read_tokens: "x" });
  assert.equal(r.matched, true);
  assert.equal(r.costUsd, 0.000025); // 100 * 0.25 / 1e6
});
