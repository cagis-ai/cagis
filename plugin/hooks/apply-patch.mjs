// apply-patch.mjs — the ONE apply_patch reader the adapters share (Codex, Droid, Copilot, Junie, Cline, Devin).
//
//   readApplyPatch(text, opts) → { paths, edits, problems }   the canonical MultiEdit parts of a patch
//   resolveAgainst(cwd)        → (p) => p resolved against cwd (POSIX or Windows), or p as sent without one
//   APPLY_PATCH_PROBLEM        the prefix every adapter puts on a problem from here
//
// The freeform grammar: *** Begin Patch / *** Add File: p / *** Update File: p [*** Move to: q] / *** Delete File: p /
// *** End Patch. It is read EXACTLY as Codex reads it (apply-patch/src/streaming_parser.rs @ rust-v0.179.0): lines
// split on "\n" with one trailing "\r" dropped; outside an Update hunk a header is matched on line.trim() (Unicode
// whitespace), inside one on line.trim_end() — so " *** Add File: x" after an Add File body IS a new file. Where an
// agent's reading could differ (the other agents' parsers are not published) it takes the SUPERSET — an extra path
// can only make the gate stricter:
//   • a Move at any indentation, and inside an Update hunk an indented header-looking line, add their path to the
//     current section (no split, no problem — Codex reads that line as context);
//   • a header in a spelling the agent may not take (any case, spacing or star count, `*** Add File:x` unless the
//     agent takes it — opts.lenientMarkers) still names its path, AND is a problem;
//   • a path written with extra spaces after the marker is evaluated as sent and trimmed;
//   • text outside every file section is kept as one more edit, so DLP scans every byte;
//   • opts.unified (Junie, Devin): unified-diff file headers too — a `--- a` line directly followed by `+++ b`
//     (anywhere, even inside a freeform body), `diff --git`, `rename|copy from|to` and `Index:`. A lone `--- x` (a
//     removed "-- x" SQL comment) is content.
// What it cannot read with confidence is a problem (a path with a control character, a header with no path, a
// header-like line, a quoted path with escapes, a non-empty patch with no file section) and the gate then never
// auto-allows the call. Pure: Node built-ins only, nothing runs at import time.

import { win32, posix } from "node:path";

export const APPLY_PATCH_PROBLEM = "could not fully read this apply_patch: ";

const WS = "\\s\\u0085"; // JS \s ∪ Rust char::is_whitespace (U+0085 NEL is Rust whitespace, not JS)
const TRIM_START = new RegExp(`^[${WS}]+`);
const TRIM_END = new RegExp(`[${WS}]+$`);
const trimEnd = (s) => s.replace(TRIM_END, "");
const trimAll = (s) => trimEnd(s).replace(TRIM_START, "");
const KINDS = Object.freeze([["add", "*** Add File:"], ["delete", "*** Delete File:"], ["update", "*** Update File:"]]);
const MOVE_TO = "*** Move to:";
// What a header looks like, in any spelling; group 1 is the text after the colon.
const HEADERISH = /^\*{2,}\s*(?:(?:add|delete|update)\s*file|move\s*to)\s*:(.*)$/i;
const PATH_CONTROL = /[\x00-\x1f\x7f\u0085\u2028\u2029]/;
const NO_SECTION = "no file section (*** Add/Update/Delete File: <path>) in the patch text";
const NO_HEADER = "no file header (*** Add/Update/Delete File: <path>, or a ---/+++ diff header) in the patch text";
const quote = (s) => JSON.stringify(s.slice(0, 40));

// `marker: rest` — Codex takes only `marker + " "`; a lenient agent (Cline) also takes `marker` directly followed
// by the path.
function markerRest(s, marker, lenient) {
  if (s.startsWith(marker + " ")) return s.slice(marker.length + 1);
  return lenient && s.startsWith(marker) ? s.slice(marker.length) : null;
}
function exactHeader(s, lenient) {
  for (const [kind, marker] of KINDS) {
    const rest = markerRest(s, marker, lenient);
    if (rest !== null) return { kind, rest };
  }
  return null;
}

function freeform(lines, agent, lenient) {
  const out = { paths: [], sections: [], problems: [], covered: new Set() };
  let cur = null;
  let inUpdate = false;
  const open = (line) => { cur = [line]; out.sections.push(cur); };
  // Every reading of a header's path: as sent, and trimmed. `named` = the caller already reported a missing path.
  const addPath = (rest, named = false) => {
    const t = trimAll(rest);
    if (!t) { if (!named) out.problems.push("a file header names no path"); return; }
    if (PATH_CONTROL.test(rest)) out.problems.push("a file path contains a control character");
    for (const p of new Set([rest, t])) out.paths.push(p);
  };
  lines.forEach((line, i) => {
    const full = trimAll(line);
    const probe = inUpdate ? trimEnd(line) : full; // Codex: trim_end inside an Update hunk, trim elsewhere
    const header = exactHeader(probe, lenient);
    if (header) {
      open(line);
      out.covered.add(i);
      addPath(header.rest);
      inUpdate = header.kind === "update";
      return;
    }
    if (probe === "*** End Patch") { cur = null; inUpdate = false; out.covered.add(i); return; }
    if (probe === "*** Begin Patch") { out.covered.add(i); return; }
    // A Move (any indentation) or, inside an Update hunk, an indented header: its path joins the current section.
    const loose = markerRest(full, MOVE_TO, lenient) ?? (inUpdate ? exactHeader(full, lenient)?.rest ?? null : null);
    if (loose !== null && cur) {
      addPath(loose);
      cur.push(line);
      out.covered.add(i);
      return;
    }
    const like = loose === null ? full.match(HEADERISH) : null;
    if (loose !== null || like) {
      const rest = loose ?? trimAll(like[1]); // an agent that takes this spelling reads the path trimmed
      out.problems.push(trimAll(rest) ? `a header-like line ${agent} would not read as a file header (${quote(full)})` : `a header-like line names no path (${quote(full)})`);
      if (!cur) open(line); else cur.push(line);
      out.covered.add(i);
      addPath(rest, true);
      return;
    }
    if (cur) { cur.push(line); out.covered.add(i); }
  });
  return out;
}

// ---- unified diffs ----------------------------------------------------------------------------------
// git's a/ b/ prefixes are stripped when the pair uses them; /dev/null is not a file.
const DEV_NULL = "/dev/null";
const GIT_PATHS = /^a\/(.+) b\/(.+)$/;
const MOVED = /^(?:rename|copy) (?:from|to) (.*)$/;
function headerPath(raw, out) {
  let p = raw.split("\t")[0]; // a timestamp follows a tab
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    p = p.slice(1, -1);
    if (p.includes("\\")) out.problems.push("a quoted path uses escapes CAGIS does not decode");
  }
  return p;
}

function unifiedDiff(lines) {
  const out = { paths: [], sections: [], problems: [], covered: new Set() };
  const addPath = (p) => {
    if (!trimAll(p)) { out.problems.push("a file header names no path"); return; }
    if (PATH_CONTROL.test(p)) out.problems.push("a file path contains a control character");
    out.paths.push(p);
  };
  let cur = null;
  const open = (extra = {}) => { cur = { lines: [], named: false, paired: false, ...extra }; out.sections.push(cur); };
  const take = (i) => { cur.lines.push(lines[i]); out.covered.add(i); };
  const closeGit = () => {
    if (!cur || cur.git === undefined || cur.named) return;
    const m = cur.git.match(GIT_PATHS);
    if (!m) { out.problems.push('could not read the file paths of a "diff --git" header'); return; }
    addPath(m[1]);
    addPath(m[2]);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      closeGit();
      open({ git: line.slice("diff --git ".length) });
      take(i);
      continue;
    }
    if (line.startsWith("--- ") && i + 1 < lines.length && lines[i + 1].startsWith("+++ ")) {
      if (!cur || cur.paired) { closeGit(); open(); }
      const a = headerPath(line.slice(4), out);
      const b = headerPath(lines[i + 1].slice(4), out);
      const git = (a === DEV_NULL || a.startsWith("a/")) && (b === DEV_NULL || b.startsWith("b/"));
      for (const p of [a, b]) if (p !== DEV_NULL) addPath(git ? p.slice(2) : p);
      cur.named = true;
      cur.paired = true;
      take(i);
      take(++i);
      continue;
    }
    const moved = line.match(MOVED);
    if (moved && cur && cur.git !== undefined) {
      addPath(moved[1]);
      cur.named = true;
      take(i);
      continue;
    }
    if (line.startsWith("Index: ")) {
      closeGit();
      open();
      addPath(trimAll(line.slice("Index: ".length)));
      cur.named = true;
      take(i);
      continue;
    }
    if (cur) take(i);
  }
  closeGit();
  out.sections = out.sections.map((s) => s.lines);
  return out;
}

// ---- the reader ----------------------------------------------------------------------------------------

// A path resolver for the common case: against the agent's cwd (a Windows cwd resolves with win32), '..'
// normalised; with no cwd the path is kept as sent.
export function resolveAgainst(cwd) {
  if (typeof cwd !== "string" || !cwd) return (p) => p;
  const api = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? win32 : posix;
  return (p) => api.resolve(cwd, p);
}

const joinSection = (lines) => { const c = [...lines]; while (c.length > 1 && c[c.length - 1] === "") c.pop(); return c.join("\n"); };

// text → { paths: resolved, distinct, in the order the patch names them; edits: [{old_string: "", new_string}], one
// per file section (+ the text outside every section), or the whole text when there is no section; problems }.
// opts: resolve (p → path | paths), unified (also read unified diffs), lenientMarkers (`*** Add File:x` is a header),
// agent (named in a problem).
export function readApplyPatch(text, { resolve = (p) => p, unified = false, lenientMarkers = false, agent = "the agent" } = {}) {
  const t = typeof text === "string" ? text : "";
  const lines = t.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const ff = freeform(lines, agent, lenientMarkers);
  const uni = unified ? unifiedDiff(lines) : { paths: [], sections: [], problems: [], covered: new Set() };
  const problems = [...ff.problems, ...uni.problems];
  const sections = [...ff.sections, ...uni.sections];
  if (!sections.length && trimAll(t)) problems.push(unified ? NO_HEADER : NO_SECTION);
  const paths = [...new Set([...ff.paths, ...uni.paths].flatMap((p) => resolve(p)).filter((p) => typeof p === "string" && p !== ""))];
  const edits = sections.map((s) => ({ old_string: "", new_string: joinSection(s) }));
  const leftover = lines.filter((l, i) => !ff.covered.has(i) && !uni.covered.has(i) && trimAll(l)).join("\n");
  if (!edits.length) edits.push({ old_string: "", new_string: t });
  else if (leftover) edits.push({ old_string: "", new_string: leftover });
  return { paths, edits, problems: [...new Set(problems)] };
}
