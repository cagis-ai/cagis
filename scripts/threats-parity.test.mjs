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
