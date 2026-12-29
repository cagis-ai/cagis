// scripts/gen-agent-docs.mjs — the agent support matrix is generated from the adapter registry, so README.md and
// every plugin/adapters/<id>/README.md say exactly what each adapter's own `docs` (coverage, limits, minVersion,
// capture), `status` and wiring say. These tests fail when a generated block drifts from the registry (fix: run
// `node scripts/gen-agent-docs.mjs`), and pin how the generator renders: the beta wording, lossless Markdown
// escaping, the block markers, and the --check / write CLI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { ADAPTERS, AGENT_IDS, DEFAULT_AGENT } from "../plugin/hooks/agent-registry.mjs";
import { plannedAdapter } from "../plugin/hooks/adapter-kit.mjs";
import {
  BETA_NOTE, MATRIX_BLOCK, ADAPTER_BLOCK, mdText, mdCell, renderMatrix, renderAdapterDoc, renderCapture,
  replaceBlock, extractBlock, docTargets, generate, adapterFile,
} from "./gen-agent-docs.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "gen-agent-docs.mjs");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const adapterReadme = (id) => `plugin/adapters/${id}/README.md`;

// The inverse of the generator's escaping (outside code spans every escape is a backslash before ASCII
// punctuation), and the whitespace normalisation it applies to inline text.
const unescapeMd = (s) => s.replace(/\\([!-/:-@[-`{-~])/g, "$1");
const inline = (s) => String(s).replace(/\s*\n\s*/g, " ");

// A synthetic supported adapter, for rendering cases the real registry does not have.
const fake = (over = {}) => ({
  id: "zz-fake", label: "Fake Agent", status: "beta",
  caps: { approval: { ask: false } },
  wirePlan: () => ({ files: [{ path: "~/.zz/hooks.json", kind: "json" }], hooks: {} }),
  docs: { coverage: "gate on everything", limits: ["one limit"], minVersion: "1.0", capture: "Add to ~/.zz/hooks.json: {\"a\":1}" },
  ...over,
});

// ---- drift: the committed docs ARE what the registry generates ----------------------------------------------

test("README.md's agent support matrix is exactly what the registry generates (else run `node scripts/gen-agent-docs.mjs`)", () => {
  assert.equal(extractBlock(read("README.md"), MATRIX_BLOCK, "README.md"), renderMatrix(ADAPTERS));
});

test("every registry agent has plugin/adapters/<id>/README.md whose generated block matches its adapter", () => {
  for (const id of AGENT_IDS) {
    const file = adapterReadme(id);
    assert.equal(extractBlock(read(file), ADAPTER_BLOCK, file), renderAdapterDoc(ADAPTERS[id]), file);
  }
});

test("docTargets: README.md plus one README per registry agent, in registry order", () => {
  const t = docTargets(ADAPTERS);
  assert.deepEqual(t.map((x) => x.file), ["README.md", ...AGENT_IDS.map(adapterReadme)]);
  assert.deepEqual([...new Set(t.map((x) => x.block))], [MATRIX_BLOCK, ADAPTER_BLOCK]);
});

// ---- what the matrix says ----------------------------------------------------------------------------------

function tableRows(md) {
  return md.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Agent ")).map((l) => l.slice(2, -2).split(" | "));
}

test("the matrix has one row per registry agent, in registry order: label, id, status, minimum version, install, details", () => {
  const rows = tableRows(renderMatrix(ADAPTERS));
  assert.equal(rows.length, AGENT_IDS.length);
  rows.forEach((cells, i) => {
    const a = ADAPTERS[AGENT_IDS[i]];
    assert.equal(cells.length, 6, cells.join(" | "));
    assert.equal(cells[0], mdCell(a.label));
    assert.equal(cells[1], `\`${a.id}\``);
    assert.equal(cells[2], a.status === "beta" ? BETA_NOTE : a.status);
    assert.equal(cells[3], mdCell(a.docs.minVersion));
    assert.equal(cells[4], a.id === DEFAULT_AGENT ? "`cagis install` (always wired)" : `\`cagis install --agent ${a.id}\``);
    assert.equal(cells[5], `[plugin/adapters/${a.id}](plugin/adapters/${a.id}/README.md)`);
  });
});

test("every beta agent is marked \"beta — built from vendor documentation, not yet tested against the live agent\"; stable ones are not", () => {
  assert.equal(BETA_NOTE, "beta — built from vendor documentation, not yet tested against the live agent");
  const matrix = renderMatrix(ADAPTERS);
  for (const a of Object.values(ADAPTERS)) {
    const doc = renderAdapterDoc(a);
    const summary = matrix.split("\n").find((l) => l.includes(`<code>${a.id}</code>`));
    if (a.status === "beta") {
      assert.match(doc, new RegExp(`\\*\\*Status\\*\\* \\| ${BETA_NOTE}`), a.id);
      assert.ok(summary.endsWith(`— ${BETA_NOTE}</summary>`), a.id);
    } else {
      assert.ok(!doc.includes(BETA_NOTE), a.id);
      assert.ok(summary.endsWith(`— ${a.status}</summary>`), a.id);
    }
  }
  assert.ok(Object.values(ADAPTERS).some((a) => a.status === "beta"), "the registry ships beta adapters");
});

test("every coverage line and limit reaches the matrix and the agent's README, and the escaping loses nothing", () => {
  const matrix = renderMatrix(ADAPTERS);
  for (const a of Object.values(ADAPTERS)) {
    const doc = renderAdapterDoc(a);
    for (const text of [a.docs.coverage, ...a.docs.limits]) {
      const md = mdText(text);
      assert.equal(unescapeMd(md), inline(text), `${a.id}: ${text.slice(0, 60)}`);
      assert.ok(matrix.includes(md), `${a.id} matrix: ${text.slice(0, 60)}`);
      assert.ok(doc.includes(md), `${a.id} README: ${text.slice(0, 60)}`);
    }
    for (const l of a.docs.limits) assert.ok(doc.includes(`- ${mdText(l)}\n`), `${a.id}: each limit is a list item`);
  }
});

test("adapterFile names the module that really exports each adapter (claude-code lives in agent-claude.mjs)", async () => {
  assert.equal(adapterFile(ADAPTERS["claude-code"]), "plugin/hooks/agent-claude.mjs");
  for (const a of Object.values(ADAPTERS)) {
    const mod = await import(pathToFileURL(join(ROOT, adapterFile(a))).href);
    assert.equal(mod.default, a, `${adapterFile(a)} default-exports the ${a.id} adapter`);
  }
});

test("an agent's README names its adapter file and the default hook files its wirePlan writes", () => {
  for (const a of Object.values(ADAPTERS)) {
    const doc = renderAdapterDoc(a);
    assert.ok(doc.includes(`| **Adapter** | \`${adapterFile(a)}\` |`), a.id);
    for (const f of a.wirePlan({ command: (h) => `cagis hook ${h} --agent ${a.id}` }).files) assert.ok(doc.includes(`\`${f.path}\``), `${a.id}: ${f.path}`);
  }
});

test("a planned adapter is listed as planned, with no install command and no capture snippet", () => {
  const stub = plannedAdapter({ id: "zz-planned", label: "Planned Test Agent" });
  const [cells] = tableRows(renderMatrix({ "zz-planned": stub }));
  assert.equal(cells[2], "planned — not supported yet");
  assert.equal(cells[3], "—");
  assert.equal(cells[4], "— (not supported yet)");
  const doc = renderAdapterDoc(stub);
  assert.match(doc, /\*\*Install\*\* \| — \(not supported yet\)/);
  assert.match(doc, /No capture snippet yet/);
  assert.match(doc, /\*\*Hook files \(default locations\)\*\* \| —/);
});

test("a supported adapter with a missing or empty docs field is an error naming the adapter file to fix", () => {
  for (const docs of [
    { limits: ["x"], minVersion: "1", capture: "c" },
    { coverage: " ", limits: ["x"], minVersion: "1", capture: "c" },
    { coverage: "c", limits: [], minVersion: "1", capture: "c" },
    { coverage: "c", limits: ["ok", ""], minVersion: "1", capture: "c" },
    { coverage: "c", limits: ["x"], minVersion: null, capture: "c" },
    { coverage: "c", limits: ["x"], minVersion: "1", capture: "" },
  ]) {
    assert.throws(() => renderMatrix({ "zz-fake": fake({ docs }) }), /plugin\/hooks\/agent-zz-fake\.mjs/, JSON.stringify(docs));
    assert.throws(() => renderAdapterDoc(fake({ docs })), /docs\./);
  }
  assert.throws(() => renderMatrix({ "zz-fake": fake({ docs: undefined }) }), /docs\.coverage/);
  assert.throws(() => renderMatrix({ "zz-fake": fake({ status: "alpha" }) }), /unknown status "alpha"/);
  assert.throws(() => renderMatrix({ "zz-fake": fake({ label: "" }) }), /label/);
});

test("hook files: no wirePlan or no planned file renders a dash; a wirePlan that throws is an error naming the adapter", () => {
  assert.match(renderAdapterDoc(fake({ wirePlan: () => ({ files: [] }) })), /\*\*Hook files \(default locations\)\*\* \| —/);
  assert.match(renderAdapterDoc(fake({ wirePlan: () => null })), /\*\*Hook files \(default locations\)\*\* \| —/);
  assert.match(renderAdapterDoc(fake({ wirePlan: undefined })), /\*\*Hook files \(default locations\)\*\* \| —/);
  assert.throws(() => renderAdapterDoc(fake({ wirePlan: () => { throw new Error("boom"); } })), /'zz-fake' wirePlan threw \(boom\).*agent-zz-fake\.mjs/);
  assert.match(renderAdapterDoc(fake({ wirePlan: () => ({ files: [{ path: "~/a|b" }, { kind: "json" }] }) })), /\| `~\/a\\\|b` \|/);
});

// ---- Markdown escaping ---------------------------------------------------------------------------------------

test("mdText: code spans stay verbatim; everything outside that Markdown would reinterpret is escaped", () => {
  assert.equal(mdText("a | b"), "a \\| b");
  assert.equal(mdText("mcp__<server>__<tool>"), "mcp\\_\\_\\<server\\>\\_\\_\\<tool\\>");
  assert.equal(mdText("read_file and CAGIS_FAIL_MODE stay readable"), "read_file and CAGIS_FAIL_MODE stay readable");
  assert.equal(mdText("`|| printf '<deny JSON>'` then *TOKEN*/*SECRET*"), "`|| printf '<deny JSON>'` then \\*TOKEN\\*/\\*SECRET\\*");
  assert.equal(mdText("~/.cursor [x](y) &amp; & ok"), "\\~/.cursor \\[x\\](y) \\&amp; & ok");
  assert.equal(mdText("a ` b"), "a \\` b", "an unmatched backtick is literal");
  assert.equal(mdText("``a ` b`` c"), "``a ` b`` c", "a double-backtick span may hold a backtick");
  assert.equal(mdText("C:\\ProgramData\\x"), "C:\\\\ProgramData\\\\x");
  assert.equal(mdText("- not a list"), "\\- not a list");
  assert.equal(mdText("+ x"), "\\+ x");
  assert.equal(mdText("# not a heading"), "\\# not a heading");
  assert.equal(mdText("1. not a list"), "1\\. not a list");
  assert.equal(mdText("12) not a list"), "12\\) not a list");
  assert.equal(mdText("a\n  b\nc"), "a b c", "line breaks collapse to one space");
  assert.equal(mdText("_lead and trail_"), "\\_lead and trail\\_");
  assert.equal(mdText(""), "");
  for (const s of ["mcp__<server>__<tool>", "`a|b` | c", "a ` b", "~x~ *y* [z] <w> &lt; \\q _v_"]) assert.equal(unescapeMd(mdText(s)), s);
});

test("mdCell: a table cell also escapes | inside code spans (GFM tables split on it) and collapses line breaks", () => {
  assert.equal(mdCell("`a|b` | c"), "`a\\|b` \\| c");
  assert.equal(mdCell("x\ny"), "x y");
  assert.equal(mdCell("3.36 or - x"), "3.36 or - x", "a cell cannot open a list, so its start is left alone");
  const [cells] = tableRows(renderMatrix({ "zz-fake": fake({ docs: { ...fake().docs, minVersion: "`1|2` or *3*" } }) }));
  assert.equal(cells[3], "`1\\|2` or \\*3\\*");
});

test("the <summary> line is HTML-escaped (Markdown does not run inside it)", () => {
  const md = renderMatrix({ "zz-fake": fake({ label: "A <b> & \"C\"" }) });
  assert.match(md, /<summary><b>A &lt;b&gt; &amp; &quot;C&quot;<\/b> \(<code>zz-fake<\/code>\)/);
});

// ---- capture snippets ----------------------------------------------------------------------------------------

test("renderCapture: the instruction as text, then the snippet fenced — JSON pretty-printed, a script as sh", () => {
  assert.equal(renderCapture("Add to ~/.zz/hooks.json: {\"a\":{\"b\":1}}"), "Add to \\~/.zz/hooks.json:\n\n```json\n{\n  \"a\": {\n    \"b\": 1\n  }\n}\n```");
  assert.equal(renderCapture("Create ~/x containing:\n#!/bin/sh\necho hi"), "Create \\~/x containing:\n\n```sh\n#!/bin/sh\necho hi\n```");
  assert.equal(renderCapture("Add this: {not json"), "Add this:\n\n```text\n{not json\n```");
  assert.equal(renderCapture("just words"), "just words");
  assert.equal(renderCapture("Save as x:\n#!/bin/sh\necho ```"), "Save as x:\n\n````sh\n#!/bin/sh\necho ```\n````", "the fence outgrows any backtick run inside");
  assert.equal(renderCapture("Add: [1, 2]"), "Add:\n\n```json\n[\n  1,\n  2\n]\n```");
  const cline = renderAdapterDoc(ADAPTERS.cline);
  assert.match(cline, /```sh\n#!\/bin\/sh\n/);
  const cursor = renderAdapterDoc(ADAPTERS.cursor);
  const json = cursor.match(/```json\n([\s\S]*?)\n```/)[1];
  assert.deepEqual(JSON.parse(json), JSON.parse(ADAPTERS.cursor.docs.capture.slice(ADAPTERS.cursor.docs.capture.indexOf("{"))));
});

test("every supported agent's README carries its capture snippet, and it says how to send the files back", () => {
  for (const a of Object.values(ADAPTERS)) {
    const doc = renderAdapterDoc(a);
    assert.match(doc, new RegExp(`hook capture --agent ${a.id}`), a.id);
    assert.match(doc, /cagis captures/);
    assert.match(doc, /README\.md#record-real-payloads-and-send-them-to-us/);
  }
});

// ---- block markers -------------------------------------------------------------------------------------------

test("replaceBlock / extractBlock: only the text between the markers changes; idempotent", () => {
  const doc = `# T\n\n<!-- BEGIN GENERATED: ${MATRIX_BLOCK} — any note -->\nold\n<!-- END GENERATED: ${MATRIX_BLOCK} -->\n\ntail\n`;
  const once = replaceBlock(doc, MATRIX_BLOCK, "new\nbody", "X.md");
  assert.equal(once, `# T\n\n<!-- BEGIN GENERATED: ${MATRIX_BLOCK} — any note -->\nnew\nbody\n<!-- END GENERATED: ${MATRIX_BLOCK} -->\n\ntail\n`);
  assert.equal(replaceBlock(once, MATRIX_BLOCK, "new\nbody", "X.md"), once);
  assert.equal(extractBlock(once, MATRIX_BLOCK, "X.md"), "new\nbody");
});

test("replaceBlock / extractBlock: a missing, duplicated or reversed marker is an error naming the file and the markers", () => {
  const b = `<!-- BEGIN GENERATED: ${ADAPTER_BLOCK} -->`;
  const e = `<!-- END GENERATED: ${ADAPTER_BLOCK} -->`;
  for (const doc of ["no markers", `${b}\nx`, `x\n${e}`, `${b}\n${e}\n${b}\n${e}`, `${e}\n${b}`]) {
    assert.throws(() => extractBlock(doc, ADAPTER_BLOCK, "plugin/adapters/x/README.md"), /plugin\/adapters\/x\/README\.md.*BEGIN GENERATED: agent-docs/s, doc);
    assert.throws(() => replaceBlock(doc, ADAPTER_BLOCK, "y", "plugin/adapters/x/README.md"), /plugin\/adapters\/x\/README\.md/, doc);
  }
});

// ---- the CLI: write and --check, against a copy of the docs --------------------------------------------------

function copyDocs() {
  const root = mkdtempSync(join(tmpdir(), "cagis-gen-docs-"));
  for (const { file } of docTargets(ADAPTERS)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(ROOT, file), join(root, file));
  }
  return root;
}
const cli = (args) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CAGIS_")));
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
  return { code: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
};

test("CLI: --check passes on current docs, fails (exit 1) naming a drifted file, and a plain run rewrites it", () => {
  const root = copyDocs();
  try {
    assert.deepEqual(cli(["--check", "--root", root]), { code: 0, stdout: "agent docs are up to date (14 files)\n", stderr: "" });
    const f = join(root, adapterReadme("cursor"));
    writeFileSync(f, readFileSync(f, "utf8").replace("### Limits", "### Limitz"));
    const stale = cli(["--check", "--root", root]);
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /plugin\/adapters\/cursor\/README\.md is out of date.*node scripts\/gen-agent-docs\.mjs/s);
    const fix = cli(["--root", root]);
    assert.equal(fix.code, 0, fix.stderr);
    assert.match(fix.stdout, /updated plugin\/adapters\/cursor\/README\.md/);
    assert.equal(readFileSync(f, "utf8"), read(adapterReadme("cursor")));
    assert.equal(cli(["--check", "--root", root]).code, 0);
    assert.match(cli(["--root", root]).stdout, /agent docs are up to date/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CLI: a missing README or marker fails loudly (exit 1) with the fix; an unknown option is a usage error (exit 2)", () => {
  const root = copyDocs();
  try {
    rmSync(join(root, adapterReadme("kiro")));
    const r = cli(["--check", "--root", root]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /plugin\/adapters\/kiro\/README\.md is missing/);
    writeFileSync(join(root, "README.md"), "no markers here\n");
    const w = cli(["--root", root]);
    assert.equal(w.code, 1);
    assert.match(w.stderr, /README\.md has no "<!-- BEGIN GENERATED: agent-support-matrix/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const u = cli(["--bogus"]);
  assert.equal(u.code, 2);
  assert.match(u.stderr, /usage: node scripts\/gen-agent-docs\.mjs \[--check\] \[--root <dir>\]/);
  assert.equal(cli(["--root"]).code, 2, "--root needs a directory");
});

test("generate(): returns what is stale or written and never writes in check mode", () => {
  const root = copyDocs();
  try {
    const f = join(root, "README.md");
    const before = readFileSync(f, "utf8").replace("| Agent |", "| Agentz |");
    writeFileSync(f, before);
    assert.deepEqual(generate({ root, check: true }), { stale: ["README.md"], written: [], problems: [] });
    assert.equal(readFileSync(f, "utf8"), before, "check mode writes nothing");
    assert.deepEqual(generate({ root }), { stale: ["README.md"], written: ["README.md"], problems: [] });
    assert.deepEqual(generate({ root, check: true }), { stale: [], written: [], problems: [] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
