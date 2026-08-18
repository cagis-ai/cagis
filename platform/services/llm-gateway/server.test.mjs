// LLM gateway unit tests — runs on `node --test` (no DB, no tsc; pure security-critical logic).
import { test } from "node:test";
import assert from "node:assert/strict";
import { safeBaseUrl, resolveChain, isRetryable, forceOpenAiStreamUsage, budgetError } from "./server.mjs";

test("safeBaseUrl allows https public hosts (origin only)", () => {
  assert.equal(safeBaseUrl("https://api.anthropic.com"), "https://api.anthropic.com");
  assert.equal(safeBaseUrl("https://api.anthropic.com/v1/"), "https://api.anthropic.com");
});

test("safeBaseUrl blocks non-https (no plaintext key egress)", () => {
  assert.equal(safeBaseUrl("http://api.anthropic.com"), null);
  assert.equal(safeBaseUrl("ftp://x"), null);
});

test("safeBaseUrl blocks SSRF targets (loopback/private/link-local/metadata)", () => {
  for (const b of [
    "https://localhost/x", "https://127.0.0.1/x", "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/x", "https://192.168.1.1/x", "https://172.16.0.1/x", "https://172.31.255.255/x",
    "https://metadata.google.internal/x", "https://svc.internal/x", "https://[::1]/x",
  ]) assert.equal(safeBaseUrl(b), null, `should block ${b}`);
});

test("safeBaseUrl returns null on garbage", () => {
  assert.equal(safeBaseUrl("not a url"), null);
  assert.equal(safeBaseUrl(""), null);
});

test("isRetryable: 5xx / 429 / 408 retry; others don't", () => {
  for (const s of [500, 502, 503, 504, 429, 408]) assert.equal(isRetryable(s), true, `${s} retryable`);
  for (const s of [200, 201, 400, 401, 403, 404]) assert.equal(isRetryable(s), false, `${s} not retryable`);
});

test("resolveChain: primary first, fallback order, dedup, drops keyless anthropic providers", () => {
  const policy = {
    primary: "a",
    fallback: ["b", "a", "c", "missing"],
    providers: { a: { type: "anthropic", key: "k1" }, b: { type: "anthropic", key: "k2" }, c: { type: "anthropic" } },
  };
  const names = resolveChain(policy).map((p) => p.name);
  assert.deepEqual(names, ["a", "b"]); // a (key) → b (key); a deduped; c dropped (no key); missing dropped
});

test("resolveChain keeps bedrock/vertex placeholders (phase-2, no key required yet)", () => {
  const policy = { primary: "aws", fallback: [], providers: { aws: { type: "bedrock" } } };
  assert.deepEqual(resolveChain(policy).map((p) => p.name), ["aws"]);
});

test("resolveChain is format-aware: anthropic vs openai providers filtered per dialect", () => {
  const policy = {
    primary: "cl", fallback: ["oai", "aws"],
    providers: { cl: { type: "anthropic", key: "k" }, oai: { type: "openai", key: "k" }, aws: { type: "bedrock" } },
  };
  // /v1/messages (default) → anthropic + bedrock, NOT the openai provider
  assert.deepEqual(resolveChain(policy, "anthropic").map((p) => p.name), ["cl", "aws"]);
  // /v1/chat/completions → only the openai provider
  assert.deepEqual(resolveChain(policy, "openai").map((p) => p.name), ["oai"]);
});

test("budgetError blocks only when the verdict is hard-blocked (warn/over/none pass)", () => {
  assert.equal(budgetError({}), null); // no budget verdict
  assert.equal(budgetError({ budget: { enabled: true, over: false, blocked: false } }), null);
  assert.equal(budgetError({ budget: { enabled: true, over: true, blocked: false } }), null); // warn mode → proceed
  const e = budgetError({ budget: { enabled: true, over: true, blocked: true, reason: "Org monthly LLM budget of $500 reached." } });
  assert.equal(e.code, 429);
  assert.equal(e.type, "cagis_budget_exceeded");
  assert.match(e.message, /\$500/);
});

test("forceOpenAiStreamUsage injects include_usage only for streaming requests", () => {
  const streamed = JSON.parse(forceOpenAiStreamUsage(Buffer.from(JSON.stringify({ model: "gpt-4o", stream: true }))).toString());
  assert.equal(streamed.stream_options.include_usage, true);
  // non-stream request is untouched
  const plain = Buffer.from(JSON.stringify({ model: "gpt-4o" }));
  assert.equal(forceOpenAiStreamUsage(plain).toString(), plain.toString());
  // garbage body forwarded as-is (no throw)
  assert.equal(forceOpenAiStreamUsage(Buffer.from("not json")).toString(), "not json");
});
