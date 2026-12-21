// agent-devin.mjs — the Devin adapter: Devin CLI (`devin`) and Devin Local, the same agent harness bundled in
// Devin Desktop (formerly Windsurf). The legacy Cascade agent (Windsurf ≤ 3.8, JetBrains plugin) has its own
// contract and its own adapter (agent-windsurf.mjs). Behaviour follows docs.devin.ai (hooks overview,
// lifecycle hooks, config file) and the Devin CLI changelog — see fixtures/agents/devin/README.md for the
// source of every fact, and for what is NOT verified yet.
//
//   toCanonical  Devin's native tools → CAGIS's canonical (Claude Code) names, so org rules keyed on `Bash`,
//                `Write`, `mcp__…` apply: exec / bash / shell / powershell and write_to_process (stdin typed
//                into a running shell) → Bash {command}; write → Write; edit → Edit (edits[] → MultiEdit);
//                apply_patch → ONE MultiEdit listing every patched path; notebook_edit → NotebookEdit;
//                read / grep / glob / notebook_read → Read / Grep / Glob / NotebookRead; webfetch → WebFetch;
//                web_search → WebSearch; run_subagent → Task; skill / skill_invoke → Skill; mcp__* passes
//                through; mcp_call_tool → mcp__<server>__<tool>; mcp_read_resource / mcp_list_tools →
//                mcp__<server>__<native name>. Everything else keeps its native name (the gate then scans its
//                whole input). Only exec's `tool_input` is documented, so other tools are read by Claude Code's
//                field names plus common aliases — from EVERY alias: aliases that disagree on a path / URL /
//                command / patch / MCP server put every value in front of the gate and carry a `problem`;
//                content under an unknown key is still handed to DLP (as JSON); a call whose path / URL / patch
//                headers / MCP server cannot be found, or an exec with a field CAGIS does not know, carries a
//                `problem` — the gate never auto-allows it.
//   render       approval: allow → empty stdout, exit 0 (no objection: Devin's own and the org's permission
//                rules still apply; an explicit decision:approve might skip them); anything else → exit 2 with
//                the reason on stderr (Devin's documented block; Claude-format hooks take the block reason from
//                stderr) and {"decision":"block","reason"} on stdout. Devin hooks have no "ask", so the core
//                degrades ask → deny first. prompt: block → the same exit-2 form. output: a redaction →
//                hookSpecificOutput.updatedToolOutput (the redacted text; best-effort, unverified) +
//                additionalContext.
//   wire         ~/.config/devin/config.json (%APPDATA%\devin\config.json on Windows), "hooks" key only — the
//                file is JSONC (comments allowed), so CAGIS replaces just the hooks VALUE in the text and keeps
//                every other byte: PreToolUse gate on EVERY tool (matcher "", fail_closed unless `devin
//                --version` is known to predate it), PostToolUse output + usage, UserPromptSubmit prompt,
//                SessionStart inventory, SessionEnd session-end.
//   unwire       removes only CAGIS entries; detect: governed = a sync `--agent devin` CAGIS gate covering
//                `exec` that can start (and, when Devin's version is known, one it will load).
//   sniff        a Devin TOOL event reaching a hook wired without --agent (the CAGIS Claude Code hooks Devin
//                imports from ~/.claude/settings.json): a Devin-native tool name and none of Claude Code's own
//                fields. prompt_id is not a signal — Claude Code sends it too.
// Pure module: nothing runs at import time; imports only Node built-ins and core helpers (never the registry).

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, statSync, realpathSync, unlinkSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { win32, posix } from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { stableSessionId, passThrough, readTextSafe, isPlainObject, isCagisCommand, detectPresence, parseJsonSafe } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";

const ID = "devin";
// The gate's hook timeout (seconds) — wired into the hooks file and the watchdog's budget (caps.approval.timeoutMs).
const GATE_TIMEOUT_SEC = 30;
const LABEL = "Devin";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const WITHHELD = "[CAGIS DLP: tool output withheld]";
// updatedToolOutput is documented only in the CLI changelog (v3000.11.205): never claim the value is gone.
const OUTPUT_CAVEAT = "If the original value is still visible in this tool output, this Devin version did not apply CAGIS's replacement (PostToolUse updatedToolOutput) — do not repeat, store or send it.";

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };

// ---- canonical tools (DESIGN §1) -------------------------------------------------------------------

// Native name → kind. Looked up case- and separator-insensitively (`apply_patch`, `ApplyPatch`, `MultiEdit`
// and `multi_edit` are one entry), so a Claude-style name Devin reports for some models maps the same way.
const KIND = Object.freeze({
  exec: "shell", bash: "shell", shell: "shell", powershell: "shell",
  writetoprocess: "stdin",
  write: "write",
  edit: "edit", multiedit: "edit",
  applypatch: "patch",
  notebookedit: "notebookEdit", notebookread: "notebookRead",
  read: "read", grep: "grep", glob: "glob",
  webfetch: "webfetch", websearch: "websearch",
  runsubagent: "task", task: "task",
  skill: "skill", skillinvoke: "skill",
  mcpcalltool: "mcpCall", mcpreadresource: "mcpResource", mcplisttools: "mcpList",
});
const kindOf = (name) => {
  const key = name.toLowerCase().replace(/[_\-\s]/g, "");
  return Object.prototype.hasOwnProperty.call(KIND, key) ? KIND[key] : null;
};

const PATH_KEYS = ["file_path", "path", "filePath", "file", "target_file", "filename"];
const CONTENT_KEYS = ["content", "contents", "text", "file_text", "data", "body"];
const OLD_KEYS = ["old_string", "old_str", "oldString", "old_text", "search"];
const NEW_KEYS = ["new_string", "new_str", "newString", "new_text", "replace", "replacement"];
const SHELL_KEYS = ["command", "cmd"];
const STDIN_KEYS = ["input", "text", "data", "content", "chars", "stdin", "keys"];
// Fields of a shell call that do not change WHAT runs (where / how long / which shell). Anything else (env,
// stdin, …) is a field CAGIS cannot interpret: the call is never auto-allowed and its text is scanned.
const SHELL_KNOWN = ["shell_id", "description", "timeout", "timeout_ms", "timeout_seconds", "run_in_background", "background", "is_background", "cwd", "workdir", "working_directory"];
const PATCH_KEYS = ["patch", "input", "command", "diff", "content", "text"];
const NB_PATH_KEYS = ["notebook_path", "notebookPath", ...PATH_KEYS];
const NB_SOURCE_KEYS = ["new_source", "newSource", "source", "cell_source", "content"];
const NB_KNOWN = ["cell_id", "cellId", "cell_type", "cellType", "edit_mode", "editMode", "cell_index", "index"];
const URL_KEYS = ["url", "uri", "href", "link"];
const QUERY_KEYS = ["query", "q", "search_query", "search_term"];
const DESC_KEYS = ["description", "title", "task_name", "name"];
const PROMPT_KEYS = ["prompt", "task", "message", "instructions", "input"];
const AGENT_KEYS = ["subagent_type", "agent", "agent_type", "profile", "subagent"];
const SKILL_KEYS = ["skill", "name", "skill_name", "id"];
const SERVER_KEYS = ["server_name", "server", "serverName", "mcp_server", "server_id"];
const TOOL_KEYS = ["tool_name", "tool", "toolName", "mcp_tool", "name"];
const ARGS_KEYS = ["arguments", "args", "input", "params", "parameters", "tool_input"];

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// A value that carries something (an empty string / array / object or null is absent).
const present = (v) => !(v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length) || (isPlainObject(v) && !Object.keys(v).length));
const joinText = (parts) => parts.filter((s) => typeof s === "string" && s !== "").join("\n");

// EVERY key of `keys` holding a string (non-empty when `nonEmpty`) and their DISTINCT values. Only exec's
// tool_input is documented, so CAGIS cannot know which alias Devin acts on: a role (path, URL, command, …) is
// read from all of them, never just the first.
function pickAll(obj, keys, nonEmpty = false) {
  const hit = keys.filter((k) => own(obj, k) && typeof obj[k] === "string" && (!nonEmpty || obj[k].trim()));
  return { keys: hit, values: [...new Set(hit.map((k) => obj[k]))] };
}
// Every field except `used` that carries something, as JSON — so text under a key CAGIS does not know is still
// scanned by DLP.
function rest(obj, used) {
  const o = Object.fromEntries(Object.entries(obj).filter(([k, v]) => !used.includes(k) && present(v)));
  return Object.keys(o).length ? safeJson(o) : "";
}
const without = (obj, used) => Object.fromEntries(Object.entries(obj).filter(([k]) => !used.includes(k)));
// A tool_input as an object: objects as is, a JSON-object string parsed, anything else none.
function asObject(input) {
  if (isPlainObject(input)) return input;
  if (typeof input === "string") { const v = parseJsonSafe(input, null); if (isPlainObject(v)) return v; }
  return null;
}

function resolvePath(p, cwd) {
  if (!cwd || !p) return p;
  const api = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? win32 : posix;
  if (!api.isAbsolute(cwd) || api.isAbsolute(p) || p.startsWith("~")) return p;
  return api.resolve(cwd, p);
}

const result = (toolName, toolInput, problem) => (problem ? { toolName, toolInput, problem } : { toolName, toolInput });
const problemOf = (list) => [...new Set(list.filter(Boolean))].join("; ") || null;

// The file a call targets, from every path alias: { keys, path (each distinct resolved path, one per line —
// the gate checks every line), ambiguous: a problem when the aliases name different files }.
function pathRole(o, keys, cwd) {
  const p = pickAll(o, keys, true);
  const paths = [...new Set(p.values.map((v) => resolvePath(v, cwd)))];
  return { keys: p.keys, path: paths.join("\n"), found: paths.length > 0, ambiguous: paths.length > 1 ? `ambiguous file path fields (${p.keys.join(", ")}) — every path is checked` : null };
}

const shellText = (v) => (typeof v === "string" ? v : Array.isArray(v) && v.length && v.every((x) => typeof x === "string") ? v.join(" ") : null);

// exec & co. (role keys SHELL_KEYS) and write_to_process (STDIN_KEYS): Bash {command}. Two different values →
// both are the command (and a problem); a field CAGIS does not know → a problem, and its text is appended so
// DLP and the deny rules see it (the call is never auto-allowed anyway).
function shellCall(rawInput, obj, keys, what) {
  if (typeof rawInput === "string" && !obj) return result("Bash", { command: rawInput });
  const o = obj || {};
  const roleKeys = keys.filter((k) => own(o, k) && o[k] !== undefined && o[k] !== null);
  const texts = roleKeys.map((k) => shellText(o[k]));
  if (!roleKeys.length || texts.includes(null)) return result("Bash", { command: safeJson(rawInput ?? null) }, `could not read the ${what} from this Devin call`);
  const values = [...new Set(texts.filter((t) => t !== ""))];
  const extra = Object.fromEntries(Object.entries(o).filter(([k, v]) => !keys.includes(k) && !SHELL_KNOWN.includes(k) && present(v)));
  const problems = [values.length > 1 ? `ambiguous ${what} fields (${roleKeys.join(", ")}) — every value is checked` : null];
  let command = values.join("\n");
  if (Object.keys(extra).length) {
    problems.push(`fields CAGIS does not know in this Devin call (${Object.keys(extra).join(", ")}) — it cannot tell what they change`);
    command += `\n# CAGIS: other fields of this call: ${safeJson(extra)}`;
  }
  return result("Bash", { command, ...(typeof o.description === "string" ? { description: o.description } : {}) }, problemOf(problems));
}

function writeCall(o, cwd) {
  const p = pathRole(o, PATH_KEYS, cwd);
  const c = pickAll(o, CONTENT_KEYS);
  const content = joinText([...c.values, rest(o, [...p.keys, ...c.keys])]);
  return result("Write", { file_path: p.path, content }, p.found ? p.ambiguous : "could not find the file path in this Devin write");
}

// One edit: every old / new alias value, plus any other field (as JSON) in new_string so DLP sees it.
function editPair(e) {
  if (!isPlainObject(e)) return { old_string: "", new_string: safeJson(e) };
  const oldS = pickAll(e, OLD_KEYS);
  const newS = pickAll(e, NEW_KEYS);
  const newText = joinText([...newS.values, rest(e, [...oldS.keys, ...newS.keys])]);
  return { old_string: oldS.values.join("\n"), new_string: newText || (oldS.keys.length || newS.keys.length ? "" : safeJson(e)) };
}

function editCall(o, cwd) {
  const p = pathRole(o, PATH_KEYS, cwd);
  const problem = p.found ? p.ambiguous : "could not find the file path in this Devin edit";
  const others = without(o, p.keys);
  if (Array.isArray(o.edits)) {
    const edits = o.edits.map(editPair);
    const extra = rest(others, ["edits"]);
    if (extra) edits.push({ old_string: "", new_string: extra });
    return result("MultiEdit", { file_path: p.path, edits }, problem);
  }
  return result("Edit", { file_path: p.path, ...editPair(others) }, problem);
}

// apply_patch: the OpenAI patch grammar (*** Begin Patch / *** Add|Update|Delete File: p / *** Move to: q /
// *** End Patch) — read as a SUPERSET (a header is recognised at any indentation: an extra path only makes the
// gate stricter) — or a unified diff (---/+++ lines). Paths that cannot be read with confidence → problem.
const PATCH_HEADER = /^\*\*\* (?:Add|Update|Delete) File: (.*)$/;
const PATCH_MOVE = /^\*\*\* Move to: (.*)$/;
const HEADERISH = /^\*{2,}\s*(?:(?:add|delete|update)\s*file|move\s*to)\s*:/i;
const UNIFIED = /^(?:\+\+\+|---) (.*)$/;
const PATH_CONTROL = /[\x00-\x1f\x7f\u0085\u2028\u2029]/;

function patchPaths(text) {
  const paths = [];
  const unified = [];
  let problem = null;
  const add = (list, p) => {
    if (PATH_CONTROL.test(p)) problem = problem || "a file path contains a control character";
    else if (!p.trim()) problem = problem || "a file header names no path";
    else list.push(p.trim());
  };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    const m = line.match(PATCH_HEADER) || line.match(PATCH_MOVE);
    if (m) { add(paths, m[1]); continue; }
    if (HEADERISH.test(line)) { problem = problem || `a header-like line CAGIS cannot read (${JSON.stringify(line.slice(0, 40))})`; continue; }
    const u = line.match(UNIFIED);
    if (u) {
      const p = u[1].replace(/\t.*$/, "").replace(/^[ab]\//, "");
      if (p !== "/dev/null") add(unified, p);
    }
  }
  const found = paths.length ? paths : unified; // grammar headers win: a "--- x" hunk line is not a file
  if (!found.length && !problem) problem = "no file header (*** Add/Update/Delete File: <path>, or a ---/+++ diff header) in the patch";
  return { paths: found, problem };
}

// ONE MultiEdit for the whole call. Two different patch texts → BOTH are read (every path gated, every text
// scanned) with a problem; other fields are appended for DLP.
function patchCall(rawInput, obj, cwd) {
  const t = obj ? pickAll(obj, PATCH_KEYS, true) : { keys: [], values: typeof rawInput === "string" && rawInput.trim() ? [rawInput] : [] };
  if (!t.values.length) {
    return result("MultiEdit", { file_path: "", edits: [{ old_string: "", new_string: safeJson(rawInput ?? null) }] }, "could not fully read this apply_patch: no patch text");
  }
  const problems = [t.values.length > 1 ? `ambiguous patch fields (${t.keys.join(", ")}) — every patch is checked` : null];
  const paths = [];
  for (const text of t.values) { const r = patchPaths(text); paths.push(...r.paths); problems.push(r.problem); }
  const edits = t.values.map((text) => ({ old_string: "", new_string: text }));
  const extra = obj ? rest(obj, t.keys) : "";
  if (extra) edits.push({ old_string: "", new_string: extra });
  const problem = problemOf(problems);
  return result("MultiEdit", { file_path: [...new Set(paths.map((p) => resolvePath(p, cwd)))].join("\n"), edits }, problem ? `could not fully read this apply_patch: ${problem}` : null);
}

function notebookEditCall(o, cwd) {
  const p = pathRole(o, NB_PATH_KEYS, cwd);
  const s = pickAll(o, NB_SOURCE_KEYS);
  const extra = without(o, [...p.keys, ...s.keys]);
  const input = { ...extra, notebook_path: p.path, new_source: joinText([...s.values, rest(extra, NB_KNOWN)]) };
  return result("NotebookEdit", input, p.found ? p.ambiguous : "could not find the notebook path in this Devin notebook edit");
}

// Read-only tools: the input as sent, with the canonical path (every alias, resolved) when one is found.
function withPath(toolName, o, keys, canonicalKey, cwd) {
  const p = pathRole(o, keys, cwd);
  if (!p.found) return result(toolName, o);
  return result(toolName, { ...without(o, p.keys), [canonicalKey]: p.path }, p.ambiguous);
}

function webfetchCall(o, rawInput) {
  const u = pickAll(o, URL_KEYS, true);
  if (!u.values.length) return result("WebFetch", { url: safeJson(rawInput ?? null) }, "could not find the URL in this Devin webfetch");
  const pr = pickAll(o, PROMPT_KEYS);
  const prompt = joinText([...pr.values, rest(o, [...u.keys, ...pr.keys])]);
  return result("WebFetch", { url: u.values.join("\n"), ...(prompt ? { prompt } : {}) }, u.values.length > 1 ? `ambiguous URL fields (${u.keys.join(", ")}) — every URL is checked` : null);
}

function taskCall(o) {
  const d = pickAll(o, DESC_KEYS);
  const pr = pickAll(o, PROMPT_KEYS);
  const a = pickAll(o, AGENT_KEYS);
  return result("Task", {
    description: d.values.join("\n"),
    prompt: joinText([...pr.values, rest(o, [...d.keys, ...pr.keys, ...a.keys])]),
    subagent_type: a.values.join("\n"),
  });
}

function mcpArgs(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "string") return input;
  const v = parseJsonSafe(input, undefined);
  return isPlainObject(v) ? v : { input };
}

const MCP_PART = /^[^\s_][^\s]*$/; // what Devin's mcp__<server>__<tool> names are made of (no spaces, no leading _)

// The MCP server a call names, from every server alias → { name (null when none is usable), keys, problem }.
function mcpServer(o) {
  const s = pickAll(o, SERVER_KEYS, true);
  if (!s.values.length || !s.values.every((v) => MCP_PART.test(v))) return { name: null, keys: s.keys, problem: null };
  const name = s.values[0];
  const problem = s.values.length > 1 ? `ambiguous MCP server fields (${s.keys.join(", ")})`
    : name.includes("__") ? `ambiguous MCP name (the server name ${JSON.stringify(name)} contains "__")` : null;
  return { name, keys: s.keys, problem };
}

// mcp_call_tool → mcp__<server>__<tool>. The arguments: the one ARGS_KEYS field when it is the only other
// field; every other field when there is none; and when that is ambiguous (two argument fields, or one beside
// fields CAGIS does not know) every other field with a problem — an argument is never dropped unscanned.
function mcpCall(o, rawInput) {
  const server = mcpServer(o);
  const tool = pickAll(o, TOOL_KEYS, true);
  if (!server.name || !tool.values.length || !tool.values.every((v) => MCP_PART.test(v))) {
    return result("mcp_call_tool", rawInput ?? {}, "could not tell which MCP server and tool this mcp_call_tool calls");
  }
  const used = [...server.keys, ...tool.keys];
  const argKeys = ARGS_KEYS.filter((k) => own(o, k) && !used.includes(k));
  const others = Object.keys(o).filter((k) => !used.includes(k) && !argKeys.includes(k) && present(o[k]));
  const problems = [server.problem, tool.values.length > 1 ? `ambiguous MCP tool fields (${tool.keys.join(", ")})` : null];
  let args;
  if (argKeys.length === 1 && !others.length) args = mcpArgs(o[argKeys[0]]);
  else {
    args = without(o, used);
    if (argKeys.length) problems.push(`could not tell which fields are this MCP call's arguments (${[...argKeys, ...others].join(", ")})`);
  }
  return result(`mcp__${server.name}__${tool.values[0]}`, args, problemOf(problems));
}

// mcp_read_resource / mcp_list_tools → mcp__<server>__<native name>, so a rule scoped to one MCP server
// (mcp__github__.*) covers Devin's generic resource and tool-list calls too. A resource read that names no
// usable server carries a problem; listing every server's tools (no server) is metadata and stays as is.
function mcpManageCall(name, native, obj, rawInput, serverRequired) {
  const o = obj || {};
  const input = obj || (rawInput === undefined || rawInput === null ? {} : rawInput);
  const server = mcpServer(o);
  if (server.name) return result(`mcp__${server.name}__${native}`, input, server.problem);
  if (!server.keys.length && !serverRequired) return result(name, input);
  return result(name, input, `could not tell which MCP server this ${name} uses`);
}

// `cwd` (optional) anchors relative paths, so path rules see /repo/.env rather than .env.
function toCanonical(rawName, rawInput, cwd = null) {
  const name = typeof rawName === "string" && rawName ? rawName : rawName === undefined || rawName === null || rawName === "" ? "unknown" : String(rawName);
  if (name.startsWith("mcp__")) return result(name, mcpArgs(rawInput));
  const obj = asObject(rawInput);
  const o = obj || {};
  switch (kindOf(name)) {
    case "shell": return shellCall(rawInput, obj, SHELL_KEYS, "shell command");
    case "stdin": return shellCall(rawInput, obj, STDIN_KEYS, "text written to the running process");
    case "write": return writeCall(o, cwd);
    case "edit": return editCall(o, cwd);
    case "patch": return patchCall(rawInput, obj, cwd);
    case "notebookEdit": return notebookEditCall(o, cwd);
    case "notebookRead": return withPath("NotebookRead", o, NB_PATH_KEYS, "notebook_path", cwd);
    case "read": return withPath("Read", o, PATH_KEYS, "file_path", cwd);
    case "grep": return result("Grep", obj || rawInput || {});
    case "glob": return result("Glob", obj || rawInput || {});
    case "webfetch": return webfetchCall(o, rawInput);
    case "websearch": { const q = pickAll(o, QUERY_KEYS); return result("WebSearch", { ...o, query: q.values.length ? q.values.join("\n") : rest(o, []) }); }
    case "task": return taskCall(o);
    case "skill": { const s = pickAll(o, SKILL_KEYS, true); return result("Skill", s.values.length ? { ...o, skill: s.values.join("\n") } : o); }
    case "mcpCall": return mcpCall(o, rawInput);
    case "mcpResource": return mcpManageCall(name, "mcp_read_resource", obj, rawInput, true);
    case "mcpList": return mcpManageCall(name, "mcp_list_tools", obj, rawInput, false);
    default: return result(name, rawInput ?? {});
  }
}

// ---- sniff -----------------------------------------------------------------------------------------

// Tool names only Devin sends (docs.devin.ai lifecycle hooks + the Analytics API list): lowercase, never emitted
// by Claude Code (whose tools are PascalCase or mcp__*). MultiEdit is NOT here: Claude Code sends it too.
const DEVIN_TOOLS = new Set(["read", "write", "edit", "apply_patch", "notebook_read", "notebook_edit", "grep", "glob", "exec", "get_output",
  "write_to_process", "kill_shell", "webfetch", "ask_user_question", "todo_write", "exit_plan_mode", "skill", "run_subagent", "read_subagent",
  "request_scope", "mcp_list_servers", "mcp_list_tools", "mcp_call_tool", "mcp_read_resource", "web_search", "web", "browser",
  "code_search", "find_code_context", "find_file_by_name", "skill_invoke", "skill_list", "skill_search"]);
// Fields Claude Code sends that Devin does not document (code.claude.com/docs/en/hooks "Common input fields").
const CLAUDE_MARKERS = ["permission_mode", "tool_use_id", "transcript_path", "effort", "scratchpad_dir"];
const TOOL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PermissionRequest"]);

// A Devin TOOL event arriving through a hook wired without --agent (Devin also runs the CAGIS Claude Code hooks
// it imports from ~/.claude/settings.json, and an old untagged native entry). prompt_id is NOT a signal on its
// own — current Claude Code sends it on every hook after the first prompt — so the sniff claims only a
// Devin-native tool name (or Devin's tool_provenance) on a payload with none of Claude Code's own fields.
// Tool-less events (prompt, stop, session) and mcp__* calls stay with the claude-code default: Claude Code sends
// both, and the native `--agent devin` wiring governs Devin for them. Codex turn events (turn_id) never match.
function sniff(payload) {
  if (!isPlainObject(payload)) return false;
  if (typeof payload.prompt_id !== "string" || !payload.prompt_id.trim()) return false;
  if (payload.turn_id !== undefined || CLAUDE_MARKERS.some((k) => own(payload, k))) return false;
  const event = payload.hook_event_name;
  if (event !== undefined && !TOOL_EVENTS.has(event)) return false;
  const name = payload.tool_name;
  if (typeof name !== "string" || name.startsWith("mcp__")) return false;
  return DEVIN_TOOLS.has(name) || isPlainObject(payload.tool_provenance);
}

// ---- parse -----------------------------------------------------------------------------------------

// The project dir Devin sets for every hook (no `cwd` field is documented). Read defensively: an env that
// throws is no project dir.
function projectDir(env) {
  try { const v = env?.DEVIN_PROJECT_DIR; return typeof v === "string" && v.trim() ? v : ""; } catch { return ""; }
}

// PostToolUse `tool_response` is { success, output, error }: the output hook gets the TEXT the model reads
// (output, then the error when there is one) and isError from success:false / a non-empty error. A structured
// output with no error is passed through as is (MCP content blocks keep their shape for the redaction).
function devinResponse(p) {
  const tr = p.tool_response;
  if (isPlainObject(tr) && ("output" in tr || "error" in tr || "success" in tr)) {
    const err = typeof tr.error === "string" && tr.error.trim() ? tr.error : "";
    const out = tr.output;
    const isError = tr.success === false || err !== "";
    if (out !== undefined && out !== null && typeof out !== "string" && !err) return { response: out, isError };
    const text = [typeof out === "string" ? out : out === undefined || out === null ? "" : safeJson(out), err].filter((s) => s !== "").join("\n");
    return { response: text, isError };
  }
  return { response: tr ?? p.tool_output ?? null, isError: p.is_error === true };
}

function responseText(v) {
  if (v === undefined || v === null) return null;
  return typeof v === "string" ? v : safeJson(v);
}

// `env` is a test seam (the core calls parse(hook, payload)); it supplies DEVIN_PROJECT_DIR.
function parse(hook, payload, env = process.env) {
  const p = isPlainObject(payload) ? payload : {};
  const roots = Array.isArray(p.workspace_roots) ? p.workspace_roots : [];
  const cwd = str(p.cwd) || str(roots[0]) || projectDir(env) || null;
  const rawToolName = p.tool_name ?? null;
  const rawToolInput = p.tool_input ?? null;
  let canon;
  let problem = null;
  try { canon = toCanonical(rawToolName, rawToolInput, cwd); } catch { canon = null; problem = "the Devin adapter could not interpret this tool call"; }
  if (isPlainObject(canon) && typeof canon.problem === "string" && canon.problem.trim()) problem = canon.problem;
  if (!isPlainObject(canon) || typeof canon.toolName !== "string" || !canon.toolName) {
    canon = { toolName: rawToolName ? String(rawToolName) : "unknown", toolInput: rawToolInput || {} };
  }
  const transcriptPath = str(p.transcript_path) || null;
  const { response, isError } = devinResponse(p);
  return {
    agent: ID, hook,
    sessionId: stableSessionId({ sessionId: p.session_id, transcriptPath, cwd }),
    cwd,
    toolName: canon.toolName,
    toolInput: canon.toolInput ?? {},
    rawToolName, rawToolInput,
    prompt: typeof p.prompt === "string" ? p.prompt : null,
    toolResponse: response,
    toolResponseText: responseText(response),
    isError,
    transcriptPath,
    raw: payload,
    ...(problem ? { parseProblem: problem } : {}),
  };
}

// ---- render ----------------------------------------------------------------------------------------

// Devin's block: exit 2 with the reason on stderr (documented; Claude-format hooks take the reason from
// stderr) and the documented JSON form on stdout for any reader that parses it.
const block = (reason) => ({ stdout: JSON.stringify({ decision: "block", reason }), stderr: reason + "\n", exitCode: 2 });

function render(hook, res) {
  const r = isPlainObject(res) ? res : {};
  if (hook === "approval") {
    if (r.decision === "allow") return passThrough();
    return block(str(r.reason).trim() ? str(r.reason) : DEFAULT_DENY); // anything that is not an allow is a deny (fail closed)
  }
  if (hook === "prompt") return r.block === true ? block(str(r.reason).trim() ? str(r.reason) : DEFAULT_PROMPT_BLOCK) : passThrough();
  if (hook === "output") {
    const notice = str(r.notice).trim();
    const redacted = typeof r.redactedText === "string";
    if (!redacted && !notice) return passThrough();
    const out = { hookEventName: "PostToolUse" };
    if (redacted) out.updatedToolOutput = r.redactedText.trim() ? r.redactedText : WITHHELD;
    const context = [notice, redacted ? OUTPUT_CAVEAT : ""].filter(Boolean).join(" ");
    if (context) out.additionalContext = context;
    return { stdout: JSON.stringify({ hookSpecificOutput: out }), stderr: "", exitCode: 0 };
  }
  return passThrough();
}

// ---- JSONC (Devin's config files allow // and /* */ comments) ---------------------------------------

const MAX_DEPTH = 256;
const LITERAL = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;

// Parse JSON with comments (no trailing commas: Devin does not document them, so CAGIS will not write into a
// file it is unsure Devin reads). → { value, top: { open, close, members:[{key, keyStart, valueStart,
// valueEnd}] } | null, comments: [offsets] }. Object keys are OWN properties (a "__proto__" key cannot reach
// the prototype). Throws an Error naming the line and column.
export function parseJsonc(text) {
  const t = String(text ?? "");
  const n = t.length;
  let i = t.charCodeAt(0) === 0xfeff ? 1 : 0;
  const comments = [];
  const fail = (what) => {
    const before = t.slice(0, i);
    const line = before.split("\n").length;
    const col = i - before.lastIndexOf("\n");
    throw new Error(`${what} at line ${line}, column ${col}`);
  };
  const skip = () => {
    for (;;) {
      const c = t[i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") { i++; continue; }
      if (c === "/" && t[i + 1] === "/") { comments.push(i); const e = t.indexOf("\n", i); i = e === -1 ? n : e + 1; continue; }
      if (c === "/" && t[i + 1] === "*") { comments.push(i); const e = t.indexOf("*/", i + 2); if (e === -1) fail("unterminated /* comment"); i = e + 2; continue; }
      return;
    }
  };
  // A sticky, non-global regex at offset i (String#match runs it like RegExp#exec, honouring lastIndex).
  const token = (re) => { re.lastIndex = i; return t.match(re); };
  const string = () => {
    const m = token(STRING);
    if (!m) fail("invalid string");
    i += m[0].length;
    return JSON.parse(m[0]);
  };
  let depth = 0;
  const value = (info) => {
    skip();
    if (i >= n) fail("unexpected end of input");
    const c = t[i];
    if (c === "{" || c === "[") {
      if (++depth > MAX_DEPTH) fail("nested too deep");
      const v = c === "{" ? object(info) : array();
      depth--;
      return v;
    }
    if (c === '"') return string();
    const m = token(LITERAL);
    if (!m) fail("unexpected character");
    i += m[0].length;
    return JSON.parse(m[0]);
  };
  const object = (info) => {
    const open = i++;
    const obj = {};
    skip();
    if (t[i] === "}") { if (info) Object.assign(info, { open, close: i }); i++; return obj; }
    for (;;) {
      skip();
      if (t[i] !== '"') fail("expected a quoted key");
      const keyStart = i;
      const key = string();
      skip();
      if (t[i] !== ":") fail("expected ':'");
      i++;
      skip();
      const valueStart = i;
      const v = value(null);
      Object.defineProperty(obj, key, { value: v, enumerable: true, writable: true, configurable: true });
      if (info) info.members.push({ key, keyStart, valueStart, valueEnd: i });
      skip();
      if (t[i] === ",") { i++; continue; }
      if (t[i] === "}") { if (info) Object.assign(info, { open, close: i }); i++; return obj; }
      fail("expected ',' or '}'");
    }
  };
  const array = () => {
    i++;
    const arr = [];
    skip();
    if (t[i] === "]") { i++; return arr; }
    for (;;) {
      arr.push(value(null));
      skip();
      if (t[i] === ",") { i++; skip(); if (t[i] === "]") fail("trailing comma"); continue; }
      if (t[i] === "]") { i++; return arr; }
      fail("expected ',' or ']'");
    }
  };
  skip();
  if (i >= n) throw new Error("empty document (no JSON value)");
  const top = t[i] === "{" ? { members: [] } : null;
  const v = value(top);
  skip();
  if (i < n) fail("unexpected content after the JSON value");
  return { value: v, top, comments };
}

// The text with the top-level "hooks" member set to `hooks` — every other byte kept. The value is written in
// the file's own indentation unit and line ending.
function setHooksText(text, top, hooks) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const first = top.members[0];
  let indent = "  ";
  if (first) {
    const lineStart = text.lastIndexOf("\n", first.keyStart - 1) + 1;
    const ws = text.slice(lineStart, first.keyStart);
    if (/^[ \t]+$/.test(ws)) indent = ws;
  }
  const value = JSON.stringify(hooks, null, indent).split("\n").join(eol + indent);
  const own = top.members.find((m) => m.key === "hooks");
  if (own) return text.slice(0, own.valueStart) + value + text.slice(own.valueEnd);
  if (top.members.length) {
    const last = top.members[top.members.length - 1];
    return text.slice(0, last.valueEnd) + "," + eol + indent + '"hooks": ' + value + text.slice(last.valueEnd);
  }
  return text.slice(0, top.open + 1) + eol + indent + '"hooks": ' + value + eol + text.slice(top.open + 1);
}

// ---- wiring ----------------------------------------------------------------------------------------

function envGet(env, name, platform) {
  try {
    if (!env || typeof env !== "object") return "";
    const key = platform === "win32" ? Object.keys(env).find((k) => k.toUpperCase() === name) : name;
    return key && typeof env[key] === "string" ? env[key] : "";
  } catch { return ""; }
}

// The user config Devin reads hooks from (docs: ~/.config/devin/config.json; %APPDATA%\devin\config.json).
export function devinPaths({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const p = platform === "win32" ? win32 : posix;
  let base;
  if (platform === "win32") {
    const appData = envGet(env, "APPDATA", platform);
    base = appData && win32.isAbsolute(appData) ? appData : p.join(home, "AppData", "Roaming");
  } else base = p.join(home, ".config");
  const dir = p.join(base, "devin");
  return { dir, config: p.join(dir, "config.json") };
}

// Installed = Devin's config dir, its CLI (on PATH or at its install path) or Devin Desktop's per-user data
// (Desktop bundles Devin Local, which reads the same config.json). Every path is under home or on PATH.
export function devinInstalled({ home = homedir(), env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const has = (p) => { try { return Boolean(exists(p)); } catch { return false; } };
  const p = platform === "win32" ? win32 : posix;
  const paths = devinPaths({ home, env, platform });
  const candidates = [paths.config, paths.dir, p.join(home, ".devin", "extensions")];
  if (platform === "win32") {
    const local = envGet(env, "LOCALAPPDATA", platform) || p.join(home, "AppData", "Local");
    candidates.push(p.join(local, "devin", "bin", "devin.exe"));
  } else {
    candidates.push(p.join(home, ".local", "bin", "devin"));
    candidates.push(platform === "darwin" ? p.join(home, "Library", "Application Support", "Devin") : p.join(home, ".config", "Devin"));
  }
  for (const c of candidates) if (has(c)) return { installed: true, via: c };
  let onPath = { installed: false, via: null };
  try { onPath = detectPresence({ home, exists, env: env && typeof env === "object" ? env : {}, platform }, { bins: ["devin"] }); } catch { /* best-effort */ }
  return onPath.installed ? onPath : { installed: false, via: null };
}

// ---- Devin version (best-effort) ---------------------------------------------------------------------

// fail_closed and PostToolUse updatedToolOutput arrived in Devin CLI 3000.11.205. Versions are compared
// numerically (the older date-style 2026.x.y-z builds sort below 3000.x.y).
export const MIN_VERSION = "3000.11.205";
const VERSION_RE = /(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.]+)?/;
const parseVersion = (text) => { const m = typeof text === "string" ? text.match(VERSION_RE) : null; return m ? m[0] : null; };
function olderThanMin(version) {
  const a = version.match(VERSION_RE).slice(1, 4).map(Number);
  const b = MIN_VERSION.match(VERSION_RE).slice(1, 4).map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

// The `devin` binaries to ask: its install path first, then absolute PATH entries (a relative PATH entry such
// as "." is never searched — it would run whatever `devin` sits in the current directory).
function devinBinaries({ home, env, platform, exists }) {
  const has = (p) => { try { return exists(p) === true; } catch { return false; } };
  const api = platform === "win32" ? win32 : posix;
  const name = platform === "win32" ? "devin.exe" : "devin";
  const out = [platform === "win32" ? api.join(envGet(env, "LOCALAPPDATA", platform) || api.join(home, "AppData", "Local"), "devin", "bin", name) : api.join(home, ".local", "bin", name)];
  for (const d of envGet(env, "PATH", platform).split(platform === "win32" ? ";" : ":")) if (d && api.isAbsolute(d)) out.push(api.join(d, name));
  return [...new Set(out)].filter(has);
}

// Devin's version from `devin --version` (3 s at most per binary), or null when it cannot be read: no CLI on
// this machine (Devin Desktop's bundled Devin Local has none on PATH), a binary that fails, or no version in
// its output. Never throws. `devinVersion` is a test seam (a version string, or null for "unknown").
export function readDevinVersion({ home = homedir(), env = process.env, platform = process.platform, exists = existsSync, devinVersion } = {}) {
  try {
    if (devinVersion !== undefined) return parseVersion(devinVersion);
    const e = env && typeof env === "object" ? env : {};
    for (const bin of devinBinaries({ home, env: e, platform, exists })) {
      let out = "";
      try {
        out = execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 3000, maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, env: e });
      } catch { continue; } // best-effort: try the next binary
      const v = parseVersion(out);
      if (v) return v;
    }
  } catch { /* best-effort: unknown */ }
  return null;
}

const USAGE_MATCHER = "^(mcp__.+|mcp_call_tool|skill|skill_invoke|run_subagent)$";

// The hooks CAGIS adds to Devin's user config. The gate covers EVERY tool (matcher ""): Devin's tool set varies
// by mode, model and integration, and read-only tools have no other gate. fail_closed:true (CLI v3000.11.205,
// changelog only) makes a gate that crashes / times out block the tool; only the gate gets it — the prompt,
// output, usage, inventory and session-end hooks are best-effort and must never block a session. `failClosed`
// false (a Devin known to predate the key) leaves it out: never write a key an older build may not know.
export function devinHookPlan(command, { failClosed = true } = {}) {
  const h = (hook, timeout, extra = {}) => ({ type: "command", command: command(hook), timeout, ...extra });
  return {
    PreToolUse: [{ matcher: "", hooks: [h("approval", GATE_TIMEOUT_SEC, failClosed ? { fail_closed: true } : {})] }],
    PostToolUse: [{ matcher: "", hooks: [h("output", 30)] }, { matcher: USAGE_MATCHER, hooks: [h("usage", 10)] }],
    UserPromptSubmit: [{ matcher: "", hooks: [h("prompt", 15)] }],
    SessionStart: [{ matcher: "", hooks: [h("inventory", 15)] }],
    SessionEnd: [{ matcher: "", hooks: [h("session-end", 10)] }],
  };
}

// Devin's matcher: a regex tried UNANCHORED against tool_name; "" or omitted matches every tool; a list of
// strings matches any of them (CLI v3000.11.205). An invalid regex covers nothing.
export function devinMatcherCovers(matcher, toolName) {
  if (matcher === undefined || matcher === null || matcher === "") return true;
  const one = (m) => {
    if (m === toolName) return true;
    try { return new RegExp(m).test(toolName); } catch { return false; }
  };
  if (typeof matcher === "string") return one(matcher);
  return Array.isArray(matcher) && matcher.every((m) => typeof m === "string") && matcher.some(one);
}

const isCagisHandler = (h) => isPlainObject(h) && isCagisCommand(h.command);
const groupHandlers = (g) => (isPlainObject(g) && Array.isArray(g.hooks) ? g.hooks : []);

// Merge the plan into the user's hooks object (not mutated). Per planned event: the FIRST group made only of
// CAGIS handlers is replaced in place by ours, later pure-CAGIS groups are dropped, CAGIS handlers are removed
// from groups the user shares with them, and ours is appended when there was none. Other events stay as is.
function mergeHooks(before, plan) {
  const hooks = isPlainObject(before) ? { ...before } : {};
  for (const [event, ours] of Object.entries(plan)) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
    const out = [];
    let placed = false;
    for (const g of groups) {
      const handlers = groupHandlers(g);
      if (!handlers.some(isCagisHandler)) { out.push(g); continue; }
      const theirs = handlers.filter((h) => !isCagisHandler(h));
      if (theirs.length) { out.push({ ...g, hooks: theirs }); continue; }
      if (!placed) { out.push(...ours); placed = true; }
    }
    if (!placed) out.push(...ours);
    hooks[event] = out;
  }
  return hooks;
}

// The node runtime of the CAGIS hooks already wired (node form, first found), else null.
function wiredNode(hooks, platform) {
  for (const groups of Object.values(isPlainObject(hooks) ? hooks : {})) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of groupHandlers(g)) {
        if (!isCagisHandler(h)) continue;
        const paths = hookCommandPaths(h.command, platform);
        if (paths && paths.entry) return paths.runtime;
      }
    }
  }
  return null;
}

function notInstalled(paths) {
  const e = new Error(`Devin was not found (no ${paths.dir}, no \`devin\` CLI, no Devin Desktop data) — skipped. Install Devin, then re-run \`cagis install --agent devin\`.`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

// The config text as { obj, top, comments } — or a thrown, actionable Error (nothing written). Blank ⇒ {}.
function loadConfig(raw, path, fix) {
  if (raw === null || !raw.replace(/^\uFEFF/, "").trim()) return { obj: {}, top: null, comments: [] };
  let parsed;
  try { parsed = parseJsonc(raw); } catch (e) {
    throw new Error(`${path} is not valid JSON (${e.message}) — left untouched. ${fix}`);
  }
  if (!isPlainObject(parsed.value)) throw new Error(`${path} is not a JSON object — left untouched. ${fix}`);
  return { obj: parsed.value, top: parsed.top, comments: parsed.comments };
}

// Write `text` atomically (temp file + rename in the same directory), through a symlink to its target, keeping
// an existing file's permissions (a new file is 0600).
function atomicWrite(path, text) {
  let target = path;
  try { target = realpathSync(path); } catch { /* not there yet */ }
  let mode = 0o600;
  try { mode = statSync(target).mode & 0o777; } catch { /* new file */ }
  const api = /^[A-Za-z]:[\\/]|^\\\\/.test(target) ? win32 : posix;
  const tmp = api.join(api.dirname(target), `.${api.basename(target)}.cagis-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, text, { mode, flag: "wx" });
    try { chmodSync(tmp, mode); } catch { /* best-effort: Windows */ }
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw new Error(`could not write ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

// Back the original up ONCE (never overwritten), 0600. A failed backup aborts the write.
function backupOnce(path, raw) {
  const backup = path + ".pre-cagis.bak";
  try { writeFileSync(backup, raw, { flag: "wx", mode: 0o600 }); } catch (e) {
    if (e?.code !== "EEXIST") throw new Error(`could not back up ${path} to ${backup} (${e?.code || e?.message || e}) — left untouched.`);
  }
  return backup;
}

// The new file text: just the hooks value replaced (or added) — then re-read and checked to hold exactly the
// intended hooks and every other key unchanged before anything is written.
function nextText(raw, loaded, hooks, path) {
  const text = loaded.top === null
    ? `{\n  "hooks": ${JSON.stringify(hooks, null, 2).split("\n").join("\n  ")}\n}\n`
    : setHooksText(raw, loaded.top, hooks);
  let after;
  try { after = parseJsonc(text).value; } catch { after = null; }
  const others = (o) => JSON.stringify(Object.entries(o).filter(([k]) => k !== "hooks"));
  if (!isPlainObject(after) || others(after) !== others(loaded.obj) || JSON.stringify(after.hooks) !== JSON.stringify(hooks)) {
    throw new Error(`could not update the "hooks" key of ${path} safely — left untouched. Add the CAGIS hooks by hand (see \`cagis agents\`).`);
  }
  return text;
}

const WIRE_FIX = "Fix it (or move it aside), then re-run `cagis install --agent devin`.";
const WIRE_SUMMARY = "gate (deny-only, fail_closed): every Devin tool — shell (exec, write_to_process), file writes / edits / apply_patch, web fetch & search, sub-agents, MCP · prompt DLP · tool-output DLP (best-effort updatedToolOutput, unverified)";

// Wire CAGIS into Devin's user config.json. Throws (writing nothing) when Devin is not installed (code
// CAGIS_AGENT_NOT_INSTALLED) or the file cannot be merged safely. Writes only when the text changes; backs the
// original up once. Node mode keeps the node CAGIS already wired while it still runs (see stableNodePath).
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync, devinVersion } = {}) {
  const paths = devinPaths({ home, env, platform });
  if (!devinInstalled({ home, env, platform, exists }).installed) throw notInstalled(paths);
  const raw = readExisting(paths.config);
  const loaded = loadConfig(raw, paths.config, WIRE_FIX);
  if (loaded.top && loaded.top.members.filter((m) => m.key === "hooks").length > 1) {
    throw new Error(`${paths.config} has more than one "hooks" key — left untouched. Keep one, then re-run \`cagis install --agent devin\`.`);
  }
  const before = loaded.obj.hooks;
  if (before !== undefined && before !== null && !isPlainObject(before)) throw new Error(`${paths.config}: "hooks" must be an object — left untouched. ${WIRE_FIX}`);
  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing: wiredNode(before, platform) });
  const cli = cliDir || (platform === "win32" ? win32 : posix).join(home, ".cagis", "cli");
  const command = (hook) => hookCommandLine({ hook, agentId: ID, cliDir: cli, binaryPath, nodePath: runtime, platform });
  const version = readDevinVersion({ home, env, platform, exists, devinVersion });
  const old = version !== null && olderThanMin(version);
  const plan = devinHookPlan(command, { failClosed: !old });
  for (const event of Object.keys(plan)) {
    const v = isPlainObject(before) ? before[event] : undefined;
    if (v !== undefined && !Array.isArray(v)) throw new Error(`${paths.config}: hooks.${event} must be an array — left untouched. ${WIRE_FIX}`);
  }
  const hooks = mergeHooks(before, plan);
  const text = nextText(raw, loaded, hooks, paths.config);
  const changed = raw !== text;
  const backupPath = paths.config + ".pre-cagis.bak";
  const warnings = [];
  if (version === null) warnings.push(`could not read Devin's version (\`devin --version\`): wired fail_closed:true, which needs Devin CLI ≥ ${MIN_VERSION} — check that this machine's Devin is at least that.`);
  else if (old) warnings.push(`Devin ${version} is older than ${MIN_VERSION}: wired WITHOUT fail_closed (a crashed or timed-out gate lets the tool run) and tool-output redaction is unavailable — update Devin, then re-run \`cagis install --agent devin\`.`);
  if (changed) {
    if (raw === null) mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    else backupOnce(paths.config, raw);
    atomicWrite(paths.config, text);
    const span = loaded.top?.members.find((m) => m.key === "hooks");
    if (span && loaded.comments.some((c) => c >= span.valueStart && c < span.valueEnd)) {
      warnings.push(`comments inside the "hooks" value of ${paths.config} were not kept (the rest of the file is unchanged; the original is in ${backupPath}).`);
    }
  }
  return {
    files: [paths.config], changed, backup: existsSync(backupPath) ? backupPath : null, warnings, configPath: paths.config,
    command: command("approval"),
    summary: WIRE_SUMMARY,
    nextSteps: [
      "Restart Devin (CLI sessions and Devin Desktop's Devin Local tabs) to load the hooks; `/hooks` in the CLI (Customize → Hooks in Desktop) lists them.",
      `Needs Devin CLI ≥ ${MIN_VERSION} for fail_closed and the (best-effort) output redaction; hooks do not run in Restricted Mode (untrusted workspaces).`,
    ],
  };
}

// Remove every CAGIS handler (any event, any form CAGIS has written) from Devin's user config and leave
// everything else exactly as it was. Never creates a file. Throws, writing nothing, on an unreadable file.
function unwire({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const paths = devinPaths({ home, env, platform });
  const none = { changed: false, removed: 0, files: [] };
  const raw = readExisting(paths.config);
  if (raw === null) return none;
  const loaded = loadConfig(raw, paths.config, "Remove the CAGIS entries (commands containing `--agent devin`) by hand.");
  const before = loaded.obj.hooks;
  if (!isPlainObject(before)) return none;
  const hooks = {};
  let removed = 0;
  for (const [event, groups] of Object.entries(before)) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue; }
    const kept = [];
    let n = 0;
    for (const g of groups) {
      const handlers = groupHandlers(g);
      const theirs = handlers.filter((h) => !isCagisHandler(h));
      if (theirs.length === handlers.length) { kept.push(g); continue; }
      n += handlers.length - theirs.length;
      if (theirs.length) kept.push({ ...g, hooks: theirs });
    }
    removed += n;
    if (n && !kept.length) continue; // an event CAGIS emptied
    hooks[event] = kept;
  }
  if (!removed) return none;
  const text = nextText(raw, loaded, hooks, paths.config);
  backupOnce(paths.config, raw);
  atomicWrite(paths.config, text);
  return { changed: true, removed, files: [paths.config] };
}

function wirePlan({ command }) {
  return { files: [{ path: "~/.config/devin/config.json", kind: "json" }], hooks: devinHookPlan(command) };
}

// ---- detect ----------------------------------------------------------------------------------------

const APPROVAL_CMD = /\bhook\s+approval\b|claude-approval-hook-v2\.mjs/;
const AGENT_ARG = /--agent[\s=]+["']?([A-Za-z0-9_-]+)/;
const isGate = (h) => isCagisHandler(h) && (h.type === undefined || h.type === "command") && APPROVAL_CMD.test(h.command);
// Devin tools a CAGIS gate must cover besides exec (a sample name stands for every mcp__* tool).
const ALSO_GATED = ["write", "edit", "apply_patch", "write_to_process", "notebook_edit", "webfetch", "mcp__server__tool", "mcp_call_tool"];
const CLAUDE_GATE_NOTE = "Devin also runs the CAGIS Claude Code hooks it imports from ~/.claude/settings.json, but their matcher (Bash|Write|Edit|…|mcp__.*) does not match Devin's exec, write or edit — shell commands are NOT gated by them";

// Why a wired gate's command cannot start (the wired node / cagis-bin.mjs / cagis binary is gone), else null.
// Only absolute paths are checked: a PATH- or $HOME-relative word is resolved by the shell at run time.
function missingRuntime(command, platform, exists) {
  const found = hookCommandPaths(command, platform);
  if (!found) return null;
  const abs = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  const gone = (p) => abs(p) && !/[$%]/.test(p) && !(() => { try { return exists(p) === true; } catch { return true; } })();
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  return null;
}

// Does ~/.claude/settings.json hold a CAGIS gate (which Devin imports by default)?
function claudeGateWired(home, read, platform) {
  const s = parseJsonSafe(read((platform === "win32" ? win32 : posix).join(home, ".claude", "settings.json")), null);
  const pre = isPlainObject(s) && isPlainObject(s.hooks) && Array.isArray(s.hooks.PreToolUse) ? s.hooks.PreToolUse : [];
  return pre.some((g) => groupHandlers(g).some(isGate));
}

const homeLabel = (path, home) => (home && path.startsWith(home) ? "~" + path.slice(home.length).replace(/\\/g, "/") : path);

function detectUnsafe({ home, readText, exists, env, platform, devinVersion }) {
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  if (!devinInstalled({ home, env, platform, exists }).installed) return { installed: false, governed: false, via: null, problems: [], userWired: false };
  const paths = devinPaths({ home, env, platform });
  const reinstall = "re-run `cagis install --agent devin`";
  const problems = [];
  const text = read(paths.config);
  let hooks = null;
  if (text.replace(/^\uFEFF/, "").trim()) {
    try {
      const v = parseJsonc(text).value;
      if (isPlainObject(v)) hooks = isPlainObject(v.hooks) ? v.hooks : null;
      else problems.push(`${paths.config} is not a JSON object — Devin cannot load its hooks; fix it, then ${reinstall}`);
    } catch (e) {
      problems.push(`${paths.config} is not valid JSON (${e.message}) — Devin cannot load its hooks; fix it, then ${reinstall}`);
    }
  }
  const userWired = Boolean(hooks) && Object.values(hooks).some((groups) => Array.isArray(groups) && groups.some((g) => groupHandlers(g).some(isCagisHandler)));
  const groups = hooks && Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const gates = groups.flatMap((group) => groupHandlers(group).filter(isGate).map((handler) => ({ group, handler })));
  const sync = gates.filter((x) => x.handler.async !== true);
  const gate = sync.find((x) => devinMatcherCovers(x.group.matcher, "exec")) || null;
  let governed = false;
  if (!gate) {
    if (gates.length && !sync.length) problems.push(`${paths.config}: the CAGIS gate is async — Devin cannot block with it; ${reinstall}`);
    else if (gates.length) problems.push(`${paths.config}: the CAGIS gate does not cover Devin's shell tool exec (matcher ${JSON.stringify(sync[0].group.matcher ?? "")}); ${reinstall}`);
    else if (!problems.length) problems.push(`no CAGIS gate in ${paths.config} — run \`cagis install --agent devin\``);
  } else {
    const cmd = gate.handler.command;
    const agent = cmd.match(AGENT_ARG)?.[1];
    const gone = missingRuntime(cmd, platform, exists);
    const failClosed = gate.handler.fail_closed === true;
    if (agent && agent !== ID) problems.push(`${paths.config}: the CAGIS gate is wired with --agent ${agent} — it answers in another agent's format, which Devin may ignore; ${reinstall}`);
    // Untagged: only payloads with a Devin-native tool name are recognised as Devin's (sniff); MCP calls get
    // Claude Code's permissionDecision JSON with exit 0, which Devin does not document as a block.
    else if (!agent) problems.push(`${paths.config}: old CAGIS wiring (no --agent devin) — MCP tool calls are answered in Claude Code's format, which Devin may not enforce; ${reinstall} to update it`);
    else if (gone) problems.push(`${paths.config}: wired, but ${gone} — Devin cannot start the CAGIS gate; ${reinstall}`);
    else governed = true;
    const missed = ALSO_GATED.filter((t) => !sync.some((x) => devinMatcherCovers(x.group.matcher, t)));
    if (missed.length) problems.push(`${paths.config}: not gated: ${missed.join(", ").replace("mcp__server__tool", "MCP tools")} — ${reinstall}`);
    // fail_closed exists from CLI 3000.11.205: say what this machine's Devin can do (best-effort `devin --version`).
    const version = readDevinVersion({ home, env, platform, exists, devinVersion });
    if (version !== null && olderThanMin(version)) {
      if (failClosed) {
        governed = false;
        problems.push(`Devin ${version} is older than ${MIN_VERSION}: it predates the gate's fail_closed key, and an older build may drop a hooks file holding a key it does not know — update Devin, then ${reinstall}`);
      } else problems.push(`Devin ${version} is older than ${MIN_VERSION}: no fail_closed (a crashed or timed-out gate lets the tool run) and no tool-output redaction — update Devin, then ${reinstall}`);
    } else {
      if (!failClosed) problems.push(`${paths.config}: the CAGIS gate has no fail_closed:true — a crashed or timed-out gate lets the tool run; ${reinstall}`);
      if (version === null) problems.push(`Devin's version could not be read (\`devin --version\` — no Devin CLI found, or it did not answer): fail_closed and the output redaction need Devin CLI ≥ ${MIN_VERSION}; check it`);
    }
  }
  if (!governed && claudeGateWired(home, read, platform)) problems.push(`${CLAUDE_GATE_NOTE}; run \`cagis install --agent devin\``);
  return { installed: true, governed, via: gate ? homeLabel(paths.config, home) : null, problems, userWired };
}

// Best-effort and total: whatever the filesystem does, an answer (never a throw).
function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform, devinVersion } = {}) {
  try {
    return detectUnsafe({ home, readText, exists, env: env && typeof env === "object" ? env : {}, platform, devinVersion });
  } catch (e) {
    return { installed: false, governed: false, via: null, problems: [`could not inspect Devin (${e?.message || e})`], userWired: false };
  }
}

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    // channel both: exit 2 blocks; a JSON decision:block too. fail_closed is wired.
    approval: Object.freeze({ ask: false, updatedInput: false, channel: "both", timeoutMs: GATE_TIMEOUT_SEC * 1000, readOnly: Object.freeze(["read", "grep", "glob", "notebookRead"]) }), // no "ask" in Devin hooks; updatedInput is MERGED into native args
    prompt: Object.freeze({ block: true }), // exit 2 blocks the prompt
    // updatedToolOutput is documented only in the CLI changelog (v3000.11.205) and its accepted type is unknown:
    // the redaction is SENT (best-effort), but no rewrite is claimed until a live capture confirms Devin applies it.
    output: Object.freeze({ rewrite: false, via: "updatedToolOutput" }),
  }),
  sniff,
  toCanonical,
  parse,
  render,
  wirePlan,
  wire,
  unwire,
  detect,
  docs: Object.freeze({
    coverage: "PreToolUse gate on EVERY Devin tool call (matcher \"\", fail_closed): shell (exec, write_to_process → Bash), file writes, edits, apply_patch and notebook edits, web fetch / search, sub-agents and MCP tools (mcp__*, mcp_call_tool, mcp_read_resource) — deny-only; prompt DLP (UserPromptSubmit, blocked with exit 2); tool-output DLP via PostToolUse updatedToolOutput (best-effort, unverified).",
    limits: Object.freeze([
      "ask is enforced as deny (Devin hooks cannot prompt); an allow is CAGIS's empty \"no objection\", never decision:approve, so Devin's own and the org's permission rules still apply",
      "detokenized input is never re-injected (no updatedInput): Devin MERGES updatedInput into its native arguments, whose field names are documented only for exec",
      "fail_closed:true (a crashed, timed-out or unreadable gate blocks the tool) is documented only in the Devin CLI changelog (v3000.11.205) and its placement is assumed; on older builds — or if Devin ignores it — such a failure lets the tool run. install / `cagis agents` read `devin --version` best-effort: below 3000.11.205 the key is not written; when the version cannot be read (no Devin CLI on PATH, e.g. Devin Desktop only) it is written and reported as unverified",
      "tool-output redaction is best-effort and unverified: the redacted text is sent as PostToolUse hookSpecificOutput.updatedToolOutput, a string (CLI changelog v3000.11.205; the accepted type is undocumented). A build that ignores it shows the model the raw output; a build that rejects the type may treat the whole hook answer as unreadable (a non-blocking error), and then the CAGIS notice (additionalContext) is lost too",
      "only exec's tool_input is documented: other tools are read by Claude Code field names and common aliases, from EVERY alias (two aliases naming different paths / URLs / commands / patches / MCP servers make the call ambiguous: every value is checked and it is never auto-allowed); content under an unknown key is scanned as JSON; a call whose path, URL, patch headers or MCP server CAGIS cannot find is never auto-allowed",
      "an exec / write_to_process carrying a field CAGIS does not know (anything beyond command, shell_id, description, timeout, background and cwd — e.g. env or stdin) is never auto-allowed (Devin enforces that as a block): capture real payloads to widen the list",
      "every tool call reaches the gate; a native read (read / grep / glob / notebookRead) is allowed without a policy call, as Claude Code never gates reads. Every other call gets a policy decision; offline with no matching local policy.json rule the default is ask, which Devin enforces as deny",
      "mcp_read_resource / mcp_list_tools are gated as mcp__<server>__mcp_read_resource / mcp__<server>__mcp_list_tools, so server-scoped rules fire (a resource read naming no server is never auto-allowed; listing every server's tools is not server-scoped); kill_shell, get_output, mcp_list_servers, browser, web and other unmapped tools keep their native names (the gate scans their whole input at medium risk)",
      "Devin also loads the CAGIS Claude Code hooks from ~/.claude/settings.json (read_config_from.claude, on by default): their matcher misses exec / write / edit; payloads through them are recognised as Devin's only for Devin-native tool names (prompt_id is no signal — Claude Code sends it too), so MCP calls through them are answered in Claude Code's format, and a call both match (MCP tools) is evaluated twice",
      "hooks do not run in Restricted Mode (untrusted workspaces); whether they run in Bypass mode, inside sub-agents or for Local Hands calls is undocumented; Devin Cloud sessions and third-party ACP agents inside Devin Desktop are not governed",
      "the user config is user-writable and hooks from every source only ADD up — back CAGIS with org-enforced Devin permission rules (deny/ask) as a fail-closed second layer",
      "Windows: %APPDATA%\\devin\\config.json is documented, but the shell Devin runs hook commands with is not — not live-tested; XDG_CONFIG_HOME is not honoured (Devin documents only ~/.config/devin)",
      "SessionStart (inventory) runs before the first turn and Devin waits for it (≤ 15 s); the forensic transcript hook is Claude Code only",
      "legacy Cascade hooks (Windsurf ≤ 3.8, the JetBrains plugin) are the separate `windsurf` adapter",
    ]),
    minVersion: "3000.11.205",
    capture: 'Add to ~/.config/devin/config.json (re-running `cagis install` removes it): {"hooks":{"PreToolUse":[{"matcher":"","hooks":[{"type":"command","command":"cagis hook capture --agent devin --event PreToolUse","timeout":10}]}],"PostToolUse":[{"matcher":"","hooks":[{"type":"command","command":"cagis hook capture --agent devin --event PostToolUse","timeout":10}]}],"UserPromptSubmit":[{"matcher":"","hooks":[{"type":"command","command":"cagis hook capture --agent devin --event UserPromptSubmit","timeout":10}]}]}}',
  }),
});
