// agent-gemini-cli.mjs — the Gemini CLI adapter (DESIGN §1–§2). Behaviour checked against the google-gemini/gemini-cli
// source at tag v0.74.1 (paths below are under packages/); the stdin fields each fixture pins are listed, with
// their source, in fixtures/agents/gemini-cli/README.md.
//
//   toCanonical  run_shell_command → Bash; write_file → Write; replace → Edit (relative paths resolved against
//                cwd, as core/src/tools/{write-file,edit}.ts resolve them); web_fetch → WebFetch (url from `url`,
//                else every http(s) token of `prompt`, as tools/web-fetch.ts parsePrompt reads it — more than one
//                URL is a `problem`, because one WebFetch subject cannot carry several); invoke_agent → Task;
//                activate_skill → Skill; read_file/glob/grep_search/list_directory/google_web_search → Claude's
//                read-only names; MCP (`mcp_<server>_<tool>`, tools/mcp-tool.ts) → mcp__<server>__<tool> from the
//                payload's mcp_context (without it the split is ambiguous: a `problem`); anything else keeps its
//                raw name and input.
//   render       Gemini reads stdout (else stderr) and a JSON object there WINS over the exit code
//                (core/src/hooks/hookRunner.ts) — so Claude's JSON + exit 2 (dualFormDeny) is an ALLOW here.
//                approval: allow → {"decision":"allow"} (a no-op, scheduler/hook-utils.ts); anything else →
//                {"decision":"deny","reason"} on stdout, exit 0 (exit 0 also avoids the "hook failed" warning).
//                ask is never rendered: Gemini skips it for trusted MCP servers and lets it override a policy deny
//                (scheduler/scheduler.ts), so caps.ask is false and the core turns it into a deny.
//                prompt (BeforeAgent): block → {"decision":"deny","reason"} (the turn is blocked).
//                output (AfterTool): a redaction → {"decision":"deny","reason": notice + redacted text} — Gemini
//                then hands the model "Tool result blocked: <reason>" INSTEAD of the result
//                (core/src/core/coreToolHookTriggers.ts); a notice alone → hookSpecificOutput.additionalContext.
//   wire         ~/.gemini/settings.json (GEMINI_CLI_HOME moves it: core/src/utils/paths.ts homedir(),
//                core/src/config/storage.ts) → "hooks": BeforeTool gate, BeforeAgent prompt DLP, AfterTool output
//                DLP + asset usage, SessionStart inventory, SessionEnd cleanup. The file is JSONC (cli/src/config/
//                settings.ts: JSON.parse(stripJsonComments(…))): only the "hooks" value is rewritten, so every
//                other key, comment and the formatting outside it survive; written atomically (temp + rename,
//                like Gemini's own writer cli/src/utils/commentJson.ts), mode 0600, through a symlink.
//   unwire       removes only CAGIS handlers (isCagisCommand) from settings.json "hooks".
//   detect       installed = gemini on PATH or Gemini's settings/installation_id/oauth_creds file (a bare
//                ~/.gemini is not enough: Antigravity uses ~/.gemini/config). governed = a CAGIS BeforeTool gate
//                whose matcher covers run_shell_command (hooks/hookPlanner.ts semantics), that can start, is not
//                listed in hooksConfig.disabled, with hooksConfig.enabled not false (system > user > system
//                defaults; a system file Gemini would skip — not root-owned, or group/other-writable — is
//                ignored, cli/src/config/settings.ts + core/src/utils/security.ts), and the env does not force
//                every folder untrusted (core/src/utils/trust.ts: untrusted folders run no settings hooks).
// Pure module: nothing runs at import time; never imports agent-registry.mjs (it imports this).

import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, renameSync, realpathSync, rmSync, chmodSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, basename, isAbsolute, win32, posix } from "node:path";
import { claudeShapedEvent, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, detectPresence } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";

const ID = "gemini-cli";
const LABEL = "Gemini CLI";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const WITHHELD = "[CAGIS DLP: tool output withheld]";
const INSTALL_HINT = "`cagis install --agent gemini-cli`";

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };

// ---- canonical tools -------------------------------------------------------------------------------

function resolvePath(p, cwd) {
  if (!p || !cwd) return p;
  const api = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? win32 : posix;
  return api.resolve(cwd, p);
}

// web_fetch: the `url` parameter when set, else every whitespace-separated http(s):// token of the prompt,
// normalised by new URL() — exactly the URLs Gemini fetches (tools/web-fetch.ts).
function fetchUrls(input) {
  if (input.url !== undefined && input.url !== null && input.url !== "") return typeof input.url === "string" ? { urls: [input.url] } : { urls: [], bad: true };
  const urls = [];
  for (const token of str(input.prompt).split(/\s+/)) {
    if (!token.includes("://")) continue;
    try {
      const u = new URL(token);
      if ((u.protocol === "http:" || u.protocol === "https:") && !urls.includes(u.href)) urls.push(u.href);
    } catch { /* Gemini refuses a malformed URL itself (validateToolParams) — nothing is fetched */ }
  }
  return { urls };
}

function mcpArgs(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "string") return input;
  const v = parseJsonSafe(input, undefined);
  return isPlainObject(v) ? v : { input };
}

const withProblem = (canon, problem) => (problem ? { ...canon, problem } : canon);
const pathProblem = (tool, p) => (typeof p === "string" && p ? null : `${tool} without a string file_path`);

// `ctx` (optional): { cwd } anchors relative file paths; { mcpContext } is the payload's mcp_context.
function toCanonical(rawName, rawInput, ctx) {
  const name = (typeof rawName === "string" ? rawName : rawName === undefined || rawName === null ? "" : String(rawName)) || "unknown"; // String([]) is ""
  const c = isPlainObject(ctx) ? ctx : {};
  const cwd = str(c.cwd);
  const input = isPlainObject(rawInput) ? rawInput : {};
  switch (name) {
    case "run_shell_command": {
      if (typeof input.command === "string") {
        return { toolName: "Bash", toolInput: typeof input.description === "string" ? { command: input.command, description: input.description } : { command: input.command } };
      }
      // No recognisable command: keep every byte visible to the rules and DLP, and never auto-allow it.
      return { toolName: "Bash", toolInput: { command: rawInput === undefined ? "" : safeJson(rawInput) }, problem: "run_shell_command without a string command" };
    }
    case "write_file":
      return withProblem({ toolName: "Write", toolInput: { file_path: resolvePath(str(input.file_path), cwd), content: str(input.content) } }, pathProblem("write_file", input.file_path));
    case "replace": {
      const out = { file_path: resolvePath(str(input.file_path), cwd), old_string: str(input.old_string), new_string: str(input.new_string) };
      if (input.allow_multiple === true) out.replace_all = true;
      return withProblem({ toolName: "Edit", toolInput: out }, pathProblem("replace", input.file_path));
    }
    case "read_file":
      return { toolName: "Read", toolInput: { file_path: resolvePath(str(input.file_path), cwd) } };
    case "glob":
    case "grep_search":
    case "search_file_content": {
      const out = { pattern: str(input.pattern) };
      if (typeof input.dir_path === "string") out.path = input.dir_path;
      return { toolName: name === "glob" ? "Glob" : "Grep", toolInput: out };
    }
    case "list_directory":
      return { toolName: "LS", toolInput: { path: str(input.dir_path) } };
    case "google_web_search":
      return { toolName: "WebSearch", toolInput: { query: str(input.query) } };
    case "web_fetch": {
      const { urls, bad } = fetchUrls(input);
      const canon = { toolName: "WebFetch", toolInput: { url: urls.join("\n"), prompt: str(input.prompt) } };
      if (bad) return { ...canon, toolInput: { ...canon.toolInput, url: safeJson(input.url) }, problem: "web_fetch with a non-string url" };
      return withProblem(canon, urls.length > 1 ? `web_fetch names ${urls.length} URLs in one call (each would need its own policy check)` : null);
    }
    case "invoke_agent":
      return { toolName: "Task", toolInput: { description: str(input.agent_name), prompt: str(input.prompt), subagent_type: str(input.agent_name) } };
    case "activate_skill":
      return { toolName: "Skill", toolInput: { skill: str(input.name) } };
    default:
      break;
  }
  if (name.startsWith("mcp_")) {
    const m = isPlainObject(c.mcpContext) ? c.mcpContext : {};
    if (typeof m.server_name === "string" && m.server_name && typeof m.tool_name === "string" && m.tool_name) {
      return { toolName: `mcp__${m.server_name}__${m.tool_name}`, toolInput: mcpArgs(rawInput) };
    }
    // mcp_<server>_<tool>: both parts may contain "_", so only mcp_context can say where one ends. Guess at the
    // first "_" (rules on the server name still see it) and never auto-allow the call.
    const rest = name.slice(4);
    const cut = rest.indexOf("_");
    const guess = cut > 0 && cut < rest.length - 1 ? `mcp__${rest.slice(0, cut)}__${rest.slice(cut + 1)}` : name;
    return { toolName: guess, toolInput: mcpArgs(rawInput), problem: `MCP tool ${JSON.stringify(name)} arrived without mcp_context — its server and tool names are ambiguous` };
  }
  return { toolName: name, toolInput: rawInput ?? {} };
}

// What the model sees of a tool result: AfterTool's tool_response.llmContent (a string, a GenAI Part or Part[]).
// Parts become content blocks, so the output hook scans their text and keeps binary data (inlineData) out of
// the DLP scan and out of the redacted text — the same treatment an MCP image gets on Claude Code.
function contentBlock(part) {
  if (typeof part === "string") return { type: "text", text: part };
  if (isPlainObject(part) && typeof part.text === "string") return { type: "text", text: part.text };
  if (isPlainObject(part) && isPlainObject(part.inlineData)) {
    const mime = str(part.inlineData.mimeType);
    const type = mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" : "inline_data";
    return { type, mimeType: mime };
  }
  return { type: "text", text: safeJson(part) };
}
function modelContent(resp) {
  if (!("llmContent" in resp)) return resp;
  const c = resp.llmContent;
  if (Array.isArray(c)) return c.map(contentBlock);
  if (isPlainObject(c)) return [contentBlock(c)];
  return c;
}
const blocksText = (v) => (Array.isArray(v) ? v.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n") : typeof v === "string" ? v : v === undefined || v === null ? null : safeJson(v));

// A Gemini hook event: these hook_event_name values exist only in Gemini CLI (hooks/types.ts HookEventName).
// SessionStart / SessionEnd / Notification are shared with Claude Code, so they never identify Gemini. Catches a
// CAGIS Claude hook copied into Gemini by `gemini hooks migrate` (it carries no --agent): without this the gate
// would answer in Claude's format, which Gemini reads as no decision (allow).
const GEMINI_ONLY_EVENTS = new Set(["BeforeTool", "AfterTool", "BeforeAgent", "AfterAgent", "BeforeModel", "AfterModel", "BeforeToolSelection", "PreCompress"]);
function sniff(payload) {
  return isPlainObject(payload) && GEMINI_ONLY_EVENTS.has(payload.hook_event_name);
}

function parse(hook, payload) {
  const p = isPlainObject(payload) ? payload : {};
  const ctx = { cwd: str(p.cwd), mcpContext: p.mcp_context };
  const ev = claudeShapedEvent(ID, hook, payload, (n, i) => toCanonical(n, i, ctx));
  if (!isPlainObject(p.tool_response)) return ev;
  const resp = p.tool_response;
  const content = modelContent(resp);
  const error = resp.error;
  const failed = (isPlainObject(error) && Object.keys(error).length > 0) || (typeof error === "string" && error.trim() !== "");
  return { ...ev, toolResponse: content, toolResponseText: blocksText(content), isError: ev.isError || failed };
}

// ---- render ----------------------------------------------------------------------------------------

const json = (o) => ({ stdout: JSON.stringify(o), stderr: "", exitCode: 0 });
const deny = (reason, fallback) => json({ decision: "deny", reason: str(reason).trim() ? str(reason) : fallback });

function render(hook, result) {
  const r = isPlainObject(result) ? result : {};
  if (hook === "approval") return r.decision === "allow" ? json({ decision: "allow" }) : deny(r.reason, DEFAULT_DENY); // not an allow ⇒ deny (fail closed)
  if (hook === "prompt") return r.block === true ? deny(r.reason, DEFAULT_PROMPT_BLOCK) : passThrough();
  if (hook === "output") {
    const notice = str(r.notice).trim();
    if (typeof r.redactedText === "string") {
      const text = r.redactedText.trim() ? r.redactedText : WITHHELD;
      return json({ decision: "deny", reason: notice ? `${notice}\n\n${text}` : text });
    }
    return notice ? json({ hookSpecificOutput: { hookEventName: "AfterTool", additionalContext: notice } }) : passThrough();
  }
  return passThrough();
}

// ---- the wiring plan + matcher semantics -------------------------------------------------------------

// Tool names (tools/definitions/base-declarations.ts, tool-names.ts). The gate takes Claude Code's mutating set:
// shell, file writes (save_memory writes GEMINI.md on older releases), web_fetch, sub-agents, discovered tools
// (they run a configured command) and every MCP tool. Matchers are anchored: Gemini's are unanchored regexes.
export const GEMINI_MATCHERS = Object.freeze({
  approval: "^(run_shell_command|write_file|replace|web_fetch|invoke_agent|save_memory|discovered_tool_.*|mcp_.*)$",
  output: "^(run_shell_command|read_file|read_many_files|web_fetch|google_web_search|grep_search|search_file_content|glob|invoke_agent|read_mcp_resource|discovered_tool_.*|mcp_.*)$",
  usage: "^(invoke_agent|activate_skill|mcp_.*)$",
});
const TIMEOUT_MS = Object.freeze({ approval: 30000, prompt: 15000, output: 30000, usage: 10000, inventory: 15000, "session-end": 10000 });
const handler = (command, hook) => ({ type: "command", command: command(hook), timeout: TIMEOUT_MS[hook] });

function geminiHookPlan(command) {
  return {
    BeforeTool: [{ matcher: GEMINI_MATCHERS.approval, hooks: [handler(command, "approval")] }],
    BeforeAgent: [{ hooks: [handler(command, "prompt")] }],
    AfterTool: [
      { matcher: GEMINI_MATCHERS.output, hooks: [handler(command, "output")] },
      { matcher: GEMINI_MATCHERS.usage, hooks: [handler(command, "usage")] },
    ],
    SessionStart: [{ hooks: [handler(command, "inventory")] }],
    SessionEnd: [{ hooks: [handler(command, "session-end")] }],
  };
}

// hooks/hookPlanner.ts matchesToolName: no matcher, "" or "*" (trimmed) match every tool; otherwise an
// UNANCHORED regex; a pattern that is not a valid regex matches only the identical tool name.
export function geminiMatcherCovers(matcher, toolName) {
  if (matcher === undefined || matcher === null) return true;
  if (typeof matcher !== "string") return false;
  const m = matcher.trim();
  if (m === "" || m === "*") return true;
  try { return new RegExp(m).test(toolName); } catch { return m === toolName; }
}

// Gemini runs hooks through `bash -c` (Unix) or PowerShell (Windows: shell-utils.ts getShellConfiguration). In
// PowerShell a line that starts with a quoted path is an expression, not a command, so it needs the call operator.
function geminiCommand(hook, { cliDir, binaryPath, nodePath, platform }) {
  const line = hookCommandLine({ hook, agentId: ID, cliDir, binaryPath, nodePath, platform });
  return platform === "win32" ? `& ${line}` : line;
}
const commandPaths = (cmd, platform) => hookCommandPaths(str(cmd).replace(/^\s*&\s+/, ""), platform);

function wirePlan({ command }) {
  return { files: [{ path: "~/.gemini/settings.json", kind: "json" }], hooks: geminiHookPlan(command) };
}

// ---- paths + install detection ---------------------------------------------------------------------

const envOf = (env) => (isPlainObject(env) ? env : {});

// Gemini's home is GEMINI_CLI_HOME or the OS home (utils/paths.ts). Only an absolute override is honoured: a
// relative one would depend on the directory Gemini happens to start in.
function geminiPaths({ home, env }) {
  const override = str(envOf(env).GEMINI_CLI_HOME).trim();
  const dir = join(override && isAbsolute(override) ? override : home, ".gemini");
  return { dir, settings: join(dir, "settings.json"), installationId: join(dir, "installation_id"), oauth: join(dir, "oauth_creds.json") };
}

function geminiInstalled({ home, env, platform, exists }) {
  const paths = geminiPaths({ home, env });
  const has = (p) => { try { return Boolean(exists(p)); } catch { return false; } };
  for (const p of [paths.settings, paths.installationId, paths.oauth]) if (has(p)) return { installed: true, via: p, paths };
  const onPath = detectPresence({ home, exists, env: envOf(env), platform }, { bins: ["gemini"] });
  return { ...onPath, paths };
}

// System settings: per-OS path, or GEMINI_CLI_SYSTEM_SETTINGS_PATH; system defaults sit next to it unless
// GEMINI_CLI_SYSTEM_DEFAULTS_PATH says otherwise (cli/src/config/settings.ts).
function systemPaths(env, platform) {
  const e = envOf(env);
  const settings = str(e.GEMINI_CLI_SYSTEM_SETTINGS_PATH)
    || (platform === "darwin" ? "/Library/Application Support/GeminiCli/settings.json" : platform === "win32" ? "C:\\ProgramData\\gemini-cli\\settings.json" : "/etc/gemini-cli/settings.json");
  const api = platform === "win32" ? win32 : posix;
  return { settings, defaults: str(e.GEMINI_CLI_SYSTEM_DEFAULTS_PATH) || api.join(api.dirname(settings), "system-defaults.json") };
}

// ---- JSONC ------------------------------------------------------------------------------------------

// Blank out // and /* */ comments outside strings (what strip-json-comments does), keeping every offset and
// line break, so the blanked text parses as JSON and its positions are positions in the original.
function blankComments(text) {
  let out = "";
  let comments = false;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      comments = true;
      const block = text[i + 1] === "*";
      const end = block ? text.indexOf("*/", i + 2) : text.indexOf("\n", i);
      const stop = end === -1 ? text.length : block ? end + 2 : end;
      out += text.slice(i, stop).replace(/[^\r\n]/g, " ");
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  return { blank: out, comments };
}

// → { ok:true, value, text, blank, bom, comments } | { ok:false, error }. A blank file is an empty object.
function parseSettingsText(raw) {
  const bom = raw.startsWith("\uFEFF");
  const text = bom ? raw.slice(1) : raw;
  if (!text.trim()) return { ok: true, value: {}, text, blank: text, bom, comments: false, empty: true };
  const { blank, comments } = blankComments(text);
  let value;
  try { value = JSON.parse(blank); } catch { return { ok: false, error: "is not valid JSON" }; }
  if (!isPlainObject(value)) return { ok: false, error: "is not a JSON object" };
  return { ok: true, value, text, blank, bom, comments };
}

const JSON_WS = new Set([" ", "\t", "\n", "\r"]);
const skipWs = (s, i) => { while (i < s.length && JSON_WS.has(s[i])) i++; return i; };
function skipString(s, i) {
  for (i++; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === '"') return i + 1;
  }
  return i;
}
function skipValue(s, i) {
  if (s[i] === '"') return skipString(s, i);
  if (s[i] === "{" || s[i] === "[") {
    for (let depth = 0; i < s.length;) {
      const c = s[i];
      if (c === '"') { i = skipString(s, i); continue; }
      if (c === "{" || c === "[") depth++;
      else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
      i++;
    }
    return i;
  }
  while (i < s.length && !JSON_WS.has(s[i]) && s[i] !== "," && s[i] !== "}" && s[i] !== "]") i++;
  return i;
}
// The members of the top-level object of VALID JSON text: [{ key, keyStart, valStart, valEnd }] + its braces.
function topMembers(s) {
  const open = skipWs(s, 0);
  let i = skipWs(s, open + 1);
  const members = [];
  while (s[i] === '"') {
    const keyEnd = skipString(s, i);
    const key = JSON.parse(s.slice(i, keyEnd));
    const valStart = skipWs(s, skipWs(s, keyEnd) + 1);
    const valEnd = skipValue(s, valStart);
    members.push({ key, keyStart: i, valStart, valEnd });
    i = skipWs(s, valEnd);
    if (s[i] === ",") i = skipWs(s, i + 1);
  }
  return { open, close: i, members };
}
function indentAt(s, pos) {
  const lineStart = s.lastIndexOf("\n", pos - 1) + 1;
  const lead = s.slice(lineStart, pos);
  return /^[ \t]*$/.test(lead) ? lead : null;
}

// The settings text with its top-level "hooks" value replaced by `hooks` (2-space JSON, re-indented to sit
// where the old value was, in the file's own line endings). Everything outside that value is kept byte for
// byte. → { text, droppedComments } — comments that were INSIDE the old value cannot be kept.
function withHooks(parsed, hooks) {
  const { text, blank } = parsed;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const pretty = (v, indent) => JSON.stringify(v, null, 2).replace(/\n/g, eol + indent);
  if (parsed.empty) return { text: JSON.stringify({ hooks }, null, 2).replace(/\n/g, eol) + eol, droppedComments: false };
  const { open, close, members } = topMembers(blank);
  const current = members.filter((m) => m.key === "hooks").pop(); // JSON.parse keeps the LAST duplicate
  if (current) {
    const indent = indentAt(blank, current.keyStart) ?? "";
    return {
      text: text.slice(0, current.valStart) + pretty(hooks, indent) + text.slice(current.valEnd),
      droppedComments: text.slice(current.valStart, current.valEnd) !== blank.slice(current.valStart, current.valEnd),
    };
  }
  if (!members.length) return { text: text.slice(0, open) + pretty({ hooks }, "") + text.slice(close + 1), droppedComments: false };
  const indent = indentAt(blank, members[0].keyStart) ?? "  ";
  const last = members[members.length - 1];
  return { text: `${text.slice(0, last.valEnd)},${eol}${indent}"hooks": ${pretty(hooks, indent)}${text.slice(last.valEnd)}`, droppedComments: false };
}

// ---- merge ------------------------------------------------------------------------------------------

const isCagisHandler = (h) => isPlainObject(h) && isCagisCommand(h.command);
const handlersOf = (g) => (isPlainObject(g) && Array.isArray(g.hooks) ? g.hooks : []);

// Per planned event: the FIRST group made only of CAGIS handlers is replaced in place by ours, later pure-CAGIS
// groups are dropped, CAGIS handlers are removed from groups the user shares with them, and ours is appended
// when there was none. Every other group and event is kept as it is.
function mergeHooks(hooksIn, plan) {
  const hooks = isPlainObject(hooksIn) ? { ...hooksIn } : {};
  for (const [event, ourGroups] of Object.entries(plan)) {
    const out = [];
    let placed = false;
    for (const g of Array.isArray(hooks[event]) ? hooks[event] : []) {
      const handlers = handlersOf(g);
      const theirs = handlers.filter((h) => !isCagisHandler(h));
      if (theirs.length === handlers.length) out.push(g);
      else if (theirs.length) out.push({ ...g, hooks: theirs });
      else if (!placed) { out.push(...ourGroups); placed = true; }
    }
    if (!placed) out.push(...ourGroups);
    hooks[event] = out;
  }
  return hooks;
}

// The node runtime of the CAGIS hooks already wired (node form, first found), else null.
function wiredNode(hooks, platform) {
  for (const groups of Object.values(isPlainObject(hooks) ? hooks : {})) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of handlersOf(g)) {
        const found = isCagisHandler(h) ? commandPaths(h.command, platform) : null;
        if (found && found.entry) return found.runtime;
      }
    }
  }
  return null;
}

// ---- filesystem -------------------------------------------------------------------------------------

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

// Atomic replace (temp file in the same directory + rename), mode 0600 (settings.json can hold MCP server
// credentials). A symlinked settings.json (dotfile managers) is written through: the link stays a link.
function writeAtomic(path, text) {
  let target = path;
  try { target = realpathSync(path); } catch { /* new file */ }
  const tmp = join(dirname(target), `.${basename(target)}.cagis-${process.pid}-${Date.now()}.tmp`);
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  try {
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup; the original is untouched */ }
    throw e;
  }
}

function backupOnce(path) {
  const backup = path + ".pre-cagis.bak";
  if (!existsSync(backup)) {
    copyFileSync(path, backup);
    try { chmodSync(backup, 0o600); } catch { /* best-effort: the copy already exists */ }
  }
  return backup;
}

// Read + validate settings.json for writing. Throws (nothing written) when it cannot be read or parsed, or
// when a value CAGIS must merge into has a shape Gemini would skip.
function loadForWrite(path, verb) {
  const raw = readExisting(path);
  if (raw === null) return { raw, parsed: parseSettingsText("") };
  const parsed = parseSettingsText(raw);
  if (!parsed.ok) throw new Error(`${path} ${parsed.error} — left untouched. Fix it (Gemini cannot load it either), then re-run ${verb}.`);
  return { raw, parsed };
}

function notInstalled(paths) {
  const e = new Error(`Gemini CLI was not found (no \`gemini\` on PATH, no ${paths.settings}, ${paths.installationId} or ${paths.oauth}) — skipped. Install Gemini CLI, then re-run ${INSTALL_HINT}.`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

const WIRE_SUMMARY = "gate (deny-only): shell commands, file writes/edits, web_fetch, sub-agents and MCP tools · prompt DLP · tool-output DLP · asset usage · session start/end";

// Wire CAGIS into the user's settings.json. Throws, writing nothing, when Gemini CLI is not installed (code
// CAGIS_AGENT_NOT_INSTALLED — ~/.gemini is then never created) or settings.json is invalid. Writes only when
// the result differs; backs the original up ONCE to settings.json.pre-cagis.bak.
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync } = {}) {
  const found = geminiInstalled({ home, env, platform, exists });
  const { paths } = found;
  if (!found.installed) throw notInstalled(paths);
  const { raw, parsed } = loadForWrite(paths.settings, INSTALL_HINT);
  const before = parsed.value;
  if (before.hooks !== undefined && !isPlainObject(before.hooks)) throw new Error(`${paths.settings}: "hooks" must be an object — left untouched. Fix it, then re-run ${INSTALL_HINT}.`);
  const plan = geminiHookPlan(() => "");
  for (const event of Object.keys(plan)) {
    const v = before.hooks?.[event];
    if (v !== undefined && !Array.isArray(v)) throw new Error(`${paths.settings}: hooks.${event} must be an array (Gemini skips it otherwise) — left untouched. Fix it, then re-run ${INSTALL_HINT}.`);
  }
  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env: envOf(env), platform, existing: wiredNode(before.hooks, platform) });
  const command = (hook) => geminiCommand(hook, { cliDir: cliDir || join(home, ".cagis", "cli"), binaryPath, nodePath: runtime, platform });
  const { text, droppedComments } = withHooks(parsed, mergeHooks(before.hooks, geminiHookPlan(command)));
  const changed = raw !== text;
  const backupPath = paths.settings + ".pre-cagis.bak";
  if (changed) {
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    if (raw !== null) backupOnce(paths.settings);
    writeAtomic(paths.settings, text);
  }
  const backup = existsSync(backupPath) ? backupPath : null;
  const warnings = [];
  if (changed && droppedComments) warnings.push(`comments inside "hooks" in ${paths.settings} were not kept (the original is in ${backupPath}).`);
  if (changed && parsed.bom) warnings.push(`removed the UTF-8 byte-order mark from ${paths.settings} (Gemini's settings loader does not accept one).`);
  if (isPlainObject(before.hooksConfig) && before.hooksConfig.enabled === false) {
    warnings.push(`Gemini hooks are turned off in ${paths.settings} (hooksConfig.enabled: false) — CAGIS left that setting alone; remove it (or set it to true) so the CAGIS gate runs.`);
  }
  return {
    files: [paths.settings], changed, backup, warnings, summary: WIRE_SUMMARY,
    nextSteps: [`Restart Gemini CLI to apply (needs Gemini CLI ≥ ${MIN_VERSION}). Hooks do not run in untrusted folders, in ACP/IDE mode (--acp) or for \`!\` shell commands — run \`cagis agents\` to check.`],
    settingsPath: paths.settings, command: command("approval"),
  };
}

// Remove every CAGIS handler (any event, any form CAGIS has written) from settings.json "hooks" and leave
// everything else as it was. Works whether or not Gemini is still installed; never creates a file. Writes only
// when something was removed (backing the original up once). Throws, writing nothing, on an invalid file.
function unwire({ home = homedir(), env = process.env } = {}) {
  const paths = geminiPaths({ home, env });
  const none = { changed: false, removed: 0, files: [] };
  const { raw, parsed } = loadForWrite(paths.settings, "the unwire");
  const hooksIn = parsed.value.hooks;
  if (raw === null || !isPlainObject(hooksIn)) return none;
  const hooks = {};
  let removed = 0;
  for (const [event, groups] of Object.entries(hooksIn)) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue; }
    const kept = [];
    let n = 0;
    for (const g of groups) {
      const handlers = handlersOf(g);
      const theirs = handlers.filter((h) => !isCagisHandler(h));
      n += handlers.length - theirs.length;
      if (theirs.length === handlers.length) kept.push(g);
      else if (theirs.length) kept.push({ ...g, hooks: theirs });
    }
    removed += n;
    if (!n || kept.length) hooks[event] = kept; // an event CAGIS emptied is dropped
  }
  if (!removed) return none;
  backupOnce(paths.settings);
  writeAtomic(paths.settings, withHooks(parsed, hooks).text);
  return { changed: true, removed, files: [paths.settings] };
}

// ---- detect -----------------------------------------------------------------------------------------

const APPROVAL_CMD = /\bhook\s+approval\b|claude-approval-hook-v2\.mjs/;
const isGate = (h) => isCagisHandler(h) && APPROVAL_CMD.test(h.command);

// Gemini loads a system settings file only when it is owned by root and not group/other-writable (Windows:
// owned by Administrators/SYSTEM — not checked here). Only the file itself is checked; Gemini also checks every
// parent directory.
function systemFileLoads(path, platform, stat) {
  if (platform === "win32") return true;
  try {
    const s = stat(path);
    return s.uid === 0 && (s.mode & 0o022) === 0;
  } catch { return false; }
}

// Why a wired gate cannot start (a node upgrade removed the wired node, ~/.cagis/cli was deleted, the binary
// moved), else null. Only absolute paths without $/% are checked; anything else is resolved at run time.
function missingRuntime(cmd, platform, exists) {
  const found = commandPaths(cmd, platform);
  if (!found) return null;
  const abs = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  const gone = (p) => abs(p) && !/[$%]/.test(p) && !(() => { try { return exists(p) === true; } catch { return true; } })();
  // What Gemini then does (hookRunner.ts): a missing program is bash exit 127 → deny; a missing script makes
  // node exit 1 → allow with a warning.
  const blocks = "Gemini blocks every gated tool until it is fixed";
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists — ${blocks}` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists — ${blocks}`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists — node exits 1 and Gemini runs every tool unchecked`;
  return null;
}

// The CAGIS gates in one settings source → { gate (one Gemini will run for run_shell_command) | null, problems }.
function gateIn(hooks, label, ctx) {
  const groups = isPlainObject(hooks) && Array.isArray(hooks.BeforeTool) ? hooks.BeforeTool : [];
  const gates = [];
  for (const g of groups) for (const h of handlersOf(g)) if (isGate(h)) gates.push({ matcher: g.matcher, h });
  const problems = [];
  if (!gates.length) return { gate: null, problems, found: false };
  const runnable = [];
  for (const x of gates) {
    if (x.h.type !== "command") { problems.push(`${label}: a CAGIS gate without "type": "command" — Gemini discards it; re-run ${INSTALL_HINT}`); continue; }
    if (ctx.disabled.has(str(x.h.name) || x.h.command)) { problems.push(`${label}: the CAGIS gate is listed in hooksConfig.disabled — Gemini skips it; remove it from that list`); continue; }
    const gone = missingRuntime(x.h.command, ctx.platform, ctx.exists);
    if (gone) { problems.push(`${label}: wired, but ${gone}; re-run ${INSTALL_HINT}`); continue; }
    runnable.push(x);
  }
  const gate = runnable.find((x) => geminiMatcherCovers(x.matcher, "run_shell_command")) || null;
  if (!gate) {
    if (runnable.length) problems.push(`${label}: the CAGIS gate does not cover run_shell_command (matcher ${JSON.stringify(runnable[0].matcher ?? "")}); re-run ${INSTALL_HINT}`);
    return { gate, problems, found: true };
  }
  const covers = (name) => runnable.some((x) => geminiMatcherCovers(x.matcher, name));
  if (!covers("write_file") || !covers("replace")) problems.push(`${label}: file writes (write_file / replace) are not gated — re-run ${INSTALL_HINT}`);
  if (!covers("mcp_server_tool")) problems.push(`${label}: MCP tools are not gated — re-run ${INSTALL_HINT}`);
  if (!/--agent[\s=]gemini-cli\b/.test(gate.h.command)) problems.push(`${label}: old CAGIS wiring (no --agent gemini-cli) — re-run ${INSTALL_HINT} to update it`);
  return { gate, problems, found: true };
}

const hooksConfigOf = (v) => (isPlainObject(v) && isPlainObject(v.hooksConfig) ? v.hooksConfig : {});

function detectInner({ home, readText, exists, env, platform, stat }) {
  const e = envOf(env);
  const found = geminiInstalled({ home, env: e, platform, exists });
  if (!found.installed) return { installed: false, governed: false, via: null, problems: [], userWired: false };
  const { paths } = found;
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  const problems = [];

  const user = parseSettingsText(read(paths.settings));
  if (!user.ok) problems.push(`${paths.settings} ${user.error} — Gemini cannot load it (no CAGIS hook runs); fix it, then re-run ${INSTALL_HINT}`);
  const sys = systemPaths(e, platform);
  const system = [];
  for (const [label, p] of [["system settings", sys.settings], ["system defaults", sys.defaults]]) {
    const text = read(p);
    if (!text.trim()) continue;
    if (!systemFileLoads(p, platform, stat)) { problems.push(`${label} ${p} is skipped by Gemini (it must be owned by root and not group- or other-writable)`); continue; }
    const s = parseSettingsText(text);
    if (s.ok) system.push({ label: `${label} (${p})`, kind: label, value: s.value });
    else problems.push(`${label} ${p} ${s.error} — Gemini ignores it`);
  }
  const userValue = user.ok ? user.value : {};
  const sysValue = system.find((s) => s.kind === "system settings");
  const defValue = system.find((s) => s.kind === "system defaults");

  // hooksConfig.enabled: system settings override user settings, which override system defaults.
  const decided = [sysValue && { src: sysValue.label, v: hooksConfigOf(sysValue.value).enabled }, { src: paths.settings, v: hooksConfigOf(userValue).enabled }, defValue && { src: defValue.label, v: hooksConfigOf(defValue.value).enabled }]
    .find((x) => x && typeof x.v === "boolean");
  const enabled = decided ? decided.v : true;
  if (!enabled) problems.push(`Gemini hooks are turned off by ${decided.src} (hooksConfig.enabled: false) — no CAGIS hook runs`);
  const disabled = new Set([userValue, sysValue?.value, defValue?.value].flatMap((v) => (Array.isArray(hooksConfigOf(v).disabled) ? hooksConfigOf(v).disabled : [])).filter((x) => typeof x === "string"));
  const untrusted = e.GEMINI_RESTRICTED_MODE === "true" || e.GEMINI_CLI_TRUST_WORKSPACE === "false";
  if (untrusted) problems.push("GEMINI_RESTRICTED_MODE=true or GEMINI_CLI_TRUST_WORKSPACE=false makes every folder untrusted — Gemini then runs no settings hooks (CAGIS included)");

  const ctx = { disabled, platform, exists: (p) => { try { return exists(p); } catch { return true; } } };
  const sources = [...(sysValue ? [sysValue] : []), { label: paths.settings, value: userValue }];
  let governing = null;
  let wired = false;
  for (const s of sources) {
    const r = gateIn(s.value.hooks, s.label, ctx);
    wired = wired || r.found;
    problems.push(...r.problems);
    if (r.gate && !governing) governing = s;
  }
  if (!wired && user.ok) problems.push(`no CAGIS gate in ${paths.settings} — run ${INSTALL_HINT}`);
  const governed = Boolean(governing && enabled && !untrusted);
  const userWired = Object.values(isPlainObject(userValue.hooks) ? userValue.hooks : {}).some((groups) => Array.isArray(groups) && groups.some((g) => handlersOf(g).some(isCagisHandler)));
  return { installed: true, governed, via: governing ? governing.label : null, problems, userWired };
}

// Best-effort and total: a detect that throws would hide every other agent's row in `cagis agents`.
function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform, stat = statSync } = {}) {
  try {
    return detectInner({ home, readText, exists, env, platform, stat });
  } catch (err) {
    return { installed: false, governed: false, via: null, problems: [`could not inspect ${LABEL}: ${err?.message || err}`], userWired: false };
  }
}

// ---- docs -------------------------------------------------------------------------------------------

// v0.28.0: hooksConfig.enabled (default true) became the only switch (v0.26–0.27 also needed tools.enableHooks).
// v0.33.0: MCP tools reach hooks as mcp_<server>_<tool> (before: the bare tool name, or server__tool), which the
// gate's matcher needs. Checked against the v0.28.0, v0.32.0, v0.33.0 and v0.74.1 sources.
const MIN_VERSION = "0.33.0";

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    approval: Object.freeze({ ask: false, updatedInput: false }), // Gemini's ask can be skipped or override a deny — enforced as deny
    prompt: Object.freeze({ block: true }),
    output: Object.freeze({ rewrite: true, via: "deny" }), // the model gets "Tool result blocked: <notice + redacted text>"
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
    coverage: "BeforeTool gate on run_shell_command, write_file / replace, web_fetch, invoke_agent (sub-agents), discovered tools and MCP tools (deny-only); prompt DLP (BeforeAgent); tool-output DLP on shell, file-read, search, web and MCP results (AfterTool — the model receives the notice and the redacted text instead of the result); asset usage (skills, sub-agents, MCP); SessionStart sync and SessionEnd cleanup.",
    limits: Object.freeze([
      "ask is enforced as deny (Gemini skips an ask for trusted MCP servers and lets it override a policy deny)",
      "detokenized input is never re-injected (no hookSpecificOutput.tool_input), and another hook's tool_input rewrite runs after the CAGIS decision",
      "ACP / IDE mode (gemini --acp) fires no BeforeTool, AfterTool or SessionStart hooks — tools run ungoverned there",
      "`!` shell mode and `@path` file inclusion run directly from the prompt, without hooks",
      "untrusted folders run no settings hooks (GEMINI_RESTRICTED_MODE=true or GEMINI_CLI_TRUST_WORKSPACE=false force that everywhere)",
      "a trusted project's .gemini/settings.json can turn hooks off (hooksConfig.enabled) or disable the CAGIS hook by its command (hooksConfig.disabled is a union of all scopes)",
      "Gemini fails open when the gate times out, exits 1, or prints nothing — so a missing cagis-bin.mjs (node exit 1) fails open; a missing node or cagis binary (bash exit 127) blocks every gated tool on macOS/Linux (`cagis agents` reports both)",
      "tool-output DLP replaces the whole result: Gemini marks the call failed and shows \"Tool result blocked: …\" to the user",
      "a web_fetch naming several URLs is one WebFetch whose url lists each on its own line; CAGIS never auto-allows it",
      "an MCP call without mcp_context (rare) is never auto-allowed: its server/tool split is ambiguous",
      "not gated: read-only tools, google_web_search, write_todos, ask_user, plan-mode tools; browser-agent tools reach hooks under unverified names",
      "with environment-variable redaction on (or under GitHub Actions) Gemini strips *TOKEN*/*SECRET* variables from hooks: CAGIS then uses the token in ~/.cagis/config.json",
      "JSONC: comments inside the \"hooks\" block of settings.json are not kept when CAGIS rewrites it (the original is backed up)",
    ]),
    minVersion: MIN_VERSION,
    capture: 'Add to ~/.gemini/settings.json: {"hooks":{"BeforeTool":[{"matcher":"*","hooks":[{"type":"command","command":"cagis hook capture --agent gemini-cli --event BeforeTool","timeout":30000}]}]}}',
  }),
});
