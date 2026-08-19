import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Pull the injection tuples out of an INJECTION_PATTERNS array literal, IN ORDER. Each entry is one
// line: { id: "injection.x", category: "injection", severity: "high", rx: /.../flags }. The greedy
// rx capture stops at the last "/" + flags before the object's "}" (handles escaped "\/" inside).
function extractPatterns(path) {
  const text = readFileSync(path, "utf8");
  assert.ok(text.includes("INJECTION_PATTERNS"), `no INJECTION_PATTERNS array found in ${path}`);
  const body = text.slice(text.indexOf("INJECTION_PATTERNS"));
  const line = /\{\s*id:\s*["']([\w.]+)["'][^\n]*?category:\s*["'](\w+)["'][^\n]*?severity:\s*["'](\w+)["'][^\n]*?rx:\s*(\/.*\/[a-z]*)\s*\}/g;
  const out = [];
  for (const m of body.matchAll(line)) out.push({ id: m[1], category: m[2], severity: m[3], rx: m[4].trim() });
  return out;
}

// The endpoint injection catalog (plugin/hooks/injection.mjs — canonical, shipped to endpoints) and
// the server mirror (platform/apps/api/src/dlp/injection.ts, used by the gate/DLP path) must define
// the SAME rules: id, category, severity, regex/flags, AND order — so a fix on one side can't
// silently miss the other.
test("endpoint injection.mjs and server injection.ts define identical rules (id, category, severity, regex, order)", () => {
  const mjs = extractPatterns(join(ROOT, "plugin", "hooks", "injection.mjs"));
  const ts = extractPatterns(join(ROOT, "platform", "apps", "api", "src", "dlp", "injection.ts"));
  assert.ok(mjs.length >= 10 && ts.length >= 10, `injection parser under-matched (mjs=${mjs.length}, ts=${ts.length})`);
  assert.deepEqual(mjs, ts, "endpoint (injection.mjs) and server (injection.ts) injection catalogs differ");
});

// normalizeInjection() (the anti-evasion pass) must be identical on both sides — a drift would let
// the server and endpoint disagree on which zero-width evasions get de-obfuscated.
function extractNormalize(path) {
  const text = readFileSync(path, "utf8");
  const start = text.indexOf("function normalizeInjection");
  assert.ok(start >= 0, `normalizeInjection not found in ${path}`);
  const seg = text.slice(start, text.indexOf("scanInjection", start));
  const calls = [...seg.matchAll(/\.replace\((\/[^\n]*?\/[a-z]*),\s*("[^"]*")\)/g)].map((m) => `${m[1]} => ${m[2]}`);
  assert.ok(calls.length >= 2, `normalizeInjection under-matched in ${path} (${calls.length})`);
  return calls;
}

test("normalizeInjection anti-evasion is byte-identical (endpoint injection.mjs ↔ server injection.ts)", () => {
  const mjs = extractNormalize(join(ROOT, "plugin", "hooks", "injection.mjs"));
  const ts = extractNormalize(join(ROOT, "platform", "apps", "api", "src", "dlp", "injection.ts"));
  assert.deepEqual(mjs, ts, "normalizeInjection differs between endpoint and server");
});
