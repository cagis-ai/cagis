#!/usr/bin/env node
// scripts/gen-agent-docs.mjs — the agent support matrix, generated from the adapter registry
// (plugin/hooks/agent-registry.mjs), so the docs say exactly what each adapter's own `status`, `docs` (coverage,
// limits, minVersion, capture) and wirePlan say: one source of truth, no hand-copied claims.
//
//   node scripts/gen-agent-docs.mjs                  rewrite the generated blocks: README.md (the matrix) and
//                                                    every plugin/adapters/<id>/README.md (that agent's details)
//   node scripts/gen-agent-docs.mjs --check          change nothing; exit 1 naming each file that is out of date
//   --root <dir>                                     the checkout to work on (default: this one)
//
// Only the text between a `<!-- BEGIN GENERATED: <block> … -->` line and its `<!-- END GENERATED: <block> -->` line
// is generated; everything around it is hand-written. scripts/gen-agent-docs.test.mjs fails when a block drifts.
// Change an adapter's docs in plugin/hooks/agent-<id>.mjs, then run this script and commit both.

import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ADAPTERS, DEFAULT_AGENT } from "../plugin/hooks/agent-registry.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const MATRIX_BLOCK = "agent-support-matrix";
export const ADAPTER_BLOCK = "agent-docs";
export const BETA_NOTE = "beta — built from vendor documentation, not yet tested against the live agent";
// The README heading every agent's capture section points at (GitHub's anchor for it).
const SEND_BACK = "../../../README.md#record-real-payloads-and-send-them-to-us";

const STATUS = Object.freeze({ stable: "stable", beta: BETA_NOTE, planned: "planned — not supported yet" });
const NONE = "—";

// ---- validation: a supported adapter must document itself --------------------------------------------------

// The module that default-exports the adapter (the test imports each one to prove it). Claude Code's predates
// the agent-<id> naming.
const FILE_OF = Object.freeze({ "claude-code": "plugin/hooks/agent-claude.mjs" });
export const adapterFile = (a) => FILE_OF[a.id] ?? `plugin/hooks/agent-${a.id}.mjs`;
const nonEmpty = (v) => typeof v === "string" && v.trim() !== "";

function invalid(a, what) {
  throw new Error(`gen-agent-docs: adapter '${a.id}' ${what} — fix it in ${adapterFile(a)}`);
}

function validated(a) {
  if (!a || !nonEmpty(a.id)) throw new Error("gen-agent-docs: the registry holds an adapter without an id");
  if (!nonEmpty(a.label)) invalid(a, "needs a non-empty label");
  if (!Object.prototype.hasOwnProperty.call(STATUS, a.status)) invalid(a, `has unknown status ${JSON.stringify(a.status)} (stable, beta or planned)`);
  const d = a.docs ?? {};
  if (!nonEmpty(d.coverage)) invalid(a, "needs docs.coverage (one non-empty line)");
  if (!Array.isArray(d.limits) || !d.limits.length || !d.limits.every(nonEmpty)) invalid(a, "needs docs.limits (a non-empty list of non-empty strings)");
  if (a.status !== "planned") {
    if (!nonEmpty(d.minVersion)) invalid(a, "needs docs.minVersion (a non-empty string)");
    if (!nonEmpty(d.capture)) invalid(a, "needs docs.capture (the capture-hook snippet)");
  }
  return d;
}

// ---- Markdown escaping -----------------------------------------------------------------------------------------
// Adapter docs are plain text with `code spans`. Code spans are kept verbatim; outside them every character that
// Markdown would turn into markup (emphasis, links, HTML, tables, strike-through, entities) is backslash-escaped, so
// the rendered text is exactly the adapter's text. Line breaks collapse to one space (each item is one line).

const ALNUM = /[A-Za-z0-9]/;

// [{ code, text }]: CommonMark code spans (a backtick run closed by a run of the same length); an unmatched run is
// literal text.
function splitCode(s) {
  const parts = [];
  let buf = "";
  let i = 0;
  const runAt = (j) => { let n = 0; while (s[j + n] === "`") n++; return n; };
  while (i < s.length) {
    if (s[i] !== "`") { buf += s[i++]; continue; }
    const n = runAt(i);
    let close = -1;
    for (let j = i + n; j < s.length;) {
      if (s[j] !== "`") { j++; continue; }
      const m = runAt(j);
      if (m === n) { close = j; break; }
      j += m;
    }
    if (close === -1) { buf += "`".repeat(n); i += n; continue; }
    if (buf) parts.push({ code: false, text: buf });
    buf = "";
    parts.push({ code: true, text: s.slice(i, close + n) });
    i = close + n;
  }
  if (buf) parts.push({ code: false, text: buf });
  return parts;
}

function escapeText(s) {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "_") {
      // An underscore between two letters/digits (read_file) can never open or close emphasis: left as is.
      const intraword = i > 0 && i < s.length - 1 && ALNUM.test(s[i - 1]) && ALNUM.test(s[i + 1]);
      out += intraword ? "_" : "\\_";
    } else if ("\\*<>[]|~`".includes(c)) out += `\\${c}`;
    else if (c === "&" && /^&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i.test(s.slice(i))) out += "\\&";
    else out += c;
  }
  return out;
}

function renderInline(value, { cell }) {
  const parts = splitCode(String(value ?? "").replace(/\s*\n\s*/g, " "));
  // In a GFM table a | splits the cell even inside a code span; \| there renders as |.
  let out = parts.map((p) => (p.code ? (cell ? p.text.replace(/\|/g, "\\|") : p.text) : escapeText(p.text))).join("");
  // At the start of a line (a paragraph, a list item) text could open a block; inside a table cell it cannot.
  if (!cell && parts.length && !parts[0].code) {
    if (/^[-+#]/.test(out)) out = `\\${out}`; // would start a list item or a heading
    else out = out.replace(/^(\d+)([.)])/, "$1\\$2"); // would start an ordered list
  }
  return out;
}

export const mdText = (value) => renderInline(value, { cell: false });
export const mdCell = (value) => renderInline(value, { cell: true });
const html = (s) => String(s).replace(/\s*\n\s*/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ---- rendering -------------------------------------------------------------------------------------------------

function installCell(a) {
  if (a.status === "planned") return `${NONE} (not supported yet)`;
  return a.id === DEFAULT_AGENT ? "`cagis install` (always wired)" : `\`cagis install --agent ${a.id}\``;
}

// The hook files the adapter's wire() writes, at their default locations (wirePlan is pure; the command is a
// placeholder). An adapter without a wirePlan (or one that plans no file) shows a dash; one that throws is a bug.
function hookFiles(a) {
  if (typeof a.wirePlan !== "function") return NONE;
  let plan;
  try {
    plan = a.wirePlan({ command: (hook) => `cagis hook ${hook} --agent ${a.id}`, platform: "linux" });
  } catch (e) {
    return invalid(a, `wirePlan threw (${e?.message || e})`);
  }
  const files = Array.isArray(plan?.files) ? plan.files.map((f) => f?.path).filter(nonEmpty) : [];
  return files.length ? files.map((p) => mdCell(`\`${p}\``)).join(", ") : NONE;
}

// The README matrix: one table row per agent (registry order), then each agent's coverage and limits.
export function renderMatrix(adapters = ADAPTERS) {
  const list = Object.values(adapters);
  for (const a of list) validated(a);
  const out = [
    "| Agent | id | Status | Minimum version | Install | Details |",
    "|---|---|---|---|---|---|",
    ...list.map((a) => `| ${mdCell(a.label)} | \`${a.id}\` | ${STATUS[a.status]} | ${a.docs.minVersion ? mdCell(a.docs.minVersion) : NONE} | ${installCell(a)} | [plugin/adapters/${a.id}](plugin/adapters/${a.id}/README.md) |`),
  ];
  for (const a of list) {
    out.push(
      "",
      "<details>",
      `<summary><b>${html(a.label)}</b> (<code>${a.id}</code>) — ${STATUS[a.status]}</summary>`,
      "",
      `**Covers:** ${mdText(a.docs.coverage)}`,
      "",
      "**Limits:**",
      "",
      ...a.docs.limits.map((l) => `- ${mdText(l)}`),
      "",
      "</details>",
    );
  }
  return out.join("\n");
}

// A capture snippet is "<instruction>: <JSON>" or "<instruction>:\n<script>": the instruction as text, the snippet
// in a fenced block (JSON pretty-printed; a #! script as sh). A fence always outgrows the backtick runs inside it.
export function renderCapture(capture) {
  const s = String(capture ?? "").trim();
  const m = s.match(/:(\s*\n|\s+(?=[{[]))/);
  if (!m) return mdText(s);
  const prose = s.slice(0, m.index + 1);
  let body = s.slice(m.index + m[0].length);
  let lang = "text";
  if (/^[{[]/.test(body)) {
    try { body = JSON.stringify(JSON.parse(body), null, 2); lang = "json"; } catch { lang = "text"; } // not JSON: shown as written
  } else if (body.startsWith("#!")) lang = "sh";
  const longest = Math.max(0, ...(body.match(/`+/g) || []).map((r) => r.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${mdText(prose)}\n\n${fence}${lang}\n${body}\n${fence}`;
}

// One agent's README block: the facts table, coverage, limits, and how to record its real hook payloads.
export function renderAdapterDoc(a) {
  const d = validated(a);
  const label = mdText(a.label);
  return [
    "| | |",
    "|---|---|",
    `| **Agent** | ${mdCell(a.label)} (\`${a.id}\`) |`,
    `| **Status** | ${STATUS[a.status]} |`,
    `| **Minimum version** | ${d.minVersion ? mdCell(d.minVersion) : NONE} |`,
    `| **Install** | ${installCell(a)} |`,
    `| **Adapter** | \`${adapterFile(a)}\` |`,
    `| **Hook files (default locations)** | ${hookFiles(a)} |`,
    "",
    "### What CAGIS covers",
    "",
    mdText(d.coverage),
    "",
    "### Limits",
    "",
    ...d.limits.map((l) => `- ${mdText(l)}`),
    "",
    "### Record real payloads",
    "",
    nonEmpty(d.capture) ? renderCapture(d.capture) : "No capture snippet yet.",
    "",
    `Use ${label} as usual, then run \`cagis captures\` to list the redacted payloads saved in \`~/.cagis/captures/\`. `
      + `Take the capture hook out again when you are done, and send the files to us: see [Record real payloads and send them to us](${SEND_BACK}).`,
  ].join("\n");
}

// ---- generated blocks ------------------------------------------------------------------------------------------

const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const beginOf = (block) => `<!-- BEGIN GENERATED: ${block}`;
const endOf = (block) => `<!-- END GENERATED: ${block} -->`;

// → { start, end }: the body lies between the newline ending the BEGIN line and the newline before the END line.
function locate(text, block, file) {
  const begins = [...text.matchAll(new RegExp(`^${reEscape(beginOf(block))}(?= |-->)[^\\n]*-->$`, "gm"))];
  if (!begins.length) throw new Error(`${file} has no "${beginOf(block)} … -->" marker — add the BEGIN GENERATED: ${block} and END GENERATED: ${block} comment lines where the generated text belongs`);
  if (begins.length > 1) throw new Error(`${file} has more than one "${beginOf(block)}" block — keep one`);
  const start = begins[0].index + begins[0][0].length + 1;
  const ends = [...text.matchAll(new RegExp(`^${reEscape(endOf(block))}$`, "gm"))];
  if (ends.length !== 1 || ends[0].index < start) {
    throw new Error(`${file} has "${beginOf(block)}" but not exactly one "${endOf(block)}" after it`);
  }
  return { start, end: ends[0].index };
}

export function extractBlock(text, block, file) {
  const { start, end } = locate(text, block, file);
  return text.slice(start, Math.max(start, end - 1));
}

export function replaceBlock(text, block, body, file) {
  const { start, end } = locate(text, block, file);
  return `${text.slice(0, start)}${body}\n${text.slice(end)}`;
}

// Every generated block: the README matrix, then one README per agent (registry order).
export function docTargets(adapters = ADAPTERS) {
  return [
    { file: "README.md", block: MATRIX_BLOCK, render: () => renderMatrix(adapters) },
    ...Object.values(adapters).map((a) => ({ file: `plugin/adapters/${a.id}/README.md`, block: ADAPTER_BLOCK, render: () => renderAdapterDoc(a) })),
  ];
}

// → { stale, written, problems }: the files whose block differs from the registry, those rewritten (never in
// check mode), and what stopped a file from being checked (a missing file or marker, an adapter's bad docs).
export function generate({ root = ROOT, check = false, adapters = ADAPTERS } = {}) {
  const stale = [];
  const written = [];
  const problems = [];
  for (const t of docTargets(adapters)) {
    const path = join(root, t.file);
    let text;
    try { text = readFileSync(path, "utf8"); } catch (e) {
      if (e?.code !== "ENOENT") throw e;
      problems.push(`${t.file} is missing — create it with the "${beginOf(t.block)} -->" and "${endOf(t.block)}" lines`);
      continue;
    }
    let next;
    try { next = replaceBlock(text, t.block, t.render(), t.file); } catch (e) { problems.push(String(e?.message || e)); continue; }
    if (next === text) continue;
    stale.push(t.file);
    if (!check) { writeFileSync(path, next); written.push(t.file); }
  }
  return { stale, written, problems };
}

const USAGE = "usage: node scripts/gen-agent-docs.mjs [--check] [--root <dir>]";

// → the exit code: 0 done / up to date, 1 out of date (--check) or a problem, 2 bad arguments.
export function cli(argv = [], { log = console.log, err = console.error } = {}) {
  let check = false;
  let root = ROOT;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--check") check = true;
    else if (argv[i] === "--root" && argv[i + 1] && !argv[i + 1].startsWith("--")) root = argv[++i];
    else { err(USAGE); return 2; }
  }
  const r = generate({ root, check });
  for (const p of r.problems) err(`✖ ${p}`);
  if (check) for (const f of r.stale) err(`✖ ${f} is out of date — run \`node scripts/gen-agent-docs.mjs\` and commit the result`);
  else for (const f of r.written) log(`updated ${f}`);
  if (r.problems.length || (check && r.stale.length)) return 1;
  if (!r.stale.length) log(`agent docs are up to date (${docTargets().length} files)`);
  return 0;
}

function isMain() {
  try { return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}
if (isMain()) process.exitCode = cli(process.argv.slice(2));
