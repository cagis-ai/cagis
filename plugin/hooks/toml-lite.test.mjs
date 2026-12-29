// toml-lite: the small, total TOML reader the agent adapters use to INSPECT agent config files (Codex
// config.toml / requirements.toml). It never writes TOML and never throws: a line it cannot read is
// skipped and reported in `errors`, so a detector degrades to "unknown" instead of crashing a hook.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseToml } from "./toml-lite.mjs";

const v = (text) => parseToml(text).value;

test("empty / non-string input → empty table, no errors", () => {
  for (const t of ["", null, undefined, "\n\n# only a comment\n"]) assert.deepEqual(parseToml(t), { value: {}, errors: [] });
  assert.deepEqual(parseToml(42), { value: {}, errors: ["line 1: expected '=' after a key"] });
});

test("bare keys, scalars, comments and a BOM", () => {
  const r = parseToml("\uFEFFmodel = \"o4\" # trailing comment\nn = 42\nneg = -7\nf = 1.5e3\nb = true\nc = false\nu = 1_000\n");
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.value, { model: "o4", n: 42, neg: -7, f: 1500, b: true, c: false, u: 1000 });
});

test("hex / octal / binary integers, inf / nan, and datetimes (kept as strings)", () => {
  const r = v("h = 0xff\no = 0o17\nbi = 0b101\ni = +inf\nni = -inf\nn = nan\nd = 1979-05-27\ndt = 1979-05-27T07:32:00Z\nsp = 1979-05-27 07:32:00\nt = 07:32:00\n");
  assert.equal(r.h, 255);
  assert.equal(r.o, 15);
  assert.equal(r.bi, 5);
  assert.equal(r.i, Infinity);
  assert.equal(r.ni, -Infinity);
  assert.ok(Number.isNaN(r.n));
  assert.equal(r.d, "1979-05-27");
  assert.equal(r.dt, "1979-05-27T07:32:00Z");
  assert.equal(r.sp, "1979-05-27 07:32:00");
  assert.equal(r.t, "07:32:00");
});

test("basic strings decode escapes; literal strings do not", () => {
  const r = v(String.raw`a = "C:\\Users\\u \"q\" \t\u00e9\U0001F600\e"` + "\n" + String.raw`b = 'C:\Users\u'` + "\n");
  assert.equal(r.a, 'C:\\Users\\u "q" \t\u00e9\u{1F600}\u001b');
  assert.equal(r.b, "C:\\Users\\u");
});

test("multi-line basic and literal strings (leading newline trimmed, line-ending backslash folds)", () => {
  const r = v('a = """\nline1\nline2"""\nb = """one \\\n    two"""\nc = \'\'\'\nraw \\n\nx\'\'\'\nd = """has "quotes" inside"""\n');
  assert.equal(r.a, "line1\nline2");
  assert.equal(r.b, "one two");
  assert.equal(r.c, "raw \\n\nx");
  assert.equal(r.d, 'has "quotes" inside');
});

test("quoted and dotted keys build nested tables", () => {
  const r = v('features.hooks = false\n"quoted key" = 1\n\'lit.key\' = 2\na . b . c = 3\n');
  assert.deepEqual(r, { features: { hooks: false }, "quoted key": 1, "lit.key": 2, a: { b: { c: 3 } } });
});

test("[table] headers, including quoted segments with ':' and '/' (Codex hook-state keys)", () => {
  const key = "/Users/u/.codex/hooks.json:pre_tool_use:0:0";
  const r = v(`[features]\nhooks = true\n\n[hooks.state."${key}"]\ntrusted_hash = "sha256:abc"\nenabled = true\n`);
  assert.equal(r.features.hooks, true);
  assert.deepEqual(r.hooks.state[key], { trusted_hash: "sha256:abc", enabled: true });
});

test("[[array of tables]] with nested arrays of tables (Codex [hooks] in config.toml)", () => {
  const text = [
    "[[hooks.PreToolUse]]",
    'matcher = "^Bash$"',
    "[[hooks.PreToolUse.hooks]]",
    'type = "command"',
    "command = \"'/usr/bin/node' '/c/cagis-bin.mjs' hook approval --agent codex\"",
    "timeout = 30",
    "[[hooks.PreToolUse]]",
    'matcher = "Edit"',
    "[[hooks.PreToolUse.hooks]]",
    'type = "command"',
    'command = "other"',
  ].join("\n");
  const r = parseToml(text);
  assert.deepEqual(r.errors, []);
  assert.equal(r.value.hooks.PreToolUse.length, 2);
  assert.equal(r.value.hooks.PreToolUse[0].matcher, "^Bash$");
  assert.match(r.value.hooks.PreToolUse[0].hooks[0].command, /--agent codex$/);
  assert.equal(r.value.hooks.PreToolUse[1].hooks[0].command, "other");
});

test("arrays (multi-line, nested, trailing comma, comments) and inline tables", () => {
  const r = parseToml('a = [1, 2,\n  3, # c\n]\nb = [[1, 2], ["x"]]\nc = []\nt = { x = 1, y.z = "s", w = { q = true } }\ne = {}\narr = [{ k = 1 }, { k = 2 }]\n');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.value, { a: [1, 2, 3], b: [[1, 2], ["x"]], c: [], t: { x: 1, y: { z: "s" }, w: { q: true } }, e: {}, arr: [{ k: 1 }, { k: 2 }] });
});

test("CRLF line endings are read like LF", () => {
  assert.deepEqual(v("[features]\r\nhooks = false\r\n"), { features: { hooks: false } });
});

test("a bad line is skipped and reported; parsing continues with the next line", () => {
  const r = parseToml("good = 1\nthis is not toml\nalso = 2\nx = \nk = 'unterminated\nlast = true\n");
  assert.deepEqual(r.value, { good: 1, also: 2, last: true });
  assert.equal(r.errors.length, 3);
  assert.match(r.errors[0], /^line 2: /);
  assert.match(r.errors[1], /^line 4: /);
  assert.match(r.errors[2], /^line 5: /);
});

test("trailing junk after a value, a bad escape, a newline in a basic string and an unknown bare value are errors", () => {
  for (const t of ['a = 1 2', 'a = "\\x"', 'a = "line\nbreak"', "a = yes", "a = [1 2]", "a = { b = 1 c = 2 }", "a = \"\"\"never closed", "a = '''never closed", "a = [1,", "a = {", "= 1", "a = \"\\u12\""]) {
    const r = parseToml(t);
    assert.ok(r.errors.length >= 1, `expected an error for ${JSON.stringify(t)}`);
    assert.equal("a" in r.value, false, `no partial value for ${JSON.stringify(t)}`);
  }
});

test("a malformed table header detaches the following keys (they never land in the previous table)", () => {
  const r = parseToml("[features]\nhooks = true\n[bad header\nhooks = false\n[ok]\nk = 1\n[[broken\nz = 1\n");
  assert.equal(r.value.features.hooks, true, "the bad header's keys did not overwrite [features]");
  assert.deepEqual(r.value.ok, { k: 1 });
  assert.equal("z" in r.value, false);
  assert.equal(r.errors.length, 2);
});

test("a header whose path crosses a scalar is an error, not a crash", () => {
  const r = parseToml("a = 1\n[a.b]\nc = 2\n[[a]]\n");
  assert.equal(r.value.a, 1);
  assert.equal(r.errors.length, 2);
  const r2 = parseToml("a = 1\na.b = 2\n");
  assert.equal(r2.value.a, 1);
  assert.equal(r2.errors.length, 1);
});

test("[table] after [[array]] of the same path appends into the last element; [[x]] after [x] is an error", () => {
  const r = parseToml("[[p]]\nk = 1\n[p.sub]\nq = 2\n");
  assert.deepEqual(r.value, { p: [{ k: 1, sub: { q: 2 } }] });
  const r2 = parseToml("[p]\nk = 1\n[[p]]\nq = 2\n");
  assert.deepEqual(r2.value.p, { k: 1 });
  assert.equal(r2.errors.length, 1);
});

test("__proto__ keys are stored as own data, never touching the prototype", () => {
  const r = v('__proto__ = 1\n[x]\n"__proto__" = { polluted = true }\n');
  assert.equal(Object.prototype.hasOwnProperty.call(r, "__proto__"), true);
  assert.equal({}.polluted, undefined);
  assert.deepEqual(Object.getPrototypeOf(r), Object.prototype);
});
