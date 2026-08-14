#!/usr/bin/env node
// Regenerate the served hook mirror at repo-root ./hooks/ from the canonical plugin source
// (plugin/hooks/).
//
// The plugin package is the single source of truth for endpoint hook code. The root hooks/ dir
// exists only because the API's `GET /download/:file` endpoint serves bootstrap hooks from
// HOOKS_DIR (see platform/apps/api/src/download.controller.ts and platform/DEPLOY.md, which sets
// HOOKS_DIR=/srv/AIReins/hooks). Because it was a second, hand-edited copy, the security-critical
// detectors.mjs drifted: the served copy kept the pre-PR#3 regexes (broad `phone` swallowing
// SSN/credit-card/IP, `api_key` missing hyphenated `sk-…` keys, etc.).
//
// This script makes root hooks/ a pure copy of the plugin's runtime .mjs files: it copies every
// plugin runtime .mjs forward AND prunes any stale runtime .mjs in root hooks/ that no longer
// exists upstream (so a deleted/renamed hook can't linger and keep being served). The companion
// scripts/hooks-parity.test.mjs fails CI if the two ever diverge. Run: `npm run sync:hooks`.
// (Test files stay in plugin/hooks/; non-.mjs files like policy.json are left untouched.)
import { readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "plugin", "hooks");
const DST = join(ROOT, "hooks");
const isRuntime = (f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs");

const files = readdirSync(SRC).filter(isRuntime);
let changed = 0;
for (const f of files) {
  const src = readFileSync(join(SRC, f));
  let cur = null;
  try { cur = readFileSync(join(DST, f)); } catch { /* new file in the mirror */ }
  if (cur === null || !cur.equals(src)) {
    writeFileSync(join(DST, f), src);
    console.log(`synced  ${f}`);
    changed++;
  }
}

// Prune stale runtime .mjs that no longer exist in the canonical source.
const srcSet = new Set(files);
let pruned = 0;
for (const f of readdirSync(DST).filter(isRuntime)) {
  if (!srcSet.has(f)) {
    rmSync(join(DST, f));
    console.log(`pruned  ${f} (absent from plugin/hooks)`);
    pruned++;
  }
}

console.log(changed || pruned ? `\n${changed} synced, ${pruned} pruned: plugin/hooks -> hooks` : "hooks/ already in sync with plugin/hooks");
