import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_HOOKS = join(ROOT, "plugin", "hooks");
const ROOT_HOOKS = join(ROOT, "hooks");

const runtimeMjs = (dir) => new Set(readdirSync(dir).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs")));

// (A) The served mirror (root hooks/, exposed by the API's /download endpoint via HOOKS_DIR) must
// match the canonical plugin source EXACTLY and in BOTH directions: every plugin runtime .mjs is
// present and byte-identical in root hooks/, AND root hooks/ carries no stale orphan .mjs that was
// deleted/renamed upstream (an orphan would keep getting served). This is the guard that stops
// security-critical code (e.g. detectors.mjs) from drifting between the plugin package and the
// served copy. When it fails, run `npm run sync:hooks`.
test("root hooks/ is a byte-exact mirror of plugin/hooks/ — no drift, no orphans (run `npm run sync:hooks`)", () => {
  const src = runtimeMjs(PLUGIN_HOOKS);
  const dst = runtimeMjs(ROOT_HOOKS);
  assert.ok(src.size >= 10, `expected the full plugin hook set, found only ${src.size}`);
  const problems = [];
  for (const f of src) {
    if (!dst.has(f)) { problems.push(`${f}: missing in hooks/`); continue; }
    if (!readFileSync(join(PLUGIN_HOOKS, f)).equals(readFileSync(join(ROOT_HOOKS, f)))) problems.push(`${f}: differs`);
  }
  for (const f of dst) if (!src.has(f)) problems.push(`${f}: stale orphan in hooks/ (absent from plugin/hooks/)`);
  assert.deepEqual(problems, [], `served hooks/ out of sync with plugin/hooks/ — run \`npm run sync:hooks\`:\n  ${problems.join("\n  ")}`);
});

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

// (B) The endpoint detectors (plugin/hooks/detectors.mjs) and the server detectors
// (platform/apps/api/src/dlp/detectors.ts) must define the SAME detector set. Without this, a fix
// applied to one side (as PR#3 was) can silently miss the other. We compare the full ORDERED tuple
// list, so drift in any of {id, category, regex, flags, order} fails the test. `category` selects
// tokenize (secret) vs mask (pii); order matters because detectors apply sequentially.
test("server detectors.ts and endpoint detectors.mjs define identical detectors (id, category, regex, order)", () => {
  const ts = extractDetectors(join(ROOT, "platform", "apps", "api", "src", "dlp", "detectors.ts"));
  const mjs = extractDetectors(join(PLUGIN_HOOKS, "detectors.mjs"));
  // Fail loud if the parser under-matched (a formatting change could otherwise make two short lists
  // "match" and hide real drift).
  assert.ok(ts.length >= 12 && mjs.length >= 12, `detector parser under-matched (ts=${ts.length}, mjs=${mjs.length})`);
  assert.deepEqual(mjs, ts, "server (detectors.ts) and endpoint (detectors.mjs) detector definitions differ");
});
