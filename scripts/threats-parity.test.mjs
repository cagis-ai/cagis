import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Pull the threat tuples out of a THREATS array literal, IN ORDER. Each entry is one line:
//   { id: "x.y", category: "z", severity: "high", rx: /.../flags }
// Threat regexes contain escaped "\/" but the greedy capture stops at the real closing delimiter
// (the last "/" + flags before the object's "}"). Returns ordered [{id, category, severity, rx}].
function extractThreats(path) {
  const text = readFileSync(path, "utf8");
  assert.ok(text.includes("THREATS"), `no THREATS array found in ${path}`);
  const body = text.slice(text.indexOf("THREATS"));
  const line = /\{\s*id:\s*["']([\w.]+)["'][^\n]*?category:\s*["'](\w+)["'][^\n]*?severity:\s*["'](\w+)["'][^\n]*?rx:\s*(\/.*\/[a-z]*)\s*\}/g;
  const out = [];
  for (const m of body.matchAll(line)) out.push({ id: m[1], category: m[2], severity: m[3], rx: m[4].trim() });
  return out;
}

// The endpoint threat catalog (plugin/hooks/threats.mjs — canonical, shipped to endpoints) and the
// server mirror (platform/apps/api/src/dlp/threats.ts, used by policy.evaluate) must define the SAME
// rules: id, category, severity, regex/flags, AND order — so a fix on one side can't silently miss
// the other (the exact class of bug the DLP detectors hit).
test("server threats.ts and endpoint threats.mjs define identical rules (id, category, severity, regex, order)", () => {
  const ts = extractThreats(join(ROOT, "platform", "apps", "api", "src", "dlp", "threats.ts"));
  const mjs = extractThreats(join(ROOT, "plugin", "hooks", "threats.mjs"));
  assert.ok(ts.length >= 12 && mjs.length >= 12, `threat parser under-matched (ts=${ts.length}, mjs=${mjs.length})`);
  assert.deepEqual(mjs, ts, "endpoint (threats.mjs) and server (threats.ts) threat catalogs differ");
});

// normalizeSubject() (the anti-obfuscation pass scanThreats runs on the attacker-controlled command)
// must be identical on both sides too — a drift would let the server and endpoint disagree on which
// evasions get de-obfuscated. Compare the ordered .replace(regex, "repl") transformations.
function extractNormalize(path) {
  const text = readFileSync(path, "utf8");
  const start = text.indexOf("function normalizeSubject");
  assert.ok(start >= 0, `normalizeSubject not found in ${path}`);
  const seg = text.slice(start, text.indexOf("scanThreats", start));
  const calls = [...seg.matchAll(/\.replace\((\/[^\n]*?\/[a-z]*),\s*("[^"]*")\)/g)].map((m) => `${m[1]} => ${m[2]}`);
  assert.ok(calls.length >= 3, `normalizeSubject under-matched in ${path} (${calls.length})`);
  return calls;
}

test("normalizeSubject anti-obfuscation is byte-identical (endpoint threats.mjs ↔ server threats.ts)", () => {
  const mjs = extractNormalize(join(ROOT, "plugin", "hooks", "threats.mjs"));
  const ts = extractNormalize(join(ROOT, "platform", "apps", "api", "src", "dlp", "threats.ts"));
  assert.deepEqual(mjs, ts, "normalizeSubject differs between endpoint and server");
});

// The scanThreats CONTROL FLOW (the raw + regex-normalized + parser-canonical TRIPLE-scan) also runs
// server-side where the cap matters; guard that BOTH sides keep every view, so a server-only drop of a
// view can't pass tests.
test("scanThreats keeps the raw + normalized + canonical triple-scan on BOTH endpoint and server", () => {
  for (const p of [join(ROOT, "plugin", "hooks", "threats.mjs"), join(ROOT, "platform", "apps", "api", "src", "dlp", "threats.ts")]) {
    const text = readFileSync(p, "utf8");
    const start = text.indexOf("function scanThreats");
    assert.ok(start >= 0, `scanThreats not found in ${p}`);
    const seg = text.slice(start, start + 1000);
    assert.match(seg, /normalizeSubject\(raw\)/, `${p}: scanThreats lost the normalize view`);
    assert.match(seg, /canonicalize\(raw\)/, `${p}: scanThreats lost the parser-canonical view`);
    assert.match(seg, /const views = \[raw\]/, `${p}: scanThreats lost the raw view base`);
    assert.match(seg, /if \(norm !== raw\) views\.push\(norm\)/, `${p}: scanThreats lost the normalized view push`);
    assert.match(seg, /if \(canon !== raw && canon !== norm\) views\.push\(canon\)/, `${p}: scanThreats lost the canonical view push`);
    assert.match(seg, /for \(const t of THREATS\)/, `${p}: scanThreats lost the rule loop`);
    assert.match(seg, /for \(const v of views\)/, `${p}: scanThreats lost the multi-view inner loop`);
  }
});

// The shell-ast tokenizer (parseShell + canonicalize) de-obfuscates the attacker-controlled command
// before scanning, so endpoint (shell-ast.mjs) and server (shell-ast.ts) MUST tokenize identically —
// a drift would let them disagree on which evasions get resolved. The function BODIES (everything after
// the typed signature line) are byte-identical; compare them.
function extractBody(path, fnName) {
  const text = readFileSync(path, "utf8");
  const at = text.indexOf("function " + fnName);
  assert.ok(at >= 0, `${fnName} not found in ${path}`);
  // The body brace is the LAST "{" on the signature line — this skips a TS return-type object literal
  // (e.g. `): { argv: string[]; … }[] {`) whose braces would otherwise be matched first.
  const sigLineEnd = text.indexOf("\n", at);
  const open = text.lastIndexOf("{", sigLineEnd);
  assert.ok(open > at, `${fnName} body brace not found in ${path}`);
  let depth = 0, i = open;
  for (; i < text.length; i++) { if (text[i] === "{") depth++; else if (text[i] === "}" && --depth === 0) break; }
  const body = text.slice(open, i + 1);        // the body braces + contents, sans the signature
  // The brace counter is string/comment-unaware; guard against a truncated extraction (which would
  // make the identity test falsely PASS) by requiring a substantial, well-terminated body.
  assert.ok(body.length > 120 && body.endsWith("}"), `${fnName} body extraction looks truncated in ${path} (${body.length} chars)`);
  return body;
}
test("shell-ast tokenizer is body-identical (endpoint shell-ast.mjs ↔ server shell-ast.ts)", () => {
  const mjs = join(ROOT, "plugin", "hooks", "shell-ast.mjs");
  const ts = join(ROOT, "platform", "apps", "api", "src", "dlp", "shell-ast.ts");
  for (const fn of ["parseShell", "canonicalize"]) {
    assert.equal(extractBody(mjs, fn), extractBody(ts, fn), `${fn} body differs between endpoint and server`);
  }
});
