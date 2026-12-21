// agent-cline.mjs — the Cline adapter (DESIGN §2.2). Checked against the cline/cline source (VS Code extension
// v4 under apps/vscode, the SDK/CLI under sdk/packages/core) and docs.cline.bot; payloads are pinned by the
// synthetic-from-docs fixtures in fixtures/agents/cline (see its README for the source of every fact).
//
// Cline's hook contract: one executable file per event, named after the event, in a hooks directory. It gets
// the event JSON on stdin and answers {cancel, contextModification?, errorMessage?} on stdout. cancel:true
// STOPS THE WHOLE TASK (there is no per-call deny and no approval prompt); anything Cline cannot parse, a
// crash, a timeout (30 s extension / 120 s CLI) all FAIL OPEN — the tool runs.
//
//   toCanonical  run_commands / execute_command → Bash {command} (several commands one per line; structured
//                {command, args} rendered with POSIX quoting); editor → Edit {file_path, old_string, new_string}
//                (Write when it has neither old_text nor insert_line — null / "null" count as absent — since it
//                then creates/overwrites); write_to_file / new_rule → Write; replace_in_file → Edit (the
//                SEARCH/REPLACE diff in new_string); apply_patch → MultiEdit (one edit per file section, every path
//                on its own line; no patch text is a problem); read_files / read_file → Read; search_codebase /
//                search_files → Grep; fetch_web_content / web_fetch → WebFetch (several URLs in one call is a
//                problem); skills / use_skill → Skill; sub-agent launches (spawn_agent, team_spawn_teammate,
//                team_run_task, subagent_<name>, use_subagents, use_subagent_<name>) → Task; use_mcp_tool and the
//                SDK's `server__tool` MCP names → mcp__<server>__<tool> (a name Cline shortened is a problem).
//                Anything else keeps its raw name and input. Relative paths are resolved against
//                workspaceRoots[0] — and, for a CLI payload, also against the session cwd when it lies below that
//                root (see parse). What it cannot fully read carries a `problem`, which the gate never
//                auto-allows (and on Cline, never-allowed means the task is cancelled).
//   render       approval: allow → {"cancel":false}; anything else → {"cancel":true,"errorMessage":<reason>}.
//                prompt: block → cancel; else {"cancel":false}. Every other hook → {"cancel":false}.
//   wire         a small POSIX sh wrapper per event in ~/Documents/Cline/Hooks (read by the extension on macOS
//                and by the CLI everywhere; on Linux also the extension's XDG Documents folder): PreToolUse →
//                `hook approval` (a missing/garbled answer becomes a block — fail closed), UserPromptSubmit →
//                `hook prompt` (best-effort), TaskStart → `hook inventory` (detached). Never overwrites a hook
//                file that is not CAGIS's; refuses instead. A hand-edited CAGIS wrapper is backed up before it is
//                replaced. Windows (Cline's <Event>.ps1 hooks) is not wired yet.
//   unwire       removes only the CAGIS wrappers (a hand-edited one is backed up first).
//   detect       installed = `cline` on PATH, ~/.cline / $CLINE_DIR, the VS Code-family extension storage, or the
//                extension's Documents/Cline rules folders; governed = every hooks dir has a CAGIS gate Cline
//                will run and that can start, and Cline's Enable Hooks setting is not off.
// No sniff: Cline only runs the files in its own hooks directories, so a hook wired for another agent never
// receives a Cline payload. Pure module: nothing runs at import time; never imports agent-registry.mjs.

import {
  existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync, statSync, accessSync, copyFileSync, unlinkSync,
  constants as fsConstants,
} from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { randomBytes } from "node:crypto";
import { stableSessionId, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, detectPresence } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";

const ID = "cline";
const LABEL = "Cline";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const MAX_MESSAGE = 2000;

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const isEmpty = (v) => v === undefined || v === null || v === "" || (isPlainObject(v) && !Object.keys(v).length) || (Array.isArray(v) && !v.length);
const pathApi = (platform) => (platform === "win32" ? win32 : posix);

// ---- canonical tools -------------------------------------------------------------------------------

// The VS Code extension forwards tool parameters as a string record (toStringRecord: every non-string value
// JSON-stringified); the SDK/CLI passes the model's raw input. Structured fields are decoded either way.
function decoded(v) {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!t.startsWith("[") && !t.startsWith("{")) return v;
  const parsed = parseJsonSafe(t, undefined);
  return Array.isArray(parsed) || isPlainObject(parsed) ? parsed : v;
}

// A nullable optional the model sent as null: raw null (SDK/CLI), or "null" once the extension's toStringRecord
// has JSON-stringified it. (A literal "null" is read as absent too — for editor that can only turn an Edit into
// the stricter Write.)
const absent = (v) => v === undefined || v === null || v === "null";

const flavour = (p) => (/^[A-Za-z]:[\\/]|^\\\\/.test(p) ? win32 : posix);
// Anchor a tool's relative path on a cwd, so path rules see /repo/.env, not .env.
function resolvePath(p, cwd) {
  if (!cwd || typeof p !== "string" || p === "") return p;
  const api = flavour(cwd);
  return api.isAbsolute(cwd) ? api.resolve(cwd, p) : p;
}
// …on EVERY candidate cwd (see parse): one line per distinct result, so a path rule must hold for each.
function resolvePaths(p, roots) {
  if (typeof p !== "string" || p === "" || !roots.length) return [p];
  return [...new Set(roots.map((r) => resolvePath(p, r)))];
}
const anchored = (p, roots) => resolvePaths(p, roots).join("\n");

// v3 file tools read `path || absolutePath`; v4 read_files also accepts file_path / filePath.
const pathOf = (o) => (isPlainObject(o) ? [o.path, o.file_path, o.filePath, o.absolutePath].find((x) => typeof x === "string" && x !== "") : undefined);
const cannot = (name, why) => `could not read this ${name} call: ${why}`;

// Shell: a bare string, a list, {commands: …}, {command[, args]} or {cmd}. Structured args are POSIX-quoted
// (what the gate's rules and threat scan see is what a shell would run).
const SAFE_ARG = /^[A-Za-z0-9_@%+=:,./-]+$/;
const quoteArg = (a) => (SAFE_ARG.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
function commandEntry(e) {
  if (typeof e === "string") return e;
  if (!isPlainObject(e) || typeof e.command !== "string") return null;
  const args = decoded(e.args);
  if (absent(args)) return e.command;
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string" || typeof a === "number")) return null;
  return [e.command, ...args.map((a) => quoteArg(String(a)))].join(" ");
}
function shellCall(name, input) {
  const v = decoded(input);
  let entries = [];
  if (typeof v === "string") entries = [v];
  else if (Array.isArray(v)) entries = v;
  else if (isPlainObject(v)) {
    if ("commands" in v) {
      const c = decoded(v.commands);
      entries = Array.isArray(c) ? c : typeof c === "string" || isPlainObject(c) ? [c] : [];
    } else if ("command" in v) entries = [v];
    else if (typeof v.cmd === "string") entries = [v.cmd];
  }
  const ok = [];
  let bad = false;
  for (const e of entries) { const c = commandEntry(e); if (c === null) bad = true; else ok.push(c); }
  const none = !ok.some((c) => c.trim());
  if (!bad && !none) return { toolName: "Bash", toolInput: { command: ok.join("\n") } };
  // Keep every byte visible to the rules and DLP, and never auto-allow what could not be read.
  const command = [...ok, isEmpty(input) ? "" : safeJson(input)].filter(Boolean).join("\n");
  return { toolName: "Bash", toolInput: { command }, problem: cannot(name, bad ? "a command entry is not a string or {command, args}" : "no command") };
}

// editor {path, old_text?, new_text, insert_line?}: Cline treats a null old_text / insert_line as omitted (OpenAI
// strict mode always sends them), so only a real value makes it an Edit; otherwise it creates the file → Write.
function editorCall(name, input, roots) {
  const v = isPlainObject(input) ? input : {};
  const p = pathOf(v);
  const file_path = p ? anchored(p, roots) : "";
  const newText = str(v.new_text);
  let out;
  if (!absent(v.insert_line) && v.insert_line !== "") out = { toolName: "Edit", toolInput: { file_path, old_string: "", new_string: newText } };
  else if (typeof v.old_text === "string" && !absent(v.old_text)) out = { toolName: "Edit", toolInput: { file_path, old_string: v.old_text, new_string: newText } };
  else out = { toolName: "Write", toolInput: { file_path, content: newText } }; // creates (or overwrites) the file
  return p ? out : { ...out, problem: cannot(name, "no file path") };
}

// v3: write_to_file and new_rule {path, content} write a whole file (new_rule a .clinerules rule); replace_in_file
// {path, diff} edits one. All three run through Cline's one WriteToFileToolHandler.
function fileCall(name, input, roots) {
  const v = isPlainObject(input) ? input : {};
  const p = pathOf(v);
  const file_path = p ? anchored(p, roots) : "";
  const out = name === "replace_in_file"
    ? { toolName: "Edit", toolInput: { file_path, old_string: "", new_string: str(v.diff) } }
    : { toolName: "Write", toolInput: { file_path, content: str(v.content) } };
  return p ? out : { ...out, problem: cannot(name, "no file path") };
}

// apply_patch: *** Begin Patch / *** Add File: p / *** Update File: p [*** Move to: q] / *** Delete File: p /
// *** End Patch. Headers are matched on the trimmed line (any indentation — the superset: an extra path can
// only make the gate stricter); a header-like line it cannot read, a header without a path, a control
// character in a path, or a non-empty patch with no file section is a problem.
const HEADERS = Object.freeze(["*** Add File:", "*** Delete File:", "*** Update File:"]);
const MOVE_TO = "*** Move to:";
const HEADERISH = /^\*{2,}\s*(?:(?:add|delete|update)\s*file|move\s*to)\s*:/i;
const PATH_CONTROL = /[\x00-\x08\x0a-\x1f\x7f\u0085\u2028\u2029]/;
function patchText(input) {
  if (typeof input === "string") return input;
  if (isPlainObject(input)) for (const k of ["input", "patch", "command"]) if (typeof input[k] === "string") return input[k];
  return isEmpty(input) ? "" : safeJson(input);
}
function splitPatch(text) {
  const sections = [];
  const problems = [];
  let cur = null;
  const addPath = (raw) => {
    const path = raw.trim();
    if (PATH_CONTROL.test(path)) problems.push("a file path contains a control character");
    else if (!path) problems.push("a file header names no path");
    else cur.paths.push(path);
  };
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const probe = line.trim();
    const header = HEADERS.find((m) => probe.startsWith(m));
    if (header) {
      cur = { paths: [], lines: [line] };
      sections.push(cur);
      addPath(probe.slice(header.length));
      continue;
    }
    if (probe === "*** End Patch") { cur = null; continue; }
    if (probe === "*** Begin Patch") continue;
    if (cur && probe.startsWith(MOVE_TO)) { addPath(probe.slice(MOVE_TO.length)); cur.lines.push(line); continue; }
    if (HEADERISH.test(probe)) problems.push(`a header-like line Cline may read differently (${JSON.stringify(probe.slice(0, 40))})`);
    if (cur) cur.lines.push(line);
  }
  for (const s of sections) while (s.lines.length > 1 && s.lines[s.lines.length - 1] === "") s.lines.pop();
  if (!sections.length && text.trim()) problems.push("no file section (*** Add/Update/Delete File: <path>) in the patch text");
  return { sections, problem: problems[0] ?? null };
}
// No patch text at all is never "a patch that touches nothing": the extension's toStringRecord turns the bare-
// string form (ApplyPatchInputUnionSchema allows it, and Cline executes it) into {} — the patch is out of sight.
const NO_PATCH = "could not fully read this apply_patch: no patch text (the Cline VS Code extension drops a patch the model sent as a bare string)";
function patchCall(input, roots) {
  const text = patchText(input);
  if (!text.trim()) return { toolName: "MultiEdit", toolInput: { file_path: "", edits: [{ old_string: "", new_string: "" }] }, problem: NO_PATCH };
  const { sections, problem } = splitPatch(text);
  const toolInput = sections.length
    ? { file_path: [...new Set(sections.flatMap((s) => s.paths.flatMap((p) => resolvePaths(p, roots))))].join("\n"), edits: sections.map((s) => ({ old_string: "", new_string: s.lines.join("\n") })) }
    : { file_path: "", edits: [{ old_string: "", new_string: text }] };
  return problem ? { toolName: "MultiEdit", toolInput, problem: `could not fully read this apply_patch: ${problem}` } : { toolName: "MultiEdit", toolInput };
}

// read_files: {files: [{path, start_line?, end_line?} | string]}, {file_paths}, {paths}, one request, a list,
// or a bare string (each possibly JSON-stringified by the extension).
function readCall(name, input, roots) {
  const paths = [];
  let bad = false;
  const item = (x) => {
    const v = decoded(x);
    if (typeof v === "string") { if (v) paths.push(v); else bad = true; }
    else if (Array.isArray(v)) v.forEach(item);
    else if (isPlainObject(v)) { const p = pathOf(v); if (p) paths.push(p); else bad = true; }
    else bad = true;
  };
  const v = decoded(input);
  const keys = isPlainObject(v) ? ["files", "file_paths", "paths"].filter((k) => k in v) : [];
  if (keys.length) for (const k of keys) item(v[k]);
  else item(v);
  const toolInput = { file_path: paths.flatMap((p) => resolvePaths(p, roots)).join("\n") };
  if (!paths.length) return { toolName: "Read", toolInput, problem: cannot(name, "no file path") };
  return bad ? { toolName: "Read", toolInput, problem: cannot(name, "an entry names no file path") } : { toolName: "Read", toolInput };
}

function searchCall(name, input, roots) {
  const v = decoded(input);
  if (name === "search_files") {
    const o = isPlainObject(v) ? v : {};
    const toolInput = { pattern: str(o.regex) };
    if (str(o.path)) toolInput.path = anchored(o.path, roots);
    if (str(o.file_pattern)) toolInput.glob = o.file_pattern;
    return toolInput.pattern ? { toolName: "Grep", toolInput } : { toolName: "Grep", toolInput, problem: cannot(name, "no search query") };
  }
  const q = isPlainObject(v) ? decoded(v.queries ?? v.query) : v;
  const list = Array.isArray(q) ? q : [q];
  const queries = list.filter((x) => typeof x === "string" && x !== "");
  const toolInput = { pattern: queries.join("\n") };
  if (!queries.length || queries.length < list.length) return { toolName: "Grep", toolInput, problem: cannot(name, "no search query (or one that is not text)") };
  return { toolName: "Grep", toolInput };
}

// One URL per call: the gate evaluates WebFetch on input.url, so an allow rule anchored on one host must not
// carry a second URL along with it.
function fetchCall(name, input) {
  const v = decoded(input);
  let reqs;
  if (name === "web_fetch") reqs = [isPlainObject(v) ? v : { url: v }];
  else {
    const r = isPlainObject(v) ? decoded(v.requests) : v;
    reqs = Array.isArray(r) ? r : r === undefined || r === null ? [] : [r];
  }
  const items = reqs.map((r) => (isPlainObject(r) ? { url: str(r.url), prompt: str(r.prompt) } : { url: str(r), prompt: "" }));
  const toolInput = { url: items.map((i) => i.url).filter(Boolean).join("\n"), prompt: items.map((i) => i.prompt).filter(Boolean).join("\n") };
  if (!items.length || items.some((i) => !i.url)) return { toolName: "WebFetch", toolInput, problem: cannot(name, "a request names no URL") };
  if (items.length > 1) return { toolName: "WebFetch", toolInput, problem: `this ${name} call fetches ${items.length} URLs at once — CAGIS evaluates one URL per call` };
  return { toolName: "WebFetch", toolInput };
}

function skillCall(name, input) {
  const v = decoded(input);
  const o = isPlainObject(v) ? v : {};
  const skill = [o.skill, o.skill_name, o.name].find((x) => typeof x === "string" && x !== "") ?? "";
  const args = absent(o.args) ? "" : typeof o.args === "string" ? o.args : safeJson(o.args); // args is nullable
  const out = { toolName: "Skill", toolInput: { skill, args } };
  return skill ? out : { ...out, problem: cannot(name, "no skill name") };
}

function mcpArgs(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "string") return input;
  const v = parseJsonSafe(input, undefined);
  return isPlainObject(v) ? v : { input };
}

// v3 extension: use_mcp_tool {server_name, tool_name, arguments: "<JSON object>"}.
function useMcpTool(input) {
  const o = isPlainObject(input) ? input : {};
  const server = str(o.server_name);
  const tool = str(o.tool_name);
  if (!server || !tool || server.includes("__")) return { toolName: "use_mcp_tool", toolInput: input ?? {}, problem: cannot("use_mcp_tool", "no usable server_name / tool_name") };
  let args = o.arguments;
  let bad = false;
  if (typeof args === "string") {
    const parsed = parseJsonSafe(args, undefined);
    if (isPlainObject(parsed)) args = parsed;
    else if (args.trim()) { bad = true; args = { arguments: args }; } else args = {};
  } else if (args === undefined || args === null) args = {};
  else if (!isPlainObject(args)) { bad = true; args = { arguments: args }; }
  const out = { toolName: `mcp__${server}__${tool}`, toolInput: args };
  return bad ? { ...out, problem: cannot("use_mcp_tool", "its arguments are not a JSON object") } : out;
}

// SDK/CLI: MCP tools reach hooks as `${server}__${tool}` — unless that was not [A-Za-z0-9_-]{1,64}, in which
// case Cline sanitized and truncated it and appended `_<8 hex of sha1>`: the server/tool split is then a guess.
const HASHED = /_[0-9a-f]{8}$/;
function sdkMcp(name, input) {
  const i = name.indexOf("__");
  const server = name.slice(0, i);
  const tool = name.slice(i + 2);
  const out = { toolName: `mcp__${name}`, toolInput: mcpArgs(input) };
  if (!server || !tool || tool.includes("__")) return { ...out, problem: `the MCP tool name ${JSON.stringify(name)} is ambiguous — CAGIS cannot tell its server from its tool` };
  if (HASHED.test(name)) return { ...out, problem: shortened(name) };
  return out;
}

function shortened(name) {
  return `the tool name ${JSON.stringify(name)} looks like an MCP tool name Cline shortened or sanitized (…_<8 hex> tail) — its server and tool cannot be read`;
}

// Sub-agent launches → Task {description, prompt, subagent_type} (description is the gate's subject; prompt keeps
// every instruction scannable). SDK/CLI: spawn_agent {systemPrompt, task}, team_spawn_teammate {agentId,
// rolePrompt}, team_run_task {agentId, task}, configured agents subagent_<name> {prompt}. v3 extension:
// use_subagents {prompt_1…prompt_5} and configured use_subagent_<name> {prompt}. Cline trims the prompts.
const SUBAGENT_PREFIXES = Object.freeze(["use_subagent_", "subagent_"]);
const PROMPT_KEYS = Object.freeze(["prompt", "prompt_1", "prompt_2", "prompt_3", "prompt_4", "prompt_5"]);
const trimmed = (v) => (typeof v === "string" ? v.trim() : "");
function taskCall(name, input) {
  const v = isPlainObject(input) ? input : {};
  const prefix = SUBAGENT_PREFIXES.find((p) => name.startsWith(p));
  let texts, type = name, agent = true, extra = "";
  if (name === "spawn_agent") { texts = [trimmed(v.task)]; extra = trimmed(v.systemPrompt); }
  else if (name === "use_subagents") texts = PROMPT_KEYS.map((k) => trimmed(v[k]));
  else if (name === "team_spawn_teammate") { texts = [trimmed(v.rolePrompt)]; type = trimmed(v.agentId); agent = !!type; }
  else if (name === "team_run_task") { texts = [trimmed(v.task)]; type = trimmed(v.agentId); agent = !!type; }
  else { texts = [trimmed(v.prompt) || trimmed(v.prompt_1)]; type = name.slice(prefix.length); }
  const said = texts.filter(Boolean);
  const description = said.join("\n");
  const prompt = [extra, said.join("\n\n")].filter(Boolean).join("\n\n");
  const toolInput = { description, prompt: prompt || (isEmpty(input) ? "" : safeJson(input)), subagent_type: type };
  if (!said.length) return { toolName: "Task", toolInput, problem: cannot(name, "no task text for the sub-agent") };
  if (!agent) return { toolName: "Task", toolInput, problem: cannot(name, "no sub-agent id") };
  if (prefix && HASHED.test(name)) return { toolName: "Task", toolInput, problem: `the tool name ${JSON.stringify(name)} may be a configured sub-agent or an MCP tool name Cline shortened (…_<8 hex> tail) — CAGIS cannot tell which` };
  return { toolName: "Task", toolInput };
}

const TOOLS = Object.freeze({
  run_commands: (n, i) => shellCall(n, i),
  execute_command: (n, i) => shellCall(n, i),
  editor: (n, i, roots) => editorCall(n, i, roots),
  write_to_file: (n, i, roots) => fileCall(n, i, roots),
  new_rule: (n, i, roots) => fileCall(n, i, roots),
  replace_in_file: (n, i, roots) => fileCall(n, i, roots),
  apply_patch: (n, i, roots) => patchCall(i, roots),
  read_files: (n, i, roots) => readCall(n, i, roots),
  read_file: (n, i, roots) => readCall(n, i, roots),
  search_codebase: (n, i, roots) => searchCall(n, i, roots),
  search_files: (n, i, roots) => searchCall(n, i, roots),
  fetch_web_content: (n, i) => fetchCall(n, i),
  web_fetch: (n, i) => fetchCall(n, i),
  skills: (n, i) => skillCall(n, i),
  use_skill: (n, i) => skillCall(n, i),
  use_mcp_tool: (n, i) => useMcpTool(i),
  spawn_agent: (n, i) => taskCall(n, i),
  use_subagents: (n, i) => taskCall(n, i),
  team_spawn_teammate: (n, i) => taskCall(n, i),
  team_run_task: (n, i) => taskCall(n, i),
});

// `cwd` (optional: one path, or several candidates) anchors relative paths. Total: never throws, never returns
// an empty tool name.
function toCanonical(rawName, rawInput, cwd = null) {
  if (rawName === undefined || rawName === null || rawName === "") return { toolName: "unknown", toolInput: rawInput ?? {}, problem: "the tool call has no tool name" };
  if (typeof rawName !== "string") {
    const shown = safeJson(rawName).slice(0, 64) || "unknown";
    return { toolName: shown, toolInput: rawInput ?? {}, problem: `the tool name is not a string (${shown})` };
  }
  const roots = (Array.isArray(cwd) ? cwd : [cwd]).filter((r) => typeof r === "string" && r !== "");
  try {
    if (Object.hasOwn(TOOLS, rawName)) return TOOLS[rawName](rawName, rawInput, roots);
    if (SUBAGENT_PREFIXES.some((p) => rawName.startsWith(p) && rawName.length > p.length)) return taskCall(rawName, rawInput);
    // Cline never prefixes mcp__ itself (MCP tools are `${server}__${tool}`): an mcp__ name is a server called
    // "mcp", so it goes through the same split — mcp__mcp__<tool>, or a problem when the rest splits again.
    if (rawName.includes("__")) return sdkMcp(rawName, rawInput);
    // A server name so long that truncation cut the __ away still ends in the hash (or is the hash fallback).
    if (HASHED.test(rawName) || rawName.startsWith("mcp_tool_")) return { toolName: rawName, toolInput: mcpArgs(rawInput), problem: shortened(rawName) };
  } catch {
    return { toolName: rawName, toolInput: rawInput ?? {}, problem: "the Cline adapter could not interpret this tool call" };
  }
  return { toolName: rawName, toolInput: rawInput ?? {} };
}

// ---- parse -----------------------------------------------------------------------------------------

function workspaceRoot(roots) {
  for (const r of Array.isArray(roots) ? roots : []) {
    if (typeof r === "string" && r) return r;
    if (isPlainObject(r) && typeof r.path === "string" && r.path) return r.path;
  }
  return null;
}
function responseText(v) {
  if (v === undefined || v === null) return null;
  return typeof v === "string" ? v : safeJson(v);
}
const named = (n) => n !== undefined && n !== null && n !== "";

const currentDir = () => { try { return process.cwd(); } catch { return null; } }; // deliberate: a deleted cwd
// Is `dir` strictly below `root` (both absolute, same path flavour)?
function below(dir, root) {
  if (typeof dir !== "string" || !dir || typeof root !== "string" || !root) return false;
  const api = flavour(root);
  if (!api.isAbsolute(root) || !api.isAbsolute(dir)) return false;
  const rel = api.relative(root, dir);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${api.sep}`) && !api.isAbsolute(rel);
}

// Both payload shapes: the SDK/CLI's raw tool_call {id, name, input} (+ a mapParams'd preToolUse), and the VS
// Code extension's preToolUse/postToolUse {toolName, parameters}. Session: the SDK root session (shared by
// sub-agents), else the task id.
// Relative paths: the extension's tools and hooks both work from the workspace root (workspaceRoots[0]). The CLI
// reports the git toplevel there, but its tools resolve against the session cwd — which is where it runs its
// hooks, i.e. this process's cwd. When that cwd lies below the root, a relative path is resolved against both.
// `opts.processCwd` overrides process.cwd() (tests).
function parse(hook, payload, opts) {
  const p = isPlainObject(payload) ? payload : {};
  const call = isPlainObject(p.tool_call) ? p.tool_call : null;
  const post = isPlainObject(p.postToolUse) ? p.postToolUse : null;
  const native = isPlainObject(p.preToolUse) ? p.preToolUse : post ?? {};
  const cwd = workspaceRoot(p.workspaceRoots);
  const roots = [cwd];
  if (call) {
    const here = isPlainObject(opts) && "processCwd" in opts ? opts.processCwd : currentDir();
    if (below(here, cwd)) roots.push(flavour(cwd).normalize(here));
  }
  const callName = call ? call.name : undefined;
  const nativeName = native.toolName;
  const rawToolName = named(callName) ? callName : named(nativeName) ? nativeName : null;
  const rawToolInput = call && "input" in call ? call.input : "parameters" in native ? native.parameters : null;

  const canon = rawToolName === null ? { toolName: "unknown", toolInput: rawToolInput ?? {} } : toCanonical(rawToolName, rawToolInput, roots);
  let problem = canon.problem ?? null;
  if (rawToolName === null && hook === "approval") problem = "the Cline hook payload names no tool";
  if (typeof callName === "string" && typeof nativeName === "string" && callName && nativeName && callName !== nativeName) {
    problem = `the Cline hook payload names two different tools (${JSON.stringify(callName)} and ${JSON.stringify(nativeName)})`;
  }

  const ctx = isPlainObject(p.sessionContext) ? p.sessionContext : {};
  const own = typeof ctx.rootSessionId === "string" && ctx.rootSessionId.trim() ? ctx.rootSessionId : p.taskId;
  const response = post && "result" in post ? post.result : p.tool_result ?? null;
  const prompt = isPlainObject(p.userPromptSubmit) && typeof p.userPromptSubmit.prompt === "string" ? p.userPromptSubmit.prompt : null;
  return {
    agent: ID, hook,
    sessionId: stableSessionId({ sessionId: own, cwd }),
    cwd,
    toolName: canon.toolName,
    toolInput: canon.toolInput ?? {},
    rawToolName, rawToolInput,
    prompt,
    toolResponse: response ?? null,
    toolResponseText: responseText(response),
    isError: post?.success === false,
    transcriptPath: null,
    raw: payload,
    ...(problem ? { parseProblem: problem } : {}),
  };
}

// ---- render ----------------------------------------------------------------------------------------

const control = (o) => ({ stdout: JSON.stringify(o), stderr: "", exitCode: 0 });
const NO_OBJECTION = '{"cancel":false}';
const message = (v, dflt) => str(v).trim().slice(0, MAX_MESSAGE) || dflt;

// Cline validates the answer by hand ({cancel: boolean, errorMessage?: string}); an invalid one fails open, so
// only these two shapes are ever printed. Exit 0: valid JSON is honoured whatever the exit code.
function render(hook, result) {
  const r = isPlainObject(result) ? result : {};
  if (hook === "approval") {
    if (r.decision === "allow") return control({ cancel: false });
    return control({ cancel: true, errorMessage: message(r.reason, DEFAULT_DENY) }); // not an allow → block (fail closed)
  }
  if (hook === "prompt" && r.block === true) return control({ cancel: true, errorMessage: message(r.reason, DEFAULT_PROMPT_BLOCK) });
  return control({ cancel: false });
}

// ---- the hook wrappers -----------------------------------------------------------------------------

// [Cline event file, CAGIS hook]. Not wired: PostToolUse (Cline cannot replace a tool's output),
// TaskComplete/TaskCancel (they fire mid-conversation; wiping the session state there would lose it).
const EVENTS = Object.freeze([["PreToolUse", "approval"], ["UserPromptSubmit", "prompt"], ["TaskStart", "inventory"]]);
const MARKER_RE = /^# cagis-managed: cline\b/m;
const CMD_RE = /^cagis_hook\(\) \{ (.*); \}$/m;
const FAIL_CLOSED = JSON.stringify({
  cancel: true,
  errorMessage: "CAGIS: the approval gate did not answer — this tool call is blocked (fail closed). Run `cagis agents` to check the Cline wiring, or `cagis install --agent cline` to repair it.",
});

const commandIn = (text) => (String(text).match(CMD_RE) || [])[1] ?? null;
// A wrapper CAGIS wrote: its marker line AND a CAGIS hook command. Anything else is the user's.
const isOurs = (text) => typeof text === "string" && MARKER_RE.test(text) && isCagisCommand(commandIn(text));

// The command runs inside cagis_hook() so detect/unwire read it back from one line. The gate and the prompt
// hook pass on only their LAST stdout line, and only when it is Cline's shape (`{"cancel":…}`): no answer —
// node gone, cagis-bin missing, a crash, an older CAGIS answering in another agent's format — becomes a block
// for the gate (fail closed) and a no-objection for the prompt (best-effort). TaskStart runs the sync detached.
function wrapperText(event, hook, command) {
  const head = [
    "#!/bin/sh",
    `# cagis-managed: cline ${event} → cagis hook ${hook}`,
    "# Written by `cagis install --agent cline` (`cagis unwire cline` removes it); local edits are replaced on re-install.",
    `cagis_hook() { ${command}; }`,
  ];
  const body = hook === "inventory"
    ? [
      "# Best-effort sync (self-update, policy caches), detached: the task never waits for it.",
      "cagis_hook </dev/null >/dev/null 2>&1 &",
      "cat >/dev/null 2>&1",
      `printf '%s\\n' '${NO_OBJECTION}'`,
    ]
    : [
      "out=$(cagis_hook)",
      "nl='",
      "'",
      'last=${out##*"$nl"}',
      "case $last in",
      `  '{"cancel":'*'}') printf '%s\\n' "$last"; exit 0 ;;`,
      "esac",
      hook === "approval"
        ? "# No answer in Cline's format: block the tool call (fail closed)."
        : "# No answer: let the prompt through (prompt DLP is best-effort).",
      `printf '%s\\n' '${hook === "approval" ? FAIL_CLOSED : NO_OBJECTION}'`,
    ];
  return [...head, ...body, ""].join("\n");
}

// ---- hook directories ------------------------------------------------------------------------------

function onPath(bin, env, exists) {
  const dirs = String((isPlainObject(env) && env.PATH) || "").split(":").filter((d) => d && posix.isAbsolute(d));
  return dirs.some((d) => { try { return exists(posix.join(d, bin)) === true; } catch { return false; } });
}

// The VS Code extension's Documents folder on Linux: `xdg-user-dir DOCUMENTS` when that tool is on PATH (it
// sources ${XDG_CONFIG_HOME:-~/.config}/user-dirs.dirs and prints XDG_DOCUMENTS_DIR, else bare $HOME), else
// ~/Documents. `force` reads the XDG answer even without the tool (unwire cleans up after it was removed).
function linuxDocuments({ home, env, exists, readText, force = false }) {
  if (!force && !onPath("xdg-user-dir", env, exists)) return posix.join(home, "Documents");
  const e = isPlainObject(env) ? env : {};
  const config = str(e.XDG_CONFIG_HOME).trim() || posix.join(home, ".config");
  let text = "";
  try { const t = readText(posix.join(config, "user-dirs.dirs")); text = typeof t === "string" ? t : ""; } catch { text = ""; }
  let value = null;
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*XDG_DOCUMENTS_DIR\s*=\s*"?([^"]*)"?\s*$/);
    if (m) value = m[1];
  }
  if (value === null) value = str(e.XDG_DOCUMENTS_DIR) || null;
  if (value) {
    const abs = value.replace(/^\$\{HOME\}|^\$HOME/, home);
    if (posix.isAbsolute(abs)) return posix.normalize(abs);
  }
  return home;
}

// Where Cline reads global hooks: ~/Documents/Cline/Hooks — the CLI always (plain HOME/Documents), the
// extension on macOS and on Linux without xdg-user-dir — plus, on Linux, the extension's XDG Documents dir.
// Not ~/.cline/hooks: the CLI reads both dirs, so wiring both would run the gate twice.
function hookDirs({ home, env, platform, exists, readText }) {
  const p = pathApi(platform);
  const sdk = p.join(home, "Documents", "Cline", "Hooks");
  if (platform !== "linux") return [sdk];
  const ext = posix.join(linuxDocuments({ home, env, exists, readText }), "Cline", "Hooks");
  return ext === sdk ? [sdk] : [ext, sdk];
}
// Every dir CAGIS may have wired (for unwire and userWired), whatever the machine looks like today.
function candidateDirs(ctx) {
  const p = pathApi(ctx.platform);
  const dirs = [...hookDirs(ctx), p.join(ctx.home, "Documents", "Cline", "Hooks")];
  if (ctx.platform === "linux") dirs.push(posix.join(linuxDocuments({ ...ctx, force: true }), "Cline", "Hooks"), posix.join(ctx.home, "Cline", "Hooks"));
  return [...new Set(dirs)];
}

// ---- installation ----------------------------------------------------------------------------------

const EXTENSION_ID = "saoudrizwan.claude-dev";
const EDITORS = Object.freeze(["Code", "Code - Insiders", "VSCodium", "Cursor", "Windsurf"]);
const STORAGE_ROOT = { darwin: ["Library", "Application Support"], win32: ["AppData", "Roaming"] };

// Installed = `cline` on PATH, the CLI's data dir (~/.cline or $CLINE_DIR), the extension's globalStorage in a
// VS Code-family editor, or the Documents/Cline Rules/Workflows folders the extension creates. NOT
// Documents/Cline/Hooks: CAGIS creates that itself, so it would keep an uninstalled Cline "installed".
function clineInstalled({ home, env, platform, exists }) {
  const p = pathApi(platform);
  const root = STORAGE_ROOT[platform] ?? [".config"];
  const paths = [
    ".cline",
    ...EDITORS.map((ed) => p.join(...root, ed, "User", "globalStorage", EXTENSION_ID)),
    p.join("Documents", "Cline", "Rules"),
    p.join("Documents", "Cline", "Workflows"),
  ];
  const found = detectPresence({ home, exists, env: isPlainObject(env) ? env : {}, platform }, { paths, bins: ["cline"] });
  if (found.installed) return found;
  const dir = str(isPlainObject(env) ? env.CLINE_DIR : "").trim();
  const has = (x) => { try { return exists(x) === true; } catch { return false; } };
  if (dir && p.isAbsolute(dir) && has(dir)) return { installed: true, via: "CLINE_DIR" };
  return { installed: false, via: null };
}

// ---- wire ------------------------------------------------------------------------------------------

function notInstalled() {
  const e = new Error("Cline was not found (no `cline` on PATH, no ~/.cline or $CLINE_DIR, no Cline extension in a VS Code-family editor) — skipped. Install Cline, then re-run `cagis install --agent cline`.");
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}
const WINDOWS = "Cline runs <Event>.ps1 hooks on Windows, but CAGIS does not wire them yet (it wires Cline on macOS and Linux)";
function unsupported() {
  const e = new Error(`${WINDOWS} — not wired, so Cline is NOT governed on this machine.`);
  e.code = "CAGIS_AGENT_UNSUPPORTED";
  return e;
}

// The current file at `path`: absent, or a CAGIS wrapper. A directory, an unreadable file or the user's own
// hook is an error — wire() inspects every target before writing any, so a refusal writes nothing.
function inspect(path, event) {
  let st;
  try { st = statSync(path); } catch (e) {
    if (e?.code === "ENOENT") return { state: "absent", text: null, mode: 0 };
    throw new Error(`cannot inspect ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
  if (!st.isFile()) throw new Error(`${path} is not a regular file — left untouched. Move it aside, then re-run \`cagis install --agent cline\`.`);
  let text;
  try { text = readFileSync(path, "utf8"); } catch (e) {
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched. Fix its permissions, then re-run \`cagis install --agent cline\`.`);
  }
  if (!isOurs(text)) {
    throw new Error(`${path} already exists and is not a CAGIS hook — left untouched. Cline runs one ${event} file per hooks folder, so CAGIS will not replace yours: move it aside — e.g. into a project's .clinerules/hooks folder, which Cline runs alongside the global CAGIS hook — then re-run \`cagis install --agent cline\`.`);
  }
  return { state: "ours", text, mode: st.mode };
}

// A CAGIS-marked wrapper that is not exactly what CAGIS renders for its own command was edited by hand (or written
// by another CAGIS version): it may hold the user's logic, so it is backed up before it is replaced or removed —
// every time, to the first free <file>.pre-cagis[-N].bak, never over an older backup.
const pristine = (text, event, hook) => { const c = commandIn(text); return c !== null && text === wrapperText(event, hook, c); };
function freeBackup(path) {
  let b = `${path}.pre-cagis.bak`;
  for (let n = 2; existsSync(b); n++) b = `${path}.pre-cagis-${n}.bak`;
  return b;
}
function saveCopy(from, to) {
  copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
  chmodSync(to, 0o600);
}
const savedNote = (path, bak) => `${path} differed from the CAGIS wrapper (edited by hand, or written by another CAGIS version) — saved to ${bak} first`;

// A gate that cannot start blocks EVERY tool call (the wrapper fails closed): refuse to write one.
function validateCommand(command, exists) {
  const found = hookCommandPaths(command, "linux");
  if (!found || !isCagisCommand(command)) throw new Error(`internal error: unexpected hook command ${JSON.stringify(command)} — nothing written.`);
  const missing = (p) => { try { return exists(p) !== true; } catch { return true; } };
  const why = "refusing to wire a Cline gate that cannot start (it would block every tool call) — nothing written.";
  if (found.entry === null) { if (missing(found.runtime)) throw new Error(`the cagis binary ${found.runtime} does not exist — ${why}`); return; }
  if (missing(found.runtime)) throw new Error(`the node runtime ${found.runtime} does not exist — ${why}`);
  if (missing(found.entry)) throw new Error(`the CAGIS entry point ${found.entry} does not exist — ${why}`);
}

// Owner-only (rwx------: Cline needs it executable), via a temp file + rename so Cline never runs half a file.
function atomicWrite(path, text) {
  const tmp = `${path}.cagis-${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o700, flag: "wx" });
    chmodSync(tmp, 0o700); // the umask may have narrowed it
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* deliberate: the temp file may never have been created */ }
    throw new Error(`cannot write ${path} (${e?.code || e?.message || e}) — Cline is not fully wired; fix the cause, then re-run \`cagis install --agent cline\`.`);
  }
}

const WIRE_SUMMARY = "gate (deny-only — a block cancels the whole Cline task): every Cline tool — commands, file edits and patches, reads, searches, web fetches, sub-agent launches, MCP · prompt DLP · task-start sync";
const NEXT_STEPS = Object.freeze([
  "Start a new Cline task to apply. Hooks need Cline 3.36+ and are on by default (Settings → Features → Enable Hooks — the VS Code extension runs none while it is off); the Cline CLI runs none under --yolo.",
  "Cline cannot ask for approval: a CAGIS ask or deny CANCELS the whole task. Before rolling out, allow routine tools (Read, Grep, ask_question, submit_and_exit, plan_mode_respond) in your CAGIS policy.",
]);

// Wire the CAGIS wrappers into every hooks dir Cline reads. Throws, writing nothing, when Cline is not installed
// (CAGIS_AGENT_NOT_INSTALLED), on Windows (CAGIS_AGENT_UNSUPPORTED), when a target is not CAGIS's own, or when
// the gate it would write cannot start. Rewrites only what differs; backs a replaced wrapper up ONCE.
// Node mode never pins a node the next upgrade deletes (stableNodePath): the runtime CAGIS already wired while
// it still runs, else the package manager's stable PATH link, else the running node.
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync } = {}) {
  if (!clineInstalled({ home, env, platform, exists }).installed) throw notInstalled();
  if (platform === "win32") throw unsupported();
  const p = pathApi(platform);
  const dirs = hookDirs({ home, env, platform, exists, readText: readTextSafe });

  const targets = [];
  let wired = null;
  for (const dir of dirs) {
    for (const [event, hook] of EVENTS) {
      const path = p.join(dir, event);
      const cur = inspect(path, event);
      const was = cur.text ? hookCommandPaths(commandIn(cur.text), "linux") : null;
      if (!wired && was && was.entry) wired = was.runtime;
      targets.push({ dir, event, hook, path, cur });
    }
  }

  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing: wired });
  const command = (hook) => hookCommandLine({ hook, agentId: ID, cliDir: cliDir || p.join(home, ".cagis", "cli"), binaryPath, nodePath: runtime, platform });
  validateCommand(command("approval"), exists);
  for (const t of targets) {
    t.text = wrapperText(t.event, t.hook, command(t.hook));
    if (!isOurs(t.text) || commandIn(t.text) !== command(t.hook)) throw new Error(`internal error: the ${t.event} wrapper does not read back — nothing written.`);
  }

  let changed = false;
  const warnings = [];
  for (const t of targets) {
    if (t.cur.state === "ours" && t.cur.text === t.text) {
      if ((t.cur.mode & 0o777) !== 0o700) { chmodSync(t.path, 0o700); changed = true; }
      continue;
    }
    mkdirSync(t.dir, { recursive: true });
    if (t.cur.state === "ours") {
      if (!pristine(t.cur.text, t.event, t.hook)) { const bak = freeBackup(t.path); saveCopy(t.path, bak); warnings.push(savedNote(t.path, bak)); }
      else if (!existsSync(`${t.path}.pre-cagis.bak`)) saveCopy(t.path, `${t.path}.pre-cagis.bak`); // the replaced wrapper, once
    }
    atomicWrite(t.path, t.text);
    changed = true;
  }
  const backup = targets.map((t) => `${t.path}.pre-cagis.bak`).find((b) => existsSync(b)) ?? null;
  return {
    files: targets.map((t) => t.path), changed, backup, warnings, summary: WIRE_SUMMARY, nextSteps: [...NEXT_STEPS],
    hooksDirs: dirs, commands: { approval: command("approval"), prompt: command("prompt"), inventory: command("inventory") },
  };
}

function wirePlan({ command }) {
  return {
    files: EVENTS.map(([event]) => ({ path: `~/Documents/Cline/Hooks/${event}`, kind: "sh" })),
    hooks: Object.fromEntries(EVENTS.map(([event, hook]) => [event, command(hook)])),
  };
}

// Remove every CAGIS wrapper from every hooks dir CAGIS may have wired, and nothing else (the user's own hook
// files, a marked file whose command is not CAGIS's, the backups). A hand-edited wrapper is backed up first
// (`backups`). Works whether or not Cline is installed; creates nothing but those backups. Throws only on a file
// it cannot read (it may be the CAGIS gate).
function unwire({ home = homedir(), env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const p = pathApi(platform);
  const files = [];
  const backups = [];
  for (const dir of candidateDirs({ home, env, platform, exists, readText: readTextSafe })) {
    for (const [event, hook] of EVENTS) {
      const path = p.join(dir, event);
      let text;
      try {
        if (!statSync(path).isFile()) continue;
        text = readFileSync(path, "utf8");
      } catch (e) {
        if (e?.code === "ENOENT" || e?.code === "ENOTDIR") continue;
        throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched; if it is the CAGIS hook, remove it by hand.`);
      }
      if (!isOurs(text)) continue;
      if (!pristine(text, event, hook)) { const bak = freeBackup(path); saveCopy(path, bak); backups.push(bak); }
      unlinkSync(path);
      files.push(path);
    }
  }
  return { changed: files.length > 0, removed: files.length, files, backups };
}

// ---- detect ----------------------------------------------------------------------------------------

const realIsExecutable = (p) => { accessSync(p, fsConstants.X_OK); return statSync(p).isFile(); };

// Why a wired command cannot start, else null. Only absolute paths are checked.
function missingRuntime(command, has) {
  const found = hookCommandPaths(command, "linux");
  if (!found) return null;
  const gone = (x) => typeof x === "string" && posix.isAbsolute(x) && !/[$%]/.test(x) && !has(x);
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  return null;
}

const REWIRE = "re-run `cagis install --agent cline`";
const SIDE_HOOKS = Object.freeze([["UserPromptSubmit", "prompt DLP"], ["TaskStart", "the task-start sync"]]);

// The VS Code extension runs no hook while its Enable Hooks setting is off. It reads hooksEnabled from
// <CLINE_DATA_DIR | ($CLINE_DIR || ~/.cline)/data>/globalState.json as `value ?? true`, and treats a file it
// cannot parse as {} (on). The CLI does not consult it. Remote (organization) config can override the file.
function hooksSetting({ home, env, platform, has, read }) {
  const p = pathApi(platform);
  const dataDir = str(env.CLINE_DATA_DIR).trim() || p.join(str(env.CLINE_DIR).trim() || p.join(home, ".cline"), "data");
  const file = p.join(dataDir, "globalState.json");
  if (!has(file)) return { off: false, problem: null };
  const state = parseJsonSafe(read(file), undefined);
  if (!isPlainObject(state)) {
    return { off: false, problem: `could not read Cline's Enable Hooks setting in ${file} (not a JSON object) — Cline then falls back to its defaults (hooks on); check Settings → Features → Enable Hooks` };
  }
  if (state.hooksEnabled ?? true) return { off: false, problem: null };
  return { off: true, problem: `Cline's Enable Hooks setting is off (hooksEnabled in ${file}) — the Cline VS Code extension runs no hook, so it never reaches the CAGIS gate (the Cline CLI still does); turn it on in Settings → Features → Enable Hooks` };
}

function inspectWiring({ home, readText, exists, env, platform, isExecutable }) {
  const has = (p) => { try { return exists(p) === true; } catch { return false; } };
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  const runs = (p) => { try { return isExecutable(p) === true; } catch { return false; } };
  const p = pathApi(platform);
  const ctx = { home, env, platform, exists: has, readText: read };
  const userWired = candidateDirs(ctx).some((dir) => EVENTS.some(([event]) => isOurs(read(p.join(dir, event)))));
  if (!clineInstalled(ctx).installed) return { installed: false, governed: false, via: null, problems: [], userWired };
  if (platform === "win32") return { installed: true, governed: false, via: null, problems: [`${WINDOWS} — Cline is NOT governed on this machine.`], userWired };

  const problems = [];
  let governed = true;
  let via = null;
  for (const dir of hookDirs(ctx)) {
    const gate = p.join(dir, "PreToolUse");
    const text = read(gate);
    const fail = (why) => { problems.push(why); governed = false; };
    if (!text && !has(gate)) { fail(`no CAGIS gate in ${dir} — run \`cagis install --agent cline\``); continue; }
    if (!isOurs(text)) { fail(`${gate} is not a CAGIS hook — Cline runs it instead of the CAGIS gate; move it aside, then ${REWIRE}`); continue; }
    via = via || gate;
    const command = commandIn(text);
    if (!/\bhook\s+approval\b/.test(command) || !/--agent[\s=]cline\b/.test(command)) { fail(`${gate}: old CAGIS wiring — ${REWIRE} to update it`); continue; }
    if (!runs(gate)) { fail(`${gate} is not executable — the Cline extension skips it; ${REWIRE}`); continue; }
    const gone = missingRuntime(command, has);
    if (gone) { fail(`${gate}: wired, but ${gone} — the gate cannot start, so Cline cancels every tool call (fail closed); ${REWIRE}`); continue; }
    for (const [event, what] of SIDE_HOOKS) if (!isOurs(read(p.join(dir, event)))) problems.push(`${p.join(dir, event)}: ${what} is not wired — ${REWIRE}`);
  }
  const setting = hooksSetting({ home, env, platform, has, read });
  if (setting.problem) problems.push(setting.problem);
  if (setting.off) governed = false;
  return { installed: true, governed, via, problems, userWired };
}

function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform, isExecutable = realIsExecutable } = {}) {
  try {
    return inspectWiring({ home, readText, exists, env: isPlainObject(env) ? env : {}, platform, isExecutable });
  } catch (e) {
    // deliberate: detect is best-effort and never throws; an inspection failure is reported, never "governed"
    return { installed: false, governed: false, via: null, problems: [`could not inspect the Cline wiring (${e?.message || e})`], userWired: false };
  }
}

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    // channel json: only a valid {"cancel":true} blocks (the SDK ignores exit codes). Cline fixes the hook timeout
    // (30 s in the VS Code extension, 120 s in the CLI): the watchdog works to the shorter one.
    approval: Object.freeze({ ask: false, updatedInput: false, channel: "json", timeoutMs: 30000, readOnly: Object.freeze(["read_file", "read_files", "search_codebase", "search_files"]) }), // cancel:true is the only block, and it ends the task
    prompt: Object.freeze({ block: true }), // enforced by the VS Code extension; the CLI runs it detached
    output: null, // PostToolUse cannot replace a tool's output
  }),
  toCanonical,
  parse,
  render,
  wirePlan,
  wire,
  unwire,
  detect,
  docs: Object.freeze({
    coverage: "Global Cline hooks (~/Documents/Cline/Hooks, macOS/Linux): a PreToolUse gate on every Cline tool — commands, file edits and patches, reads, searches, web fetches, sub-agent launches, MCP tools — deny-only, where a block cancels the whole task; prompt DLP on UserPromptSubmit (enforced by the VS Code extension, report-only in the CLI); a task-start sync. No tool-output DLP.",
    limits: Object.freeze([
      "a deny — and every ask, which Cline cannot show — cancels the whole task, not just the tool call (Cline hooks have no per-call deny and no approval prompt)",
      "every tool reaches the gate, including reads, searches, ask_question and submit_and_exit. Native reads and searches (read_file / read_files → Read, search_codebase / search_files → Grep) are allowed without a policy call, as Claude Code never gates reads; under a default-ask policy any other tool ends the task — allow routine tools (ask_question, submit_and_exit, plan_mode_respond) in your CAGIS policy before rolling out",
      "Cline fails OPEN when a hook times out (30 s in the VS Code extension, 120 s in the CLI) or is killed — it runs the tool; a gate that cannot start, crashes or answers garbage is turned into a block by the CAGIS wrapper. The gate's own watchdog answers first: at the agent's timeout minus a safety margin it renders the CAGIS_FAIL_MODE decision (deny by default) — only a gate stuck in synchronous work, or one that never got to start, still reaches the agent's timeout (24 s here, under the extension's 30 s)",
      "the VS Code extension runs no hook while Cline's Enable Hooks setting is off (`cagis agents` reports it from ~/.cline/data/globalState.json, but not an organization's remote config), and the Cline CLI runs none under --yolo",
      "a workspace hook (.clinerules/hooks, .cline/hooks) runs alongside the CAGIS gate: it can block too, and in the CLI a later hook's overrideInput can change a tool input after CAGIS approved it",
      "prompt DLP only blocks in the VS Code extension; the Cline CLI runs UserPromptSubmit detached (report-only)",
      "no tool-output DLP: Cline's PostToolUse cannot replace a tool's output",
      "TaskComplete / TaskCancel are not wired: a Cline task's local token vault and chain trail are not wiped when it ends (those events fire mid-conversation)",
      "a multi-file read_files call is ONE Read subject (paths joined by newlines); a fetch_web_content call with several URLs is blocked (CAGIS evaluates one URL per call)",
      "the VS Code extension forwards only object tool inputs: a call whose input the model sent as a bare string or list (an apply_patch, run_commands, read_files or search_codebase) reaches CAGIS without it and is blocked",
      "an editor call whose old_text is the literal text \"null\" is evaluated as a Write (the extension sends a null old_text as \"null\" too)",
      "an MCP tool name Cline shortened or sanitized (…_<8 hex> tail, with or without its __ separator), or one that splits ambiguously on __ (a server named \"mcp\" included), is blocked: its server and tool cannot be read reliably",
      "sub-agent launches are gated as Task (the sub-agent's own tool calls are gated too); a configured sub-agent is recognized by its subagent_ / use_subagent_ tool-name prefix",
      "in the CLI a relative path is evaluated against both the workspace (git) root and the session cwd when `cline` runs in a subdirectory — a path rule must hold for both",
      "Windows is not wired: Cline runs <Event>.ps1 hooks there, but CAGIS does not write them yet (`cagis install` reports Cline as not wired on such a machine); on Linux CAGIS also wires the VS Code extension's XDG Documents folder (~/Cline/Hooks when xdg-user-dir reports none)",
      "global hooks only: $CLINE_DIR/hooks and workspace hook folders are left to you",
    ]),
    minVersion: "3.36 (hooks; CAGIS wires macOS/Linux) — verified against the Cline v4 VS Code extension and the SDK/CLI source",
    capture: "Create ~/Documents/Cline/Hooks/PreToolUse (chmod 700) containing:\n#!/bin/sh\n# cagis-managed: cline PreToolUse\ncagis_hook() { cagis hook capture --agent cline --event PreToolUse; }\ncagis_hook",
  }),
});
