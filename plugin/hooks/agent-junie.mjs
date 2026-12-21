// agent-junie.mjs — the JetBrains Junie CLI adapter (beta). Contract from the Junie CLI docs (hooks, configuration,
// environment variables — pages dated 2026-12-15) and the verified research (long-tail.verify.json); the facts and
// their sources are listed in fixtures/agents/junie/README.md.
//
//   toCanonical  Bash / powershell → Bash {command}; Write / Edit / Read → the Claude names with their inputs
//                normalised (relative paths resolved against the payload cwd; content under an unknown field name
//                is kept as JSON so DLP still scans it); apply_patch → MultiEdit, one edit per file section of a
//                `*** Begin Patch` body OR a unified diff (the format is undocumented — both are read, and every
//                header either reading could take is a path: an extra path only tightens); mcp__<server>__<tool>
//                passes through (JSON-string args parsed); anything else keeps its raw name and input. A call it
//                cannot fully read (no command, no file path, no file header, unreadable MCP args or name) carries
//                a `problem` — the gate then never auto-allows it.
//   render       approval: Junie reads a TOP-LEVEL {decision, reason} and drops Claude's hookSpecificOutput, and exit 2
//                blocks regardless of stdout → deny = exit 2 + reason on stderr + {"decision":"deny","reason"};
//                allow = "{}" (no decision: Junie's own permission flow is left exactly as the user set it). prompt:
//                block → {"decision":"block","reason"}. output: hookSpecificOutput.updatedToolOutput AND
//                updatedMCPToolOutput (render is not told which kind of tool ran) + additionalContext.
//   wire         <JUNIE_HOME or ~/.junie>/config.json only: SessionStart (inventory), UserPromptSubmit (prompt),
//                PreToolUse (the gate — NO matcher, so every tool whatever Junie names its MCP tools, with
//                blockOnError + strictJsonOutput so a crashed / timed-out / garbled gate blocks), PostToolUse
//                (output), SessionEnd (session-end). Never PermissionRequest: exit 0 there AUTO-APPROVES.
//   unwire       removes only CAGIS handlers (every event, every form CAGIS has written); the user's stay.
//   detect       installed = the Junie home, the launcher's data dir, or `junie` on PATH; governed = a sync CAGIS gate
//                with --agent junie covering Bash whose runtime still exists, in a config Junie will load.
// Pure module: nothing runs at import time; imports only node built-ins and core helpers (never the registry).

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { win32, posix, dirname } from "node:path";
import { claudeShapedEvent, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, detectPresence } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";

const ID = "junie";
const LABEL = "JetBrains Junie";
const REWIRE = "`cagis install --agent junie`";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const WITHHELD = "[CAGIS DLP: tool output withheld]";

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const rawText = (v) => (typeof v === "string" ? v : v === undefined || v === null ? "" : safeJson(v));
const pathApi = (platform) => (platform === "win32" ? win32 : posix);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// ---- canonical tools -------------------------------------------------------------------------------

const SHELL_TOOLS = new Set(["bash", "powershell", "pwsh"]);
const PATH_KEYS = ["file_path", "filePath", "path"];
const PATH_CONTROL = /[\x00-\x1f\x7f\u0085\u2028\u2029]/;
const WS = "\\s\\u0085";
const TRIM = new RegExp(`^[${WS}]+|[${WS}]+$`, "g");
const trimAll = (s) => s.replace(TRIM, "");

// A relative path is resolved against the payload's cwd when that is absolute (POSIX or Windows); otherwise it
// is kept as written (an anchored allow rule then does not match it — stricter, never looser).
function resolvePath(p, cwd) {
  if (!p || typeof cwd !== "string") return p;
  const api = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? win32 : posix;
  return api.isAbsolute(cwd) ? api.resolve(cwd, p) : p;
}

// The fields of `input` not consumed, as JSON — content under a field name CAGIS does not know, or a known field
// with a non-string value (an array of lines, an object), is scanned, never dropped. `used` = keys whose STRING
// value was taken; `ignore` = keys that carry no content (flags).
function restJson(input, used, ignore = []) {
  const rest = Object.fromEntries(Object.entries(input).filter(([k]) => !used.includes(k) && !ignore.includes(k)));
  return Object.keys(rest).length ? safeJson(rest) : "";
}
// The first of `keys` holding a string → { key, value }, else { key: null, value: null }.
function pick(input, keys) {
  const key = keys.find((k) => typeof input[k] === "string") ?? null;
  return { key, value: key === null ? null : input[key] };
}

function withPath(toolName, toolInput, rawPath) {
  if (rawPath === null || !trimAll(rawPath)) return { toolName, toolInput, problem: `the ${toolName} call names no file path` };
  if (PATH_CONTROL.test(rawPath)) return { toolName, toolInput, problem: `the ${toolName} file path contains a control character` };
  return { toolName, toolInput };
}

function shellCall(input) {
  if (typeof input === "string") return { toolName: "Bash", toolInput: { command: input } };
  if (isPlainObject(input)) {
    const c = input.command;
    const description = typeof input.description === "string" ? { description: input.description } : {};
    if (typeof c === "string") return { toolName: "Bash", toolInput: { command: c, ...description } };
    if (Array.isArray(c) && c.every((x) => typeof x === "string")) return { toolName: "Bash", toolInput: { command: c.join(" "), ...description } };
  }
  // No readable command: keep every byte visible to the rules and DLP, and say so.
  return { toolName: "Bash", toolInput: { command: rawText(input) }, problem: "the shell call carries no command string" };
}

function writeCall(input, cwd) {
  if (!isPlainObject(input)) return { toolName: "Write", toolInput: { file_path: "", content: rawText(input) }, problem: "the Write call names no file path" };
  const p = pick(input, PATH_KEYS);
  const c = pick(input, ["content"]);
  const content = [c.value ?? "", restJson(input, [p.key, c.key])].filter(Boolean).join("\n");
  return withPath("Write", { file_path: resolvePath(p.value ?? "", cwd), content }, p.value);
}

const EDIT_FLAGS = ["replace_all", "replaceAll"];
function editCall(input, cwd) {
  if (!isPlainObject(input)) return { toolName: "Edit", toolInput: { file_path: "", old_string: "", new_string: rawText(input) }, problem: "the Edit call names no file path" };
  const p = pick(input, PATH_KEYS);
  const o = pick(input, ["old_string", "oldString"]);
  const n = pick(input, ["new_string", "newString"]);
  const newString = [n.value ?? "", restJson(input, [p.key, o.key, n.key], EDIT_FLAGS)].filter(Boolean).join("\n");
  return withPath("Edit", { file_path: resolvePath(p.value ?? "", cwd), old_string: o.value ?? "", new_string: newString }, p.value);
}

// Read never carries a problem (it does not mutate); without a path its raw input is kept whole for the scan.
function readCall(input, cwd) {
  if (!isPlainObject(input)) return { toolName: "Read", toolInput: input ?? {} };
  const p = pick(input, PATH_KEYS);
  if (p.key === null) return { toolName: "Read", toolInput: input };
  const out = Object.fromEntries(Object.entries(input).filter(([k]) => k !== p.key));
  out.file_path = resolvePath(p.value, cwd);
  return { toolName: "Read", toolInput: out };
}

// -- apply_patch --------------------------------------------------------------------------------------
// `*** Begin Patch` bodies, read as a SUPERSET of Codex's grammar: any line that trims to something shaped like
// `*** Add|Update|Delete File: p` or `*** Move to: p` (any case or spacing, any indentation) names a file.
const V4A_FILE = /^\*{2,}\s*(?:add|delete|update)\s*file\s*:(.*)$/i;
const V4A_MOVE = /^\*{2,}\s*move\s*to\s*:(.*)$/i;
const V4A_FENCE = /^\*\*\* (?:Begin|End) Patch$/;

function newParse() {
  return { paths: [], sections: [], problems: [], covered: new Set() };
}
function addPath(out, p) {
  if (!trimAll(p)) out.problems.push("a file header names no path");
  else if (PATH_CONTROL.test(p)) out.problems.push("a file path contains a control character");
  out.paths.push(p);
}

function parseV4A(lines) {
  const out = newParse();
  let cur = null;
  lines.forEach((line, i) => {
    const t = trimAll(line);
    const file = t.match(V4A_FILE);
    const move = file ? null : t.match(V4A_MOVE);
    if (file || move) {
      addPath(out, trimAll((file || move)[1]));
      if (file) { cur = []; out.sections.push(cur); }
    } else if (V4A_FENCE.test(t)) {
      out.covered.add(i);
      if (t.endsWith("End Patch")) cur = null;
      return;
    }
    if (cur) { cur.push(line); out.covered.add(i); }
  });
  return out;
}

// Unified diffs: a `--- a` line directly followed by `+++ b` is a file header anywhere (even where a strict
// reader would count it as hunk content — superset), as are `diff --git`, `rename|copy from|to` and `Index:`.
// git's a/ b/ prefixes are stripped when the pair uses them; /dev/null is not a file. A lone `--- x` (a removed
// "-- x" SQL comment line) is content.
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

function parseUnified(lines) {
  const out = newParse();
  let cur = null;
  const open = (extra = {}) => { cur = { lines: [], named: false, paired: false, ...extra }; out.sections.push(cur); };
  const take = (i) => { cur.lines.push(lines[i]); out.covered.add(i); };
  const closeGit = () => {
    if (!cur || cur.git === undefined || cur.named) return;
    const m = cur.git.match(GIT_PATHS);
    if (!m) { out.problems.push('could not read the file paths of a "diff --git" header'); return; }
    addPath(out, m[1]);
    addPath(out, m[2]);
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
      for (const p of [a, b]) if (p !== DEV_NULL) addPath(out, git ? p.slice(2) : p);
      cur.named = true;
      cur.paired = true;
      take(i);
      take(++i);
      continue;
    }
    const moved = line.match(MOVED);
    if (moved && cur && cur.git !== undefined) {
      addPath(out, moved[1]);
      cur.named = true;
      take(i);
      continue;
    }
    if (line.startsWith("Index: ")) {
      closeGit();
      open();
      addPath(out, trimAll(line.slice("Index: ".length)));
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

function patchText(input) {
  if (typeof input === "string") return input;
  if (isPlainObject(input)) for (const k of ["patch", "input", "command"]) if (typeof input[k] === "string") return input[k];
  return rawText(input);
}

function applyPatchCall(input, cwd) {
  const text = patchText(input);
  const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const v4a = parseV4A(lines);
  const uni = parseUnified(lines);
  const problems = [...v4a.problems, ...uni.problems];
  const raw = [...v4a.paths, ...uni.paths];
  if (!raw.length && trimAll(text)) problems.push("no file header (*** Add/Update/Delete File: <path>, or a ---/+++ diff header) in the patch text");
  const paths = [...new Set(raw.filter((p) => trimAll(p)).map((p) => resolvePath(p, cwd)))];
  const strip = (s) => { const c = [...s]; while (c.length > 1 && c[c.length - 1] === "") c.pop(); return c.join("\n"); };
  const edits = [...v4a.sections, ...uni.sections].map((s) => ({ old_string: "", new_string: strip(s) }));
  // Text outside every file section (a preamble, stray lines) is scanned too.
  const leftover = lines.filter((l, i) => !v4a.covered.has(i) && !uni.covered.has(i) && trimAll(l)).join("\n");
  if (!edits.length) edits.push({ old_string: "", new_string: text });
  else if (leftover) edits.push({ old_string: "", new_string: leftover });
  const out = { toolName: "MultiEdit", toolInput: { file_path: paths.join("\n"), edits } };
  return problems.length ? { ...out, problem: `could not fully read this apply_patch: ${problems[0]}` } : out;
}

// -- MCP ----------------------------------------------------------------------------------------------
const MCP_NAME = /^mcp__(.+?)__(.+)$/;
function mcpCall(name, input) {
  const problems = [];
  if (!MCP_NAME.test(name)) problems.push("ambiguous MCP tool name (expected mcp__<server>__<tool>)");
  let args;
  if (input === undefined || input === null) args = {};
  else if (isPlainObject(input)) args = input;
  else {
    const v = typeof input === "string" ? parseJsonSafe(input, undefined) : undefined;
    if (isPlainObject(v)) args = v;
    else { args = { input }; problems.push("the MCP arguments are not a JSON object"); }
  }
  return problems.length ? { toolName: name, toolInput: args, problem: problems[0] } : { toolName: name, toolInput: args };
}

// `cwd` (optional, absolute) anchors relative file paths, so path rules see /repo/.env, not .env.
function toCanonical(rawName, rawInput, cwd = null) {
  const name = typeof rawName === "string" && rawName ? rawName : rawName === undefined || rawName === null || rawName === "" ? "unknown" : String(rawName);
  const lower = name.toLowerCase();
  if (SHELL_TOOLS.has(lower)) return shellCall(rawInput);
  if (lower === "write") return writeCall(rawInput, cwd);
  if (lower === "edit") return editCall(rawInput, cwd);
  if (lower === "read") return readCall(rawInput, cwd);
  if (lower === "apply_patch") return applyPatchCall(rawInput, cwd);
  if (name.startsWith("mcp__")) return mcpCall(name, rawInput);
  return { toolName: name, toolInput: rawInput ?? {} };
}

// ---- parse -----------------------------------------------------------------------------------------

// Junie documents session_id / cwd / project_path only on SessionStart, UserPromptSubmit and ModelResolve (tool
// events "may" carry more). Without a session id the core keys the session on the cwd, else the hook's own
// working directory — the same key on every event of a run, SessionEnd included.
const cwdOf = (p) => [p.cwd, p.project_path].find((v) => typeof v === "string" && v.trim()) ?? null;

function parse(hook, payload) {
  const p = isPlainObject(payload) ? payload : {};
  const cwd = cwdOf(p);
  const ev = claudeShapedEvent(ID, hook, { ...p, cwd: cwd ?? undefined }, (n, i) => toCanonical(n, i, cwd));
  return { ...ev, raw: payload };
}

// ---- render ----------------------------------------------------------------------------------------

const json = (o) => ({ stdout: JSON.stringify(o), stderr: "", exitCode: 0 });

function render(hook, result) {
  const r = isPlainObject(result) ? result : {};
  if (hook === "approval") {
    if (r.decision === "allow") return { stdout: "{}", stderr: "", exitCode: 0 };
    // Anything that is not an allow is a deny (fail closed): exit 2 blocks whatever stdout says.
    const reason = str(r.reason).trim() || DEFAULT_DENY;
    return { stdout: JSON.stringify({ decision: "deny", reason }), stderr: reason + "\n", exitCode: 2 };
  }
  if (hook === "prompt") return r.block === true ? json({ decision: "block", reason: str(r.reason).trim() || DEFAULT_PROMPT_BLOCK }) : passThrough();
  if (hook === "output") {
    const out = { hookEventName: "PostToolUse" };
    if (typeof r.redactedText === "string") {
      const text = r.redactedText.trim() ? r.redactedText : WITHHELD;
      out.updatedToolOutput = text;
      out.updatedMCPToolOutput = text;
    }
    const notice = str(r.notice).trim();
    if (notice) out.additionalContext = notice;
    return Object.keys(out).length > 1 ? json({ hookSpecificOutput: out }) : passThrough();
  }
  return passThrough();
}

// ---- paths + install detection ---------------------------------------------------------------------

// JUNIE_HOME (non-blank) relocates ~/.junie; config.json is the user config Junie loads by default.
export function juniePaths({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const p = pathApi(platform);
  const override = str(env?.JUNIE_HOME).trim();
  const dir = override ? p.resolve(override) : p.join(home, ".junie");
  return { dir, config: p.join(dir, "config.json") };
}

// Installed = the Junie home (or its config), the managed launcher's data dir (JUNIE_DATA, default
// ~/.local/share/junie), or `junie` on PATH.
function junieInstalled({ home, env, platform, exists }) {
  const has = (p) => { try { return Boolean(exists(p)); } catch { return false; } };
  const paths = juniePaths({ home, env, platform });
  if (has(paths.config)) return { installed: true, via: paths.config };
  if (has(paths.dir)) return { installed: true, via: paths.dir };
  const pa = pathApi(platform);
  const dataOverride = str(env?.JUNIE_DATA).trim();
  const data = dataOverride ? pa.resolve(dataOverride) : pa.join(home, ".local", "share", "junie");
  if (has(data)) return { installed: true, via: data };
  const onPath = detectPresence({ home, exists, env: env || {}, platform }, { bins: ["junie"] });
  return onPath.installed ? onPath : { installed: false, via: null };
}

const defaultLocationsOff = (env) => /^(?:false|0|no|off)$/i.test(str(env?.JUNIE_CONFIG_DEFAULT_LOCATIONS).trim());

// ---- the wiring plan + config validation -----------------------------------------------------------

// The hooks CAGIS adds. The gate has NO matcher (every tool — the MCP tool name format is undocumented, and a
// regex that missed it would be a silent bypass), blockOnError (a crash, timeout, launch error or other exit
// blocks the tool) and strictJsonOutput (garbled stdout is a failure, not context). The other hooks are
// best-effort and never block. PermissionRequest is deliberately absent: exit 0 there auto-approves.
export function junieHookPlan(command) {
  return {
    SessionStart: [{ hooks: [{ type: "command", command: command("inventory"), timeout: 10 }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: command("prompt"), timeout: 15 }] }],
    PreToolUse: [{ hooks: [{ type: "command", command: command("approval"), timeout: 30, blockOnError: true, strictJsonOutput: true }] }],
    PostToolUse: [{ hooks: [{ type: "command", command: command("output"), timeout: 30 }] }],
    SessionEnd: [{ hooks: [{ type: "command", command: command("session-end") }] }],
  };
}

// What Junie needs to read the hooks (entries {matcher?, when?, hooks:[…], id?}; handlers {type, command, …}).
// A file that breaks this is refused rather than written into: a hook added to it might never run.
function configProblems(obj) {
  if (!isPlainObject(obj)) return ["the top level must be a JSON object"];
  if (obj.hooks === undefined) return [];
  if (!isPlainObject(obj.hooks)) return ['"hooks" must be an object'];
  const out = [];
  for (const [event, entries] of Object.entries(obj.hooks)) {
    if (!Array.isArray(entries)) { out.push(`hooks.${event} must be an array`); continue; }
    entries.forEach((e, i) => {
      const where = `hooks.${event}[${i}]`;
      if (!isPlainObject(e)) { out.push(`${where} must be an object`); return; }
      if (e.matcher !== undefined && e.matcher !== null && typeof e.matcher !== "string") out.push(`${where}.matcher must be a string`);
      if (!Array.isArray(e.hooks)) { out.push(`${where}.hooks must be an array`); return; }
      e.hooks.forEach((h, j) => {
        const w = `${where}.hooks[${j}]`;
        if (!isPlainObject(h)) out.push(`${w} must be an object`);
        else if (typeof h.type !== "string") out.push(`${w}: "type" must be a string`);
        else if (h.type === "command" && typeof h.command !== "string") out.push(`${w}: "command" must be a string`);
      });
    });
  }
  return out;
}

// ---- merge -----------------------------------------------------------------------------------------

const isCagisHandler = (h) => isPlainObject(h) && isCagisCommand(h.command);

// Drop every CAGIS handler from a list of entries → { entries, removed }. An entry left with no handler goes;
// an entry shared with the user keeps the user's handlers and every other key (matcher, when, id).
function stripCagis(entries) {
  const out = [];
  let removed = 0;
  for (const e of entries) {
    const hs = isPlainObject(e) && Array.isArray(e.hooks) ? e.hooks : null;
    if (!hs) { out.push(e); continue; }
    const theirs = hs.filter((h) => !isCagisHandler(h));
    removed += hs.length - theirs.length;
    if (theirs.length === hs.length) out.push(e);
    else if (theirs.length) out.push({ ...e, hooks: theirs });
  }
  return { entries: out, removed };
}

// Our entries for one planned event: the FIRST entry made only of CAGIS handlers is replaced in place, later ones
// are dropped, CAGIS handlers are removed from entries shared with the user, and ours is appended if none was.
function placeOurs(entries, ours) {
  const out = [];
  let placed = false;
  for (const e of entries) {
    const hs = isPlainObject(e) && Array.isArray(e.hooks) ? e.hooks : [];
    if (!hs.some(isCagisHandler)) { out.push(e); continue; }
    const theirs = hs.filter((h) => !isCagisHandler(h));
    if (theirs.length) { out.push({ ...e, hooks: theirs }); continue; }
    if (!placed) { out.push(...ours); placed = true; }
  }
  if (!placed) out.push(...ours);
  return out;
}

// Merge the plan into a (validated) config object without mutating it. Every top-level key and its order are
// kept; events keep their order (new ones are appended); CAGIS handlers on events CAGIS no longer wires (an older
// PermissionRequest gate, a capture hook) are removed. Built from entries, never by assignment, so an event
// named "__proto__" stays an ordinary key.
export function mergeJunieHooks(obj, plan) {
  const src = isPlainObject(obj) ? obj : {};
  const pairs = [];
  for (const [event, entries] of Object.entries(isPlainObject(src.hooks) ? src.hooks : {})) {
    if (hasOwn(plan, event) || !Array.isArray(entries)) { pairs.push([event, entries]); continue; }
    const r = stripCagis(entries);
    if (!r.removed) pairs.push([event, entries]);
    else if (r.entries.length) pairs.push([event, r.entries]);
  }
  for (const [event, ours] of Object.entries(plan)) {
    const at = pairs.findIndex(([e]) => e === event);
    const merged = placeOurs(at === -1 || !Array.isArray(pairs[at][1]) ? [] : pairs[at][1], ours);
    if (at === -1) pairs.push([event, merged]);
    else pairs[at] = [event, merged];
  }
  return { ...src, hooks: Object.fromEntries(pairs) };
}

// ---- filesystem ------------------------------------------------------------------------------------

function notInstalled(paths) {
  const e = new Error(`${LABEL} was not found (no \`junie\` on PATH, no ${paths.dir}) — skipped. Install the Junie CLI, then re-run ${REWIRE}.`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched. Fix it, then re-run ${REWIRE}.`);
  }
}

// config.json can hold BYOK API keys: write it 0600, atomically (temp file + rename, so Junie's live reload never
// reads half a file), and through a symlink (a dotfiles-managed config stays a link).
function writeConfig(path, text) {
  let target = path;
  try { target = realpathSync(path); } catch { /* not there yet: write the path itself */ }
  const tmp = `${target}.cagis-${process.pid}-${Date.now().toString(36)}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* deliberate: the temp file may never have been created */ }
    throw new Error(`could not write ${path} (${e?.code || e?.message || e}) — left untouched. Check the permissions of ${dirname(target)}, then re-run ${REWIRE}.`);
  }
}

// The original, once: never overwritten by a later wire (it is the user's pre-CAGIS config). 0600 like the file.
function backupOnce(path, raw) {
  const backup = path + ".pre-cagis.bak";
  if (raw === null || existsSync(backup)) return;
  try { writeFileSync(backup, raw, { mode: 0o600, flag: "wx" }); } catch (e) {
    throw new Error(`could not write ${backup} (${e?.code || e?.message || e}) — ${path} left untouched.`);
  }
}

function parseConfig(raw, path) {
  try { return JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${path} is not valid JSON — left untouched. Fix it (or move it aside), then re-run ${REWIRE}.`);
  }
}

// The node runtime of the CAGIS hooks already in the config (node form, first one found), else null.
function wiredNode(cfg, platform) {
  const events = isPlainObject(cfg) && isPlainObject(cfg.hooks) ? cfg.hooks : {};
  for (const entries of Object.values(events)) {
    for (const e of Array.isArray(entries) ? entries : []) {
      for (const h of isPlainObject(e) && Array.isArray(e.hooks) ? e.hooks : []) {
        if (!isCagisHandler(h)) continue;
        const found = hookCommandPaths(h.command, platform);
        if (found && found.entry) return found.runtime;
      }
    }
  }
  return null;
}

function wirePlan({ command }) {
  return { files: [{ path: "~/.junie/config.json", kind: "json" }], hooks: junieHookPlan(command) };
}

const WIRE_SUMMARY = "gate (deny-only, fails closed): every tool call — shell, Write/Edit/apply_patch, MCP · prompt DLP (TUI prompts) · tool-output DLP";

// Wire CAGIS into the Junie user config. Throws (writing nothing) when Junie is not installed (code
// CAGIS_AGENT_NOT_INSTALLED — its config dir is never created), or when the existing config cannot be read, is
// not valid JSON or is not a config Junie can read hooks from. Writes only when the merged text differs.
// Node mode never pins a node the next upgrade deletes: it keeps the runtime CAGIS already wired while that still
// runs, else the package manager's stable PATH link, else the running node (stableNodePath).
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync } = {}) {
  const paths = juniePaths({ home, env, platform });
  if (!junieInstalled({ home, env, platform, exists }).installed) throw notInstalled(paths);
  const raw = readExisting(paths.config);
  let before = {};
  if (raw !== null && raw.trim() !== "") {
    before = parseConfig(raw, paths.config);
    const problems = configProblems(before);
    if (problems.length) {
      const more = problems.length > 1 ? ` and ${problems.length - 1} more` : "";
      throw new Error(`${paths.config} is not a config Junie can read hooks from (${problems[0]}${more}) — left untouched. Fix it, then re-run ${REWIRE}.`);
    }
  }
  const cli = cliDir || pathApi(platform).join(home, ".cagis", "cli");
  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing: wiredNode(before, platform) });
  const command = (hook) => hookCommandLine({ hook, agentId: ID, cliDir: cli, binaryPath, nodePath: runtime, platform });
  const text = JSON.stringify(mergeJunieHooks(before, junieHookPlan(command)), null, 2) + "\n";
  const changed = raw !== text;
  const backup = paths.config + ".pre-cagis.bak";
  if (changed) {
    mkdirSync(paths.dir, { recursive: true });
    backupOnce(paths.config, raw);
    writeConfig(paths.config, text);
  }
  const warnings = [];
  if (defaultLocationsOff(env)) warnings.push(`JUNIE_CONFIG_DEFAULT_LOCATIONS is off in this environment — Junie started from it skips ${paths.config} and every CAGIS hook in it.`);
  return {
    files: [paths.config], changed, backup: existsSync(backup) ? backup : null, warnings,
    summary: WIRE_SUMMARY,
    nextSteps: [
      `Start a new Junie CLI session (TUI, \`junie -p\` or ACP) to apply ${paths.config}.`,
      "Only the Junie CLI runs these hooks (the JetBrains IDE plugin does not), and a run started with --config-default-locations false (or JUNIE_CONFIG_DEFAULT_LOCATIONS=false) skips this file — on a managed fleet, also pass it with JUNIE_CONFIG_LOCATION.",
    ],
  };
}

// Remove every CAGIS handler (any event, any form CAGIS has written) from the Junie user config and leave
// everything else as it was. Works whether or not Junie is still installed; never creates a file. Writes only
// when something was removed (backing the original up once). Throws, writing nothing, on a file it cannot parse.
function unwire({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const paths = juniePaths({ home, env, platform });
  const none = { changed: false, removed: 0, files: [] };
  const raw = readExisting(paths.config);
  if (raw === null || raw.trim() === "") return none;
  const obj = parseConfig(raw, paths.config);
  if (!isPlainObject(obj)) throw new Error(`${paths.config} is not a JSON object — left untouched. Remove the CAGIS hooks (commands with \`hook … --agent junie\`) by hand.`);
  if (!isPlainObject(obj.hooks)) return none;
  const pairs = [];
  let removed = 0;
  for (const [event, entries] of Object.entries(obj.hooks)) {
    if (!Array.isArray(entries)) { pairs.push([event, entries]); continue; }
    const r = stripCagis(entries);
    removed += r.removed;
    if (!r.removed) pairs.push([event, entries]);
    else if (r.entries.length) pairs.push([event, r.entries]);
  }
  if (!removed) return none;
  backupOnce(paths.config, raw);
  writeConfig(paths.config, JSON.stringify({ ...obj, hooks: Object.fromEntries(pairs) }, null, 2) + "\n");
  return { changed: true, removed, files: [paths.config] };
}

// ---- detect ----------------------------------------------------------------------------------------

const APPROVAL_CMD = /\bhook\s+approval\b|claude-approval-hook-v2\.mjs/;
const AGENT_ARG = /--agent[\s=]+["']?junie\b/;
const ALSO_COVERED = ["powershell", "Write", "Edit", "apply_patch"];

// Does a Junie matcher select this tool? Absent/empty = every tool. Junie documents a regex but not whether it is
// anchored, so a FULL match is required here: detect never claims coverage Junie might not give.
function covers(matcher, name) {
  if (matcher === undefined || matcher === null || matcher === "") return true;
  try { return new RegExp(`^(?:${matcher})$`).test(name); } catch { return false; }
}
const restricted = (entry) => entry.when !== undefined && !(isPlainObject(entry.when) && Object.keys(entry.when).length === 0);

// Why a wired gate's command cannot start (a node upgrade removed the wired node, ~/.cagis/cli was deleted, the
// cagis binary moved), else null. Only absolute paths are checked: a PATH-relative word is resolved at run time.
function missingRuntime(command, platform, exists) {
  const found = hookCommandPaths(command, platform);
  if (!found) return null;
  const abs = pathApi(platform).isAbsolute;
  const gone = (p) => abs(p) && !/[$%]/.test(p) && !(() => { try { return exists(p) === true; } catch { return true; } })();
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  return null;
}

// Why one CAGIS gate handler cannot govern Junie, or null when it can.
function unusable({ entry, handler }) {
  if (!AGENT_ARG.test(handler.command)) return `the CAGIS gate is wired without --agent junie — it answers in Claude Code's format, which Junie ignores (the tool runs); re-run ${REWIRE}`;
  if (handler.async === true) return `the CAGIS gate is async — Junie cannot block with it; re-run ${REWIRE}`;
  if (restricted(entry)) return `the CAGIS gate entry is restricted by \`when\` conditions — it does not run for every call; re-run ${REWIRE}`;
  if (!covers(entry.matcher, "Bash")) return `the CAGIS gate does not cover Bash (matcher ${JSON.stringify(entry.matcher)}); re-run ${REWIRE}`;
  return null;
}

function detectIn({ home, readText, exists, env, platform }) {
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  const inst = junieInstalled({ home, env, platform, exists });
  if (!inst.installed) return { installed: false, governed: false, via: null, problems: [], userWired: false };
  const paths = juniePaths({ home, env, platform });
  const notGoverned = (problems, userWired = false) => ({ installed: true, governed: false, via: inst.via, problems, userWired });
  const text = read(paths.config);
  let cfg = {};
  if (text.trim()) {
    try { cfg = JSON.parse(text.replace(/^\uFEFF/, "")); } catch {
      return notGoverned([`${paths.config} is not valid JSON — Junie cannot load the CAGIS hooks from it; fix it, then re-run ${REWIRE}`]);
    }
  }
  const events = isPlainObject(cfg) && isPlainObject(cfg.hooks) ? cfg.hooks : {};
  const holdsCagis = (entries) => Array.isArray(entries) && entries.some((e) => isPlainObject(e) && Array.isArray(e.hooks) && e.hooks.some(isCagisHandler));
  const userWired = Object.values(events).some(holdsCagis);
  const shape = configProblems(cfg);
  if (shape.length) return notGoverned([`${paths.config} is not a config Junie can read hooks from (${shape[0]}); fix it, then re-run ${REWIRE}`], userWired);

  const problems = [];
  const gates = [];
  for (const entry of Array.isArray(events.PreToolUse) ? events.PreToolUse : []) {
    for (const handler of entry.hooks) if (isCagisHandler(handler) && APPROVAL_CMD.test(handler.command)) gates.push({ entry, handler });
  }
  const gate = gates.find((g) => !unusable(g)) || null;
  let governed = false;
  if (!gates.length) problems.push(`no CAGIS gate in ${paths.config} — run ${REWIRE}`);
  else if (!gate) problems.push(...new Set(gates.map(unusable)));
  else {
    const gone = missingRuntime(gate.handler.command, platform, exists);
    if (gone) problems.push(`${paths.config}: wired, but ${gone} — Junie cannot start the CAGIS gate (with blockOnError every tool call is then blocked); re-run ${REWIRE}`);
    governed = !gone;
    for (const name of ALSO_COVERED) if (!covers(gate.entry.matcher, name)) problems.push(`the CAGIS gate's matcher ${JSON.stringify(gate.entry.matcher)} does not cover ${name} — re-run ${REWIRE}`);
    if (gate.handler.blockOnError !== true) problems.push(`the CAGIS gate lacks blockOnError: true — a crashed or timed-out gate lets the tool run; re-run ${REWIRE}`);
    if (gate.handler.strictJsonOutput !== true) problems.push(`the CAGIS gate lacks strictJsonOutput: true — garbled gate output is read as context and the tool runs; re-run ${REWIRE}`);
  }
  if (holdsCagis(events.PermissionRequest)) problems.push(`a CAGIS handler is wired on PermissionRequest, where exit 0 auto-approves Junie's permission prompts — re-run ${REWIRE} to remove it`);
  if (defaultLocationsOff(env)) {
    governed = false;
    problems.push(`JUNIE_CONFIG_DEFAULT_LOCATIONS is off in this environment — Junie started from it skips ${paths.config} and every CAGIS hook in it`);
  }
  return { installed: true, governed, via: governed ? paths.config : inst.via, problems, userWired };
}

// Never throws: anything unexpected (a hostile env or filesystem) reads as "not governed".
function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform } = {}) {
  try { return detectIn({ home, readText, exists, env, platform }); } catch (e) {
    return { installed: false, governed: false, via: null, problems: [`could not inspect ${LABEL}'s configuration (${e?.message || e})`], userWired: false };
  }
}

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    // Deny-only: whether Junie's "ask" really prompts in batch (-p) or brave runs is undocumented, and an ask that
    // auto-approves would be an allow. No updatedInput: render is not given the native tool shape to rebuild.
    approval: Object.freeze({ ask: false, updatedInput: false }),
    prompt: Object.freeze({ block: true }),
    output: Object.freeze({ rewrite: true, via: "updatedToolOutput" }),
  }),
  toCanonical,
  parse,
  render,
  wirePlan,
  wire,
  unwire,
  detect,
  docs: Object.freeze({
    coverage: "PreToolUse gate on every tool call of the Junie CLI (shell — Bash / powershell —, Write / Edit / apply_patch edits, MCP and any other tool), deny-only (ask is enforced as deny) and fail-closed on a crashed or timed-out gate (blockOnError); prompt DLP on interactive prompts (UserPromptSubmit); tool-output DLP (PostToolUse updatedToolOutput).",
    limits: Object.freeze([
      "ask is enforced as deny: whether Junie's ask prompts in batch (-p) or brave runs is undocumented, so CAGIS never relies on it",
      "detokenized input is never re-injected (no updatedInput): a tool that receives a CGS_ token runs with the token",
      "a run started with --config-default-locations false (or JUNIE_CONFIG_DEFAULT_LOCATIONS=false) skips ~/.junie/config.json and so every CAGIS hook; Junie has no managed config — on a fleet also set JUNIE_CONFIG_LOCATION (or JUNIE_PROXY_CONFIG) through MDM",
      "only the Junie CLI (TUI, -p, ACP) runs hooks; the JetBrains Junie IDE plugin is not governed",
      "under ACP only SessionStart, PreToolUse and SessionEnd fire (no prompt or output DLP); UserPromptSubmit fires only in the interactive TUI",
      "PermissionRequest is never wired (exit 0 there auto-approves Junie's prompt); a CAGIS handler found on it is removed on the next install",
      "MCP tool names on tool events are undocumented: org rules written for mcp__<server>__<tool> match only if Junie reports that form; any other name is gated under its raw name with the whole input scanned",
      "the Edit / Read / powershell input fields and the apply_patch body format are undocumented: a call CAGIS cannot fully read (no command, no file path, no file header) is denied",
      "tool events carry no documented session id: the chain trail and token vault are keyed on the working directory, so concurrent Junie sessions in one project share them",
      "the prompt and output hooks are best-effort: a crash or timeout there leaves the prompt or tool output unchanged",
    ]),
    minVersion: "a Junie CLI with hooks (hooks docs dated 2026-12-15; no minimum version is published)",
    capture: 'Add to ~/.junie/config.json: {"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"cagis hook capture --agent junie --event PreToolUse"}]}],"PostToolUse":[{"hooks":[{"type":"command","command":"cagis hook capture --agent junie --event PostToolUse"}]}],"SessionEnd":[{"hooks":[{"type":"command","command":"cagis hook capture --agent junie --event SessionEnd"}]}]}}',
  }),
});
