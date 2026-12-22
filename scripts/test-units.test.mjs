// `npm test` runs `test:units`, an explicit file list (node --test does not expand a glob on every shell). A test
// file left out of it never runs there, so a regression it guards passes `npm test` unseen. This pins the list:
// every plugin hook test and every scripts/ test is in it, and every listed file exists.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const units = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts["test:units"].split(/\s+/).filter((w) => w.endsWith(".mjs"));
const testsIn = (dir) => readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".test.mjs")).map((f) => `${dir}/${f}`);

test("test:units lists every plugin/hooks and scripts test file", () => {
  const missing = [...testsIn("plugin/hooks"), ...testsIn("scripts")].filter((f) => !units.includes(f));
  assert.deepEqual(missing, [], "add these to package.json test:units");
});

test("test:units lists only files that exist, each once", () => {
  assert.deepEqual(units.filter((f) => !existsSync(join(ROOT, f))), []);
  assert.deepEqual(units.filter((f, i) => units.indexOf(f) !== i), []);
});
