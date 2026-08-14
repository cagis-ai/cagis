import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Pull the detector tuples out of a DETECTORS array literal, IN ORDER. Each entry is one line:
//   { id: "x", [name: "..",] category: "pii|secret", rx: /.../flags }
// No detector regex here contains an unescaped "/", so the literal is captured unambiguously.
// Returns an ordered [{ id, category, rx }] so a diff catches id, category, regex/flags AND order.
function extractDetectors(path) {
  const text = readFileSync(path, "utf8");
  assert.ok(text.includes("DETECTORS"), `no DETECTORS array found in ${path}`);
  const body = text.slice(text.indexOf("DETECTORS"));
  const line = /\{\s*id:\s*["'](\w+)["'][^\n]*?category:\s*["'](\w+)["'][^\n]*?rx:\s*(\/.*\/[a-z]*)\s*\}/g;
  const out = [];
  for (const m of body.matchAll(line)) out.push({ id: m[1], category: m[2], rx: m[3].trim() });
  return out;
}

// The endpoint detectors (plugin/hooks/detectors.mjs — the single source shipped to endpoints AND
// served by the API /download endpoint) and the server detectors
// (platform/apps/api/src/dlp/detectors.ts) must define the SAME detector set. Without this, a fix
// applied to one side (as PR#3 was) can silently miss the other. We compare the full ORDERED tuple
// list, so drift in any of {id, category, regex, flags, order} fails the test: `category` selects
// tokenize (secret) vs mask (pii); order matters because detectors apply sequentially.
test("server detectors.ts and endpoint detectors.mjs define identical detectors (id, category, regex, order)", () => {
  const ts = extractDetectors(join(ROOT, "platform", "apps", "api", "src", "dlp", "detectors.ts"));
  const mjs = extractDetectors(join(ROOT, "plugin", "hooks", "detectors.mjs"));
  // Fail loud if the parser under-matched (a formatting change could otherwise make two short lists
  // "match" and hide real drift).
  assert.ok(ts.length >= 12 && mjs.length >= 12, `detector parser under-matched (ts=${ts.length}, mjs=${mjs.length})`);
  assert.deepEqual(mjs, ts, "server (detectors.ts) and endpoint (detectors.mjs) detector definitions differ");
});
