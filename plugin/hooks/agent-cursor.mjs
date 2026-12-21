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
//   prompt            beforeSubmitPrompt → {"continue":false,"user_message"} (+ exit 2) blocks the prompt.
//   output            postToolUse → updated_mcp_tool_output replaces an MCP result (built-in output cannot be
//                     rewritten, so the output hook is wired for MCP only).
//   sniff             Cursor imports Claude Code hooks by default (Third-Party Imports), so CAGIS's own Claude gate
//                     may receive a Cursor-shaped payload: sniff() recognises it so the answer is in Cursor's form.
//
// Pure module: nothing runs at import time; imports only Node built-ins, adapter-kit and hook-io (never
// agent-registry.mjs or cagis.mjs, which import this).

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync, unlinkSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { isPlainObject, readTextSafe, stableSessionId, isCagisCommand, detectPresence, passThrough, DENY_ONLY_SUFFIX } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";

const ID = "cursor";
const LABEL = "Cursor";
const DEFAULT_DENY = "CAGIS: blocked by policy.";

// Every documented hooks.json event name (camelCase — no other supported agent uses these exact strings).
export const CURSOR_EVENTS = Object.freeze(["beforeShellExecution", "afterShellExecution", "beforeMCPExecution", "afterMCPExecution",
  "beforeReadFile", "afterFileEdit", "beforeSubmitPrompt", "afterAgentResponse", "afterAgentThought", "beforeTabFileRead",
  "afterTabFileEdit", "workspaceOpen", "preToolUse", "postToolUse", "postToolUseFailure", "sessionStart", "sessionEnd", "stop",
  "subagentStart", "subagentStop", "preCompact"]);
const EVENT_SET = new Set(CURSOR_EVENTS);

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

// POSIX single-quoting, only when the word needs it (a rule written for `rm -f -- /repo/.env` still matches).
const shWord = (w) => (/^[A-Za-z0-9_/.,:@%+=-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);

// An absolute path, or a relative one resolved against an absolute cwd (so path rules see what is written).
// A relative path with no trustworthy cwd is left as it is.
function resolvePath(p, cwd) {
  const winAbs = (x) => /^[A-Za-z]:[\\/]/.test(x) || /^\\\\/.test(x);
  if (posix.isAbsolute(p)) return posix.normalize(p);
  if (winAbs(p)) return win32.normalize(p);
  if (p.startsWith("~")) return p;
  if (cwd && posix.isAbsolute(cwd)) return posix.resolve(cwd, p);
  if (cwd && winAbs(cwd)) return win32.resolve(cwd, p);
  return p;
}

// { path, problem } — the file a write / delete / read targets.
function targetPath(input, cwd, what) {
  const raw = typeof input === "string" ? input : isPlainObject(input) ? PATH_KEYS.map((k) => s(input[k])).find(Boolean) || "" : "";
  if (!raw) return { path: "", problem: `CAGIS could not find the file path of this ${what}` };
  if (CONTROL_RE.test(raw)) return { path: raw, problem: `the file path of this ${what} contains a control character` };
  return { path: resolvePath(raw, cwd), problem: null };
}

function shellCanon(input) {
  const cmd = typeof input === "string" ? input : isPlainObject(input) ? input.command : undefined;
  if (typeof cmd === "string") return { toolName: "Bash", toolInput: { command: cmd } };
  if (Array.isArray(cmd) && cmd.length && cmd.every((w) => typeof w === "string")) return { toolName: "Bash", toolInput: { command: cmd.map(shWord).join(" ") } };
  // Every byte stays visible to rules and DLP, and the gate never auto-allows it.
  return { toolName: "Bash", toolInput: { command: json(input) }, problem: "CAGIS could not read the shell command of this call" };
}

// Cursor reports edits as Write; the input shape says which canonical tool it is.
function writeCanon(input, cwd) {
  if (!isPlainObject(input)) return { toolName: "Write", toolInput: { file_path: "", content: typeof input === "string" ? input : json(input) }, problem: "CAGIS could not read this file write (its input is not an object)" };
  const { path, problem: pathProblem } = targetPath(input, cwd, "write");
  let canon;
  if (Array.isArray(input.edits)) {
    let bad = false;
    const edits = input.edits.map((e) => {
      if (isPlainObject(e) && typeof e.old_string === "string" && typeof e.new_string === "string") {
        return { old_string: e.old_string, new_string: e.new_string, ...(typeof e.replace_all === "boolean" ? { replace_all: e.replace_all } : {}) };
      }
      bad = true;
      return { old_string: "", new_string: typeof e === "string" ? e : json(e) }; // kept visible to DLP
    });
    canon = { toolName: "MultiEdit", toolInput: { file_path: path, edits }, ...(bad ? { problem: "CAGIS could not read every edit in this change" } : {}) };
  } else if (typeof input.old_string === "string" || typeof input.new_string === "string") {
    canon = { toolName: "Edit", toolInput: { file_path: path, old_string: s(input.old_string), new_string: s(input.new_string), ...(typeof input.replace_all === "boolean" ? { replace_all: input.replace_all } : {}) } };
  } else if (typeof input.code_edit === "string") {
    canon = { toolName: "Edit", toolInput: { file_path: path, old_string: "", new_string: input.code_edit } };
  } else {
    const key = CONTENT_KEYS.find((k) => typeof input[k] === "string");
    canon = key
      ? { toolName: "Write", toolInput: { file_path: path, content: input[key] } }
      : { toolName: "Write", toolInput: { file_path: path, content: json(input) }, problem: "CAGIS could not find the content of this file write" };
  }
  return pathProblem ? { ...canon, problem: pathProblem } : canon; // no readable path is the bigger problem
}

// A Cursor Delete is gated as the shell command it amounts to, so the org's Bash rm rules (and the rm risk
// heuristics) apply to it. Documented in docs.limits.
function deleteCanon(input, cwd) {
  const { path, problem } = targetPath(input, cwd, "delete");
  const target = problem && !path ? json(input) : path;
  return { toolName: "Bash", toolInput: { command: `rm -f -- ${shWord(target)}` }, ...(problem ? { problem } : {}) };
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

function mcpCanon(rawName, rawInput, server) {
  const tool = rawName.slice(4).trim();
  const { args, problem: argProblem } = mcpArgs(rawInput);
  let problem = null;
  let srv = mcpPart(s(server).trim());
  if (!tool) problem = "this MCP call names no MCP tool";
  else if (!srv) { srv = "unknown"; problem = "CAGIS could not tell which MCP server this call goes to"; }
  else if (srv.includes("__")) problem = `the MCP server name ${JSON.stringify(server)} is ambiguous in mcp__<server>__<tool> form`;
  problem = problem || argProblem || null;
  return { toolName: `mcp__${srv}__${mcpPart(tool) || "unknown"}`, toolInput: args, ...(problem ? { problem } : {}) };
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
  if (event === "beforeMCPExecution" || event === "afterMCPExecution") {
    const n = typeof rawToolName === "string" ? rawToolName : "";
    canon = toCanonical(n.startsWith("MCP:") || n.startsWith("mcp__") ? n : `MCP:${n}`, rawToolInput, ctx);
  } else if (rawToolName !== null) {
    canon = toCanonical(rawToolName, rawToolInput, ctx);
  } else if (event === "beforeShellExecution" || event === "afterShellExecution" || typeof p.command === "string") {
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
    return {
      agent: ID, hook, sessionId: stableSessionId({}), cwd: null, toolName: "unknown", toolInput: {}, rawToolName: null, rawToolInput: null,
      prompt: null, toolResponse: null, toolResponseText: null, isError: false, transcriptPath: null, raw: payload,
      parseProblem: "CAGIS could not interpret this Cursor hook payload",
    };
  }
}

// ---- sniff ----------------------------------------------------------------------------------------------

// A Cursor payload: its version stamp, its conversation+generation ids, one of its camelCase event names, or the
// Grok TUI's camelCase shape (hookEventName + workspaceRoot). Claude Code, Codex, Gemini, Copilot and Antigravity
// payloads carry none of these.
function sniff(payload) {
  if (!isPlainObject(payload)) return false;
  if (s(payload.cursor_version).trim()) return true;
  if (s(payload.conversation_id) && s(payload.generation_id)) return true;
  if (EVENT_SET.has(s(payload.hook_event_name))) return true;
  return Boolean(s(payload.hookEventName) && s(payload.workspaceRoot));
}

// ---- render ---------------------------------------------------------------------------------------------

const reasonOf = (r, dflt) => (typeof r === "string" && r.trim() ? r : dflt);

// Deny-only, fail closed: anything but an explicit allow is a deny, rendered as BOTH Cursor's JSON and exit 2
// with the reason on stderr. An ask that reaches render undegraded is degraded here too.
function renderApproval(result) {
  const r = isPlainObject(result) ? result : {};
  if (r.decision === "allow") return { stdout: JSON.stringify({ permission: "allow" }), stderr: "", exitCode: 0 };
  let reason = reasonOf(r.reason, DEFAULT_DENY);
  if (r.decision === "ask" && !reason.endsWith(DENY_ONLY_SUFFIX)) reason += DENY_ONLY_SUFFIX;
  return { stdout: JSON.stringify({ permission: "deny", user_message: reason, agent_message: reason }), stderr: reason + "\n", exitCode: 2 };
}

function render(hook, result) {
  const r = isPlainObject(result) ? result : {};
  if (hook === "approval") return renderApproval(result);
  if (hook === "prompt") {
    if (r.block !== true) return { stdout: JSON.stringify({ continue: true }), stderr: "", exitCode: 0 };
    const reason = reasonOf(r.reason, "CAGIS blocked this prompt.");
    return { stdout: JSON.stringify({ continue: false, user_message: reason }), stderr: reason + "\n", exitCode: 2 };
  }
  if (hook === "output") {
    const out = {};
    if (typeof r.redactedText === "string") {
      out.updated_mcp_tool_output = { content: [{ type: "text", text: r.redactedText.trim() ? r.redactedText : "[CAGIS DLP: tool output withheld]" }] };
    }
    if (typeof r.notice === "string" && r.notice.trim()) out.additional_context = r.notice;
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
// call operator before a quoted executable path.
export function cursorCommand(hook, { cliDir, binaryPath = null, nodePath = process.execPath, platform = process.platform } = {}) {
  const line = hookCommandLine({ hook, agentId: ID, cliDir, binaryPath, nodePath, platform });
  return platform === "win32" ? `& ${line}` : line;
}
const stripCallOp = (cmd) => (typeof cmd === "string" ? cmd.replace(/^\s*&\s+/, "") : cmd);

export function cursorHookPlan(command) {
  const gate = command("approval");
  return {
    beforeShellExecution: [{ command: gate, timeout: 30, failClosed: true }],
    beforeMCPExecution: [{ command: gate, timeout: 30, failClosed: true }],
    preToolUse: [{ command: gate, matcher: CURSOR_MATCHERS.approval, timeout: 30, failClosed: true }],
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

// Installed = ~/.cursor, a Cursor CLI on PATH, or the desktop app. Best-effort: a throwing exists() is "absent".
export function cursorInstalled({ home = homedir(), env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const found = detectPresence({ home, env, platform, exists }, { paths: [".cursor"], bins: ["cursor-agent", "cursor"] });
  if (found.installed) return found;
  for (const app of appPaths({ home, env, platform })) {
    try { if (exists(app)) return { installed: true, via: `Cursor app (${app})` }; } catch { /* absent */ }
  }
  return { installed: false, via: null };
}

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
      const paths = hookCommandPaths(stripCallOp(entry.command), platform);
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

function notInstalled() {
  const e = new Error("cagis: Cursor was not found (no ~/.cursor, no cursor / cursor-agent on PATH, no Cursor app) — nothing wired. Install Cursor, then run: cagis install --agent cursor");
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
  if (!cursorInstalled({ home, env, platform, exists }).installed) throw notInstalled();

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
    summary: "Cursor: deny-only gate (failClosed) on shell commands, MCP tool calls, file writes/deletes, sub-agents and web fetches; prompt DLP; MCP output DLP",
    nextSteps: [
      "Cursor reloads hooks.json on its own — check Cursor Settings → Hooks to confirm the CAGIS hooks are listed.",
      "Teams: push the same entries in the system hooks.json via MDM and turn on 'Block until hooks are ready' (a user can edit ~/.cursor/hooks.json).",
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
  const paths = hookCommandPaths(stripCallOp(cmd), platform);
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
  if ("version" in v && !(Number.isInteger(v.version) && v.version >= 1)) {
    res.problems.push(`${label}: "version" must be a positive integer — Cursor may not load it; re-run: cagis install --agent cursor`);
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
  if (!cursorInstalled({ home, env, platform, exists }).installed) return { installed: false, governed: false, via: null, needsTrust: false, problems: [], userWired: false };

  const systemPath = ctx.managedPath ?? systemHooksPath(platform, env);
  const user = inspectSource({ label: "~/.cursor/hooks.json", text: read(cursorPaths({ home, platform }).hooks), platform, exists });
  const system = inspectSource({ label: `system hooks.json (${systemPath})`, text: read(systemPath), platform, exists });
  const governing = user.shell ? "~/.cursor/hooks.json" : system.shell ? `system hooks.json (${systemPath})` : null;
  const problems = [...user.problems, ...(system.holdsCagis ? system.problems : [])];
  if (!governing) problems.push("no CAGIS gate on Cursor's shell commands in ~/.cursor/hooks.json or the system hooks.json — run: cagis install --agent cursor");
  return { installed: true, governed: Boolean(governing), via: governing, needsTrust: false, problems, userWired: user.holdsCagis };
}

// ---- the adapter ----------------------------------------------------------------------------------------

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    approval: Object.freeze({ ask: false, updatedInput: false }),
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
      "Delete is gated as a synthesized `rm -f -- <path>` Bash call, so the org's Bash rm rules apply. The Write/Delete/Task/WebFetch input shapes are undocumented: a call CAGIS cannot read is denied (fail closed), never allowed.",
      "MCP rules see mcp__<server>__<tool> from beforeMCPExecution's mcp_server_name; an MCP call without a server name, or with arguments that are not a JSON object, is denied.",
      "Output DLP and injection scanning cover MCP results only (updated_mcp_tool_output); built-in tool output (shell, file reads) cannot be rewritten by Cursor and is not scanned.",
      "Prompt DLP: a prompt blocked by beforeSubmitPrompt may still reach the model on the next turn (Cursor desktop known issue); headless cursor-agent -p does not run beforeSubmitPrompt.",
      "Third-Party Imports (on by default) also runs CAGIS's Claude Code hooks inside Cursor: CAGIS recognises the Cursor payload and answers in Cursor's format, but a call may be evaluated twice and the imported matchers do not cover every Cursor tool name — turn the Claude Code hook import off once the native hooks are wired.",
      "Windows: hooks run through PowerShell (the wired command starts with `&`) and exit 2 blocks only from Cursor 3.34. PowerShell may prefix stdin with a UTF-8 BOM, which this CAGIS gate does not strip yet: such a call is denied (fail closed), not evaluated, and the prompt/output hooks skip it.",
      "Self-hosted workers before agent CLI 2026.11.19 send no conversation_id: their calls get a local session id and no server session attribution.",
      "The Grok TUI and the legacy cursor-agent CLI apply their own hook rules (the TUI allows on malformed output unless failClosed; the CLI may not load the user hooks.json); coverage there is best-effort.",
    ]),
    minVersion: "3.24",
    capture: 'Add to ~/.cursor/hooks.json (merge into "hooks"; one entry per event you need), use Cursor, run `cagis captures`, then remove it: {"version":1,"hooks":{"beforeShellExecution":[{"command":"cagis hook capture --agent cursor --event beforeShellExecution"}]}}',
  }),
});
