import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { RateLimiter } = require("../dist/common/rate-limit.js");

// Deterministic clock control: RateLimiter reads Date.now() internally, so we
// swap it for a controllable stub instead of sleeping on the wall clock.
function withClock(fn) {
  const realNow = Date.now;
  let t = 1_000_000; // arbitrary fixed epoch
  Date.now = () => t;
  const advance = (ms) => {
    t += ms;
  };
  try {
    fn(advance);
  } finally {
    Date.now = realNow;
  }
}

test("allow() returns true up to the limit then false", () => {
  withClock(() => {
    const rl = new RateLimiter(3, 1000);
    assert.equal(rl.allow("k"), true, "1st under limit");
    assert.equal(rl.allow("k"), true, "2nd under limit");
    assert.equal(rl.allow("k"), true, "3rd hits the limit boundary");
    assert.equal(rl.allow("k"), false, "4th exceeds -> denied");
    assert.equal(rl.allow("k"), false, "still denied within window");
  });
});

test("limit of 1 allows exactly one hit per window", () => {
  withClock(() => {
    const rl = new RateLimiter(1, 500);
    assert.equal(rl.allow("solo"), true);
    assert.equal(rl.allow("solo"), false);
  });
});

test("per-key isolation: different keys are independent", () => {
  withClock(() => {
    const rl = new RateLimiter(2, 1000);
    assert.equal(rl.allow("a"), true);
    assert.equal(rl.allow("a"), true);
    assert.equal(rl.allow("a"), false, "a exhausted");
    // b has its own independent bucket
    assert.equal(rl.allow("b"), true);
    assert.equal(rl.allow("b"), true);
    assert.equal(rl.allow("b"), false, "b exhausted independently");
    // a is still denied, unaffected by b
    assert.equal(rl.allow("a"), false);
  });
});

test("window resets after windowMs elapses (old hits fall out)", () => {
  withClock((advance) => {
    const rl = new RateLimiter(2, 1000);
    assert.equal(rl.allow("k"), true);
    assert.equal(rl.allow("k"), true);
    assert.equal(rl.allow("k"), false, "limit reached within window");
    // Advance past the window so both prior hits are older than the cutoff.
    advance(1001);
    assert.equal(rl.allow("k"), true, "window reset -> allowed again");
    assert.equal(rl.allow("k"), true);
    assert.equal(rl.allow("k"), false, "limit reached again in new window");
  });
});

test("sliding window: only hits within the trailing window count", () => {
  withClock((advance) => {
    const rl = new RateLimiter(2, 1000);
    assert.equal(rl.allow("k"), true); // t=0
    advance(600);
    assert.equal(rl.allow("k"), true); // t=600, two in window -> denied next
    assert.equal(rl.allow("k"), false, "two within the 1000ms window");
    // Advance so the first hit (t=0) drops out but the second (t=600) stays.
    advance(500); // now t=1100; cutoff=100, hit@0 out, hit@600 in
    assert.equal(rl.allow("k"), true, "one slot freed as oldest slid out");
    assert.equal(rl.allow("k"), false, "back at limit");
  });
});

test("hits exactly at the cutoff boundary are excluded (strict > cut)", () => {
  withClock((advance) => {
    const rl = new RateLimiter(1, 1000);
    assert.equal(rl.allow("edge"), true); // hit at t=1_000_000
    // Advance exactly windowMs: now cut === original hit time, filter is t > cut
    // so the original hit (t === cut) is excluded -> allowed again.
    advance(1000);
    assert.equal(rl.allow("edge"), true, "hit at exactly cutoff is not counted");
  });
});

test("just inside the window still counts (t just above cut)", () => {
  withClock((advance) => {
    const rl = new RateLimiter(1, 1000);
    assert.equal(rl.allow("edge"), true);
    advance(999); // still strictly inside window
    assert.equal(rl.allow("edge"), false, "prior hit still within window");
  });
});

test("max of 0 denies every request", () => {
  withClock(() => {
    const rl = new RateLimiter(0, 1000);
    assert.equal(rl.allow("z"), false);
    assert.equal(rl.allow("z"), false);
  });
});

test("empty-string key is a valid distinct bucket", () => {
  withClock(() => {
    const rl = new RateLimiter(1, 1000);
    assert.equal(rl.allow(""), true);
    assert.equal(rl.allow(""), false, "empty key tracked independently");
    assert.equal(rl.allow("other"), true, "non-empty key unaffected");
  });
});

test("unicode / long keys are handled and isolated", () => {
  withClock(() => {
    const rl = new RateLimiter(1, 1000);
    const k1 = "user:\u{1F510}:org-é";
    const k2 = "x".repeat(10_000);
    assert.equal(rl.allow(k1), true);
    assert.equal(rl.allow(k1), false);
    assert.equal(rl.allow(k2), true, "distinct long key independent");
    assert.equal(rl.allow(k2), false);
  });
});

test("denied requests do not consume additional slots (count stays capped)", () => {
  withClock((advance) => {
    const rl = new RateLimiter(1, 1000);
    assert.equal(rl.allow("k"), true);
    // Many denials should not push out or add hits; after window, exactly one slot frees.
    for (let i = 0; i < 5; i++) assert.equal(rl.allow("k"), false);
    advance(1001);
    assert.equal(rl.allow("k"), true, "still exactly one allowed after reset");
    assert.equal(rl.allow("k"), false);
  });
});
