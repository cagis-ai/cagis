// Unit tests for common/ts-range — the shared inclusive [from, to] timestamp window behind the dashboard's
// date filters (DLP detections, forensic bodies + sessions, security findings). Against the COMPILED module
// (dist/). The range uses Symbol keys (Op.gte / Op.lte), so "is there a range" must be answered by the
// helper's return value, never by Object.keys() of the range (which skips Symbols — the original bug).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { tsRange } = require("../dist/common/ts-range.js");
const { Op } = require("sequelize");

const FROM = "2026-12-01T00:00:00.000Z";
const TO = "2026-12-07T23:59:59.999Z";
const is400 = (field) => (e) => e?.getStatus?.() === 400 && new RegExp(`invalid ${field}`).test(e.message) && /ISO-8601/.test(e.message);

test("tsRange: both bounds → inclusive gte/lte Dates", () => {
  const r = tsRange(FROM, TO);
  assert.ok(r[Op.gte] instanceof Date && r[Op.lte] instanceof Date);
  assert.equal(r[Op.gte].toISOString(), FROM);
  assert.equal(r[Op.lte].toISOString(), TO);
  assert.deepEqual(Object.getOwnPropertySymbols(r).sort((a, b) => String(a).localeCompare(String(b))), [Op.gte, Op.lte]);
});

test("tsRange: a single bound sets only that side", () => {
  const from = tsRange(FROM, undefined);
  assert.deepEqual(Object.getOwnPropertySymbols(from), [Op.gte]);
  const to = tsRange(undefined, TO);
  assert.deepEqual(Object.getOwnPropertySymbols(to), [Op.lte]);
});

test("tsRange: absent bounds (undefined / null / empty string) → undefined, so no ts filter is applied", () => {
  assert.equal(tsRange(), undefined);
  assert.equal(tsRange(undefined, undefined), undefined);
  assert.equal(tsRange(null, null), undefined);
  assert.equal(tsRange("", ""), undefined, "an empty query param (?from=) means no bound, not an error");
});

test("tsRange: a date-only bound parses (as UTC midnight)", () => {
  assert.equal(tsRange("2026-12-01")[Op.gte].toISOString(), FROM);
});

test("tsRange: an unparseable or non-string bound is a 400 naming the field and the expected format", () => {
  assert.throws(() => tsRange("garbage", undefined), is400("from"));
  assert.throws(() => tsRange(FROM, "2026-02-31T99:00:00Z"), is400("to"));
  assert.throws(() => tsRange(" ", undefined), is400("from"), "whitespace is not a date");
  assert.throws(() => tsRange(["2026-12-01", "2026-12-02"], undefined), is400("from"), "a repeated ?from= (array) is refused");
  assert.throws(() => tsRange(undefined, { $gt: "" }), is400("to"), "an object (qs-style injection) is refused");
  assert.throws(() => tsRange(1733011200000, undefined), is400("from"), "non-string input is refused");
  assert.throws(() => tsRange("9".repeat(10_000), undefined), is400("from"), "oversized input is refused, not parsed");
});

test("tsRange: the 400 never echoes the caller's value back", () => {
  try { tsRange("<script>x</script>", undefined); assert.fail("expected a throw"); }
  catch (e) { assert.ok(!String(e.message).includes("<script>"), e.message); }
});
