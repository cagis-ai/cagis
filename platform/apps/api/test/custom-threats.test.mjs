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

test("ReDoS is structurally impossible: catastrophic patterns match in LINEAR time (RE2)", async (t) => {
  // These are exactly the patterns an adversarial review used to defeat the earlier guard. Each one makes
  // a backtracking engine (native RegExp) blow up on the input family it is paired with below; under
  // RE2 the scan must stay linear.
  //
  // What is asserted is how scan time GROWS, never an absolute wall-clock budget: a fixed ceiling
  // flaked under --experimental-test-coverage with ~45 test files running in parallel, because load
  // slows every scan alike. Instead, time the same pattern at two sizes in the same run and compare.
  // Machine speed, coverage instrumentation and parallel load scale both sides and cancel out.
  //  - A step fails when time grows more than SLACK × the size ratio. Most steps are 4× (limit 10×):
  //    linear time grows ≤ 4× (fixed per-scan overhead pulls it lower), quadratic grows 16×, and these
  //    patterns under backtracking grew 26× to ~6000× on the first step. The last input step is 2.7×,
  //    to land on the cap (limit 6.7×).
  //  - The two sizes are timed interleaved, and each keeps its fastest run. A GC pause, the scheduler
  //    or a load spike only ever ADDS time, so the minimum is the real cost. A step that still looks
  //    superlinear after SAMPLES runs is re-timed, up to MAX_SAMPLES, before it fails: a stalled run
  //    gets outvoted, while real backtracking is superlinear on every run. No RNG.
  //  - Sizes climb from tiny, so a backtracking engine fails on an early step (seconds at most)
  //    instead of hanging on the 4096-char cap (SCAN_CAP, the largest input a scan ever sees).
  const SAMPLES = 5, MAX_SAMPLES = 25, SLACK = 2.5;
  const timeMs = (fn) => { const t0 = performance.now(); fn(); return performance.now() - t0; };
  const compileOne = (pattern) => {
    const c = compileCustomThreats([{ id: "e", category: "c", severity: "high", pattern }]);
    assert.equal(c.length, 1, `${pattern} should compile under RE2`);
    return c;
  };
  // scanAt(size) returns the scan to time at that size; it builds the input/matcher OUTSIDE the timing.
  const assertLinear = (sizes, scanAt) => {
    for (let i = 1; i < sizes.length; i++) {
      const [small, big] = [sizes[i - 1], sizes[i]];
      const [runSmall, runBig] = [scanAt(small), scanAt(big)];
      const limit = SLACK * (big / small);
      let tSmall = Infinity, tBig = Infinity, runs = 0;
      while (runs < SAMPLES || (tBig / tSmall >= limit && runs < MAX_SAMPLES)) {
        tSmall = Math.min(tSmall, timeMs(runSmall));
        tBig = Math.min(tBig, timeMs(runBig));
        runs++;
      }
      const growth = tBig / tSmall;
      assert.ok(growth < limit,
        `${small}→${big}: scan time grew ${growth.toFixed(1)}× (fastest of ${runs}: ${tSmall.toFixed(3)}→${tBig.toFixed(3)}ms); ` +
        `linear growth stays under ${limit.toFixed(1)}× — this is backtracking, not RE2`);
    }
  };

  // Input length n: backtracking is polynomial (a.* / [a-z]*) or exponential (the nested and the
  // alternated quantifier) in n. The trailing "a" makes the `$` patterns fail only after trying every split.
  const SIZES = [6, 24, 96, 384, 1536, 4096];
  for (const [pattern, inputOf] of [
    ["a.*a.*a.*z", (n) => "a".repeat(n)],
    ["[a-z]*.*[a-z]*.*z", (n) => "a".repeat(n)],
    ["([.]{1,}){1,}$", (n) => ".".repeat(n - 1) + "a"],
    ["(=|=){1,}$", (n) => "=".repeat(n - 1) + "a"],
  ]) {
    await t.test(`${pattern} — linear in input length`, () => {
      const c = compileOne(pattern);
      assertLinear(SIZES, (n) => { const input = inputOf(n); return () => scanCustomThreats(input, c); });
    });
  }

  // a{0,200}a{0,200}a{0,200}z is different: no match is longer than 600 chars, so even backtracking is
  // linear in input length past that point. Its blow-up is in the REPETITION BOUND K instead.
  // Backtracking tries every split of a run between the three quantifiers, O(K³) per start position.
  // RE2 costs O(input × pattern size), so it is linear in K. Scale K (top step = the original pattern)
  // on a fixed input longer than that 600-char window. 1024 chars rather than the 4096 cap because
  // re2js runs ~10× slower under coverage instrumentation, and K=200 is the costliest scan here.
  await t.test("a{0,K}a{0,K}a{0,K}z — linear in the repetition bound K (K=200 is the original)", () => {
    const input = "a".repeat(1024);
    assertLinear([3, 12, 50, 200], (k) => {
      const c = compileOne(`a{0,${k}}a{0,${k}}a{0,${k}}z`);
      return () => scanCustomThreats(input, c);
    });
  });
});

test("severity falls back to medium for an unknown value; empty input is a no-op", () => {
  assert.equal(compileCustomThreats([{ id: "s", category: "c", severity: "bogus", pattern: "zzz" }])[0].severity, "medium");
  assert.equal(scanCustomThreats("anything", []).length, 0);
  assert.equal(compileCustomThreats(undefined).length, 0);
});
