// Unit tests for common/storable-text — client text made safe to store in a Postgres `text` column so it
// reads back EXACTLY as written. That matters most for the tamper-evident audit chain: a row's hash is
// computed over the in-memory value, and verify recomputes it over what Postgres returns, so any value
// Postgres changes on the way in reads back as tampering. Two kinds of text change on the way in:
//   - a lone UTF-16 surrogate (half of an emoji, e.g. after .slice() cuts through a pair) → stored as U+FFFD;
//   - U+0000 → rejected by a bound parameter, or escaped by Sequelize to the two characters `\0`.
// Runs against the COMPILED module (dist/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { storableText, storableScalar } = require("../dist/common/storable-text.js");

const EMOJI = "\u{1F600}"; // one astral character = a surrogate pair (2 UTF-16 code units)
const FFFD = "\uFFFD";

// Postgres' effect on a text value (observed against postgres:16): lone surrogates arrive as U+FFFD and
// Sequelize's string escape turns NUL into a backslash + "0". A storable value is a fixed point of this.
const pgRoundTrip = (s) =>
  s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, FFFD).replace(/\u0000/g, "\\0");

test("storableText: a cut through a surrogate pair drops the dangling half instead of leaving a lone surrogate", () => {
  const s = "A".repeat(199) + EMOJI + "x"; // the pair straddles index 199/200
  const out = storableText(s, 200);
  assert.equal(out, "A".repeat(199), "the half emoji is dropped; the value ends on a whole character");
  assert.equal(pgRoundTrip(out), out);
});

test("storableText: a whole pair inside the limit is kept", () => {
  const s = "A".repeat(198) + EMOJI + "tail";
  assert.equal(storableText(s, 200), "A".repeat(198) + EMOJI);
  assert.equal(storableText(EMOJI + "ok", 200), EMOJI + "ok");
});

test("storableText: lone surrogates anywhere (as a client can send in JSON) become U+FFFD", () => {
  for (const [input, want] of [
    ["a\uD83Db", `a${FFFD}b`],      // high without low
    ["a\uDE00b", `a${FFFD}b`],      // low without high
    ["\uDE00\uD83D", FFFD + FFFD],  // reversed pair is two lone halves
    ["end\uD83D", `end${FFFD}`],    // lone high at the very end (no slicing involved)
  ]) {
    const out = storableText(input);
    assert.equal(out, want, JSON.stringify(input));
    assert.equal(pgRoundTrip(out), out);
  }
});

test("storableText: NUL becomes U+FFFD (Postgres text cannot hold it)", () => {
  const out = storableText("Bash\u0000x\u0000");
  assert.equal(out, `Bash${FFFD}x${FFFD}`);
  assert.equal(pgRoundTrip(out), out);
});

test("storableText: ordinary text is unchanged; without a limit nothing is cut", () => {
  const s = "rm -rf /tmp/x — ünïcödé " + EMOJI + " 日本語";
  assert.equal(storableText(s), s);
  assert.equal(storableText("x".repeat(5000)).length, 5000);
  assert.equal(storableText(""), "");
  assert.equal(storableText("abc", 3), "abc");
  assert.equal(storableText("abcd", 3), "abc");
});

test("storableScalar: strings are made storable; numbers and booleans are stringified; anything else is dropped", () => {
  assert.equal(storableScalar("A".repeat(199) + EMOJI, 200), "A".repeat(199));
  assert.equal(storableScalar("x\u0000"), `x${FFFD}`);
  assert.equal(storableScalar(42), "42");
  assert.equal(storableScalar(false), "false");
  assert.equal(storableScalar(1234567, 3), "123");
  for (const v of [undefined, null, "", {}, { toString: () => "boom" }, ["a"], () => 1, Symbol("s")]) {
    assert.equal(storableScalar(v), undefined, String(typeof v));
  }
});
