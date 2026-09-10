import { test } from "node:test";
import assert from "node:assert/strict";
import { compileCustomThreats, scanCustomThreats } from "../dist/dlp/threats.js";

test("custom threat rule matches its command (raw + de-obfuscated) and misses safe input", () => {
  const c = compileCustomThreats([{ id: "ct_x", category: "custom", severity: "high", pattern: "internal-deploy-tool" }]);
  assert.equal(c.length, 1);
  assert.equal(scanCustomThreats("run internal-deploy-tool --prod", c).length, 1);
  assert.equal(scanCustomThreats('run internal"-"deploy-tool', c).length, 1); // caught in the de-obfuscated view
  assert.equal(scanCustomThreats("ls -la", c).length, 0);
  assert.deepEqual(scanCustomThreats("internal-deploy-tool", c)[0], { id: "ct_x", category: "custom", severity: "high" });
});

test("compile is defensive: skips oversized + RE2-incompatible patterns, caps the count", () => {
  assert.equal(compileCustomThreats([{ id: "long", category: "c", severity: "high", pattern: "a".repeat(201) }]).length, 0); // > 200 chars
  assert.equal(compileCustomThreats([{ id: "la", category: "c", severity: "high", pattern: "(?=secret)x" }]).length, 0); // lookahead — RE2 can't compile
  const many = Array.from({ length: 60 }, (_, i) => ({ id: "r" + i, category: "c", severity: "low", pattern: "x" + i }));
  assert.equal(compileCustomThreats(many).length, 50); // capped at 50
});

test("ReDoS is structurally impossible: catastrophic patterns match in LINEAR time (RE2)", () => {
  // Every one of these hangs the native backtracking engine for >8s on this input; under RE2 they must
  // stay fast. (These are exactly the patterns an adversarial review used to defeat the earlier guard.)
  const input = "a".repeat(4096);
  // Warm up RE2 once (module load + JIT) so the first timed scan doesn't pay cold-start cost — otherwise
  // the measurement conflates one-time setup with match time, especially under coverage instrumentation.
  scanCustomThreats(input, compileCustomThreats([{ id: "warm", category: "c", severity: "high", pattern: "z*z" }]));
  for (const pattern of ["a.*a.*a.*z", "[a-z]*.*[a-z]*.*z", "([.]{1,}){1,}$", "a{0,200}a{0,200}a{0,200}z", "(=|=){1,}$"]) {
    const c = compileCustomThreats([{ id: "e", category: "c", severity: "high", pattern }]);
    assert.equal(c.length, 1, `${pattern} should compile under RE2`);
    const t = performance.now();
    scanCustomThreats(input, c);
    const ms = performance.now() - t;
    // Bound is deliberately generous (linear RE2 runs in tens of ms here; the native backtracking engine
    // takes >8s). A 2s ceiling keeps a wide margin below the catastrophic floor while tolerating the
    // slowdown of --experimental-test-coverage / a loaded CI box, so it flags real ReDoS, not jitter.
    assert.ok(ms < 2000, `${pattern} took ${ms.toFixed(0)}ms on 4096 chars — not linear`);
  }
});

test("severity falls back to medium for an unknown value; empty input is a no-op", () => {
  assert.equal(compileCustomThreats([{ id: "s", category: "c", severity: "bogus", pattern: "zzz" }])[0].severity, "medium");
  assert.equal(scanCustomThreats("anything", []).length, 0);
  assert.equal(compileCustomThreats(undefined).length, 0);
});
