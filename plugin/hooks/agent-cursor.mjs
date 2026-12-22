// agent-cursor.mjs — the Cursor (now "Grok Build") adapter: native hooks in ~/.cursor/hooks.json.
//
// Contract (docs.grok.com/build/agents-window/hooks; facts + sources in fixtures/agents/cursor/README.md):
//   hooks.json        {"version":1,"hooks":{<camelCase event>:[{command, matcher?, timeout (s), failClosed?}]}}
//   gate events       beforeShellExecution (every agent shell command), beforeMCPExecution (every MCP call, with
//                     mcp_server_name) and preToolUse limited to Write/Edit/MultiEdit/Delete/Task/WebFetch — so no
//                     call is gated twice. Reads (beforeReadFile) are deliberately not gated (like Claude Code).
//   gate answer       {"permission":"allow"|"deny","user_message","agent_message"}; exit 2 = deny. Only deny is
//                     authoritative (allow = "no objection"); ask is not applied to MCP/preToolUse, so CAGIS is
//                     deny-only here and every deny is BOTH the JSON and exit 2 + stderr (a lost stdout still
//                     blocks). failClosed:true on the gate entries: a crashed/timed-out gate blocks.
//   parse             before/after Shell and MCP events are decoded by their EVENT (the command; mcp__<server>__<tool>
//                     with the server from mcp_server_name — never from a tool name an MCP server chose); other
//                     events by tool name. On the gate, a tool name CAGIS does not know is a parse problem.
//   prompt            beforeSubmitPrompt → {"continue":false,"user_message"} (+ exit 2) blocks the prompt.
//   output            postToolUse → updated_mcp_tool_output replaces an MCP result (built-in output cannot be
//                     rewritten, so the output hook is wired for MCP only; a built-in result reaching CAGIS through
//                     imported Claude Code hooks gets an honest warning, never a rewrite claim).
//   sniff             Cursor imports Claude Code hooks by default (Third-Party Imports), so CAGIS's own Claude gate
//                     may receive a Cursor-shaped payload: sniff() recognises it (cursor_version, conversation +
//                     generation ids, a Cursor-only event name, the TUI shape) so the answer is in Cursor's form.
//
// Pure module: nothing runs at import time; imports only Node built-ins, adapter-kit and hook-io (never
// agent-registry.mjs or cagis.mjs, which import this).

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync, unlinkSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { isPlainObject, readTextSafe, stableSessionId, isCagisCommand, detectPresence, passThrough, DENY_ONLY_SUFFIX, shWord, deleteAsBash } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";

const ID = "cursor";
// The gate's hook timeout (seconds) — wired into hooks.json and the watchdog's budget (caps.approval.timeoutMs).
const GATE_TIMEOUT_SEC = 30;
const LABEL = "Cursor";
const DEFAULT_DENY = "CAGIS: blocked by policy.";

// Every documented hooks.json event name (camelCase — no other supported agent uses these exact strings).
export const CURSOR_EVENTS = Object.freeze(["beforeShellExecution", "afterShellExecution", "beforeMCPExecution", "afterMCPExecution",
  "beforeReadFile", "afterFileEdit", "beforeSubmitPrompt", "afterAgentResponse", "afterAgentThought", "beforeTabFileRead",
  "afterTabFileEdit", "workspaceOpen", "preToolUse", "postToolUse", "postToolUseFailure", "sessionStart", "sessionEnd", "stop",
  "subagentStart", "subagentStop", "preCompact"]);

// preToolUse / postToolUse matchers are regexes tested against the tool type (Shell, Write, Delete, Task, MCP:<tool>…).
// The gate's preToolUse entry excludes Shell and MCP:* (their own before* events gate them) and the read tools.
export const CURSOR_MATCHERS = Object.freeze({
  approval: "^(Write|Edit|MultiEdit|Delete|Task|WebFetch)$",
  output: "^MCP:",
  usage: "^Task$",
});

const s = (v) => (typeof v === "string" ? v : "");
const json = (v) => { try { return JSON.stringify(v) ?? ""; } catch { return ""; } };
const CONTROL_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;

// ---- toCanonical -----------------------------------------------------------------------------------------

const SHELL = new Set(["Shell", "Bash", "run_terminal_cmd"]);
const WRITE = new Set(["Write", "Edit", "MultiEdit", "StrReplace", "write", "edit_file", "search_replace"]);
const DELETE = new Set(["Delete", "delete_file"]);
const READ = new Set(["Read", "read_file"]);
const PATH_KEYS = ["file_path", "target_file", "path", "filePath", "file"];
const CONTENT_KEYS = ["content", "contents", "file_text", "text"];

const winAbs = (x) => /^[A-Za-z]:[\\/]/.test(x) || /^\\\\/.test(x);

// { path, anchored }: an absolute path, or a relative one resolved against an absolute cwd (so path rules see
// what is written). A relative path with no trustworthy cwd, or a ~ path, is left as it is and not anchored.
function resolvePath(p, cwd) {
  if (posix.isAbsolute(p)) return { path: posix.normalize(p), anchored: true };
  if (winAbs(p)) return { path: win32.normalize(p), anchored: true };
  if (p.startsWith("~")) return { path: p, anchored: false };
  if (cwd && posix.isAbsolute(cwd)) return { path: posix.resolve(cwd, p), anchored: true };
  if (cwd && winAbs(cwd)) return { path: win32.resolve(cwd, p), anchored: true };
  return { path: p, anchored: false };
}

// { path, problem } — the file a write / delete / read targets. Every path key is read: when they name different
// files, all of them are returned (one per line — the gate checks path rules against each line) with a problem,
// so a rule can never be dodged by the key CAGIS happens to read first.
function targetPath(input, cwd, what) {
  const raws = [];
  let problem = null;
  if (typeof input === "string" && input) raws.push(input);
  else if (isPlainObject(input)) {
    for (const k of PATH_KEYS) {
      const v = input[k];
      if (v === undefined || v === null || v === "") continue;
      if (typeof v === "string") raws.push(v);
      else problem = problem || `the file path of this ${what} (${k}) is not text`;
    }
  }
  if (!raws.length) return { path: "", problem: problem || `CAGIS could not find the file path of this ${what}` };
  const paths = [];
  for (const raw of raws) {
    const r = resolvePath(raw, cwd);
    if (CONTROL_RE.test(raw)) problem = `the file path of this ${what} contains a control character`;
    else if (!r.anchored) {
      problem = problem || (raw.startsWith("~")
        ? `the file path of this ${what} starts with ~ (CAGIS does not expand it, so path rules cannot match it)`
        : `the file path of this ${what} is relative and there is no absolute working directory to resolve it against`);
    }
    if (!paths.includes(r.path)) paths.push(r.path);
  }
  if (paths.length > 1) problem = problem || `this ${what} names two different files`;
  return { path: paths.join("\n"), problem };
}

function shellCanon(input) {
  const cmd = typeof input === "string" ? input : isPlainObject(input) ? input.command : undefined;
  if (typeof cmd === "string") return { toolName: "Bash", toolInput: { command: cmd } };
  if (Array.isArray(cmd) && cmd.length && cmd.every((w) => typeof w === "string")) return { toolName: "Bash", toolInput: { command: cmd.map(shWord).join(" ") } };
  // Every byte stays visible to rules and DLP, and the gate never auto-allows it.
  return { toolName: "Bash", toolInput: { command: json(input) }, problem: "CAGIS could not read the shell command of this call" };
}

function multiEditCanon(input, path) {
  let bad = false;
  const edits = input.edits.map((e) => {
    if (isPlainObject(e) && typeof e.old_string === "string" && typeof e.new_string === "string") {
      return { old_string: e.old_string, new_string: e.new_string, ...(typeof e.replace_all === "boolean" ? { replace_all: e.replace_all } : {}) };
    }
    bad = true;
    return { old_string: "", new_string: typeof e === "string" ? e : json(e) }; // kept visible to DLP
  });
  return { toolName: "MultiEdit", toolInput: { file_path: path, edits }, ...(bad ? { problem: "CAGIS could not read every edit in this change" } : {}) };
}

// Cursor reports edits as Write (its tool_input shape is undocumented); the input's shape says which canonical tool
// it is. An input CAGIS could read two ways (edit fields next to full content, two different contents, an empty
// edit list) is never narrowed to one reading: the whole input is kept as the content, so rules and DLP see every
// byte, and the problem keeps the gate from auto-allowing it.
function writeCanon(input, cwd) {
  if (!isPlainObject(input)) return { toolName: "Write", toolInput: { file_path: "", content: typeof input === "string" ? input : json(input) }, problem: "CAGIS could not read this file write (its input is not an object)" };
  const { path, problem: pathProblem } = targetPath(input, cwd, "write");
  const has = (k) => input[k] !== undefined && input[k] !== null;
  const whole = (problem) => ({ toolName: "Write", toolInput: { file_path: path, content: json(input) }, problem });
  const contentKeys = CONTENT_KEYS.filter(has);
  const shapes = [
    has("edits") && "edits",
    (has("old_string") || has("new_string")) && "old_string/new_string",
    has("code_edit") && "code_edit",
    contentKeys.length > 0 && contentKeys.join("/"),
  ].filter(Boolean);
  let canon;
  if (shapes.length > 1) {
    canon = whole(`this file write mixes ${shapes.join(" and ")} — CAGIS cannot tell which one is applied`);
  } else if (has("edits")) {
    if (!Array.isArray(input.edits)) canon = whole("CAGIS could not read the edits of this change (not a list)");
    else if (!input.edits.length) canon = whole("this change lists no edits");
    else canon = multiEditCanon(input, path);
  } else if (has("old_string") || has("new_string")) {
    const ok = ["old_string", "new_string"].every((k) => !has(k) || typeof input[k] === "string");
    canon = ok
      ? { toolName: "Edit", toolInput: { file_path: path, old_string: s(input.old_string), new_string: s(input.new_string), ...(typeof input.replace_all === "boolean" ? { replace_all: input.replace_all } : {}) } }
      : whole("CAGIS could not read the old/new text of this edit (not text)");
  } else if (has("code_edit")) {
    canon = typeof input.code_edit === "string"
      ? { toolName: "Edit", toolInput: { file_path: path, old_string: "", new_string: input.code_edit } }
      : whole("CAGIS could not read the code edit of this change (not text)");
  } else if (contentKeys.length) {
    const values = contentKeys.map((k) => input[k]);
    if (values.some((v) => typeof v !== "string")) canon = whole("CAGIS could not read the content of this file write (not text)");
    else if (new Set(values).size > 1) canon = whole("this file write carries two different contents");
    else canon = { toolName: "Write", toolInput: { file_path: path, content: values[0] } };
  } else {
    canon = whole("CAGIS could not find the content of this file write");
  }
  return pathProblem ? { ...canon, problem: pathProblem } : canon; // no readable path is the bigger problem
}

// A Cursor Delete is gated as the shell command it amounts to (adapter-kit deleteAsBash), so the org's Bash rm
// rules (and the rm risk heuristics) apply to it. Documented in docs.limits. Every path the input names becomes an
// rm operand; with none, the input's JSON does (every byte stays visible), with a problem.
function deleteCanon(input, cwd) {
  const { path, problem } = targetPath(input, cwd, "delete");
  const canon = deleteAsBash(problem && !path ? [json(input)] : path.split("\n"));
  return problem ? { ...canon, problem } : canon;
}

function taskCanon(input) {
  if (typeof input === "string") return { toolName: "Task", toolInput: { description: "", prompt: input, subagent_type: "" } };
  const o = isPlainObject(input) ? input : {};
  const task = s(o.task);
  const description = s(o.description) || task;
  const prompt = s(o.prompt) || task;
  const subagent_type = s(o.subagent_type) || s(o.subagentType);
  if (!description && !prompt) return { toolName: "Task", toolInput: { description: "", prompt: json(input), subagent_type }, problem: "CAGIS could not read this sub-agent launch" };
  return { toolName: "Task", toolInput: { description, prompt, subagent_type } };
}

function webFetchCanon(input) {
  const o = isPlainObject(input) ? input : {};
  const url = typeof input === "string" ? input : s(o.url);
  if (!url) return { toolName: "WebFetch", toolInput: { url: "", prompt: json(input) }, problem: "CAGIS could not find the URL of this web fetch" };
  return { toolName: "WebFetch", toolInput: { url, ...(typeof o.prompt === "string" ? { prompt: o.prompt } : {}) } };
}

// MCP arguments: an object, a JSON-object string (beforeMCPExecution sends a string), or nothing.
function mcpArgs(raw) {
  if (raw === undefined || raw === null || raw === "") return { args: {} };
  if (isPlainObject(raw)) return { args: raw };
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw.replace(/^\uFEFF/, ""));
      if (isPlainObject(v)) return { args: v };
    } catch { /* reported below */ }
  }
  return { args: { input: raw }, problem: "CAGIS could not read this MCP call's arguments (not a JSON object)" };
}

const mcpPart = (x) => x.replace(/[^A-Za-z0-9_-]/g, "_");

// mcp__<server>__<tool>, the server always taken from the payload's mcp_server_name (the user's own mcp.json key)
// and never from the tool name, which the MCP server itself chooses. A name CAGIS cannot place on exactly one
// server — no server, a tool that is itself a qualified MCP name, or a `__` next to an underscore (server "a" +
// tool "_b" reads the same as server "a_" + tool "b") — carries a problem, so it is never auto-allowed.
function mcpCanon(rawName, rawInput, server) {
  const rawTool = rawName.slice(4).trim();
  const tool = mcpPart(rawTool);
  const { args, problem: argProblem } = mcpArgs(rawInput);
  let problem = null;
  let srv = mcpPart(s(server).trim());
  if (!tool) problem = "this MCP call names no MCP tool";
  else if (!srv) { srv = "unknown"; problem = "CAGIS could not tell which MCP server this call goes to"; }
  else if (/^mcp(__|:)/i.test(rawTool)) problem = `the MCP tool name ${JSON.stringify(rawTool)} is itself a qualified MCP name, so it could pose as another server's tool`;
  else if (srv.includes("__") || srv.endsWith("_") || tool.startsWith("_")) problem = `the MCP name ${JSON.stringify(`${s(server).trim()} / ${rawTool}`)} is ambiguous in mcp__<server>__<tool> form`;
  problem = problem || argProblem || null;
  return { toolName: `mcp__${srv}__${tool || "unknown"}`, toolInput: args, ...(problem ? { problem } : {}) };
}

// (rawName, rawInput, ctx?) → { toolName, toolInput, problem? }. ctx: { cwd, server } (the MCP server name).
// Total: never throws; anything it does not know keeps its raw name and input.
export function toCanonical(rawName, rawInput, ctx) {
  const c = isPlainObject(ctx) ? ctx : {};
  let name = "unknown";
  try { name = rawName === undefined || rawName === null || rawName === "" ? "unknown" : String(rawName); } catch { /* keep "unknown" */ }
  try {
    const cwd = s(c.cwd);
    if (SHELL.has(name)) return shellCanon(rawInput);
    if (WRITE.has(name)) return writeCanon(rawInput, cwd);
    if (DELETE.has(name)) return deleteCanon(rawInput, cwd);
    if (name === "Task") return taskCanon(rawInput);
    if (name === "WebFetch") return webFetchCanon(rawInput);
    if (READ.has(name)) {
      const { path, problem } = targetPath(rawInput, cwd, "read");
      return { toolName: "Read", toolInput: { file_path: path }, ...(problem ? { problem } : {}) };
    }
    if (name.startsWith("MCP:")) return mcpCanon(name, rawInput, c.server);
    if (name.startsWith("mcp__")) {
      const { args, problem } = mcpArgs(rawInput);
      return { toolName: name, toolInput: args, ...(problem ? { problem } : {}) };
    }
    return { toolName: name, toolInput: rawInput ?? {} };
  } catch {
    return { toolName: name, toolInput: {}, problem: "CAGIS could not interpret this tool call" };
  }
}

// ---- parse ----------------------------------------------------------------------------------------------

const firstString = (arr) => (Array.isArray(arr) ? arr.find((x) => typeof x === "string" && x !== "") || "" : "");

function parseResponse(v) {
  if (typeof v !== "string") return v ?? null;
  try {
    const o = JSON.parse(v);
    if (o !== null && typeof o === "object") return o; // tool_output / result_json are JSON-stringified results
  } catch { /* plain text */ }
  return v;
}

const SHELL_EVENTS = new Set(["beforeShellExecution", "afterShellExecution"]);
const MCP_EVENTS = new Set(["beforeMCPExecution", "afterMCPExecution"]);
// Tool names CAGIS maps to a canonical tool, plus Cursor's documented read-only tools (decided by policy under
// their own name). Any other name reaching the gate is a call CAGIS cannot read — never auto-allowed.
const KNOWN_TOOLS = new Set([...SHELL, ...WRITE, ...DELETE, ...READ, "Task", "WebFetch", "Grep", "WebSearch"]);

function unknownToolProblem(rawName) {
  const name = rawName === undefined || rawName === null ? "" : String(rawName);
  if (!name) return "the Cursor payload names no tool (an empty tool name)";
  if (/^mcp__/i.test(name)) return `the tool name ${JSON.stringify(name)} is not Cursor's MCP form (MCP:<tool>), so CAGIS cannot check which server it belongs to`;
  return `CAGIS does not know the tool ${JSON.stringify(name)}, so it cannot read what this call does`;
}

// A shell event is decided by its event, never by an optional tool_name: the command is `command` (documented),
// or the shell input's `command` when that is the only one. Two different commands are both kept, with a problem.
function shellEventCanon(p, rawToolInput) {
  const top = p.command;
  const inner = isPlainObject(rawToolInput) ? rawToolInput.command : undefined;
  if (typeof top === "string") {
    if (typeof inner === "string" && inner !== top) return { toolName: "Bash", toolInput: { command: `${top}\n${inner}` }, problem: "this shell call carries two different commands" };
    return { toolName: "Bash", toolInput: { command: top } };
  }
  if (typeof inner === "string") return { toolName: "Bash", toolInput: { command: inner } };
  return shellCanon(top === undefined ? rawToolInput ?? {} : { command: top }); // unreadable: visible + a problem
}

function parseEvent(hook, p, payload) {
  const event = s(p.hook_event_name) || s(p.hookEventName);
  let rawToolName = p.tool_name ?? p.toolName ?? null;
  let rawToolInput = p.tool_input ?? p.toolInput ?? null;
  const wd = isPlainObject(rawToolInput) ? s(rawToolInput.working_directory) : "";
  // cwd can arrive as "" (sandboxed shell runs, imported hooks): fall back to the workspace root.
  const cwd = s(p.cwd) || wd || firstString(p.workspace_roots) || s(p.workspaceRoot) || null;
  const transcriptPath = s(p.transcript_path) || s(p.transcriptPath) || null;
  const server = s(p.mcp_server_name);
  const ctx = { cwd, server };

  let canon;
  if (MCP_EVENTS.has(event)) {
    // tool_name is the bare tool name; the server is ALWAYS mcp_server_name (see mcpCanon).
    canon = mcpCanon(`MCP:${typeof rawToolName === "string" ? rawToolName : ""}`, rawToolInput, server);
  } else if (SHELL_EVENTS.has(event)) {
    canon = shellEventCanon(p, rawToolInput);
    if (!(typeof rawToolName === "string" && rawToolName)) rawToolName = "Shell";
    if (rawToolInput === null) rawToolInput = { command: p.command };
  } else if (rawToolName !== null) {
    canon = toCanonical(rawToolName, rawToolInput, ctx);
    const known = typeof rawToolName === "string" && (KNOWN_TOOLS.has(rawToolName) || rawToolName.startsWith("MCP:"));
    if (hook === "approval" && !known && !canon.problem) canon = { ...canon, problem: unknownToolProblem(rawToolName) };
  } else if (typeof p.command === "string") {
    rawToolName = "Shell";
    rawToolInput = { command: p.command };
    canon = toCanonical("Shell", rawToolInput, ctx);
  } else if (event === "beforeReadFile") {
    rawToolName = "Read";
    rawToolInput = { file_path: p.file_path };
    canon = toCanonical("Read", rawToolInput, ctx);
  } else if (event === "subagentStart") {
    rawToolName = "Task";
    rawToolInput = { task: p.task, subagent_type: p.subagent_type };
    canon = toCanonical("Task", rawToolInput, ctx);
  } else {
    canon = { toolName: "unknown", toolInput: {}, ...(hook === "approval" ? { problem: `the Cursor payload names no tool call${event ? ` (event ${event})` : ""}` } : {}) };
  }

  const respRaw = p.tool_output ?? p.tool_response ?? p.result_json ?? p.output ?? null;
  const problem = typeof canon.problem === "string" && canon.problem.trim() ? canon.problem : null;
  return {
    agent: ID, hook,
    sessionId: stableSessionId({ sessionId: s(p.session_id) || s(p.conversation_id) || s(p.sessionId), transcriptPath, cwd }),
    cwd,
    toolName: canon.toolName,
    toolInput: canon.toolInput ?? {},
    rawToolName, rawToolInput,
    prompt: typeof p.prompt === "string" ? p.prompt : null,
    toolResponse: parseResponse(respRaw),
    toolResponseText: respRaw === null ? null : typeof respRaw === "string" ? respRaw : json(respRaw),
    isError: p.is_error === true || event === "postToolUseFailure",
    transcriptPath,
    raw: payload,
    ...(problem ? { parseProblem: problem } : {}),
  };
}

function parse(hook, payload) {
  const p = isPlainObject(payload) ? payload : {};
  try {
    return parseEvent(hook, p, payload);
  } catch {
    // toolName "unknown": render("output") never claims a rewrite Cursor may not apply for an unreadable event
    return {
      agent: ID, hook, sessionId: stableSessionId({}), cwd: null, toolName: "unknown", toolInput: {}, rawToolName: null, rawToolInput: null,
      prompt: null, toolResponse: null, toolResponseText: null, isError: false, transcriptPath: null, raw: payload,
      parseProblem: "CAGIS could not interpret this Cursor hook payload",
    };
  }
}

// ---- sniff ----------------------------------------------------------------------------------------------

// Event names only Cursor uses. The generic camelCase ones (preToolUse, postToolUse, sessionStart, stop…) also
// name other agents' hooks (Kiro agent-file hooks, Copilot), so on their own they never identify Cursor.
const CURSOR_ONLY_EVENTS = new Set(["beforeShellExecution", "afterShellExecution", "beforeMCPExecution", "afterMCPExecution",
  "beforeReadFile", "afterFileEdit", "beforeSubmitPrompt", "afterAgentResponse", "afterAgentThought", "beforeTabFileRead",
  "afterTabFileEdit", "workspaceOpen"]);

// A Cursor payload: its version stamp (a common field of every Cursor hook), its conversation+generation ids, a
// Cursor-only event name, or the Grok TUI's camelCase shape (hookEventName + workspaceRoot). Claude Code, Codex,
// Gemini, Copilot, Kiro and Antigravity payloads carry none of these.
function sniff(payload) {
  if (!isPlainObject(payload)) return false;
  if (s(payload.cursor_version).trim()) return true;
  if (s(payload.conversation_id) && s(payload.generation_id)) return true;
  if (CURSOR_ONLY_EVENTS.has(s(payload.hook_event_name)) || CURSOR_ONLY_EVENTS.has(s(payload.hookEventName))) return true;
  return Boolean(s(payload.hookEventName) && s(payload.workspaceRoot));
}

// ---- render ---------------------------------------------------------------------------------------------

const reasonOf = (r, dflt) => (typeof r === "string" && r.trim() ? r : dflt);

const BUILTIN_DLP_NOTE = "CAGIS DLP found sensitive content in this tool output but cannot remove it here (Cursor lets hooks replace MCP tool results only), so you are reading the original text. Do not repeat, store or send the sensitive values.";
// The core's output notice starts with its DLP note, which says the value was removed; whatever follows (an
// injection warning) is still true. A notice CAGIS cannot split is dropped rather than repeated.
const CORE_DLP_NOTE_RE = /^CAGIS DLP removed sensitive content from this tool output[^]*?Do not try to recover, repeat or send the original value\.\s*/;
function withoutRemovalClaim(notice) {
  const m = notice.match(CORE_DLP_NOTE_RE);
  return m ? notice.slice(m[0].length).trim() || null : null;
}

// Deny-only, fail closed: anything but an explicit allow is a deny, rendered as BOTH Cursor's JSON and exit 2
// with the reason on stderr. An ask that reaches render undegraded is degraded here too.
function renderApproval(result) {
  const r = isPlainObject(result) ? result : {};
  if (r.decision === "allow") return { stdout: JSON.stringify({ permission: "allow" }), stderr: "", exitCode: 0 };
  let reason = reasonOf(r.reason, DEFAULT_DENY);
  if (r.decision === "ask" && !reason.endsWith(DENY_ONLY_SUFFIX)) reason += DENY_ONLY_SUFFIX;
  return { stdout: JSON.stringify({ permission: "deny", user_message: reason, agent_message: reason }), stderr: reason + "\n", exitCode: 2 };
}

// Cursor can replace an MCP tool's result only (updated_mcp_tool_output): the event the core parsed (render's third
// argument) says whether this result is an MCP tool's. No event (never the case in the output hook) means MCP —
// the native wiring sends MCP results only.
function render(hook, result, ev) {
  const r = isPlainObject(result) ? result : {};
  if (hook === "approval") return renderApproval(result);
  if (hook === "prompt") {
    if (r.block !== true) return { stdout: JSON.stringify({ continue: true }), stderr: "", exitCode: 0 };
    const reason = reasonOf(r.reason, "CAGIS blocked this prompt.");
    return { stdout: JSON.stringify({ continue: false, user_message: reason }), stderr: reason + "\n", exitCode: 2 };
  }
  if (hook === "output") {
    const mcp = isPlainObject(ev) ? String(ev.toolName).startsWith("mcp__") : true;
    const changed = typeof r.redactedText === "string";
    let notice = typeof r.notice === "string" && r.notice.trim() ? r.notice : null;
    const out = {};
    if (mcp) {
      if (changed) out.updated_mcp_tool_output = { content: [{ type: "text", text: r.redactedText.trim() ? r.redactedText : "[CAGIS DLP: tool output withheld]" }] };
      if (notice) out.additional_context = notice;
    } else {
      // A built-in tool's result (it reaches CAGIS through imported Claude Code hooks): Cursor would ignore a
      // rewrite, so the model reads the original — say so, and keep only the part of the notice that is still true.
      if (changed && notice) notice = withoutRemovalClaim(notice);
      const context = [changed ? BUILTIN_DLP_NOTE : null, notice].filter(Boolean).join(" ");
      if (context) out.additional_context = context;
    }
    return Object.keys(out).length ? { stdout: JSON.stringify(out), stderr: "", exitCode: 0 } : passThrough();
  }
  // capture: a "no objection" valid for permission hooks and beforeSubmitPrompt alike (the doc examples pair them).
  if (hook === "capture") return { stdout: JSON.stringify({ continue: true, permission: "allow" }), stderr: "", exitCode: 0 };
  return passThrough(); // usage, inventory, session-end: fire-and-forget, nothing to say to Cursor
}

// ---- wiring ---------------------------------------------------------------------------------------------

const pathMod = (platform) => (platform === "win32" ? win32 : posix);

export function cursorPaths({ home = homedir(), platform = process.platform } = {}) {
  const p = pathMod(platform);
  const dir = p.join(home, ".cursor");
  return { dir, hooks: p.join(dir, "hooks.json") };
}

// The command Cursor runs for a hook. On Windows Cursor runs hook commands through PowerShell, which needs the
// call operator before a quoted executable path, and expands $name and `-escapes inside "…" (C:\Users\dev$x\…
// would lose "$x" and the gate would not start): paths are single-quoted PowerShell literals there, a quote —
// straight or typographic, which PowerShell also reads as one — doubled.
const PS_QUOTE = /['\u2018\u2019\u201A\u201B]/g;
const psQuote = (value) => `'${value.replace(PS_QUOTE, "$&$&")}'`;
export function cursorCommand(hook, { cliDir, binaryPath = null, nodePath = process.execPath, platform = process.platform } = {}) {
  const line = hookCommandLine({ hook, agentId: ID, cliDir, binaryPath, nodePath, platform }); // validates names + paths
  if (platform !== "win32") return line;
  const words = binaryPath ? [binaryPath] : [nodePath, win32.join(cliDir, "cagis-bin.mjs")];
  return `& ${words.map(psQuote).join(" ")} hook ${hook} --agent ${ID}`;
}
const stripCallOp = (cmd) => (typeof cmd === "string" ? cmd.replace(/^\s*&\s+/, "") : cmd);
// The words of a PowerShell hook command: '…' literal (a doubled quote is one quote), "…" groups (the form earlier
// builds wrote), anything else splits on whitespace. Never throws. (Exported for its tests.)
const PS_Q = /['\u2018\u2019\u201A\u201B]/;
export function psWords(s) {
  const words = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let w = "";
    while (i < s.length && !/\s/.test(s[i])) {
      if (PS_Q.test(s[i])) {
        i++;
        while (i < s.length) {
          if (PS_Q.test(s[i])) {
            if (PS_Q.test(s[i + 1] ?? "")) { w += s[i]; i += 2; continue; }
            i++;
            break;
          }
          w += s[i++];
        }
      } else if (s[i] === '"') {
        const end = s.indexOf('"', i + 1);
        w += end === -1 ? s.slice(i + 1) : s.slice(i + 1, end);
        i = end === -1 ? s.length : end + 1;
      } else w += s[i++];
    }
    words.push(w);
  }
  return words;
}
// The runtime and entry point (node form) of a CAGIS command, as hookCommandPaths reads them; PowerShell's rules on
// Windows.
function commandPaths(cmd, platform) {
  if (platform !== "win32" || typeof cmd !== "string") return hookCommandPaths(stripCallOp(cmd), platform);
  const w = psWords(stripCallOp(cmd));
  if (w.length >= 3 && /(^|[\\/])cagis-bin\.mjs$/.test(w[1]) && w[2] === "hook") return { runtime: w[0], entry: w[1] };
  if (w.length >= 2 && w[1] === "hook") return { runtime: w[0], entry: null };
  return null;
}

export function cursorHookPlan(command) {
  const gate = command("approval");
  return {
    beforeShellExecution: [{ command: gate, timeout: GATE_TIMEOUT_SEC, failClosed: true }],
    beforeMCPExecution: [{ command: gate, timeout: GATE_TIMEOUT_SEC, failClosed: true }],
    preToolUse: [{ command: gate, matcher: CURSOR_MATCHERS.approval, timeout: GATE_TIMEOUT_SEC, failClosed: true }],
    beforeSubmitPrompt: [{ command: command("prompt"), timeout: 15 }],
    postToolUse: [
      { command: command("output"), matcher: CURSOR_MATCHERS.output, timeout: 30 },
      { command: command("usage"), matcher: CURSOR_MATCHERS.usage, timeout: 10 },
    ],
    afterMCPExecution: [{ command: command("usage"), timeout: 10 }],
    sessionStart: [{ command: command("inventory"), timeout: 15 }],
    sessionEnd: [{ command: command("session-end"), timeout: 10 }],
  };
}

function appPaths({ home, env, platform }) {
  const e = isPlainObject(env) ? env : {};
  if (platform === "darwin") return ["/Applications/Cursor.app", "/Applications/Grok Build.app", posix.join(home, "Applications", "Cursor.app"), posix.join(home, "Applications", "Grok Build.app")];
  if (platform === "win32") {
    return [e.LOCALAPPDATA && win32.join(e.LOCALAPPDATA, "Programs", "cursor", "Cursor.exe"), e.ProgramFiles && win32.join(e.ProgramFiles, "cursor", "Cursor.exe")].filter(Boolean);
  }
  return [posix.join(home, ".config", "Cursor")];
}

// Installed = ~/.cursor, the `cursor` CLI on PATH, or the desktop app. `cursor-agent` alone is NOT proof: the Grok
// Build 2.x installer creates a `cursor-agent` command for the TUI, which is not documented to load
// ~/.cursor/hooks.json (the legacy cursor-agent CLI keeps its config in ~/.cursor, so it is found by that).
// Best-effort: a throwing exists() is "absent".
export function cursorInstalled({ home = homedir(), env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const found = detectPresence({ home, env, platform, exists }, { paths: [".cursor"], bins: ["cursor"] });
  if (found.installed) return found;
  for (const app of appPaths({ home, env, platform })) {
    try { if (exists(app)) return { installed: true, via: `Cursor app (${app})` }; } catch { /* absent */ }
  }
  return { installed: false, via: null };
}

const CURSOR_AGENT_ONLY = "cursor-agent is on PATH but there is no ~/.cursor, `cursor` CLI or Cursor app — it may be the Grok Build TUI (its installer creates cursor-agent), which is not documented to load ~/.cursor/hooks.json";
const cursorAgentOnPath = (ctx) => detectPresence(ctx, { bins: ["cursor-agent"] }).installed;
const grokTuiPresent = (ctx) => detectPresence(ctx, { paths: [".grok"], bins: ["grok"] }).installed;

// Read an existing hooks.json: null when there is none; any other read error stops the write.
function readExisting(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cagis: cannot read ${file} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

// Validate the user's hooks.json as Cursor's schema describes it; anything else is refused, never rewritten.
function parseHooksFile(raw, file) {
  if (raw === null || !raw.trim()) return null;
  const bad = (why) => new Error(`cagis: ${file} ${why} — left untouched. Fix or remove it, then re-run: cagis install --agent cursor`);
  let v;
  try { v = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch (e) { throw bad(`is not valid JSON (${e.message})`); }
  if (!isPlainObject(v)) throw bad("is not a JSON object");
  if ("version" in v && !(Number.isInteger(v.version) && v.version >= 1)) throw bad('is invalid: "version" must be a positive integer');
  // A missing version gets 1; another number is a schema CAGIS does not know Cursor loads — never merged into.
  if ("version" in v && v.version !== 1) throw bad(`declares "version": ${v.version} — Cursor documents only version 1, so CAGIS will not merge its hooks into it`);
  if ("hooks" in v) {
    if (!isPlainObject(v.hooks)) throw bad('is invalid: "hooks" must be an object');
    for (const [event, list] of Object.entries(v.hooks)) {
      if (!Array.isArray(list)) throw bad(`is invalid: hooks.${event} must be an array`);
      list.forEach((entry, i) => {
        if (!isPlainObject(entry)) throw bad(`is invalid: hooks.${event}[${i}] must be an object`);
        if ("command" in entry && typeof entry.command !== "string") throw bad(`is invalid: hooks.${event}[${i}].command must be a string`);
      });
    }
  }
  return v;
}

const isOurs = (entry) => isPlainObject(entry) && isCagisCommand(entry.command);

// Strip every CAGIS entry; put ours where the first CAGIS entry of that event stood (else at the end); drop an
// event only CAGIS used; keep every other key, event and entry exactly as it was.
function mergeHooks(file, plan) {
  const src = isPlainObject(file) ? file : {};
  const hooksIn = isPlainObject(src.hooks) ? src.hooks : {};
  const hooks = {};
  for (const [event, list] of Object.entries(hooksIn)) {
    const kept = [];
    let at = -1;
    for (const entry of list) {
      if (isOurs(entry)) { if (at < 0) at = kept.length; } else kept.push(entry);
    }
    if (plan[event]) kept.splice(at < 0 ? kept.length : at, 0, ...plan[event]);
    if (kept.length || at < 0) hooks[event] = kept;
  }
  for (const [event, entries] of Object.entries(plan)) if (!(event in hooks)) hooks[event] = entries.slice();
  const out = "version" in src ? { ...src } : { version: 1, ...src };
  out.hooks = hooks;
  return out;
}

function stripHooks(file) {
  const hooks = {};
  let removed = 0;
  for (const [event, list] of Object.entries(file.hooks)) {
    if (!Array.isArray(list)) { hooks[event] = list; continue; }
    const kept = list.filter((e) => !isOurs(e));
    removed += list.length - kept.length;
    if (kept.length || kept.length === list.length) hooks[event] = kept;
  }
  return { file: { ...file, hooks }, removed };
}

// The node runtime an existing CAGIS entry runs (so a re-wire under another node keeps it while it still runs).
function wiredNode(file, platform) {
  if (!isPlainObject(file?.hooks)) return null;
  for (const list of Object.values(file.hooks)) {
    for (const entry of Array.isArray(list) ? list : []) {
      if (!isOurs(entry)) continue;
      const paths = commandPaths(entry.command, platform);
      if (paths?.entry) return paths.runtime;
    }
  }
  return null;
}

// The user's original, kept once (a later re-wire never replaces the pristine copy). No backup → no write.
function backupOnce(file, raw) {
  const backup = `${file}.pre-cagis.bak`;
  try {
    writeFileSync(backup, raw, { mode: 0o600, flag: "wx" });
  } catch (e) {
    if (e?.code !== "EEXIST") throw new Error(`cagis: could not back up ${file} to ${backup} (${e?.code || e?.message || e}) — left untouched.`);
  }
  return backup;
}

// Write through a symlink (dotfiles) to its target, atomically (temp file + rename in the target's directory).
function atomicWrite(file, text) {
  let target = file;
  try { if (lstatSync(file).isSymbolicLink()) target = realpathSync(file); } catch { /* new file */ }
  const tmp = `${target}.cagis-${process.pid}-${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
    throw new Error(`cagis: could not write ${file} (${e?.code || e?.message || e}).`);
  }
}

function notInstalled(agentOnly) {
  const why = agentOnly ? ` ${CURSOR_AGENT_ONLY}; run the Cursor app (or the legacy cursor-agent CLI) once so ~/.cursor exists, then run: cagis install --agent cursor` : " Install Cursor, then run: cagis install --agent cursor";
  const e = new Error(`cagis: Cursor was not found (no ~/.cursor, no \`cursor\` on PATH, no Cursor app) — nothing wired.${why}`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

function wirePlan({ command } = {}) {
  return { files: [{ path: "~/.cursor/hooks.json", kind: "json" }], hooks: cursorHookPlan(command) };
}

function wire(ctx = {}) {
  const home = ctx.home ?? homedir();
  const platform = ctx.platform ?? process.platform;
  const env = ctx.env ?? process.env;
  const exists = ctx.exists ?? existsSync;
  const binaryPath = ctx.binaryPath ?? null;
  const cliDir = ctx.cliDir ?? pathMod(platform).join(home, ".cagis", "cli");
  const paths = cursorPaths({ home, platform });
  if (!cursorInstalled({ home, env, platform, exists }).installed) throw notInstalled(cursorAgentOnPath({ home, env, platform, exists }));

  const raw = readExisting(paths.hooks);
  const file = parseHooksFile(raw, paths.hooks);
  const nodePath = binaryPath ? undefined : stableNodePath({ execPath: ctx.nodePath ?? process.execPath, env, platform, existing: wiredNode(file, platform) });
  const command = (hook) => cursorCommand(hook, { cliDir, binaryPath, nodePath, platform });
  const text = JSON.stringify(mergeHooks(file, cursorHookPlan(command)), null, 2) + "\n";
  const changed = raw !== text;
  let backup = null;
  if (changed) {
    mkdirSync(paths.dir, { recursive: true });
    if (raw !== null) backup = backupOnce(paths.hooks, raw);
    atomicWrite(paths.hooks, text);
  }

  const warnings = [];
  const claudeSettings = readTextSafe(pathMod(platform).join(home, ".claude", "settings.json"));
  if (isCagisCommand(claudeSettings)) {
    warnings.push("Cursor also runs Claude Code hooks it imports (Settings → Agents → Third-Party Imports, on by default), so CAGIS may evaluate a call twice; turn the Claude Code hook import off now that the native Cursor hooks are wired.");
  }
  return {
    files: [paths.hooks], changed, backup, warnings,
    summary: "Cursor: deny-only gate (failClosed) on shell commands, MCP tool calls (not self-hosted workers' backend URL MCP servers), file writes/deletes, sub-agents and web fetches; prompt DLP; MCP output DLP",
    nextSteps: [
      "Cursor reloads hooks.json on its own — check Cursor Settings → Hooks to confirm the CAGIS hooks are listed.",
      "Teams: push the same entries in the system hooks.json via MDM and turn on 'Block until hooks are ready' (a user can edit ~/.cursor/hooks.json).",
      "Self-hosted workers: calls to URL MCP servers that run on the vendor's backend fire only preToolUse/postToolUse, which this gate does not cover — restrict them with the enterprise MCP allowlist or route them through the CAGIS MCP gateway.",
    ],
    hooksPath: paths.hooks,
    command: command("approval"),
  };
}

function unwire(ctx = {}) {
  const none = { changed: false, removed: 0, files: [] };
  const paths = cursorPaths({ home: ctx.home ?? homedir(), platform: ctx.platform ?? process.platform });
  const raw = readExisting(paths.hooks);
  if (raw === null || !raw.trim()) return none;
  let file;
  try { file = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch (e) { throw new Error(`cagis: ${paths.hooks} is not valid JSON (${e.message}) — left untouched.`); }
  if (!isPlainObject(file)) throw new Error(`cagis: ${paths.hooks} is not a JSON object — left untouched.`);
  if (!isPlainObject(file.hooks)) return none;
  const { file: stripped, removed } = stripHooks(file);
  if (!removed) return none;
  backupOnce(paths.hooks, raw);
  atomicWrite(paths.hooks, JSON.stringify(stripped, null, 2) + "\n");
  return { changed: true, removed, files: [paths.hooks] };
}

// ---- detect ---------------------------------------------------------------------------------------------

const GATE_RE = /(^|\s)hook\s+approval(\s|$)/;
const OLD_SCRIPT_RE = /claude-approval-hook-v2\.mjs/;
const AGENT_RE = /--agent\s+cursor(\s|$)/;
const MATCH_ALL = new Set(["", "*", ".*", "^.*$"]);

function systemHooksPath(platform, env) {
  if (platform === "darwin") return "/Library/Application Support/Cursor/hooks.json";
  if (platform === "win32") return win32.join(s(env?.ProgramData) || "C:\\ProgramData", "Cursor", "hooks.json");
  return "/etc/cursor/hooks.json";
}

// Does a matcher (absent = every call) select `subject`? An invalid regex matches nothing.
function matcherHits(matcher, subject) {
  if (matcher === undefined || matcher === null || MATCH_ALL.has(matcher)) return true;
  if (typeof matcher !== "string") return false;
  try { return new RegExp(matcher).test(subject); } catch { return false; }
}

// The paths a wired command runs: a missing absolute runtime / entry / binary means Cursor's call fails.
function commandProblem(cmd, platform, exists) {
  const paths = commandPaths(cmd, platform);
  if (!paths) return null; // an env-prefixed or shell form cannot be checked; it is taken as runnable
  const p = pathMod(platform);
  const gone = (x) => { if (!x || !p.isAbsolute(x)) return false; try { return !exists(x); } catch { return false; } };
  if (!paths.entry) return gone(paths.runtime) ? `the cagis binary ${paths.runtime} no longer exists` : null;
  if (gone(paths.runtime)) return `the node runtime ${paths.runtime} no longer exists`;
  if (gone(paths.entry)) return `the CAGIS entry point ${paths.entry} no longer exists`;
  return null;
}

// One hooks.json source → { loaded, holdsCagis, shell, problems }.
function inspectSource({ label, text, platform, exists }) {
  const res = { loaded: false, holdsCagis: false, shell: false, problems: [] };
  if (!text.trim()) return res;
  let v;
  try { v = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { res.problems.push(`${label} is not valid JSON — Cursor cannot load it`); return res; }
  if (!isPlainObject(v)) { res.problems.push(`${label} is not a JSON object — Cursor cannot load it`); return res; }
  const hooks = isPlainObject(v.hooks) ? v.hooks : {};
  const ours = [];
  for (const [event, list] of Object.entries(hooks)) for (const entry of Array.isArray(list) ? list : []) if (isOurs(entry)) ours.push({ event, entry });
  res.holdsCagis = ours.length > 0;
  // `version` is required and Cursor documents only 1: anything else is not proof that Cursor runs these hooks.
  if (!("version" in v)) {
    res.problems.push(`${label} has no "version" (Cursor requires "version": 1) — Cursor may not load it; re-run: cagis install --agent cursor`);
    return res;
  }
  if (!(Number.isInteger(v.version) && v.version >= 1)) {
    res.problems.push(`${label}: "version" must be a positive integer — Cursor may not load it; re-run: cagis install --agent cursor`);
    return res;
  }
  if (v.version !== 1) {
    res.problems.push(`${label}: "version" is ${v.version}, but Cursor documents only version 1 — CAGIS cannot confirm Cursor loads it`);
    return res;
  }
  res.loaded = true;

  let mcp = false, write = false, notFailClosed = false, oldForm = false;
  for (const { event, entry } of ours) {
    const cmd = entry.command;
    if (!AGENT_RE.test(cmd) && !OLD_SCRIPT_RE.test(cmd)) oldForm = true;
    if (OLD_SCRIPT_RE.test(cmd)) {
      res.problems.push(`${label}: old CAGIS wiring on ${event} runs claude-approval-hook-v2.mjs directly, which no longer runs the gate — re-run: cagis install --agent cursor`);
      continue;
    }
    if (!GATE_RE.test(cmd)) continue;
    const broken = commandProblem(cmd, platform, exists);
    if (broken) { res.problems.push(`${label}: the CAGIS gate on ${event} cannot run — ${broken}; re-run: cagis install --agent cursor`); continue; }
    if (entry.failClosed !== true) notFailClosed = true;
    const m = entry.matcher;
    if (event === "beforeShellExecution") {
      // This matcher is tested against the command text, so anything but match-all leaves commands ungated.
      if (m === undefined || m === null || MATCH_ALL.has(m)) res.shell = true;
      else res.problems.push(`${label}: the CAGIS shell gate runs only for commands matching ${JSON.stringify(m)} — every other command is not gated`);
    } else if (event === "beforeMCPExecution") {
      mcp = true;
    } else if (event === "preToolUse") {
      if (typeof m === "string" && !MATCH_ALL.has(m)) {
        try { new RegExp(m); } catch { res.problems.push(`${label}: the CAGIS preToolUse matcher ${JSON.stringify(m)} is not a valid regular expression`); continue; }
      }
      if (matcherHits(m, "Shell")) res.shell = true;
      if (matcherHits(m, "MCP:tool")) mcp = true;
      if (matcherHits(m, "Write")) write = true;
    }
  }
  if (!res.shell) return res;
  if (notFailClosed) res.problems.push(`${label}: the CAGIS gate is not failClosed — if the hook crashes or times out Cursor runs the call; re-run: cagis install --agent cursor`);
  if (!mcp) res.problems.push(`${label}: MCP tools are not gated (no CAGIS beforeMCPExecution hook)`);
  if (!write) res.problems.push(`${label}: file writes, deletes and sub-agent launches are not gated (no CAGIS preToolUse hook)`);
  if (oldForm) res.problems.push(`${label}: old CAGIS wiring (without --agent cursor) — re-run: cagis install --agent cursor`);
  return res;
}

function detect(ctx = {}) {
  const home = ctx.home ?? homedir();
  const env = ctx.env ?? process.env;
  const platform = ctx.platform ?? process.platform;
  const exists = ctx.exists ?? existsSync;
  const read = (p) => { try { const t = (ctx.readText ?? readTextSafe)(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  const where = { home, env, platform, exists };
  if (!cursorInstalled(where).installed) {
    return { installed: false, governed: false, via: null, needsTrust: false, problems: cursorAgentOnPath(where) ? [`${CURSOR_AGENT_ONLY}; not governed by the Cursor adapter`] : [], userWired: false };
  }

  const systemPath = ctx.managedPath ?? systemHooksPath(platform, env);
  const user = inspectSource({ label: "~/.cursor/hooks.json", text: read(cursorPaths({ home, platform }).hooks), platform, exists });
  const system = inspectSource({ label: `system hooks.json (${systemPath})`, text: read(systemPath), platform, exists });
  const governing = user.shell ? "~/.cursor/hooks.json" : system.shell ? `system hooks.json (${systemPath})` : null;
  const problems = [...user.problems, ...(system.holdsCagis ? system.problems : [])];
  if (!governing) problems.push("no CAGIS gate on Cursor's shell commands in ~/.cursor/hooks.json or the system hooks.json — run: cagis install --agent cursor");
  if (grokTuiPresent(where)) problems.push("the Grok Build TUI is installed too (~/.grok or grok on PATH): it reads project .cursor/hooks.json files, but whether it loads ~/.cursor/hooks.json is undocumented — its tool calls may not be gated by CAGIS");
  return { installed: true, governed: Boolean(governing), via: governing, needsTrust: false, problems, userWired: user.holdsCagis };
}

// ---- the adapter ----------------------------------------------------------------------------------------

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    // channel both: exit 2 denies; exit 0 → {permission}. failClosed is wired, so a timeout blocks.
    approval: Object.freeze({ ask: false, updatedInput: false, channel: "both", timeoutMs: GATE_TIMEOUT_SEC * 1000, readOnly: Object.freeze([...READ, "Grep"]) }),
    prompt: Object.freeze({ block: true }),
    output: Object.freeze({ rewrite: "mcp-only" }),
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
    coverage: "Native ~/.cursor/hooks.json gate, deny-only and failClosed: agent shell commands (beforeShellExecution), MCP tool calls (beforeMCPExecution, as mcp__<server>__<tool>), file writes/edits, deletes, sub-agent launches and web fetches (preToolUse); prompt DLP that can block (beforeSubmitPrompt); output DLP for MCP results only (postToolUse); Cursor-shaped payloads reaching CAGIS's imported Claude Code hooks are recognised and answered in Cursor's format.",
    limits: Object.freeze([
      "Deny-only: Cursor ignores ask for MCP calls and preToolUse (and has not applied it reliably to shell), so every CAGIS ask is enforced as a deny with an explanation — there is no in-editor approval prompt.",
      "allow is not authoritative: a CAGIS allow only means 'no objection'; Cursor's run mode, allowlists and other hooks still decide (any deny wins).",
      "No input rewrite: preToolUse updated_input is not used, so a command that contains CAGIS DLP display tokens runs with the tokens, not the original values.",
      "Fail-open cases: CAGIS sets failClosed on its gate entries (a crash, timeout or missing node blocks the call); the prompt, output, usage and session hooks stay best-effort and fail open. A deny is also exit 2, so a lost stdout (a past Cursor bug) still blocks.",
      "~/.cursor/hooks.json is user-writable: a user, or an agent command running outside Cursor's sandbox, can remove the gate. For enforcement push the same entries in the system hooks.json (/Library/Application Support/Cursor/hooks.json, /etc/cursor/hooks.json, C:\\ProgramData\\Cursor\\hooks.json) via MDM; dashboard team hooks cannot set failClosed.",
      "First-prompt race: hooks may not be loaded before the first prompt after a restart unless the enterprise setting 'Block until hooks are ready' is on.",
      "Not gated: file reads (beforeReadFile is not wired), Grep/Glob/search, WebSearch, built-in browser actions, Tab completions, the user's own terminal, web tools before Cursor 3.35, and hosted cloud agents (they run only project/team/enterprise hooks and no MCP hooks).",
      "Self-hosted workers run ~/.cursor/hooks.json, but for URL MCP servers that run on the vendor's backend only preToolUse and postToolUse fire, and the gate's preToolUse entry does not cover MCP:<tool> (that payload names no MCP server, and local MCP calls would be gated twice): those MCP calls are NOT gated — restrict them with the enterprise MCP allowlist or route them through the CAGIS MCP gateway.",
      "Delete is gated as a synthesized `rm -f -- <path>` Bash call, so the org's Bash rm rules apply. The Write/Delete/Task/WebFetch input shapes are undocumented: a call CAGIS cannot read in exactly one way (no path, a relative path it cannot anchor, two different files, edit fields next to full content) is denied (fail closed), never allowed.",
      "MCP rules see mcp__<server>__<tool> with the server from mcp_server_name (the user's mcp.json key), never from the tool name; an MCP call without a server name, with a tool named like another server's (mcp__… / MCP:…), with an ambiguous `__`, or with arguments that are not a JSON object, is denied.",
      "On the gate, a tool name CAGIS does not know (anything but the shell, write/edit, delete, Task, WebFetch, MCP:<tool> and the read-only Read/Grep/WebSearch) is denied rather than evaluated under a name no rule targets.",
      "Output DLP and injection scanning cover MCP results only (updated_mcp_tool_output); built-in tool output (shell, file reads) cannot be rewritten by Cursor. A built-in result that reaches CAGIS through imported Claude Code hooks gets a warning that CAGIS could not remove what it found — the model still reads the original.",
      "Prompt DLP: a prompt blocked by beforeSubmitPrompt may still reach the model on the next turn (Cursor desktop known issue); headless cursor-agent -p does not run beforeSubmitPrompt.",
      "Third-Party Imports (on by default) also runs CAGIS's Claude Code hooks inside Cursor: CAGIS recognises the Cursor payload and answers in Cursor's format, but a call may be evaluated twice and the imported matchers do not cover every Cursor tool name — turn the Claude Code hook import off once the native hooks are wired.",
      "Windows: hooks run through PowerShell (the wired command starts with `&`) and exit 2 blocks only from Cursor 3.34. The UTF-8 BOM PowerShell may put in front of stdin is dropped before the payload is parsed, so such a call is evaluated like any other.",
      "Self-hosted workers before agent CLI 2026.11.19 send no conversation_id: their calls get a local session id and no server session attribution.",
      "The Grok TUI and the legacy cursor-agent CLI apply their own hook rules (the TUI allows on malformed output unless failClosed; the CLI may not load the user hooks.json); coverage there is best-effort. The Grok TUI renames Claude's tools and its own tool names are undocumented: a TUI call whose tool name CAGIS does not know is denied. A `cursor-agent` command alone (it may be the TUI) does not count as Cursor being installed.",
    ]),
    minVersion: "3.24",
    capture: 'Add to ~/.cursor/hooks.json (merge into "hooks"; one entry per event you need), use Cursor, run `cagis captures`, then remove it: {"version":1,"hooks":{"beforeShellExecution":[{"command":"cagis hook capture --agent cursor --event beforeShellExecution"}]}}',
  }),
});
