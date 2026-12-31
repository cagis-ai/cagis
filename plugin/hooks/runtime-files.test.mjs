// What `cagis install` stages into ~/.cagis/cli and what the signed self-update ships are ONE set, defined once in
// runtime-files.mjs: the hooks dir's top-level *.mjs modules, minus tests. These pin that definition and prove the
// set is self-contained — every sibling module a runtime file imports (or names, to spawn or copy) is in it — so
// leaving the tests and fixtures out can never strand a runtime import on a user's machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isRuntimeFile, runtimeFiles } from "./runtime-files.mjs";
import { tempHomes } from "./fixtures/temp-homes.mjs";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const newDir = tempHomes("cagis-runtime-files-");

test("isRuntimeFile: a module is a runtime file; a test, a non-module or a non-name is not", () => {
  for (const n of ["cagis.mjs", "cagis-bin.mjs", "agent-gemini-cli.mjs", "test.mjs", "latest.mjs", "x.tests.mjs"]) {
    assert.equal(isRuntimeFile(n), true, n);
  }
  for (const n of ["cagis.test.mjs", "agent-claude.test.mjs", ".test.mjs", "plugin.json", "policy.json", "update-key.pub",
    "cagis.mjs.bak", "cagis.MJS", "fixtures", "", ".mjs", null, undefined, 42, {}]) {
    assert.equal(isRuntimeFile(n), false, String(n));
  }
});

test("runtimeFiles lists a dir's top-level runtime modules, sorted — never a test, a fixture or another file", () => {
  const d = newDir();
  for (const f of ["b.mjs", "a.mjs", "a.test.mjs", "z.test.mjs", "policy.json", "update-key.pub", "README.md"]) writeFileSync(join(d, f), "");
  mkdirSync(join(d, "fixtures"));
  writeFileSync(join(d, "fixtures", "helper.mjs"), "");
  assert.deepEqual(runtimeFiles(d), ["a.mjs", "b.mjs"]);
});

test("runtimeFiles: an empty dir has none; a missing dir throws (never stage or sign an empty CLI silently)", () => {
  assert.deepEqual(runtimeFiles(newDir()), []);
  assert.throws(() => runtimeFiles(join(newDir(), "missing")), /ENOENT/);
});

// ---- the shipped set is self-contained --------------------------------------------------------------------

// Every sibling module a source names: a static `import … from "./x.mjs"`, a bare `import "./x.mjs"`, a literal
// dynamic `import("./x.mjs")`, and any quoted "x.mjs" — a module it spawns or copies, e.g. run("cagis-scan.mjs").
function siblingRefs(src) {
  const refs = new Set();
  for (const m of src.matchAll(/\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) refs.add(m[1]);
  for (const m of src.matchAll(/["']([A-Za-z0-9][\w.-]*\.mjs)["']/g)) refs.add(`./${m[1]}`);
  return [...refs];
}
// The refs of `names` (files in `dir`) that do not resolve to another file of `names` in that same dir.
function unresolved(dir, names) {
  const staged = new Set(names);
  const out = [];
  for (const f of names) {
    for (const r of siblingRefs(readFileSync(join(dir, f), "utf8"))) {
      const name = r.startsWith("./") ? r.slice(2) : "";
      if (!name || name.includes("/") || !staged.has(name)) out.push(`${f} → ${r}`);
    }
  }
  return out.sort();
}

test("the import check catches a runtime module reaching a test, a fixture, a parent dir or a missing file", () => {
  const d = newDir();
  writeFileSync(join(d, "a.mjs"), [
    'import { x } from "./a.test.mjs";',
    'import "./fixtures/h.mjs";',
    "import { up } from '../outside.mjs';",
    'const m = await import("./gone.mjs");',
    'run("b.test.mjs");',
    'import { y } from "./b.mjs";',
    'import { readFileSync } from "node:fs";',
    'export { x, y, m, up, readFileSync };',
  ].join("\n"));
  writeFileSync(join(d, "b.mjs"), "export const y = 1;\n");
  writeFileSync(join(d, "a.test.mjs"), "export const x = 1;\n");
  assert.deepEqual(unresolved(d, runtimeFiles(d)), [
    "a.mjs → ../outside.mjs", "a.mjs → ./a.test.mjs", "a.mjs → ./b.test.mjs", "a.mjs → ./fixtures/h.mjs", "a.mjs → ./gone.mjs",
  ]);
});

test("every sibling module a shipped runtime file imports, spawns or copies is itself shipped", () => {
  const shipped = runtimeFiles(HOOKS_DIR);
  assert.deepEqual(shipped.filter((f) => f.endsWith(".test.mjs")), [], "no test is shipped");
  for (const entry of ["cagis-bin.mjs", "cagis.mjs", "runtime-files.mjs", "cagis-selfupdate.mjs"]) assert.ok(shipped.includes(entry), entry);
  assert.deepEqual(unresolved(HOOKS_DIR, shipped), [], "a runtime file names a module that is not shipped");
});
