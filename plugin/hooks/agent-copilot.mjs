// agent-copilot.mjs — the GitHub Copilot adapter (Copilot CLI; DESIGN §3). Behaviour from the GitHub hooks
// reference (docs.github.com/en/copilot/reference/hooks-reference), the Copilot CLI changelog through 1.0.129 and
// the copilot-cli issues cited in fixtures/agents/copilot/README.md — the fixtures are synthetic-from-docs.
//
//   toCanonical  bash / powershell (and text typed into a running shell: write_bash / write_powershell) → Bash;
//                create → Write; edit → Edit (MultiEdit with an edits[] list); str_replace_editor by its command
//                (view → Read, create → Write, str_replace / insert / undo_edit → Edit); apply_patch → MultiEdit
//                (Codex's patch reader); view → Read; web_fetch → WebFetch; task → Task; grep/rg/glob/web_search/
//                skill → their Claude names; MCP `server-tool` → mcp__server__tool ONLY when the split is
//                unambiguous (one "-", one "/", or the built-in github-mcp-server-). toolArgs may be an object or a
//                JSON-encoded string. A call CAGIS cannot fully read carries a `problem` (the gate never
//                auto-allows it); unreadable toolArgs are DENIED (see render).
//   render       approval: allow → `{}` (no decision: an explicit allow would override the user's own deny rules,
//                copilot-cli #5614); ask → top-level permissionDecision ask; deny → permissionDecision deny + a
//                non-empty permissionDecisionReason AND exit 2 with the reason on stderr (exit 2 denies whatever
//                stdout says). prompt: block → modifiedTransformedPrompt notice (userPromptTransformed — the model
//                never sees the original). output: redaction → modifiedResult (postToolUse — the model reads the
//                redacted text).
//   wire         <COPILOT_HOME|~/.copilot>/hooks/cagis.json only — merged (the user's entries and keys stay),
//                validated before writing, backed up once, written atomically 0600.
//   unwire       removes only the CAGIS entries from that file.
//   detect       installed = `copilot` on PATH or its config/state under ~/.copilot; governed = a CAGIS preToolUse
//                gate covering bash that Copilot will run (root-owned policy.d file, or a user hooks file /
//                inline settings hooks not switched off by settings or managed policy), whose runtime exists.
// Pure module: nothing runs at import time; never imports agent-registry.mjs (it imports this).

import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, renameSync, rmSync, copyFileSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { win32, posix } from "node:path";
import { claudeShapedEvent, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, detectPresence } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";
import codex from "./agent-codex.mjs"; // its apply_patch reader (Copilot's apply_patch speaks the same grammar)

const ID = "copilot";
const LABEL = "GitHub Copilot";
const REWIRE = "re-run `cagis install --agent copilot`";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_ASK = "CAGIS: explicit approval required.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const WITHHELD = "[CAGIS DLP: tool output withheld]";
const MAX_CONTEXT = 8000; // additionalContext is capped at 10 KB by Copilot; CAGIS notices are far shorter
const MIN_GATE_TIMEOUT = 15; // seconds: below this a slow policy call risks Copilot's fail-open hook timeout
const GITHUB_MCP = "github-mcp-server-";

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const firstStr = (o, keys) => { for (const k of keys) if (typeof o[k] === "string") return o[k]; return undefined; };

// ---- canonical tools -------------------------------------------------------------------------------

// The marker render() looks for: a tool call whose toolArgs could not be read is DENIED, not asked about.
const UNREADABLE = "could not read the arguments of ";
const unreadable = (name, why) => `${UNREADABLE}${JSON.stringify(name)} (toolArgs ${why})`;

// toolArgs → { args (a plain object), raw, problem? }. Copilot documents toolArgs as `unknown` and sends it as an
// object (1.0.119+) or as a JSON-encoded string (older CLIs, the cloud agent). Anything else is unreadable; the
// raw value stays in args.toolArgs so the rules and DLP still see every byte.
function readArgs(raw, name) {
  if (raw === undefined || raw === null) return { args: {}, raw };
  if (isPlainObject(raw)) return { args: raw, raw };
  if (typeof raw === "string") {
    const text = raw.replace(/^\uFEFF/, "");
    if (!text.trim()) return { args: {}, raw };
    let v;
    try { v = JSON.parse(text); } catch { return { args: { toolArgs: raw }, raw, problem: unreadable(name, "is not valid JSON") }; }
    if (typeof v === "string") { try { v = JSON.parse(v); } catch { /* a JSON string that is not itself JSON: not an object */ } }
    if (isPlainObject(v)) return { args: v, raw };
    return { args: { toolArgs: raw }, raw, problem: unreadable(name, "is not a JSON object") };
  }
  return { args: { toolArgs: raw }, raw, problem: unreadable(name, "is not an object") };
}

const result = (toolName, toolInput, problem) => (problem ? { toolName, toolInput, problem } : { toolName, toolInput });

function resolvePath(p, cwd) {
  if (!cwd) return p;
  const api = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? win32 : posix;
  return api.resolve(cwd, p);
}

const PATH_KEYS = ["path", "file_path", "filePath"];
const OLD_KEYS = ["old_str", "old_string", "oldString"];
const NEW_KEYS = ["new_str", "new_string", "newString"];
const CONTENT_KEYS = ["file_text", "content", "contents", "text"];
const noPath = (name) => `the ${JSON.stringify(name)} call names no file path`;
function fileTarget(args, cwd) {
  const p = firstStr(args, PATH_KEYS);
  return p && p.trim() ? resolvePath(p, cwd) : "";
}

function shell(name, rd) {
  const { args, problem } = rd;
  if (problem) return result("Bash", { command: typeof rd.raw === "string" ? rd.raw : safeJson(rd.raw) }, problem);
  const c = args.command;
  if (typeof c === "string") return result("Bash", typeof args.description === "string" ? { command: c, description: args.description } : { command: c });
  if (Array.isArray(c)) return result("Bash", { command: c.map(String).join(" ") });
  return result("Bash", { command: safeJson(args) }, `the ${JSON.stringify(name)} call carries no command string`);
}

// Text typed into a shell Copilot already started (write_bash / write_powershell) runs like a command.
function typed(name, rd) {
  const t = firstStr(rd.args, ["input", "command", "text", "keys"]);
  if (t !== undefined && !rd.problem) return result("Bash", { command: t });
  return result("Bash", { command: typeof rd.raw === "string" ? rd.raw : safeJson(rd.args) }, rd.problem || `the ${JSON.stringify(name)} call carries no input text`);
}

function write(name, rd, cwd) {
  const fp = fileTarget(rd.args, cwd);
  const content = firstStr(rd.args, CONTENT_KEYS);
  return result("Write", { file_path: fp, content: content ?? safeJson(rd.args) }, rd.problem || (fp ? null : noPath(name)));
}

function edit(name, rd, cwd) {
  const { args } = rd;
  const fp = fileTarget(args, cwd);
  const problem = rd.problem || (fp ? null : noPath(name));
  if (Array.isArray(args.edits)) {
    const edits = args.edits.map((e) => (isPlainObject(e)
      ? { old_string: firstStr(e, OLD_KEYS) ?? "", new_string: firstStr(e, NEW_KEYS) ?? "" }
      : { old_string: "", new_string: safeJson(e) }));
    return result("MultiEdit", { file_path: fp, edits }, problem);
  }
  const o = firstStr(args, OLD_KEYS);
  const n = firstStr(args, NEW_KEYS);
  // No recognisable old/new text: the whole argument object is the "new" text, so DLP still scans it.
  if (o === undefined && n === undefined) return result("Edit", { file_path: fp, old_string: "", new_string: safeJson(args) }, problem);
  return result("Edit", { file_path: fp, old_string: o ?? "", new_string: n ?? "" }, problem);
}

function read(name, rd, cwd) {
  const fp = fileTarget(rd.args, cwd);
  return result("Read", { file_path: fp }, rd.problem || (fp ? null : noPath(name)));
}

// The Anthropic-style editor tool: what it does depends on `command`. Never a Read unless it says "view".
function strReplace(name, rd, cwd) {
  const { args } = rd;
  const cmd = args.command;
  if (cmd === "view") return read(name, rd, cwd);
  if (cmd === "create") return write(name, rd, cwd);
  if (cmd === "str_replace") return edit(name, rd, cwd);
  const fp = fileTarget(args, cwd);
  const problem = rd.problem || (fp ? null : noPath(name));
  if (cmd === "insert") {
    const n = firstStr(args, ["new_str", "new_string", "insert_text", "text"]);
    return result("Edit", { file_path: fp, old_string: "", new_string: n ?? safeJson(args) }, problem);
  }
  if (cmd === "undo_edit") return result("Edit", { file_path: fp, old_string: "", new_string: "" }, problem);
  return result("Edit", { file_path: fp, old_string: "", new_string: safeJson(args) },
    rd.problem || `str_replace_editor command ${JSON.stringify(cmd === undefined ? "(none)" : String(cmd))} is not one CAGIS can read`);
}

// apply_patch: toolArgs is the patch (raw freeform text) or an object carrying it ({input|patch|command}).
function applyPatch(raw, cwd) {
  let input = raw;
  if (typeof raw === "string") {
    const v = parseJsonSafe(raw, undefined);
    if (isPlainObject(v) || typeof v === "string") input = v;
  } else if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    return result("MultiEdit", { file_path: "", edits: [{ old_string: "", new_string: safeJson(raw) }] }, unreadable("apply_patch", "is not an object"));
  }
  const c = codex.toCanonical("apply_patch", input, cwd);
  if (!c.problem && !str(c.toolInput?.file_path)) return { ...c, problem: noPath("apply_patch") };
  return c;
}

function webFetch(name, rd) {
  const url = firstStr(rd.args, ["url"]);
  if (url && url.trim()) {
    return result("WebFetch", typeof rd.args.prompt === "string" ? { url, prompt: rd.args.prompt } : { url }, rd.problem);
  }
  return result("WebFetch", { url: "", prompt: safeJson(rd.args) }, rd.problem || `the ${JSON.stringify(name)} call names no url`);
}

function task(name, rd) {
  const { args } = rd;
  return result("Task", {
    description: str(args.description),
    prompt: typeof args.prompt === "string" ? args.prompt : safeJson(args),
    subagent_type: firstStr(args, ["subagent_type", "agent_type", "agentType", "agent", "agentName", "name"]) ?? "",
  }, rd.problem);
}

// Copilot's native names, and the Claude names its VS Code-compatible (PascalCase) payloads carry.
const HANDLERS = new Map([
  ["bash", shell], ["powershell", shell], ["Bash", shell],
  ["write_bash", typed], ["write_powershell", typed],
  ["create", write], ["Write", write],
  ["edit", edit], ["Edit", edit], ["MultiEdit", edit],
  ["str_replace_editor", strReplace],
  ["view", read], ["Read", read],
  ["web_fetch", webFetch], ["WebFetch", webFetch],
  ["task", task], ["Task", task], ["Agent", task],
]);
const RENAMES = new Map([["grep", "Grep"], ["rg", "Grep"], ["glob", "Glob"], ["web_search", "WebSearch"], ["skill", "Skill"]]);

// Copilot names an MCP tool `<server>-<tool>` in preToolUse (invalid characters → "-") and `<server>/<tool>` in
// permissionRequest. Both parts may contain "-", so only these are unambiguous: one "/", the built-in GitHub
// server's prefix, or exactly one "-". → { name } | { ambiguous: true } | null (not MCP-shaped).
function mcpName(name) {
  if (name.startsWith("mcp__")) return { name };
  const slash = name.split("/");
  if (slash.length === 2) return slash[0] && slash[1] ? { name: `mcp__${slash[0]}__${slash[1]}` } : { ambiguous: true };
  if (slash.length > 2) return { ambiguous: true };
  if (name.startsWith(GITHUB_MCP) && name.length > GITHUB_MCP.length) return { name: `mcp__github-mcp-server__${name.slice(GITHUB_MCP.length)}` };
  const dash = name.split("-");
  if (dash.length === 1) return null;
  if (dash.length === 2 && dash[0] && dash[1]) return { name: `mcp__${dash[0]}__${dash[1]}` };
  return { ambiguous: true };
}

// `cwd` (optional) anchors relative file paths, so path rules see /repo/.env, not .env.
function toCanonical(rawName, rawInput, cwd = null) {
  const name = typeof rawName === "string" && rawName ? rawName : rawName === undefined || rawName === null || rawName === "" ? "unknown" : String(rawName);
  if (name === "apply_patch") return applyPatch(rawInput, cwd);
  const rd = readArgs(rawInput, name);
  const handler = HANDLERS.get(name);
  if (handler) return handler(name, rd, cwd);
  if (RENAMES.has(name)) return result(RENAMES.get(name), rd.args, rd.problem);
  const mcp = mcpName(name);
  if (mcp && mcp.ambiguous) {
    return result(name, rd.args, rd.problem || `the MCP tool name ${JSON.stringify(name)} cannot be split into server and tool unambiguously (Copilot joins them with "-")`);
  }
  if (mcp) return result(mcp.name, rd.args, rd.problem);
  return result(name, rd.args, rd.problem);
}

// ---- parse / sniff ---------------------------------------------------------------------------------

function toolResponseOf(p) {
  if (isPlainObject(p.toolResult)) return p.toolResult.textResultForLlm ?? null;
  if (typeof p.toolResult === "string") return p.toolResult;
  if (isPlainObject(p.tool_result)) return p.tool_result.text_result_for_llm ?? null;
  return p.tool_response ?? null;
}
function isErrorOf(p) {
  if (isPlainObject(p.toolResult) && p.toolResult.resultType === "failure") return true;
  if (isPlainObject(p.tool_result) && p.tool_result.result_type === "failure") return true;
  return (typeof p.error === "string" && p.error.trim() !== "") || isPlainObject(p.error);
}

// NormalizedEvent from Copilot's camelCase payloads (sessionId, cwd, toolName, toolArgs, toolResult, prompt,
// transformedPrompt) — and the snake_case VS Code-compatible ones (session_id, tool_name, tool_input). Total.
function parse(hook, payload) {
  const p = isPlainObject(payload) ? payload : {};
  const cwd = str(p.cwd) || null;
  const shaped = {
    session_id: p.sessionId ?? p.session_id,
    cwd: p.cwd,
    transcript_path: p.transcriptPath ?? p.transcript_path,
    tool_name: p.toolName ?? p.tool_name,
    tool_input: own(p, "toolArgs") ? p.toolArgs : p.tool_input ?? p.toolInput,
    // userPromptTransformed: what the model will actually receive is what DLP must scan.
    prompt: typeof p.transformedPrompt === "string" ? p.transformedPrompt : p.prompt,
    tool_response: toolResponseOf(p),
    is_error: isErrorOf(p),
  };
  const ev = claudeShapedEvent(ID, hook, shaped, (n, i) => toCanonical(n, i, cwd));
  return { ...ev, raw: payload };
}

// A Copilot camelCase event: sessionId + numeric (epoch-ms) timestamp + cwd + a tool or prompt field, and none
// of the snake_case / other-agent keys (Claude Code, Codex, Cursor, Gemini, Cline…). Catches a CAGIS hook that
// reaches Copilot without --agent (hand-made or imported wiring), which would otherwise answer in Claude's format.
const FOREIGN_KEYS = ["hook_event_name", "hookEventName", "session_id", "tool_name", "tool_input", "transcript_path", "conversation_id", "taskId", "hookName"];
function sniff(payload) {
  if (!isPlainObject(payload)) return false;
  if (FOREIGN_KEYS.some((k) => own(payload, k))) return false;
  if (typeof payload.sessionId !== "string" || !payload.sessionId) return false;
  if (typeof payload.timestamp !== "number" || typeof payload.cwd !== "string") return false;
  return typeof payload.toolName === "string" || typeof payload.prompt === "string" || typeof payload.transformedPrompt === "string";
}

// ---- render ----------------------------------------------------------------------------------------

const json = (o) => ({ stdout: JSON.stringify(o), stderr: "", exitCode: 0 });

function deny(reason) {
  const r = str(reason).trim() || DEFAULT_DENY;
  return { stdout: JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: r }), stderr: r + "\n", exitCode: 2 };
}

function render(hook, res) {
  const r = isPlainObject(res) ? res : {};
  if (hook === "approval") {
    if (r.decision === "allow") return { stdout: "{}", stderr: "", exitCode: 0 };
    const reason = str(r.reason).trim();
    // The gate can only tighten an unreadable call to ask; toolArgs Copilot sent but CAGIS cannot read is a deny.
    if (r.decision === "ask" && !reason.includes(UNREADABLE)) return json({ permissionDecision: "ask", permissionDecisionReason: reason || DEFAULT_ASK });
    return deny(reason); // deny, and anything that is not allow / ask (fail closed)
  }
  if (hook === "prompt") {
    if (r.block !== true) return passThrough();
    const reason = str(r.reason).trim() || DEFAULT_PROMPT_BLOCK;
    return json({ modifiedTransformedPrompt: `[CAGIS blocked this prompt] ${reason} The user's original prompt was withheld from you — tell the user it was blocked and why, and do not act on it.` });
  }
  if (hook === "output") {
    const notice = str(r.notice).trim().slice(0, MAX_CONTEXT);
    const context = notice ? { additionalContext: notice } : {};
    if (typeof r.redactedText === "string") {
      return json({ modifiedResult: { resultType: "success", textResultForLlm: r.redactedText.trim() ? r.redactedText : WITHHELD }, ...context });
    }
    return notice ? json(context) : passThrough();
  }
  return passThrough(); // capture and the observe-only hooks: no decision
}

// ---- paths / plan ----------------------------------------------------------------------------------

const pathApi = (platform) => (platform === "win32" ? win32 : posix);

export function copilotPaths({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const p = pathApi(platform);
  const ch = str(env?.COPILOT_HOME).trim();
  const dir = ch && p.isAbsolute(ch) ? ch : p.join(home, ".copilot");
  const hooksDir = p.join(dir, "hooks");
  return { dir, hooksDir, file: p.join(hooksDir, "cagis.json"), settings: p.join(dir, "settings.json"), config: p.join(dir, "config.json") };
}

// Admin-managed locations. `managedDir` (or CAGIS_COPILOT_MANAGED_DIR, absolute) holds policy.d/ and
// managed-settings.json in one place — test isolation and checking a staged policy; the real ones never decide a test.
function managedLocations({ platform, env, managedDir }) {
  const p = pathApi(platform);
  const envDir = str(env?.CAGIS_COPILOT_MANAGED_DIR).trim();
  const override = typeof managedDir === "string" && managedDir ? managedDir : envDir && p.isAbsolute(envDir) ? envDir : "";
  if (override) return { policyDir: p.join(override, "policy.d"), settings: p.join(override, "managed-settings.json") };
  if (platform === "win32") {
    return {
      policyDir: win32.join(str(env?.ProgramData) || "C:\\ProgramData", "GitHub", "Copilot", "policy.d"),
      settings: win32.join(str(env?.ProgramFiles) || "C:\\Program Files", "GitHubCopilot", "managed-settings.json"),
    };
  }
  const settings = platform === "darwin" ? "/Library/Application Support/GitHubCopilot/managed-settings.json" : "/etc/github-copilot/managed-settings.json";
  return { policyDir: "/etc/github-copilot/policy.d", settings };
}

// Copilot compiles a matcher as ^(?:PATTERN)$ against toolName. The gate: every mutating built-in, run_program,
// and every MCP tool (any name with "-" or "/"); read-only tools stay ungated (the output hook scans them).
export const COPILOT_MATCHERS = Object.freeze({
  approval: "bash|powershell|write_bash|write_powershell|create|edit|str_replace_editor|apply_patch|web_fetch|task|run_program|mcp__.*|.+[-/].+",
  output: "bash|powershell|read_bash|read_powershell|write_bash|write_powershell|view|web_fetch|web_search|grep|rg|glob|task|run_program|mcp__.*|.+[-/].+",
  usage: "task|skill|mcp__.*|.+[-/].+",
});

// The command Copilot runs for one CAGIS hook. POSIX entries go in `bash`; Windows entries in `powershell`, which
// needs the call operator to run a quoted path — and must not contain $ or ` (expanded inside double quotes).
export function copilotCommand(hook, { cliDir, binaryPath = null, nodePath = process.execPath, platform = process.platform } = {}) {
  const line = hookCommandLine({ hook, agentId: ID, cliDir, binaryPath, nodePath, platform });
  if (platform !== "win32") return line;
  if (/[$`]/.test(line)) throw new TypeError(`copilotCommand: a path containing "$" or "\`" cannot be used in a PowerShell hook command (PowerShell expands it inside double quotes): ${line}`);
  return `& ${line}`;
}

export function copilotHookPlan(command, platform = process.platform) {
  const field = platform === "win32" ? "powershell" : "bash";
  const entry = (hook, timeoutSec, matcher) => ({ type: "command", ...(matcher ? { matcher } : {}), [field]: command(hook), timeoutSec });
  return {
    sessionStart: [entry("inventory", 15)],
    userPromptTransformed: [entry("prompt", 30)],
    preToolUse: [entry("approval", 60, COPILOT_MATCHERS.approval)],
    postToolUse: [entry("output", 30, COPILOT_MATCHERS.output), entry("usage", 10, COPILOT_MATCHERS.usage)],
    sessionEnd: [entry("session-end", 10)],
  };
}

function wirePlan({ command, platform = process.platform } = {}) {
  return { files: [{ path: "~/.copilot/hooks/cagis.json", kind: "json" }], hooks: copilotHookPlan(command, platform) };
}

// What makes Copilot reject a whole hooks file: not an object, a bad version, a non-object hooks, a non-array
// event list. (A malformed single entry is only dropped — its siblings still load.)
export function copilotFileProblems(obj) {
  if (!isPlainObject(obj)) return ["the file is not a JSON object"];
  const out = [];
  if (own(obj, "version") && obj.version !== 1) out.push(`"version" must be 1 (found ${safeJson(obj.version)})`);
  if (own(obj, "hooks")) {
    if (!isPlainObject(obj.hooks)) out.push(`"hooks" must be an object`);
    else for (const [event, list] of Object.entries(obj.hooks)) if (!Array.isArray(list)) out.push(`hooks.${event} must be an array`);
  }
  return out;
}

// The command(s) an entry carries, every field CAGIS might have written (for recognising OUR entries).
function entryCommands(e) {
  if (!isPlainObject(e)) return [];
  const out = [e.bash, e.powershell, e.command].filter((s) => typeof s === "string");
  if (typeof e.exec === "string") out.push([e.exec, ...(Array.isArray(e.args) ? e.args.map(String) : [])].join(" "));
  return out;
}
const isOurs = (e) => entryCommands(e).some(isCagisCommand);

// Merge the plan into an existing file: every CAGIS entry is replaced (the plan's entries take the first one's
// place, else are appended), events only CAGIS used are dropped, the user's entries / events / keys stay.
export function mergeCopilotHooks(before, plan) {
  const b = isPlainObject(before) ? before : {};
  const { version: _v, hooks: oldHooks, ...rest } = b;
  const old = isPlainObject(oldHooks) ? oldHooks : {};
  const hooks = {};
  for (const [event, list] of Object.entries(old)) {
    if (!Array.isArray(list)) { hooks[event] = list; continue; }
    const theirs = list.filter((e) => !isOurs(e));
    const first = list.findIndex(isOurs);
    if (own(plan, event)) {
      const at = first === -1 ? theirs.length : list.slice(0, first).filter((e) => !isOurs(e)).length;
      hooks[event] = [...theirs.slice(0, at), ...plan[event], ...theirs.slice(at)];
    } else if (first === -1 || theirs.length) {
      hooks[event] = theirs;
    } // else: an event only CAGIS used, no longer in the plan
  }
  for (const [event, entries] of Object.entries(plan)) if (!own(hooks, event)) hooks[event] = entries;
  return { version: 1, ...rest, hooks };
}

// ---- filesystem ------------------------------------------------------------------------------------

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

function writeAtomic(path, text) {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.cagis-tmp`; // not *.json: Copilot never loads it
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    throw new Error(`could not write ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

function parseExisting(raw, path, action) {
  let obj;
  try { obj = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${path} is not valid JSON — left untouched. ${action}`);
  }
  return obj;
}

const INSTALL_MARKERS = ["config.json", "settings.json", "mcp-config.json", "session-state"];
function copilotInstalled({ home, env, platform, exists }) {
  const paths = copilotPaths({ home, env, platform });
  const has = (p) => { try { return exists(p) === true; } catch { return false; } };
  const p = pathApi(platform);
  const marker = INSTALL_MARKERS.map((f) => p.join(paths.dir, f)).find(has);
  if (marker) return { installed: true, via: marker };
  return detectPresence({ home: null, exists, env, platform }, { bins: ["copilot"] });
}

function notInstalled(paths) {
  const e = new Error(`${LABEL} was not found (no \`copilot\` on PATH, no Copilot config or session state in ${paths.dir}) — skipped. Install the Copilot CLI, then re-run \`cagis install --agent copilot\`.`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

// The node runtime of the CAGIS entries already in the file (node form, first found), else null.
function wiredNode(file, platform) {
  const events = isPlainObject(file) && isPlainObject(file.hooks) ? file.hooks : {};
  for (const list of Object.values(events)) {
    for (const e of Array.isArray(list) ? list : []) {
      if (!isOurs(e)) continue;
      const found = hookCommandPaths(stripCall(platformCommand(e, platform).cmd), platform);
      if (found && found.entry) return found.runtime;
    }
  }
  return null;
}

const safeList = (d) => readdirSync(d);
const safeStat = (p) => statSync(p);
function fsReaders({ readText = readTextSafe, listDir = safeList, stat = safeStat }) {
  return {
    read: (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } },
    list: (d) => { try { const r = listDir(d); return Array.isArray(r) ? r.filter((x) => typeof x === "string").sort() : []; } catch { return []; } },
    stat: (p) => { try { return stat(p) || null; } catch { return null; } },
  };
}
const jsonFilesIn = (io, dir, platform) => io.list(dir).filter((f) => f.endsWith(".json")).map((f) => pathApi(platform).join(dir, f));
const managedBlocks = (settings) => {
  const s = isPlainObject(settings) ? settings : {};
  const strict = s.strictPluginOnlyCustomization === true || (Array.isArray(s.strictPluginOnlyCustomization) && s.strictPluginOnlyCustomization.includes("hooks"));
  return { managedOnly: s.allowManagedHooksOnly === true, strict };
};

// Wire CAGIS into Copilot's user hooks (cagis.json). Throws, writing nothing, when Copilot is not installed
// (code CAGIS_AGENT_NOT_INSTALLED) or the existing file is unreadable / not JSON / one Copilot would reject.
// Writes only when the merged text differs (backing the original up ONCE to cagis.json.pre-cagis.bak).
// Node mode keeps the node CAGIS already wired while it still runs (see stableNodePath) — never a versioned node.
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync, managedDir, readText, listDir } = {}) {
  const paths = copilotPaths({ home, env, platform });
  if (!copilotInstalled({ home, env, platform, exists }).installed) throw notInstalled(paths);

  const raw = readExisting(paths.file);
  let before = {};
  if (raw !== null && raw.replace(/^\uFEFF/, "").trim() !== "") {
    before = parseExisting(raw, paths.file, `Fix it (or move it aside), then ${REWIRE}.`);
    const problems = copilotFileProblems(before);
    if (problems.length) throw new Error(`${paths.file} would be rejected by Copilot (${problems.join("; ")}) — left untouched. Fix it, then ${REWIRE}.`);
  }
  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing: wiredNode(before, platform) });
  const cli = cliDir || pathApi(platform).join(home, ".cagis", "cli");
  const command = (hook) => copilotCommand(hook, { cliDir: cli, binaryPath, nodePath: runtime, platform });
  const plan = copilotHookPlan(command, platform);
  const file = mergeCopilotHooks(before, plan);
  const text = JSON.stringify(file, null, 2) + "\n";
  const changed = raw !== text;
  const backup = paths.file + ".pre-cagis.bak";
  if (changed) {
    mkdirSync(paths.hooksDir, { recursive: true });
    if (raw !== null && !existsSync(backup)) copyFileSync(paths.file, backup);
    writeAtomic(paths.file, text);
  }

  const io = fsReaders({ readText, listDir });
  const warnings = [];
  if (file.disableAllHooks === true) warnings.push(`${paths.file} sets "disableAllHooks": true — Copilot skips every hook in it, the CAGIS gate included. CAGIS left it as is; remove it so the gate runs.`);
  for (const other of jsonFilesIn(io, paths.hooksDir, platform)) {
    if (other === paths.file) continue;
    const obj = parseJsonSafe(io.read(other), null);
    const events = isPlainObject(obj) && isPlainObject(obj.hooks) ? Object.values(obj.hooks) : [];
    if (events.some((l) => Array.isArray(l) && l.some(isOurs))) warnings.push(`${other} also holds CAGIS hook entries — Copilot runs those too, and \`cagis install\` / \`cagis unwire\` manage only ${paths.file}; remove them.`);
  }
  const userSettings = parseJsonSafe(io.read(paths.settings), null);
  if (isPlainObject(userSettings) && userSettings.disableAllHooks === true) warnings.push(`${paths.settings} sets "disableAllHooks": true — Copilot runs no user hooks, CAGIS included. CAGIS left it as is.`);
  const m = managedLocations({ platform, env, managedDir });
  const { managedOnly, strict } = managedBlocks(parseJsonSafe(io.read(m.settings), null));
  if (managedOnly) warnings.push(`${m.settings} sets allowManagedHooksOnly — Copilot ignores user hooks; deploy ${paths.file} as a root-owned file in ${m.policyDir} instead.`);
  if (strict) warnings.push(`${m.settings} sets strictPluginOnlyCustomization for hooks — Copilot ignores user hooks; deploy ${paths.file} as a root-owned file in ${m.policyDir} instead.`);

  const commands = Object.fromEntries(["approval", "prompt", "output", "usage", "inventory", "session-end"].map((h) => [h, command(h)]));
  return {
    copilotHome: paths.dir, hooksPath: paths.file, files: [paths.file], changed,
    backup: existsSync(backup) ? backup : null, command: commands.approval, commands, warnings,
    summary: "gate (ask supported): shell, file create/edit/apply_patch, web_fetch, task, run_program, MCP tools · prompt DLP (userPromptTransformed) · tool-output DLP (postToolUse modifiedResult)",
    nextSteps: [
      "Restart Copilot to apply (hooks load when a session starts). Needs Copilot CLI ≥ 1.0.86.",
      `A repository can switch user hooks off ("disableAllHooks" in .github/copilot/settings.json). To enforce CAGIS, deploy this file as a root-owned, not group/world-writable ${m.policyDir}${platform === "win32" ? "\\" : "/"}cagis.json and set allowManagedHooksOnly in managed settings.`,
    ],
  };
}

// Remove every CAGIS entry (any event, any form) from cagis.json; everything else stays. Never creates a file;
// writes only when something was removed (backup once). Throws, writing nothing, on a file that is not a JSON object.
function unwire({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const paths = copilotPaths({ home, env, platform });
  const none = { changed: false, removed: 0, files: [], hooksPath: paths.file };
  const raw = readExisting(paths.file);
  if (raw === null || raw.replace(/^\uFEFF/, "").trim() === "") return none;
  const obj = parseExisting(raw, paths.file, "Remove the CAGIS entries (commands containing `hook … --agent copilot`) by hand.");
  if (!isPlainObject(obj)) throw new Error(`${paths.file} is not a JSON object — left untouched.`);
  if (!isPlainObject(obj.hooks)) return none;
  const hooks = {};
  let removed = 0;
  for (const [event, list] of Object.entries(obj.hooks)) {
    if (!Array.isArray(list)) { hooks[event] = list; continue; }
    const kept = list.filter((e) => !isOurs(e));
    const n = list.length - kept.length;
    removed += n;
    if (n && !kept.length) continue; // an event CAGIS emptied
    hooks[event] = kept;
  }
  if (!removed) return none;
  const backup = paths.file + ".pre-cagis.bak";
  if (!existsSync(backup)) copyFileSync(paths.file, backup);
  writeAtomic(paths.file, JSON.stringify({ ...obj, hooks }, null, 2) + "\n");
  return { changed: true, removed, files: [paths.file], hooksPath: paths.file };
}

// ---- detect ----------------------------------------------------------------------------------------

// The command Copilot runs for an entry on this platform: bash (POSIX) / powershell (Windows), the shared
// `command` fallback, else the shell-free exec + args form.
function platformCommand(e, platform) {
  const shellCmd = platform === "win32" ? e.powershell ?? e.command : e.bash ?? e.command;
  if (typeof shellCmd === "string") return { cmd: shellCmd, exec: null };
  if (typeof e.exec === "string") {
    const args = Array.isArray(e.args) ? e.args.map(String) : [];
    return { cmd: [e.exec, ...args].join(" "), exec: { runtime: e.exec, args } };
  }
  return { cmd: "", exec: null };
}
const stripCall = (cmd) => str(cmd).replace(/^\s*&\s+/, "");
const APPROVAL_CMD = /\bhook\s+approval\b/;

function matcherCovers(m, name) {
  if (m === undefined) return true; // no matcher: every tool
  if (typeof m !== "string") return false; // a malformed entry: Copilot drops it
  try { return new RegExp(`^(?:${m})$`).test(name); } catch { return false; } // an invalid regex skips the entry
}

function isGateEntry(e, platform) {
  if (!isPlainObject(e) || (e.type !== undefined && e.type !== "command")) return false;
  const { cmd } = platformCommand(e, platform);
  return isCagisCommand(cmd) && APPROVAL_CMD.test(cmd);
}

// Why a wired gate's command cannot start (a node upgrade removed the wired node, ~/.cagis/cli was deleted, the
// cagis binary moved), else null. Only absolute paths are checked (a PATH- or $HOME-relative word resolves at run time).
function missingRuntime(e, platform, exists) {
  const { cmd, exec } = platformCommand(e, platform);
  let found = null;
  if (exec) {
    if (/(^|[\\/])cagis-bin\.mjs$/.test(exec.args[0] ?? "") && exec.args[1] === "hook") found = { runtime: exec.runtime, entry: exec.args[0] };
    else if (exec.args[0] === "hook") found = { runtime: exec.runtime, entry: null };
  } else {
    found = hookCommandPaths(stripCall(cmd), platform);
  }
  if (!found) return null;
  const abs = pathApi(platform).isAbsolute;
  const gone = (p) => typeof p === "string" && abs(p) && !/[$%]/.test(p) && !(() => { try { return exists(p) === true; } catch { return true; } })();
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  return null;
}

// The CAGIS gate in one source's events → { gate (the entry that governs bash) | null, problems }.
function gateIn(events, label, platform, exists) {
  const list = [...(Array.isArray(events.preToolUse) ? events.preToolUse : []), ...(Array.isArray(events.PreToolUse) ? events.PreToolUse : [])];
  const gates = list.filter((e) => isGateEntry(e, platform));
  const gate = gates.find((e) => matcherCovers(e.matcher, "bash")) || null;
  const problems = [];
  if (!gate) {
    if (gates.length) problems.push(`${label}: the CAGIS gate does not cover bash (matcher ${safeJson(gates[0].matcher)}) — ${REWIRE}`);
    return { gate, problems };
  }
  const gone = missingRuntime(gate, platform, exists);
  if (gone) return { gate: null, wired: true, problems: [`${label}: wired, but ${gone} — Copilot cannot start the CAGIS gate (every gated tool call fails); ${REWIRE}`] };
  const covers = (name) => gates.some((e) => matcherCovers(e.matcher, name));
  if (!covers("create") || !covers("edit")) problems.push(`${label}: file edits (create / edit) are not gated — ${REWIRE}`);
  if (!covers("server-tool")) problems.push(`${label}: MCP tools are not gated — ${REWIRE}`);
  if (!/--agent[\s=]copilot\b/.test(platformCommand(gate, platform).cmd)) problems.push(`${label}: old or hand-made CAGIS wiring (no --agent copilot) — ${REWIRE} to update it`);
  const t = gate.timeoutSec ?? gate.timeout;
  if (typeof t === "number" && t < MIN_GATE_TIMEOUT) problems.push(`${label}: the CAGIS gate has timeoutSec ${t} — Copilot lets the tool run when a hook times out; ${REWIRE} (60 s)`);
  return { gate, problems };
}

// One hooks file → { events | null, problems }. Problems are reported for CAGIS-relevant files only.
function fileSource(text, path, relevant) {
  if (!text.trim()) return { events: null, problems: [] };
  const obj = parseJsonSafe(text, undefined);
  const say = (msg) => ({ events: null, problems: relevant || isCagisCommand(text) ? [msg] : [] });
  if (obj === undefined) return say(`${path} is not valid JSON — Copilot rejects the whole file; fix it, then ${REWIRE}`);
  const fatal = copilotFileProblems(obj);
  if (fatal.length) return say(`${path} would be rejected by Copilot (${fatal[0]}) — fix it, then ${REWIRE}`);
  if (obj.disableAllHooks === true) return say(`${path} sets "disableAllHooks": true — Copilot skips every hook in it`);
  return { events: isPlainObject(obj.hooks) ? obj.hooks : {}, problems: [] };
}

// Inline `hooks` in ~/.copilot/settings.json: strictly validated — one bad item rejects the whole field.
function inlineSource(settings, path) {
  if (!isPlainObject(settings) || !own(settings, "hooks")) return { events: null, problems: [] };
  const h = settings.hooks;
  const bad = !isPlainObject(h) || Object.values(h).some((l) => !Array.isArray(l) || l.some((e) => !isPlainObject(e)));
  if (bad) return { events: null, problems: isCagisCommand(safeJson(h)) ? [`${path}: its inline "hooks" field is invalid — Copilot rejects all of it`] : [] };
  return { events: h, problems: [] };
}

function detect(ctx = {}) {
  const { home = homedir(), env = process.env, platform = process.platform, exists = existsSync, managedDir } = ctx;
  let installed = false;
  try {
    if (!copilotInstalled({ home, env, platform, exists }).installed) return { installed: false, governed: false, via: null, problems: [], userWired: false };
    installed = true;
    const io = fsReaders(ctx);
    const paths = copilotPaths({ home, env, platform });
    const m = managedLocations({ platform, env, managedDir });
    const { managedOnly, strict } = managedBlocks(parseJsonSafe(io.read(m.settings), null));
    const userSettings = parseJsonSafe(io.read(paths.settings), null);
    const userOff = isPlainObject(userSettings) && userSettings.disableAllHooks === true;
    const problems = [];

    const sources = [];
    for (const path of jsonFilesIn(io, m.policyDir, platform)) {
      const s = io.stat(path);
      const trusted = platform === "win32" || (s && s.uid === 0 && (Number(s.mode) & 0o022) === 0);
      const text = io.read(path);
      if (!trusted) {
        if (isCagisCommand(text)) problems.push(`${path}: not root-owned (or group/world-writable) — Copilot ignores it; chown root and chmod 644 it`);
        continue;
      }
      sources.push({ label: path, managed: true, ...fileSource(text, path, false) });
    }
    for (const path of jsonFilesIn(io, paths.hooksDir, platform)) sources.push({ label: path, managed: false, ...fileSource(io.read(path), path, path === paths.file) });
    sources.push({ label: paths.settings, managed: false, ...inlineSource(userSettings, paths.settings) });

    let governing = null;
    let wired = null;
    for (const s of sources) {
      problems.push(...s.problems);
      if (!s.events) continue;
      const g = gateIn(s.events, s.label, platform, exists);
      problems.push(...g.problems);
      if (g.wired) wired = wired || s;
      if (!g.gate) continue;
      wired = wired || s;
      if (!s.managed) {
        if (managedOnly) { problems.push(`${s.label}: ${m.settings} sets allowManagedHooksOnly — Copilot ignores user hooks; deploy the CAGIS hooks as a root-owned file in ${m.policyDir}`); continue; }
        if (strict) { problems.push(`${s.label}: ${m.settings} sets strictPluginOnlyCustomization for hooks — Copilot ignores user hooks; deploy the CAGIS hooks as a root-owned file in ${m.policyDir}`); continue; }
        if (userOff) { problems.push(`${s.label}: ${paths.settings} sets "disableAllHooks": true — Copilot runs no user hooks`); continue; }
      }
      governing = governing || s;
    }
    if (!wired && !problems.length) problems.push(`no CAGIS gate in ${paths.file} — run \`cagis install --agent copilot\``);
    return { installed: true, governed: Boolean(governing), via: (governing || wired)?.label ?? null, problems, userWired: holdsCagis(io.read(paths.file)) };
  } catch (e) {
    return { installed, governed: false, via: null, problems: installed ? [`could not inspect Copilot's hook configuration (${e?.message || e})`] : [], userWired: false };
  }
}

// userWired: cagis.json holds a CAGIS entry on any event, in any form CAGIS has written (read leniently), so
// `cagis install --no-config` (self-update) re-wires a machine that predates config.json `agents`.
function holdsCagis(text) {
  const file = parseJsonSafe(text, null);
  const events = isPlainObject(file) && isPlainObject(file.hooks) ? Object.values(file.hooks) : [];
  return events.some((l) => Array.isArray(l) && l.some(isOurs));
}

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    approval: Object.freeze({ ask: true, updatedInput: false }), // interactive ask; Copilot ignores modifiedArgs with ask
    prompt: Object.freeze({ block: true, via: "replace" }), // userPromptTransformed → modifiedTransformedPrompt
    output: Object.freeze({ rewrite: true, via: "modifiedResult" }), // postToolUse → the model reads the redacted text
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
    coverage: "Copilot CLI preToolUse gate (ask supported interactively) on bash / powershell commands and text typed into a running shell, file create / edit / str_replace_editor / apply_patch, web_fetch, task sub-agents, run_program and MCP tools; prompt DLP via userPromptTransformed (a blocked prompt is replaced by a notice before the model sees it); tool-output DLP via postToolUse modifiedResult (the model reads the redacted text).",
    limits: Object.freeze([
      "a hook that times out is fail-open in Copilot (the tool runs): the gate is wired with timeoutSec 60 and bounds its policy call (CAGIS_EVAL_TIMEOUT_MS, 6 s), but a gate still running at timeoutSec lets the call through; a gate that crashes or cannot start denies",
      "any repository the user opens can switch every non-policy hook off — CAGIS included — with \"disableAllHooks\": true in .github/copilot/settings.json; only admin-deployed policy hooks survive it: for enforcement deploy cagis.json as a root-owned, not group/world-writable /etc/github-copilot/policy.d/cagis.json (Windows: C:\\ProgramData\\GitHub\\Copilot\\policy.d) and set allowManagedHooksOnly in managed settings",
      "user hooks are also off when ~/.copilot/settings.json sets disableAllHooks or managed settings set allowManagedHooksOnly / strictPluginOnlyCustomization — detect reports these from the managed-settings.json file; MDM profiles (com.github.copilot) and the Windows registry policy are not read",
      "the Copilot cloud agent (GitHub.com) runs only the repository's .github/hooks from the default branch — user hooks, and so CAGIS, do not run there; repository .github/hooks files are not inspected by detect",
      "an MCP tool whose `server-tool` name cannot be split unambiguously (more than one \"-\", e.g. brave-search-brave_web_search) keeps its raw name: mcp__server__tool rules do not match it, and the gate never auto-allows it (ask; deny when Copilot cannot ask)",
      "toolArgs that CAGIS cannot read (not JSON, not an object) are denied; a call with no recognisable command / file path / url is never auto-allowed",
      "the argument names of create / edit / str_replace_editor (path, file_text, old_str, new_str) are not documented by GitHub — CAGIS reads several spellings and treats a call without a path as unreadable",
      "ask is interactive only: Copilot turns it into a deny in autopilot and the cloud agent",
      "detokenized input is never re-injected (no updatedInput: Copilot ignores modifiedArgs together with ask)",
      "not gated: read-only built-ins (view, grep / rg, glob, web_search, read_bash, list_bash), ask_user, update_todo, skill, list / read / write_agent, and any future single-word built-in (the gate matcher lists the mutating tools; every MCP name with \"-\" or \"/\" is gated)",
      "postToolUse fires only on success: failed tool results (postToolUseFailure) are not DLP-scanned; permissionRequest, agentStop / subagentStop and notification are not wired",
      "sessionEnd hooks share a 1.5 s budget when Copilot quits (the vault / trail wipe runs first; the end beacon may be cut off), and in -p mode sessionEnd fires after every turn",
      "the VS Code-compatible PascalCase events and Claude-format hooks are not wired by CAGIS (their snake_case payloads are still read when routed to --agent copilot); hooks in the VS Code Copilot agent and the Copilot app are unverified — CAGIS targets the Copilot CLI",
    ]),
    minVersion: "1.0.86",
    capture: 'Save as ~/.copilot/hooks/cagis-capture.json, then restart Copilot: {"version":1,"hooks":{"preToolUse":[{"type":"command","bash":"cagis hook capture --agent copilot --event preToolUse","powershell":"cagis hook capture --agent copilot --event preToolUse"}]}}',
  }),
});
