// agent-antigravity.mjs — the Google Antigravity adapter: the Antigravity App, the `agy` CLI, `agy acp` (JetBrains,
// Android Studio, Zed, Xcode) and the VS Code / Visual Studio extensions, which all run the agy backend. The
// contract comes from antigravity.google/docs/hooks and the official changelog (verified Dec 2026). The facts it
// relies on, each with its source, are listed in fixtures/agents/antigravity/README.md.
//
//   hooks.json   ~/.gemini/config/hooks.json (global; shared by the App, CLI, IDE and agy acp). Its top-level keys
//                are GROUP names. PreToolUse / PostToolUse hold {matcher, hooks[]} wrappers. SessionStart /
//                PreInvocation / PostInvocation / Stop hold a flat handler list. CAGIS owns the group
//                "cagis-governance" and never touches another group, except to remove an older CAGIS handler
//                (isCagisCommand).
//   payload      camelCase: toolCall {id, name, args}, conversationId, rootConversationId, workspacePaths, cwd,
//                transcriptPath, lastUserInput, invocationNum (PreInvocation), result / error (PostToolUse).
//   failure      a decision needs exit 0 + ONE JSON object on stdout. A non-zero exit (2 included), a timeout,
//                invalid JSON or an unknown decision is an execution failure that FAILS OPEN for user hooks.
//                So:
//                  - deny is {"decision":"deny","reason"} with exit 0 (never exit 2);
//                  - allow is an EXPLICIT {"decision":"allow"} (before CLI 1.5.30 / App 2.41.1, {} meant deny);
//                  - ask is force_ask (always prompts, ignores a cached "Always Allow"; denied in headless runs);
//                  - the wired gate ends in a fallback that prints the deny, so a missing runtime or a crash still
//                    denies: `|| printf '<deny JSON>'` under sh; `|| echo <deny JSON>` UNQUOTED under cmd.exe,
//                    which would print single quotes literally (not live-tested yet). A TIMEOUT always fails
//                    open (documented in docs.limits).
//
//   toCanonical  run_command and manage_task send_input → Bash {command}; write_file / write_to_file → Write;
//                edit_file / replace_file_content → Edit, or MultiEdit for a list of edits; read_file /
//                view_file → Read; read_url_content → WebFetch; search_web → WebSearch; invoke_subagent / schedule → Task;
//                call_mcp_tool {ServerName, ToolName, Arguments} and eager mcp_<server>_<tool> →
//                mcp__<server>__<tool>. Anything else keeps its raw name and input. Argument keys match
//                case-insensitively (Go's JSON decoding does). A call it cannot fully read (unreadable or
//                conflicting arguments, a ~ / $VAR path, BypassSandbox, a PreToolUse payload without a
//                readable toolCall.name) carries a `problem`, and the gate never auto-allows it.
//   wire         merges the CAGIS group into hooks.json:
//                  - PreToolUse "*" → approval;
//                  - PostToolUse "*" → output DLP, and MCP → usage;
//                  - PreInvocation → prompt DLP;
//                  - SessionStart → inventory (the agent-neutral cache refresh).
//                It validates the file first, backs it up once, and writes atomically with mode 0600.
//   unwire       removes only CAGIS handlers. detect: governed = a CAGIS gate Antigravity will actually run.
// Pure module: Node built-ins + core helpers only; nothing runs at import time; never imports agent-registry.mjs.

import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync, realpathSync, renameSync, rmSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, basename, win32, posix } from "node:path";
import { isPlainObject, isCagisCommand, stableSessionId, detectPresence, parseJsonSafe, readTextSafe } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, splitCommandLine, stableNodePath } from "./hook-io.mjs";

const ID = "antigravity";
const LABEL = "Google Antigravity";
const RUN = `\`cagis install --agent ${ID}\``;
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_ASK = "CAGIS: explicit approval required.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const WITHHELD = "[CAGIS DLP: tool output withheld]";

// The group CAGIS owns in hooks.json, and what each hook matches. "*" on PreToolUse fails closed on tools CAGIS
// does not know yet (browser tools, new built-ins): they reach the gate under their raw name.
export const AG_GROUP = "cagis-governance";
export const AG_MATCHERS = Object.freeze({ approval: "*", output: "*", usage: "^(call_mcp_tool|mcp_.*)$" });
// The gate's own policy call is capped at 6 s (CAGIS_EVAL_TIMEOUT_MS); 60 s keeps a slow cold start well inside
// the handler timeout, because a timeout fails open.
const TIMEOUT_SEC = Object.freeze({ approval: 60, output: 30, usage: 10, prompt: 15, inventory: 15 });
// The deny the wired fallback prints. It must come out of BOTH `sh` (inside single quotes) and cmd.exe's `echo`
// (verbatim, unquoted) byte for byte: no ' and none of cmd.exe's % ! ^ & | < > ( ) (tested).
const FALLBACK_REASON = "CAGIS: the governance gate could not run, its runtime is missing or crashed - blocked, fail closed. Re-run: cagis install --agent antigravity";
export const FALLBACK_DENY_JSON = JSON.stringify({ decision: "deny", reason: FALLBACK_REASON });
// Below this a gate handler can expire before a slow policy call (up to 6 s) returns; below 1 s it never answers.
const MIN_GATE_TIMEOUT_SEC = 15;
const DEFAULT_TIMEOUT_SEC = 30; // Antigravity's default handler timeout

const WRAPPED_EVENTS = new Set(["PreToolUse", "PostToolUse"]);
const FLAT_EVENTS = new Set(["SessionStart", "PreInvocation", "PostInvocation", "Stop"]);
const AG_EVENTS = new Set([...WRAPPED_EVENTS, ...FLAT_EVENTS]);
const META_KEYS = new Set(["enabled", "description"]);

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const nonEmpty = (v) => typeof v === "string" && v.trim() !== "";
const rawText = (v) => (v === undefined || v === null ? "" : typeof v === "string" ? v : safeJson(v));
const lower = (k) => k.toLowerCase();
// A boolean argument that is on. Anything that is not clearly off counts as on (the safer reading).
const flagOn = (v) => !(v === undefined || v === null || v === false || v === 0 || (typeof v === "string" && /^\s*(false|0)?\s*$/i.test(v)));

// ---- canonical tools (DESIGN §1) ---------------------------------------------------------------------

// Current names from the hooks doc, plus the retired names it lists (matchers do not rewrite them, so an older
// build may still send them). Argument keys: current (Path, Content, Target, Replacement, CommandLine) first, then
// the older spellings, which are unverified and accepted defensively.
const SHELL_TOOLS = new Set(["run_command"]);
const WRITE_TOOLS = new Set(["write_file", "write_to_file"]);
const EDIT_TOOLS = new Set(["edit_file", "replace_file_content", "multi_replace_file_content"]);
const READ_TOOLS = new Set(["read_file", "view_file"]);
const FETCH_TOOLS = new Set(["read_url_content"]);
const PATH_KEYS = ["Path", "TargetFile", "AbsolutePath", "FilePath", "file_path"];
const CONTENT_KEYS = ["Content", "CodeContent"];
const TARGET_KEYS = ["Target", "TargetContent", "old_string"];
const REPLACEMENT_KEYS = ["Replacement", "ReplacementContent", "new_string"];
const EDIT_LIST_KEYS = ["Edits", "ReplacementChunks", "Chunks", "Replacements"];
// write_file's documented optional keys (plus the legacy EmptyFile and the toolSummary every call may carry).
const WRITE_KNOWN = new Set([...PATH_KEYS, ...CONTENT_KEYS, "Overwrite", "Append", "ArtifactMetadata", "EmptyFile", "toolSummary"].map(lower));
// manage_task actions that never reach a task's input. send_input does (see manageTask).
const TASK_SAFE_ACTIONS = new Set(["list", "status", "kill"]);

// The native args as an object (a JSON-object string is parsed), else null.
function asObject(input) {
  if (isPlainObject(input)) return input;
  const v = typeof input === "string" ? parseJsonSafe(input, undefined) : undefined;
  return isPlainObject(v) ? v : null;
}

// One argument, under any of its spellings. Antigravity's backend is Go (its changelog reports Go panics), and
// Go's encoding/json matches object keys to fields case-insensitively; which of two duplicates wins is not
// documented. So every key is matched case-insensitively, and two spellings with different values are flagged:
// the rules could see one value while the tool uses the other. Their text values are then joined one per line, so every candidate is scanned and, for a path,
// evaluated as its own subject (the gate splits multi-line file paths; the strictest decision wins).
function field(args, aliases, label, problems) {
  if (!isPlainObject(args)) return undefined;
  const rank = (k) => { const i = aliases.indexOf(k); return i === -1 ? aliases.map(lower).indexOf(lower(k)) + aliases.length : i; };
  const want = new Set(aliases.map(lower));
  const keys = Object.keys(args).filter((k) => want.has(lower(k)) && args[k] !== undefined && args[k] !== null).sort((a, b) => rank(a) - rank(b));
  if (!keys.length) return undefined;
  const values = keys.map((k) => args[k]);
  const distinct = [...new Map(values.map((v) => [safeJson(v), v])).values()];
  if (distinct.length === 1) return distinct[0];
  problems.push(`conflicting ${label} arguments (${keys.join(", ")}) — CAGIS cannot tell which one the tool uses`);
  return distinct.every((v) => typeof v === "string") ? distinct.join("\n") : values[0];
}

// A path the agent's process may expand (~, $VAR, %VAR%) has no single target CAGIS can name: whether Antigravity
// expands it is not documented, so it is kept as sent and flagged rather than joined onto cwd.
const UNRESOLVABLE_PATH = /^~|\$\{?[A-Za-z_]|%[A-Za-z_][A-Za-z0-9_]*%/;

// Paths are resolved against the agent's cwd (and `..` normalised), so a path rule such as `^/repo/src/` sees the
// real target, not a relative or dotted spelling.
function resolvePath(p, cwd, name, problems) {
  if (UNRESOLVABLE_PATH.test(p)) {
    problems.push(`the ${name} path ${JSON.stringify(p)} starts with ~ or names an environment variable — CAGIS cannot tell where it points`);
    return p;
  }
  const winCwd = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd || "");
  if (cwd) return (winCwd ? win32 : posix).resolve(cwd, p);
  if (posix.isAbsolute(p)) return posix.normalize(p);
  return p;
}

const result = (toolName, toolInput, problems) => (problems.length ? { toolName, toolInput, problem: problems.join("; ") } : { toolName, toolInput });

// One path per line (conflicting spellings arrive joined, see field), each resolved on its own.
function filePath(args, name, cwd, problems) {
  const p = field(args, PATH_KEYS, "Path", problems);
  if (nonEmpty(p)) return p.split("\n").map((one) => resolvePath(one, cwd, name, problems)).join("\n");
  problems.push(`no file path in the ${name} arguments`);
  return "";
}

// run_command → Bash. IsDaemon / BypassSandbox map to Claude Code's own Bash keys (run_in_background,
// dangerouslyDisableSandbox). The gate's policy call carries only the command, so it cannot tell an unsandboxed
// run from a sandboxed one: a BypassSandbox call is flagged and never auto-allowed.
function shellCall(rawInput, args) {
  const problems = [];
  const c = field(args, ["CommandLine"], "CommandLine", problems);
  const summary = field(args, ["toolSummary"], "toolSummary", problems);
  let command;
  if (typeof c === "string") command = c;
  else if (Array.isArray(c) && c.length && c.every((x) => typeof x === "string")) command = c.join(" ");
  else {
    // No usable CommandLine: keep every byte visible to the rules and DLP, and never auto-allow it.
    command = rawText(rawInput);
    problems.push("could not read the run_command CommandLine (the gate sees its raw arguments)");
  }
  const toolInput = { command };
  if (nonEmpty(summary)) toolInput.description = summary;
  if (flagOn(field(args, ["IsDaemon"], "IsDaemon", problems))) toolInput.run_in_background = true;
  if (flagOn(field(args, ["BypassSandbox"], "BypassSandbox", problems))) {
    toolInput.dangerouslyDisableSandbox = true;
    problems.push("run_command asks to run outside the Antigravity sandbox (BypassSandbox) — CAGIS policy cannot see that, so it is never auto-allowed");
  }
  return result("Bash", toolInput, problems);
}

function writeCall(name, rawInput, args, cwd) {
  const problems = [];
  const file_path = filePath(args, name, cwd, problems);
  const c = field(args, CONTENT_KEYS, "Content", problems);
  let content = typeof c === "string" ? c : "";
  if (c !== undefined && typeof c !== "string") { content = safeJson(c); problems.push(`the ${name} content is not text`); }
  if (c === undefined && args) {
    // No content under any known spelling, but keys the docs do not list: the content may be in one of them.
    const extra = Object.keys(args).filter((k) => !WRITE_KNOWN.has(lower(k)));
    if (extra.length) { content = safeJson(args); problems.push(`no Content in the ${name} arguments, but unexpected key(s) ${extra.join(", ")} (all scanned)`); }
  }
  if (!args && rawInput !== undefined && rawInput !== null) content = rawText(rawInput);
  return result("Write", { file_path, content }, problems);
}

function editPair(o, label, problems) {
  if (!isPlainObject(o)) return null;
  const t = field(o, TARGET_KEYS, `${label} Target`, problems);
  const r = field(o, REPLACEMENT_KEYS, `${label} Replacement`, problems);
  return typeof t === "string" && typeof r === "string" ? { old_string: t, new_string: r } : null;
}

// One Target/Replacement → Edit. A list of edits (the atomic multi-edit of CLI 1.5.22+, whose argument shape is
// not documented, or the older ReplacementChunks) → MultiEdit. An edit it cannot read is still scanned (its raw
// JSON becomes new_string) and flagged.
function editCall(name, rawInput, args, cwd) {
  const problems = [];
  const file_path = filePath(args, name, cwd, problems);
  const a = args || {};
  const edits = [];
  const t = field(a, TARGET_KEYS, "Target", problems);
  const r = field(a, REPLACEMENT_KEYS, "Replacement", problems);
  if (typeof t === "string" && typeof r === "string") edits.push({ old_string: t, new_string: r });
  else if (t !== undefined || r !== undefined) {
    problems.push(`could not read the ${name} Target/Replacement`);
    edits.push({ old_string: rawText(t), new_string: rawText(r) });
  }
  const list = field(a, EDIT_LIST_KEYS, "edit list", problems);
  if (list !== undefined) {
    if (!Array.isArray(list)) { problems.push(`could not read the ${name} edit list`); edits.push({ old_string: "", new_string: rawText(list) }); }
    else list.forEach((e, i) => {
      const pair = editPair(e, `edit ${i + 1}`, problems);
      if (pair) edits.push(pair);
      else { problems.push(`could not read edit ${i + 1} of the ${name} edit list`); edits.push({ old_string: "", new_string: rawText(e) }); }
    });
  }
  if (!edits.length) {
    problems.push(`could not find the edit (no Target/Replacement) in the ${name} arguments`);
    edits.push({ old_string: "", new_string: rawText(rawInput) });
  }
  if (list === undefined && edits.length === 1) return result("Edit", { file_path, ...edits[0] }, problems);
  return result("MultiEdit", { file_path, edits }, problems);
}

function readCall(name, args, cwd) {
  const problems = [];
  return result("Read", { file_path: filePath(args, name, cwd, problems) }, problems);
}

function fetchCall(name, args) {
  const problems = [];
  const u = field(args, ["Url"], "Url", problems);
  if (!nonEmpty(u)) problems.push(`no URL in the ${name} arguments`);
  return result("WebFetch", { url: nonEmpty(u) ? u : rawText(u) }, problems);
}

// search_web → WebSearch {query, ...every other argument} (as Devin and Gemini CLI map their web search), so a
// WebSearch rule names it the same way for every agent. Its Query under any spelling becomes `query`; the other
// arguments ride along unchanged so the rules and DLP still see every byte. No query → the arguments' text, flagged.
function searchCall(name, rawInput, args) {
  const problems = [];
  const q = field(args, ["query"], "Query", problems);
  const rest = isPlainObject(args) ? Object.fromEntries(Object.entries(args).filter(([k]) => lower(k) !== "query")) : {};
  if (!nonEmpty(q)) problems.push(`no query in the ${name} arguments`);
  return result("WebSearch", { query: nonEmpty(q) ? q : rawText(q ?? (args ? undefined : rawInput)), ...rest }, problems);
}

// manage_task send_input types Input into a background task — typically a shell run_command started with
// IsDaemon — so it is a shell command and is gated as Bash (Bash rules, bashRisk and the shell threat catalog
// apply). The trailing Enter is dropped, so an end-anchored rule still matches. list/status/kill keep the raw
// name. Any other (or no) action is flagged: it may be a new way to reach a task's input.
function manageTask(name, rawInput, args) {
  const problems = [];
  const action = field(args, ["Action"], "Action", problems);
  const verb = typeof action === "string" ? action.toLowerCase().replace(/[^a-z]/g, "") : null;
  if (verb === "sendinput") {
    const task = field(args, ["TaskId"], "TaskId", problems);
    const input = field(args, ["Input"], "Input", problems);
    const description = task === undefined ? "Input to a background task" : `Input to background task ${rawText(task)}`;
    if (typeof input === "string") return result("Bash", { command: input.replace(/[\r\n]+$/, ""), description }, problems);
    problems.push("could not read the manage_task send_input Input (the gate sees its raw arguments)");
    return result("Bash", { command: rawText(input === undefined ? rawInput : input), description }, problems);
  }
  if (verb === null || !TASK_SAFE_ACTIONS.has(verb)) problems.push(`unknown manage_task Action ${JSON.stringify(action ?? null)} — it may send input to a background task`);
  return result(name, args ?? rawInput ?? {}, problems);
}

// invoke_subagent → Task (DESIGN §1: sub-agent launches). Several subagents in one call become one Task: their
// prompts numbered and joined, their roles in the description, their types in subagent_type. An unreadable spec
// is flagged and its raw JSON is scanned as part of the prompt. (define_subagent only defines a type — its
// launches come through here — and send_message talks to one already launched: both keep their raw names.)
function invokeSubagent(rawInput, args) {
  const problems = [];
  const list = field(args, ["Subagents"], "Subagents", problems);
  if (!Array.isArray(list) || !list.length) {
    problems.push("could not read the invoke_subagent Subagents list (the gate sees its raw arguments)");
    return result("Task", { description: "Launch subagents", prompt: rawText(rawInput), subagent_type: "" }, problems);
  }
  const labels = [];
  const types = [];
  const prompts = [];
  list.forEach((s, i) => {
    const o = isPlainObject(s) ? s : null;
    const at = `subagent ${i + 1}`;
    const prompt = field(o, ["Prompt"], `${at} Prompt`, problems);
    const role = field(o, ["Role"], `${at} Role`, problems);
    const type = field(o, ["TypeName"], `${at} TypeName`, problems);
    const ws = field(o, ["Workspace"], `${at} Workspace`, problems);
    labels.push((nonEmpty(role) ? role : nonEmpty(type) ? type : "subagent") + (nonEmpty(ws) ? ` in ${ws}` : ""));
    const kind = nonEmpty(type) ? type : nonEmpty(role) ? role : null;
    if (kind && !types.includes(kind)) types.push(kind);
    if (typeof prompt === "string") prompts.push(prompt);
    else { problems.push(`could not read ${at} of invoke_subagent (its raw spec is scanned)`); prompts.push(rawText(s)); }
  });
  const n = list.length;
  const description = n === 1 ? `Launch subagent: ${labels[0]}` : `Launch ${n} subagents: ${labels.join("; ")}`;
  const prompt = n === 1 ? prompts[0] : prompts.map((p, i) => `[${i + 1}] ${p}`).join("\n\n");
  return result("Task", { description, prompt, subagent_type: types.join(", ") }, problems);
}

// schedule runs Prompt later (once, on a cron or until a condition) as a new agent run → Task, the timing in the
// description and subagent_type "schedule", so a Task rule (e.g. "ask before sub-agents") also covers it.
function scheduleCall(rawInput, args) {
  const problems = [];
  const get = (k) => field(args, [k], k, problems);
  const parts = [];
  const add = (k, fmt) => { const v = get(k); if (v !== undefined) parts.push(fmt(rawText(v))); };
  add("DurationSeconds", (v) => `in ${v}s`);
  add("CronExpression", (v) => `cron ${v}`);
  add("MaxIterations", (v) => `max ${v} runs`);
  add("TimerCondition", (v) => `when ${v}`);
  if (flagOn(get("IsDaemon"))) parts.push("daemon");
  const description = parts.length ? `Scheduled prompt: ${parts.join(", ")}` : "Scheduled prompt";
  const prompt = get("Prompt");
  if (typeof prompt === "string") return result("Task", { description, prompt, subagent_type: "schedule" }, problems);
  problems.push("could not read the schedule Prompt (the gate sees its raw arguments)");
  return result("Task", { description, prompt: rawText(prompt === undefined ? rawInput : prompt), subagent_type: "schedule" }, problems);
}

// MCP arguments → an object (a JSON-object string is parsed). Anything else is kept as {input} and flagged.
function mcpArgs(v) {
  if (v === undefined || v === null) return { input: {} };
  if (isPlainObject(v)) return { input: v };
  const parsed = typeof v === "string" ? parseJsonSafe(v, undefined) : undefined;
  if (isPlainObject(parsed)) return { input: parsed };
  return { input: { input: v }, problem: "could not read the MCP arguments (not a JSON object)" };
}

// Lazy MCP (the default): call_mcp_tool {ServerName, ToolName, Arguments}.
function lazyMcp(args) {
  const problems = [];
  // A conflicting spelling (already flagged) arrives as one name per line: the canonical name uses the first.
  const name = (v, what) => {
    const first = typeof v === "string" ? v.split("\n").find(nonEmpty) : undefined;
    if (first) return first;
    problems.push(`the MCP ${what} name is missing from call_mcp_tool`);
    return "unknown";
  };
  const server = name(field(args, ["ServerName", "server_name", "server"], "ServerName", problems), "server");
  const tool = name(field(args, ["ToolName", "tool_name", "tool"], "ToolName", problems), "tool");
  const { input, problem } = mcpArgs(field(args, ["Arguments", "args"], "Arguments", problems));
  if (problem) problems.push(problem);
  return result(`mcp__${server}__${tool}`, input, problems);
}

// Eager MCP (`eager: true` servers): mcp_<server>_<tool>. With exactly one '_' after the prefix, the split is
// certain. Otherwise it is ambiguous: CAGIS splits at the first '_' and flags the call, so an `mcp__srv__.*` rule
// that might miss it can never be silently bypassed by an auto-allow.
function eagerMcp(name, rawInput) {
  const rest = name.slice("mcp_".length);
  const parts = rest.split("_");
  const { input, problem } = mcpArgs(rawInput);
  const problems = problem ? [problem] : [];
  if (parts.length === 2 && parts[0] && parts[1]) return result(`mcp__${parts[0]}__${parts[1]}`, input, problems);
  const i = rest.indexOf("_");
  const server = i > 0 ? rest.slice(0, i) : rest.replace(/_+$/, "") || "unknown";
  const tool = i > 0 && i < rest.length - 1 ? rest.slice(i + 1) : "unknown";
  problems.unshift(`ambiguous eager MCP tool name ${JSON.stringify(name)} (read as server ${JSON.stringify(server)}, tool ${JSON.stringify(tool)}) — configure the server lazily for exact names`);
  return result(`mcp__${server}__${tool}`, input, problems);
}

// `cwd` (optional) anchors relative file paths.
function toCanonical(rawName, rawInput, cwd = null) {
  const name = typeof rawName === "string" && rawName ? rawName : rawName === undefined || rawName === null || rawName === "" ? "unknown" : String(rawName);
  const args = asObject(rawInput);
  if (SHELL_TOOLS.has(name)) return shellCall(rawInput, args);
  if (WRITE_TOOLS.has(name)) return writeCall(name, rawInput, args, cwd);
  if (EDIT_TOOLS.has(name)) return editCall(name, rawInput, args, cwd);
  if (READ_TOOLS.has(name)) return readCall(name, args, cwd);
  if (FETCH_TOOLS.has(name)) return fetchCall(name, args);
  if (name === "search_web") return searchCall(name, rawInput, args);
  if (name === "manage_task") return manageTask(name, rawInput, args);
  if (name === "invoke_subagent") return invokeSubagent(rawInput, args);
  if (name === "schedule") return scheduleCall(rawInput, args);
  if (name === "call_mcp_tool") return lazyMcp(args);
  if (name.startsWith("mcp__")) { const { input, problem } = mcpArgs(rawInput); return result(name, input, problem ? [problem] : []); }
  if (name.startsWith("mcp_")) return eagerMcp(name, rawInput);
  return { toolName: name, toolInput: rawInput ?? {} };
}

// ---- payloads --------------------------------------------------------------------------------------

// An Antigravity hook payload: a camelCase conversationId plus one Antigravity-only field. Never a snake_case
// payload (Claude Code, Codex, Cursor, Gemini CLI and Antigravity's own portable plugin format all use
// tool_name / session_id / hook_event_name). It catches a CAGIS Claude Code hook that `agy plugin import` brought
// into Antigravity with no --agent. Without it, the gate would answer in Claude's hookSpecificOutput format,
// which Antigravity reads as "no decision" (= allow).
function sniff(payload) {
  if (!isPlainObject(payload)) return false;
  if ("tool_name" in payload || "session_id" in payload || "hook_event_name" in payload) return false;
  if (!nonEmpty(payload.conversationId)) return false;
  return isPlainObject(payload.toolCall) || typeof payload.invocationNum === "number" || Array.isArray(payload.workspacePaths) || AG_EVENTS.has(payload.hookEventName);
}

// PreInvocation runs before EVERY model call, and its prompt (lastUserInput) is scanned on every one of them.
// invocationNum cannot pick out "the first call of a turn": the docs only say it is 0-based, and a resumed
// conversation (`agy --conversation`) starts above 0 (entireio/cli#1287), so gating on it would let a new prompt
// through unscanned. Scanning every call costs nothing on a block — the first call terminates the turn — but a
// non-blocking finding is reported once per model call. Deduplicating needs per-session state, which a pure
// parse cannot keep (see docs.limits).
const promptOf = (p) => (typeof p.lastUserInput === "string" ? p.lastUserInput : null);

// Why the gate cannot tell which tool a PreToolUse payload is for, else null. Such a call may well be
// run_command, so it must never be evaluated as a harmless unknown tool.
function unreadableCall(p) {
  if (!isPlainObject(p.toolCall)) return "the Antigravity payload has no readable toolCall (CAGIS cannot tell which tool this is)";
  if (!nonEmpty(p.toolCall.name)) return "the Antigravity payload has no readable toolCall.name (CAGIS cannot tell which tool this is)";
  return null;
}

const isErrorValue = (e) => (typeof e === "string" ? e.trim() !== "" : isPlainObject(e) ? Object.keys(e).length > 0 : e === true);
const responseText = (v) => (v === undefined || v === null ? null : typeof v === "string" ? v : safeJson(v));

// The session is the ROOT conversation (subagent calls share it). So a secret a subagent read, followed by an
// egress in the parent, completes a chain in ONE trail, and the parent can resolve tokens from the subagent's
// output. This is also what the portable hook format sends as session_id.
function parse(hook, payload) {
  const p = isPlainObject(payload) ? payload : {};
  const call = isPlainObject(p.toolCall) ? p.toolCall : {};
  const rawToolName = call.name ?? null;
  const rawToolInput = call.args ?? null;
  const roots = Array.isArray(p.workspacePaths) ? p.workspacePaths : [];
  const cwd = str(p.cwd) || roots.find((r) => nonEmpty(r)) || null;
  let canon;
  let problem = null;
  try { canon = toCanonical(rawToolName, rawToolInput, cwd); } catch { canon = null; problem = "the Antigravity adapter could not interpret this tool call"; }
  if (isPlainObject(canon) && nonEmpty(canon.problem)) problem = canon.problem;
  if (!isPlainObject(canon) || !nonEmpty(canon.toolName)) canon = { toolName: rawToolName ? String(rawToolName) : "unknown", toolInput: rawToolInput ?? {} };
  if (hook === "approval") problem = unreadableCall(p) || problem;
  const transcriptPath = str(p.transcriptPath) || null;
  const response = p.result === undefined ? null : p.result;
  return {
    agent: ID, hook,
    sessionId: stableSessionId({ sessionId: str(p.rootConversationId) || str(p.conversationId), transcriptPath, cwd }),
    cwd,
    toolName: canon.toolName,
    toolInput: canon.toolInput ?? {},
    rawToolName, rawToolInput,
    prompt: promptOf(p),
    toolResponse: response,
    toolResponseText: responseText(response),
    isError: isErrorValue(p.error),
    transcriptPath,
    raw: payload,
    ...(problem ? { parseProblem: problem } : {}),
  };
}

// ---- render ----------------------------------------------------------------------------------------

const json = (o) => ({ stdout: JSON.stringify(o), stderr: "", exitCode: 0 });
const ALLOW = Object.freeze({ decision: "allow" });

function render(hook, res) {
  const r = isPlainObject(res) ? res : {};
  const reason = str(r.reason).trim();
  if (hook === "approval") {
    // Fail closed: anything that is not an allow or an ask is a deny. Always exit 0: any other exit fails OPEN.
    if (r.decision === "allow") return json(ALLOW);
    if (r.decision === "ask") return json({ decision: "force_ask", reason: reason || DEFAULT_ASK });
    return json({ decision: "deny", reason: reason || DEFAULT_DENY });
  }
  if (hook === "prompt") {
    // errorMessage is shown to the user and not sent to the model. terminate stops the turn before the call. No
    // metadata: before CLI 1.5.29, a terminate with string-map metadata panicked and failed open.
    if (r.block !== true) return json({});
    return json({ injectSteps: [{ errorMessage: { userMessage: reason || DEFAULT_PROMPT_BLOCK } }], terminationBehavior: "terminate" });
  }
  if (hook === "output") {
    // overwriteResult replaces the result before the model sees it. Native PostToolUse has no separate context
    // channel, so the notice rides after the redacted text.
    if (typeof r.redactedText !== "string") return json({});
    const body = r.redactedText.trim() ? r.redactedText : WITHHELD;
    const notice = str(r.notice).trim();
    return json({ overwriteResult: notice ? `${body}\n\n${notice}` : body });
  }
  // capture answers "no objection" on any event. An explicit allow is that answer on PreToolUse ({} meant deny
  // before CLI 1.5.30), and every other event ignores it.
  if (hook === "capture") return json(ALLOW);
  // usage (PostToolUse), inventory (SessionStart) and any other best-effort hook: nothing to say. Still one JSON
  // object — an empty stdout is not JSON, which Antigravity counts as a failed hook run.
  return json({});
}

// ---- hooks.json: plan, validation, matcher ---------------------------------------------------------

// What runs when the gate itself cannot (missing runtime, deleted ~/.cagis/cli, a load-time crash): sh prints the
// single-quoted deny; cmd.exe would print single quotes literally (invalid JSON = fail open), so on Windows the
// deny JSON is echoed unquoted (the research correction for cmd.exe). The Windows form is not live-tested yet.
const fallbackTail = (platform) => (platform === "win32" ? ` || echo ${FALLBACK_DENY_JSON}` : ` || printf '%s\\n' '${FALLBACK_DENY_JSON}'`);

// The CAGIS group for a command builder (hook → command line). Only the gate gets the fallback. The other hooks
// are best-effort: a failure there correctly fails open.
export function agGroup(command, platform = process.platform) {
  const handler = (cmd, timeout) => ({ type: "command", command: cmd, timeout });
  const gate = command("approval") + fallbackTail(platform);
  return {
    enabled: true,
    PreToolUse: [{ matcher: AG_MATCHERS.approval, hooks: [handler(gate, TIMEOUT_SEC.approval)] }],
    PostToolUse: [
      { matcher: AG_MATCHERS.output, hooks: [handler(command("output"), TIMEOUT_SEC.output)] },
      { matcher: AG_MATCHERS.usage, hooks: [handler(command("usage"), TIMEOUT_SEC.usage)] },
    ],
    PreInvocation: [handler(command("prompt"), TIMEOUT_SEC.prompt)],
    SessionStart: [handler(command("inventory"), TIMEOUT_SEC.inventory)],
  };
}

function wirePlan({ command, platform = process.platform } = {}) {
  return { files: [{ path: "~/.gemini/config/hooks.json", kind: "json" }], group: AG_GROUP, hooks: agGroup(command, platform) };
}

// "" / "*" / absent match every tool. Otherwise the matcher is a regex on the tool name. The docs do not say
// whether it must match the whole name, so CAGIS counts a tool as covered only when it does (the stricter reading).
export function agMatcherCovers(matcher, toolName) {
  if (matcher === undefined || matcher === null || matcher === "" || matcher === "*") return true;
  if (typeof matcher !== "string") return false;
  try { return new RegExp(`^(?:${matcher})$`).test(toolName); } catch { return false; }
}

function handlerProblems(h, where) {
  if (!isPlainObject(h)) return [`${where} must be an object`];
  if (h.type !== undefined && h.type !== "command") return [`${where}.type must be "command"`];
  if (!nonEmpty(h.command)) return [`${where}.command must be a non-empty string`];
  if (h.timeout !== undefined && !(typeof h.timeout === "number" && Number.isFinite(h.timeout) && h.timeout > 0)) return [`${where}.timeout must be a positive number of seconds`];
  return [];
}

// What would make Antigravity reject the file (the App rejects never-runnable configs at load time; agy acp
// rejects the whole file). A rejected file runs NO hook, ours included, so wire refuses to write into one.
// Keys it does not know (a group's "description", a future event) are left alone.
export function agHooksFileProblems(obj) {
  if (!isPlainObject(obj)) return ["the top level must be a JSON object of hook groups"];
  const out = [];
  for (const [name, g] of Object.entries(obj)) {
    if (!isPlainObject(g)) { out.push(`group ${JSON.stringify(name)} must be an object`); continue; }
    if (g.enabled !== undefined && typeof g.enabled !== "boolean") out.push(`${name}.enabled must be true or false`);
    for (const [event, list] of Object.entries(g)) {
      if (!AG_EVENTS.has(event)) continue;
      const at = `${name}.${event}`;
      if (!Array.isArray(list)) { out.push(`${at} must be an array`); continue; }
      list.forEach((entry, i) => {
        if (!WRAPPED_EVENTS.has(event)) { out.push(...handlerProblems(entry, `${at}[${i}]`)); return; }
        if (!isPlainObject(entry)) { out.push(`${at}[${i}] must be an object`); return; }
        if (entry.matcher !== undefined && typeof entry.matcher !== "string") out.push(`${at}[${i}].matcher must be a string`);
        if (!Array.isArray(entry.hooks)) { out.push(`${at}[${i}].hooks must be an array`); return; }
        entry.hooks.forEach((h, j) => out.push(...handlerProblems(h, `${at}[${i}].hooks[${j}]`)));
      });
    }
  }
  return out;
}

// ---- merge / strip ---------------------------------------------------------------------------------

const isCagisHandler = (h) => isPlainObject(h) && isCagisCommand(h.command);

// One event's list without CAGIS handlers: flat handlers dropped, wrappers keep the user's handlers (a wrapper
// left empty is dropped).
function stripEvent(list) {
  let removed = 0;
  const out = [];
  for (const e of list) {
    if (isCagisHandler(e)) { removed++; continue; }
    if (isPlainObject(e) && Array.isArray(e.hooks)) {
      const keep = e.hooks.filter((h) => !isCagisHandler(h));
      const n = e.hooks.length - keep.length;
      removed += n;
      if (!n) out.push(e);
      else if (keep.length) out.push({ ...e, hooks: keep });
      continue;
    }
    out.push(e);
  }
  return { list: out, removed };
}

// A group without CAGIS handlers → { group (null when nothing but enabled/description is left), removed }. Never
// mutates its input. Entries are rebuilt with fromEntries/spread, which define keys, so a "__proto__" key stays data.
function stripGroup(g) {
  if (!isPlainObject(g)) return { group: g, removed: 0 };
  let removed = 0;
  const entries = [];
  for (const [k, v] of Object.entries(g)) {
    if (!Array.isArray(v)) { entries.push([k, v]); continue; }
    const r = stripEvent(v);
    removed += r.removed;
    if (r.removed && !r.list.length) continue;
    entries.push([k, r.removed ? r.list : v]);
  }
  if (!removed) return { group: g, removed: 0 };
  return { group: entries.some(([k]) => !META_KEYS.has(k)) ? Object.fromEntries(entries) : null, removed };
}

// Our group, keeping anything the user added inside it: their handlers on our events go after ours, and their
// other events go after our keys. `enabled` is always ours (true).
function ourGroupOver(existing, ours) {
  const theirs = stripGroup(existing).group;
  if (!isPlainObject(theirs)) return ours;
  const entries = Object.entries(ours).map(([k, v]) => (Array.isArray(v) && Array.isArray(theirs[k]) && Object.hasOwn(theirs, k) ? [k, [...v, ...theirs[k]]] : [k, v]));
  for (const [k, v] of Object.entries(theirs)) if (!Object.hasOwn(ours, k)) entries.push([k, v]);
  return Object.fromEntries(entries);
}

// The file with our group in place of the old one (or appended) and every older CAGIS handler removed from the
// other groups. A group that held only CAGIS handlers (e.g. one hand-wired from the docs) is dropped.
function mergeGroup(before, ours) {
  const entries = [];
  const strippedFrom = [];
  let placed = false;
  let wasDisabled = false;
  for (const [name, g] of Object.entries(before)) {
    if (name === AG_GROUP) {
      wasDisabled = isPlainObject(g) && g.enabled === false;
      entries.push([name, ourGroupOver(g, ours)]);
      placed = true;
      continue;
    }
    const r = stripGroup(g);
    if (!r.removed) { entries.push([name, g]); continue; }
    strippedFrom.push(name);
    if (r.group !== null) entries.push([name, r.group]);
  }
  if (!placed) entries.push([AG_GROUP, ours]);
  return { file: Object.fromEntries(entries), strippedFrom, wasDisabled };
}

function holdsCagisHandler(obj) {
  if (!isPlainObject(obj)) return false;
  return Object.values(obj).some((g) => isPlainObject(g) && Object.values(g).some((list) => Array.isArray(list)
    && list.some((e) => isCagisHandler(e) || (isPlainObject(e) && Array.isArray(e.hooks) && e.hooks.some(isCagisHandler)))));
}

// ---- filesystem ------------------------------------------------------------------------------------

// The global hooks file (the same path on every OS, under the user's home).
export const agHooksPath = (home) => join(home, ".gemini", "config", "hooks.json");

// Installed = one of Antigravity's own data dirs or the agy binary (on PATH, at the installer's ~/.local/bin,
// under Visual Studio's managed ~/.gemini/bin, or %LOCALAPPDATA%\agy\bin on Windows). ~/.gemini alone is NOT
// enough (the Gemini CLI owns ~/.gemini/settings.json), and neither is hooks.json: CAGIS itself writes it, and it
// outlives an uninstall.
const INSTALL_PATHS = [".gemini/antigravity", ".gemini/antigravity-cli", ".gemini/antigravity-ide", ".gemini/antigravity-acp", ".local/bin/agy", ".gemini/bin/agy", ".gemini/bin/agy.exe"];
function agInstalled({ home, env, platform, exists }) {
  const found = detectPresence({ home, exists, env, platform }, { paths: INSTALL_PATHS, bins: ["agy"] });
  if (found.installed || platform !== "win32") return found;
  const local = str(env?.LOCALAPPDATA);
  const exe = win32.join(local && win32.isAbsolute(local) ? local : win32.join(home, "AppData", "Local"), "agy", "bin", "agy.exe");
  try { if (exists(exe)) return { installed: true, via: exe }; } catch { /* absent */ }
  return { installed: false, via: null };
}

function notInstalled(home) {
  const e = new Error(`${LABEL} was not found (no \`agy\` on PATH or in ~/.local/bin, no ${join(home, ".gemini", "antigravity")}* data folder) — skipped. Install Antigravity, open it once, then re-run ${RUN}.`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

// The current file as an object ({} for none / blank), or a thrown, actionable error (the file is not touched).
function readHooksFile(path, raw) {
  if (raw === null || !raw.trim()) return {};
  let obj;
  try { obj = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${path} is not valid JSON — left untouched. Fix it (or move it aside), then re-run ${RUN}.`);
  }
  const problems = agHooksFileProblems(obj);
  if (problems.length) {
    const more = problems.length > 1 ? ` and ${problems.length - 1} more` : "";
    throw new Error(`${path} would be rejected by Antigravity (${problems[0]}${more}) — left untouched. Fix it, then re-run ${RUN}.`);
  }
  return obj;
}

// Write through a symlink (dotfile managers) to its target, via a temp file + rename, so a crash never leaves a
// half-written hooks.json (Antigravity would reject it, which disables every hook). Mode 0600.
function writeAtomic(path, text) {
  let target = path;
  try { target = realpathSync(path); } catch { /* a new file */ }
  const tmp = join(dirname(target), `.${basename(target)}.cagis-${process.pid}.tmp`);
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    throw e;
  }
}

function backupOnce(path, backup) {
  if (existsSync(backup)) return;
  copyFileSync(path, backup);
  try { chmodSync(backup, 0o600); } catch { /* best-effort */ }
}

// The node runtime of the CAGIS commands already wired (node form, first one found), else null — so a re-wire
// under another node leaves the file unchanged (never pins a node an upgrade deletes; see stableNodePath).
function wiredNode(file, platform) {
  for (const g of Object.values(file)) {
    if (!isPlainObject(g)) continue;
    for (const list of Object.values(g)) {
      if (!Array.isArray(list)) continue;
      for (const e of list) {
        for (const h of isPlainObject(e) && Array.isArray(e.hooks) ? e.hooks : [e]) {
          if (!isCagisHandler(h)) continue;
          const paths = hookCommandPaths(h.command, platform);
          if (paths && paths.entry) return paths.runtime;
        }
      }
    }
  }
  return null;
}

const WIRE_SUMMARY = "gate (ask → force_ask) on every tool: shell, file writes/edits, reads, web fetch, MCP · prompt DLP (first model call of each turn) · tool-output DLP (overwriteResult)";

// Wire CAGIS into ~/.gemini/config/hooks.json. Throws, writing nothing, when Antigravity is not installed
// (code CAGIS_AGENT_NOT_INSTALLED — its config dir is never created) or when the existing file is invalid.
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync } = {}) {
  if (!agInstalled({ home, env, platform, exists }).installed) throw notInstalled(home);
  const path = agHooksPath(home);
  const raw = readExisting(path);
  const before = readHooksFile(path, raw);
  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing: wiredNode(before, platform) });
  const dir = cliDir || join(home, ".cagis", "cli");
  const command = (hook) => hookCommandLine({ hook, agentId: ID, cliDir: dir, binaryPath, nodePath: runtime, platform });
  const ours = agGroup(command, platform);
  const { file, strippedFrom, wasDisabled } = mergeGroup(before, ours);
  const text = JSON.stringify(file, null, 2) + "\n";
  const changed = raw !== text;
  const backup = path + ".pre-cagis.bak";
  if (changed) {
    mkdirSync(dirname(path), { recursive: true });
    if (raw !== null) backupOnce(path, backup);
    writeAtomic(path, text);
  }
  const warnings = [];
  if (wasDisabled) warnings.push(`the CAGIS group in ${path} was turned off (enabled: false) — CAGIS turned it back on.`);
  if (strippedFrom.length) warnings.push(`replaced older CAGIS hook(s) found in group(s) ${strippedFrom.map((n) => JSON.stringify(n)).join(", ")} of ${path} (the original is kept in ${backup}).`);
  if (platform === "win32") warnings.push("Windows: the gate's cmd.exe fail-closed fallback (`|| echo <deny JSON>`) is not live-tested yet — if it does not print the deny, a missing or crashed CAGIS runtime lets the tool run (fails open).");
  return {
    files: [path], changed, backup: existsSync(backup) ? backup : null, warnings, summary: WIRE_SUMMARY,
    nextSteps: [
      `Restart Antigravity (App / IDE) or start a new \`agy\` session so it reloads ${path}; \`agy -p "/hooks"\` lists the hooks that loaded.`,
      "Needs agy CLI ≥ 1.5.30 / Antigravity App ≥ 2.41.1 — older builds have hook bugs that let tools through.",
    ],
    hooksPath: path,
    commands: { approval: ours.PreToolUse[0].hooks[0].command, output: command("output"), usage: command("usage"), prompt: command("prompt"), inventory: command("inventory") },
  };
}

// Remove every CAGIS handler from hooks.json (our group, hand-wired CAGIS groups, CAGIS handlers in shared groups)
// and leave everything else exactly as it was. Works whether or not Antigravity is still installed; never
// creates a file. Throws, writing nothing, when the file is not a JSON object.
function unwire({ home = homedir() } = {}) {
  const path = agHooksPath(home);
  const none = { changed: false, removed: 0, files: [], hooksPath: path };
  const raw = readExisting(path);
  if (raw === null || !raw.trim()) return none;
  let obj;
  try { obj = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${path} is not valid JSON — left untouched. Remove the "${AG_GROUP}" group (and any command containing \`--agent ${ID}\`) by hand.`);
  }
  if (!isPlainObject(obj)) throw new Error(`${path} is not a JSON object — left untouched.`);
  let removed = 0;
  const entries = [];
  for (const [name, g] of Object.entries(obj)) {
    const r = stripGroup(g);
    removed += r.removed;
    if (!(r.removed && r.group === null)) entries.push([name, r.group]);
  }
  if (!removed) return none;
  backupOnce(path, path + ".pre-cagis.bak");
  writeAtomic(path, JSON.stringify(Object.fromEntries(entries), null, 2) + "\n");
  return { changed: true, removed, files: [path], hooksPath: path };
}

// ---- detect ----------------------------------------------------------------------------------------

// A CAGIS handler that is meant to be the gate: `hook approval`, or the old direct gate script (which no longer
// runs on its own — see gateBlocker).
const APPROVAL_CMD = /\bhook\s+approval\b|claude-approval-hook-v2\.mjs/;
const AGENT_ARG = /--agent(?:=|\s+)["']?([^\s"']*)/;
// The command proper — without a `|| …` fallback, whose deny reason itself mentions `--agent antigravity` — and
// the fallback after the first `||` (null when there is none).
const FALLBACK_SPLIT = /\s\|\|\s/;
const commandHead = (cmd) => cmd.split(FALLBACK_SPLIT)[0];
const fallbackOf = (cmd) => { const m = cmd.match(FALLBACK_SPLIT); return m ? cmd.slice(m.index + m[0].length).trim() : null; };

// A `cagis hook approval` command in a form hookCommandLine writes (node + cagis-bin.mjs, or the cagis binary):
// the only forms that print a decision. Anything else — e.g. `node …/claude-approval-hook-v2.mjs`, an
// export-only module that exits 0 with no output, which Antigravity reads as allow — is not a gate.
function isGateCommand(head, platform) {
  const found = hookCommandPaths(head, platform);
  if (!found) return false;
  return splitCommandLine(head, platform)[found.entry === null ? 2 : 3] === "approval";
}

// cmd.exe's `echo` prints its text verbatim, except that %VAR% (and !VAR! under delayed expansion) expand
// anywhere and ^ & | < > ( ) act outside double quotes.
function cmdEchoLiteral(text) {
  if (/[%!]/.test(text)) return false;
  let quoted = false;
  for (const c of text) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && /[\^&|<>()]/.test(c)) return false;
  }
  return !quoted;
}

// What a fallback prints, when CAGIS can tell: sh `printf '<text>'`, `printf '%s\n' '<text>'` or `echo <words>`;
// cmd.exe `echo <text>`. Else null.
function fallbackOutput(tail, platform) {
  if (platform === "win32") {
    const m = tail.match(/^echo\s(.*)$/s);
    return m && cmdEchoLiteral(m[1].trim()) ? m[1].trim() : null;
  }
  const w = splitCommandLine(tail, platform);
  if (w[0] === "echo") return w.slice(1).join(" ");
  if (w[0] === "printf" && w.length === 2 && !/[%\\]/.test(w[1])) return w[1];
  if (w[0] === "printf" && w.length === 3 && /^%s(\\n)?$/.test(w[1])) return w[2];
  return null;
}
const printsDeny = (tail, platform) => { const o = parseJsonSafe(fallbackOutput(tail, platform) ?? "", undefined); return isPlainObject(o) && o.decision === "deny"; };
const gateTimeout = (h) => (typeof h.timeout === "number" ? h.timeout : DEFAULT_TIMEOUT_SEC);
const COVERAGE = Object.freeze([
  ["write_file", "file writes (write_file)"],
  ["edit_file", "file edits (edit_file)"],
  ["call_mcp_tool", "MCP tools (call_mcp_tool / mcp_*)"],
  ["cagis_unlisted_tool", "other tools (browser, subagents, new built-ins)"],
]);

// Why a wired gate's command cannot start (an upgrade removed the wired node, ~/.cagis/cli was deleted, the
// binary moved), else null. Only absolute paths are checked; a PATH- or $HOME-relative word resolves at run time.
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

// Every CAGIS approval handler in a PreToolUse wrapper of any group.
function gatesIn(file) {
  const out = [];
  for (const [name, g] of Object.entries(file)) {
    if (!isPlainObject(g) || !Array.isArray(g.PreToolUse)) continue;
    for (const entry of g.PreToolUse) {
      if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) continue;
      for (const h of entry.hooks) if (isCagisHandler(h) && APPROVAL_CMD.test(commandHead(h.command))) out.push({ name, group: g, entry, handler: h });
    }
  }
  return out;
}

// Why this gate does not govern Antigravity's shell tool, else null.
function gateBlocker(gate, platform, exists) {
  const head = commandHead(gate.handler.command);
  if (gate.group.enabled === false) return `the group is turned off (enabled: false) — re-run ${RUN}`;
  if (!agMatcherCovers(gate.entry.matcher, "run_command")) return `the CAGIS gate's matcher ${JSON.stringify(gate.entry.matcher)} does not cover run_command (shell) — re-run ${RUN}`;
  if (!isGateCommand(head, platform)) return `the CAGIS gate is not a \`hook approval\` command CAGIS can run (an old or hand-written form, e.g. the export-only claude-approval-hook-v2.mjs, which prints no decision — Antigravity reads that as allow) — re-run ${RUN}`;
  const agent = head.match(AGENT_ARG);
  if (agent && agent[1] !== ID) return `the CAGIS gate answers as '${agent[1]}' (--agent ${agent[1]}), a format Antigravity reads as no decision (allow) — re-run ${RUN}`;
  if (gateTimeout(gate.handler) < 1) return `the CAGIS gate's timeout of ${gate.handler.timeout} s is too short for it to ever answer (a timeout fails open) — re-run ${RUN}`;
  const gone = missingRuntime(head, platform, exists);
  if (gone) return `wired, but ${gone} — Antigravity cannot start the CAGIS gate; re-run ${RUN}`;
  return null;
}

function gateNotes(gate, working, platform) {
  const notes = [];
  const at = `group ${JSON.stringify(gate.name)}`;
  const cmd = gate.handler.command;
  const tail = fallbackOf(cmd);
  if (!AGENT_ARG.test(commandHead(cmd))) notes.push(`${at}: the CAGIS gate has no --agent antigravity (an older or hand-written form that relies on payload detection) — re-run ${RUN}`);
  if (tail === null) notes.push(`${at}: the CAGIS gate has no fail-closed fallback — if its runtime is missing or crashes, Antigravity runs the tool; re-run ${RUN}`);
  else if (!printsDeny(tail, platform)) notes.push(`${at}: the CAGIS gate's fallback does not print a deny (Antigravity reads invalid JSON or any other answer as allow) — if its runtime is missing or crashes, Antigravity runs the tool; re-run ${RUN}`);
  else if (platform === "win32") notes.push(`${at}: Windows: the gate's cmd.exe fail-closed fallback (\`|| echo <deny JSON>\`) is not live-tested yet — a missing or crashed runtime may still let tools run`);
  const timeout = gateTimeout(gate.handler);
  if (timeout < MIN_GATE_TIMEOUT_SEC) notes.push(`${at}: the CAGIS gate's timeout of ${timeout} s can expire before a slow policy call returns (the gate allows it up to 6 s), and a timeout fails open — re-run ${RUN}`);
  for (const [tool, what] of COVERAGE) {
    if (!working.some((g) => agMatcherCovers(g.entry.matcher, tool))) notes.push(`${what} not gated — re-run ${RUN}`);
  }
  return notes;
}

function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform } = {}) {
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  if (!agInstalled({ home, env, platform, exists }).installed) return { installed: false, governed: false, via: null, problems: [], userWired: false };
  const path = (platform === "win32" ? win32 : posix).join(home, ".gemini", "config", "hooks.json");
  const notGoverned = (problems, userWired = false) => ({ installed: true, governed: false, via: null, problems, userWired });
  const text = read(path);
  if (!text.trim()) return notGoverned([`no CAGIS gate in ${path} — run ${RUN}`]);
  const file = parseJsonSafe(text, undefined);
  const userWired = holdsCagisHandler(file);
  if (file === undefined) return notGoverned([`${path} is not valid JSON — Antigravity ignores it (no hook in it runs); fix it, then re-run ${RUN}`], userWired);
  const rejected = agHooksFileProblems(file);
  if (rejected.length) return notGoverned([`${path} would be rejected by Antigravity (${rejected[0]}) — no hook in it runs; fix it, then re-run ${RUN}`], userWired);
  const gates = gatesIn(file);
  if (!gates.length) return notGoverned([`no CAGIS gate in ${path} — run ${RUN}`], userWired);
  const problems = [];
  const working = [];
  for (const g of gates) {
    const blocker = gateBlocker(g, platform, exists);
    if (blocker) problems.push(`group ${JSON.stringify(g.name)}: ${blocker}`);
    else working.push(g);
  }
  if (!working.length) return notGoverned(problems, userWired);
  problems.push(...gateNotes(working[0], working, platform));
  return { installed: true, governed: true, via: `${path} (group ${JSON.stringify(working[0].name)})`, problems, userWired };
}

// ---- the adapter -----------------------------------------------------------------------------------

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    // channel json: only exit 0 + ONE JSON object decides; any non-zero exit (2 included) or a timeout fails open.
    approval: Object.freeze({ ask: true, updatedInput: false, channel: "json", timeoutMs: TIMEOUT_SEC.approval * 1000, readOnly: Object.freeze([...READ_TOOLS]) }), // ask → force_ask; no overwrite (see docs.limits)
    prompt: Object.freeze({ block: true }), // PreInvocation terminate
    output: Object.freeze({ rewrite: true, via: "overwriteResult" }),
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
    coverage: "PreToolUse gate on EVERY tool (matcher *): run_command and manage_task send_input → Bash, write_file / edit_file → Write / Edit / MultiEdit, read_file → Read, read_url_content → WebFetch, search_web → WebSearch, invoke_subagent / schedule → Task, MCP (call_mcp_tool, eager mcp_*) → mcp__<server>__<tool>, any other tool by its raw name; ask → force_ask; prompt DLP on every model call (PreInvocation terminate); tool-output DLP (PostToolUse overwriteResult).",
    limits: Object.freeze([
      "user hooks FAIL OPEN in Antigravity: a crashed, missing or timed-out hook, a non-zero exit, invalid JSON or an unknown decision lets the tool run. CAGIS always answers with exit 0 and one JSON object. The wired gate ends in a fallback that prints a deny (`|| printf '<deny JSON>'` on macOS/Linux, `|| echo <deny JSON>` on Windows), so a missing runtime or a crash still denies, but a gate that times out (60 s) still fails open. The gate's own watchdog answers first: at the agent's timeout minus a safety margin it renders the CAGIS_FAIL_MODE decision (deny by default) — only a gate stuck in synchronous work, or one that never got to start, still reaches the agent's timeout (48 s here)",
      "Windows: the gate's cmd.exe fallback echoes the deny JSON unquoted (cmd.exe would print single quotes literally, which is invalid JSON and fails open). It is not live-tested yet, so on Windows a missing or crashed runtime may still let tools run (`cagis agents` says so)",
      "~/.gemini/config/hooks.json is user-editable: deleting the CAGIS group or setting `enabled: false` turns governance off (`cagis agents` reports it). There is no documented locked or organization-required hook location",
      "the CAGIS group has a fixed name (cagis-governance), and how Antigravity merges groups with the same name from different files is not documented: a trusted workspace's .agents/hooks.json (or a parent folder's) that defines a group with the same name — say with `enabled: false` — may shadow it. `cagis agents` reads only the global file. A trusted workspace's hooks can already run any command as you, so trust only repositories you trust",
      "not governed: Antigravity Web / Remote Agents (including `agy --remote-agent`), the Python SDK, and the legacy standalone ACP extension. The standalone IDE 2.x and the Eclipse extension are unverified (community tests saw no hook calls)",
      "only the global hooks file is wired: a workspace .agents/hooks.json is inert until the workspace is trusted",
      "eager MCP tools (mcp_<server>_<tool>) with more than one '_' cannot be split reliably: CAGIS reads them by the first '_' and never auto-allows them. Lazy call_mcp_tool (the default) is exact",
      "manage_task send_input (typing into a background task, e.g. a shell started with IsDaemon) is gated as Bash with the Input as the command, even when the task is not a shell. manage_task list/status/kill, define_subagent, send_message and the browser tools are gated under their raw names",
      "run_command with BypassSandbox is never auto-allowed (force_ask; denied in headless runs): the policy call carries only the command, so policy cannot tell it from a sandboxed run",
      "a file path that starts with ~ or names an environment variable ($HOME, %USERPROFILE%) is not resolved (whether Antigravity expands it is not documented); it is kept as sent and never auto-allowed. Two spellings of one argument with different values (Path and path) are never auto-allowed either",
      "no input rewrite (updatedInput / overwrite): a CGS_ token the model copies from redacted output reaches the tool as the token, not the secret",
      "prompt DLP runs on every model call: PreInvocation fires before each one, and invocationNum is not a per-turn counter (a resumed conversation starts above 0), so CAGIS cannot tell the first call of a turn. A blocked prompt stops the turn at its first call, but a non-blocking DLP or injection finding is reported once per model call of that turn",
      "prompt DLP stops the turn before the model call (PreInvocation terminate), but the prompt is already in the conversation history; whether a later turn sends it to the model is not documented — rotate a blocked secret",
      "tool-output DLP needs CLI 1.5.22 / App 2.38 (`result`, `overwriteResult`). A failing output hook leaves the original output. An injection warning without a DLP rewrite is not shown to the model (native PostToolUse has no context channel). The runtime `error` text is not scanned",
      "every tool call (reads, search and MCP included) goes through the gate (matcher *). A native read (read_file / view_file → Read) is allowed without a policy call, as Claude Code never gates reads; every other tool, search included, follows the org's medium-risk policy. Offline, a tool with no policy.json rule asks",
      "version floors are not checked: before CLI 1.5.30 / App 2.41.1 Antigravity has fail-open hook bugs (ask/deny ignored on some tools before CLI 1.5.27, force_ask bypassed for file reads and writes before 1.5.24, an empty decision read as deny before 1.5.30). Hook calls under `--dangerously-skip-permissions` / Turbo are unverified",
      "headless `agy -p`: force_ask cannot prompt and is denied (fail closed)",
      "there is no SessionEnd event (Stop fires every turn): a conversation's local token vault and chain trail are not wiped when it ends, and forensic transcript capture is not wired",
    ]),
    minVersion: "agy CLI 1.5.30 / Antigravity App 2.41.1 (hooks exist earlier, but older builds have fail-open hook bugs; quoted Windows hook commands need CLI 1.5.8 / App 2.33.0)",
    capture: 'Add this group to ~/.gemini/config/hooks.json (keep your other groups; re-running `cagis install` removes it), restart Antigravity, use it, then run `cagis captures`: {"cagis-capture":{"enabled":true,"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"cagis hook capture --agent antigravity --event PreToolUse"}]}],"PostToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"cagis hook capture --agent antigravity --event PostToolUse"}]}],"PreInvocation":[{"type":"command","command":"cagis hook capture --agent antigravity --event PreInvocation"}],"SessionStart":[{"type":"command","command":"cagis hook capture --agent antigravity --event SessionStart"}],"Stop":[{"type":"command","command":"cagis hook capture --agent antigravity --event Stop"}]}}',
  }),
});
