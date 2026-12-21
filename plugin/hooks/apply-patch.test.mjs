// apply-patch.mjs — the ONE apply_patch reader every adapter uses (Codex, Droid, Copilot, Junie, Cline, Devin): the
// freeform grammar (*** Begin Patch / *** Add|Update|Delete File: p / *** Move to: q / *** End Patch) read as a
// SUPERSET of every agent's parser, plus (opt-in) unified diffs. An extra path can only make the gate stricter;
// what it cannot read with confidence is a problem, so the gate never auto-allows it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readApplyPatch, resolveAgainst, APPLY_PATCH_PROBLEM } from "./apply-patch.mjs";

const r = (text, opts) => readApplyPatch(text, opts);
const paths = (text, opts) => r(text, opts).paths;
const first = (text, opts) => r(text, opts).problems[0];

const FIXTURE = [
  "*** Begin Patch",
  "*** Add File: src/config/new-settings.ts",
  "+export const retries = 3;",
  "*** Update File: src/app.ts",
  "*** Move to: src/main.ts",
  "@@ const port",
  "-const port = 3000;",
  "+const port = Number(process.env.PORT ?? 3000);",
  "*** Delete File: old/legacy.js",
  "*** End Patch",
  "",
].join("\n");

test("one edit per file section (a Move belongs to its Update), every path in line order; fences are not content", () => {
  const out = r(FIXTURE);
  assert.deepEqual(out.paths, ["src/config/new-settings.ts", "src/app.ts", "src/main.ts", "old/legacy.js"]);
  assert.deepEqual(out.edits.map((e) => e.old_string), ["", "", ""]);
  assert.equal(out.edits[0].new_string, "*** Add File: src/config/new-settings.ts\n+export const retries = 3;");
  assert.match(out.edits[1].new_string, /^\*\*\* Update File: src\/app\.ts\n\*\*\* Move to: src\/main\.ts[\s\S]*process\.env\.PORT/);
  assert.equal(out.edits[2].new_string, "*** Delete File: old/legacy.js");
  assert.deepEqual(out.problems, []);
  assert.equal(APPLY_PATCH_PROBLEM, "could not fully read this apply_patch: ");
});

test("resolve: every path goes through the caller's resolver (one or several results each); duplicates collapse", () => {
  assert.deepEqual(paths(FIXTURE, { resolve: (p) => `/r/${p}` }), ["/r/src/config/new-settings.ts", "/r/src/app.ts", "/r/src/main.ts", "/r/old/legacy.js"]);
  assert.deepEqual(paths("*** Add File: a\n*** Delete File: ./a\n", { resolve: resolveAgainst("/w") }), ["/w/a"]);
  assert.deepEqual(paths("*** Add File: a\n", { resolve: (p) => [`/x/${p}`, `/y/${p}`] }), ["/x/a", "/y/a"]);
  assert.deepEqual(paths("*** Add File: a\n", { resolve: (p) => [`/x/${p}`, `/x/${p}`] }), ["/x/a"]);
});

test("resolveAgainst: POSIX and Windows working directories; '..' normalised; no cwd keeps the path as sent", () => {
  assert.equal(resolveAgainst("/home/u/repo")("../../../etc/hosts"), "/etc/hosts");
  assert.equal(resolveAgainst("/home/u/repo")("/abs/f.txt"), "/abs/f.txt");
  assert.equal(resolveAgainst("C:\\repo")("src\\a.ts"), "C:\\repo\\src\\a.ts");
  assert.equal(resolveAgainst("\\\\srv\\share")("a.txt"), "\\\\srv\\share\\a.txt");
  for (const none of [null, undefined, ""]) assert.equal(resolveAgainst(none)("rel/x"), "rel/x");
});

// Codex (apply-patch/src/streaming_parser.rs @ rust-v0.179.0): lines split on "\n", one trailing "\r" dropped;
// a header is matched on line.trim() (Unicode whitespace) everywhere EXCEPT inside an Update hunk (trim_end).
test("Codex-exact: a header with leading whitespace (any Unicode space) outside an Update hunk names its file", () => {
  for (const ws of [" ", "\t", "  \t", "\u00a0", "\u0085", "\u2003", "\u3000"]) {
    const out = r(`*** Begin Patch\n${ws}*** Add File: ../x/agent\n+y\n*** End Patch`);
    assert.deepEqual(out.paths, ["../x/agent"], JSON.stringify(ws));
    assert.equal(out.edits.length, 1);
    assert.deepEqual(out.problems, [], JSON.stringify(ws));
  }
});

test("Codex-exact: an indented second header after an Add File body starts its own section; CRLF lines are read", () => {
  const out = r("*** Begin Patch\n*** Add File: src/a.txt\n+hello\n *** Add File: .env\n+X=1\n\t*** Delete File: old.txt\n*** End Patch");
  assert.deepEqual(out.paths, ["src/a.txt", ".env", "old.txt"]);
  assert.equal(out.edits.length, 3);
  assert.equal(out.edits[1].new_string, " *** Add File: .env\n+X=1");
  const crlf = r("*** Begin Patch\r\n*** Add File: a.js\r\n+x\r\n*** End Patch\r\n");
  assert.deepEqual([crlf.paths, crlf.edits[0].new_string, crlf.problems], [["a.js"], "*** Add File: a.js\n+x", []]);
});

test("inside an Update hunk: trailing space is trimmed (a real header); an indented header-like line adds its path without splitting", () => {
  const t = r("*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n+y\n*** Delete File: b.ts   \n*** End Patch");
  assert.deepEqual([t.paths, t.edits.length, t.problems], [["a.ts", "b.ts"], 2, []]);
  const c = r("*** Begin Patch\n*** Update File: src/a.ts\n@@\n *** Add File: /etc/passwd\n-x\n+y\n  *** Move to: /etc/shadow\n*** End Patch");
  assert.deepEqual([c.paths, c.edits.length, c.problems], [["src/a.ts", "/etc/passwd", "/etc/shadow"], 1, []]);
});

test("superset: a header in a spelling the agent may not take still names its path — and is a problem", () => {
  for (const [line, path] of [["*** add file: x", "x"], ["***Add File: x", "x"], ["*** ADD FILE: x", "x"], ["*** add  file:  x", "x"], ["**** Delete File: x", "x"], ["*** move to: y", "y"]]) {
    const out = r(`*** Begin Patch\n*** Update File: a\n@@\n-1\n+2\n${line}\n+z\n*** End Patch`, { agent: "Codex" });
    assert.ok(out.paths.includes(path), line);
    assert.match(out.problems[0], /^a header-like line Codex would not read as a file header/, line);
  }
  // Outside any section it starts one, so its text is scanned with its own path.
  const lone = r("*** add file: x\n+secret");
  assert.deepEqual([lone.paths, lone.edits.map((e) => e.new_string)], [["x"], ["*** add file: x\n+secret"]]);
  assert.match(lone.problems[0], /header-like line/);
  // A Move outside any file section is a problem too (it belongs to no Update).
  assert.match(first("*** Begin Patch\n*** Move to: q\n*** End Patch"), /header-like line/);
  assert.deepEqual(paths("*** Begin Patch\n*** Move to: q\n*** End Patch"), ["q"]);
});

test("lenient markers (Cline): `*** Add File:x` with no space is a header there, so it is not a problem; Codex flags it", () => {
  assert.deepEqual(r("*** Begin Patch\n*** Add File:x\n+1\n*** End Patch", { lenientMarkers: true }).problems, []);
  assert.deepEqual(paths("*** Begin Patch\n*** Add File:x\n+1\n*** End Patch", { lenientMarkers: true }), ["x"]);
  assert.deepEqual(paths("*** Begin Patch\n*** Update File:a\n*** Move to:b\n*** End Patch", { lenientMarkers: true }), ["a", "b"]);
  assert.match(first("*** Begin Patch\n*** Add File:x\n+1\n*** End Patch"), /header-like line/);
  assert.match(first("*** Begin Patch\n*** add file: x\n*** End Patch", { lenientMarkers: true }), /header-like line/, "lenient is about the space only, not the spelling");
});

test("a path with extra spaces after the marker: the exact text AND its trimmed form are both evaluated", () => {
  assert.deepEqual(paths("*** Add File:  a.txt\n+x\n"), [" a.txt", "a.txt"]);
  assert.deepEqual(paths("*** Add File: a.txt\n+x\n"), ["a.txt"]);
});

test("problems: no path, control characters, no file section; blank text applies nothing (no problem)", () => {
  for (const t of ["*** Begin Patch\n*** Add File: \n+x\n*** End Patch", "*** Begin Patch\n*** Delete File:   \n*** End Patch", "*** Add File:\n"]) {
    const p = first(t);
    assert.match(p, /names no path/, JSON.stringify(t));
    assert.match(p, /header-like line/, JSON.stringify(t));
  }
  assert.deepEqual(paths("*** Begin Patch\n*** Add File: \n*** End Patch"), [], "an empty path is never a subject");
  assert.match(first("*** Begin Patch\n*** Add File: a\rb\n+x\n*** End Patch"), /control character/);
  assert.match(first("*** Begin Patch\n*** Add File: a\u2028b\n+x\n*** End Patch"), /control character/);
  assert.match(first("*** Begin Patch\n*** Add File: a\u0007b\n+x\n*** End Patch"), /control character/);
  assert.match(first("*** Begin Patch\n*** Add File: a\tb\n+x\n*** End Patch"), /control character/);
  const none = r("rm -rf /");
  assert.deepEqual([none.paths, none.edits], [[], [{ old_string: "", new_string: "rm -rf /" }]], "no section: the whole text is one edit");
  assert.match(none.problems[0], /^no file section \(\*\*\* Add\/Update\/Delete File: <path>\) in the patch text$/);
  for (const blank of ["", "   \n\t"]) {
    assert.deepEqual(r(blank), { paths: [], edits: [{ old_string: "", new_string: blank }], problems: [] }, JSON.stringify(blank));
  }
  assert.deepEqual(r(undefined), { paths: [], edits: [{ old_string: "", new_string: "" }], problems: [] }, "a non-string is no text");
});

test("text outside every file section is kept as one more edit (scanned), never dropped", () => {
  const out = r("preamble note-to-scan\n*** Begin Patch\n*** Add File: a\n+a\n*** End Patch\ntrailer\n");
  assert.deepEqual(out.edits.map((e) => e.new_string), ["*** Add File: a\n+a", "preamble note-to-scan\ntrailer"]);
  assert.deepEqual(out.problems, []);
});

test("unified diffs (opt-in): ---/+++ pairs, git a/ b/ prefixes, /dev/null, renames, Index:, quoting", () => {
  const u = { unified: true };
  assert.deepEqual(paths("--- src/a.c\t2026-01-01 10:00\n+++ src/a.c\t2026-01-02 10:00\n@@ -1 +1 @@\n-x\n+y\n", u), ["src/a.c"], "plain diff: timestamps cut");
  assert.deepEqual(paths("--- \"a/my file.txt\"\n+++ \"b/my file.txt\"\n", u), ["my file.txt"]);
  assert.deepEqual(paths("diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n", u), ["old.txt", "new.txt"]);
  assert.deepEqual(paths("diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n", u), ["run.sh"]);
  assert.deepEqual(paths("Index: lib/z.js\n===\n--- lib/z.js\n+++ lib/z.js\n", u), ["lib/z.js"]);
  assert.deepEqual(paths("--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+n\n", u), ["new.txt"]);
  assert.match(first("--- \"a/\\303\\251.txt\"\n+++ \"b/\\303\\251.txt\"\n", u), /escape/);
  assert.match(first("diff --git nonsense\n", u), /diff --git/);
  assert.match(first("--- a/x\n+++ b/\n", u), /names no path/);
  assert.match(first("just text", u), /^no file header \(\*\*\* Add\/Update\/Delete File: <path>, or a ---\/\+\+\+ diff header\) in the patch text$/);
  const two = r("diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@\n-a\n+b\ndiff --git a/docs/n.md b/docs/n.md\n--- a/docs/n.md\n+++ b/docs/n.md\n@@\n+c\n", u);
  assert.deepEqual([two.paths, two.edits.length], [["src/app.ts", "docs/n.md"], 2]);
  assert.match(two.edits[0].new_string, /^diff --git a\/src\/app\.ts[\s\S]*\+b$/);
  // Off by default: a unified pair is content to the freeform-only agents (Codex has no unified reader).
  assert.match(first("--- a/x\n+++ b/x\n"), /no file section/);
});

test("unified + freeform together: a ---/+++ pair inside a freeform body still names its file; a lone `--- x` is content", () => {
  const u = { unified: true };
  assert.ok(paths("*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+y\n--- a/x\n+++ b/etc/cron.d/job\n*** End Patch", u).includes("etc/cron.d/job"));
  assert.deepEqual(paths("*** Begin Patch\n*** Update File: q.sql\n@@\n--- drop the old index\n+select 1;\n*** End Patch", u), ["q.sql"]);
  const pre = r("preamble with note-to-scan\n*** Begin Patch\n*** Add File: a\n+a\n*** End Patch", u);
  assert.ok(pre.edits.some((e) => /note-to-scan/.test(e.new_string)));
});
