// P3b control-primitive tests — `node --test`, pure (injectable clock).
import { test } from "node:test";
import assert from "node:assert/strict";
import { RateLimiter, CircuitBreaker, applyAlias, withinRate } from "./controls.mjs";

test("RateLimiter: allows up to max within window, then blocks; recovers after window", () => {
  const rl = new RateLimiter(2, 1000);
  assert.equal(rl.allow("k", 0), true);
  assert.equal(rl.allow("k", 100), true);
  assert.equal(rl.allow("k", 200), false); // 3rd within window
  assert.equal(rl.allow("k", 1300), true); // first two aged out
  assert.equal(rl.allow("other", 200), true); // independent key
});

test("CircuitBreaker: opens after threshold, fast-fails during cooldown, probes after", () => {
  const cb = new CircuitBreaker(3, 1000);
  assert.equal(cb.allow(0), true);
  cb.failure(0); cb.failure(0); assert.equal(cb.open, false);
  cb.failure(0); // 3rd → open
  assert.equal(cb.open, true);
  assert.equal(cb.allow(500), false);  // within cooldown → fast-fail
  assert.equal(cb.allow(1000), true);  // cooldown elapsed → probe allowed
  cb.success();                        // probe ok → closed
  assert.equal(cb.open, false);
  assert.equal(cb.allow(1000), true);
});

test("applyAlias rewrites the model when it matches; leaves others untouched", () => {
  const aliases = { "cagis-fast": "claude-haiku-4-5", "cagis-smart": "claude-opus-4-8" };
  const r = applyAlias(Buffer.from(JSON.stringify({ model: "cagis-fast", messages: [] })), aliases);
  assert.deepEqual(r.aliased, { from: "cagis-fast", to: "claude-haiku-4-5" });
  assert.equal(JSON.parse(r.body.toString()).model, "claude-haiku-4-5");

  const none = applyAlias(Buffer.from(JSON.stringify({ model: "claude-opus-4-8" })), aliases);
  assert.equal(none.aliased, null);
});

test("withinRate: per-call limit, per-key window, 0 = unlimited", () => {
  assert.equal(withinRate("a", 2, 0), true);
  assert.equal(withinRate("a", 2, 1), true);
  assert.equal(withinRate("a", 2, 2), false);   // 3rd in the minute
  assert.equal(withinRate("a", 2, 60_001), true); // window rolled
  assert.equal(withinRate("b", 0, 0), true);      // unlimited
  assert.equal(withinRate("b", 0, 0), true);
});

test("applyAlias: no aliases / bad body → unchanged buffer, no throw", () => {
  const buf = Buffer.from(JSON.stringify({ model: "x" }));
  assert.equal(applyAlias(buf, {}).body, buf);
  assert.equal(applyAlias(Buffer.from("not json"), { x: "y" }).aliased, null);
});
