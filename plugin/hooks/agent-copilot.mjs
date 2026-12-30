// agent-copilot.mjs — the GitHub Copilot adapter (Copilot CLI; DESIGN §3). Behaviour from the GitHub hooks
// reference (docs.github.com/en/copilot/reference/hooks-reference), the Copilot CLI changelog through 1.0.129 and
// the copilot-cli issues cited in fixtures/agents/copilot/README.md — the fixtures are synthetic-from-docs.
//
//   toCanonical  bash / powershell (and text typed into a running shell: write_bash / write_powershell) → Bash;
//                create → Write; edit → Edit (MultiEdit with an edits[] list); str_replace_editor by its command
//                (view → Read, create → Write, str_replace / insert / undo_edit → Edit); apply_patch → MultiEdit
//                (its own superset patch reader); view → Read; web_fetch → WebFetch; task → Task; grep/rg/glob/
//                web_search/skill → their Claude names; MCP `server-tool` → mcp__server__tool ONLY when the split
//                is unambiguous (one "-", one "/", or the built-in github-mcp-server-). toolArgs may be an object
//                or a JSON-encoded string. A call CAGIS cannot fully read carries a `problem` (the gate never
//                auto-allows it); toolArgs / an apply_patch it cannot read at all is DENIED (see render).
//   render       approval: allow → `{}` (no decision: an explicit allow would override the user's own deny rules,
//                copilot-cli #5614); ask → top-level permissionDecision ask; deny → permissionDecision deny + a
//                non-empty permissionDecisionReason AND exit 2 with the reason on stderr (exit 2 denies whatever
//                stdout says). prompt: block → modifiedTransformedPrompt notice (userPromptTransformed — the model
//                never sees the original). output: redaction → modifiedResult (postToolUse — the model reads the
//                redacted text).
//   wire         <COPILOT_HOME|~/.copilot>/hooks/cagis-gate.json (the gate, alone) + hooks/cagis.json (the
//                best-effort hooks) — merged (the user's entries and keys stay), both validated before either is
//                written, backed up once, written atomically 0600. Copilot rejects a WHOLE file for a structural
//                error, so nothing optional ever shares the gate's file.
//   unwire       removes only the CAGIS entries from those two files (a file left with nothing in it is removed).
//   detect       installed = `copilot` on PATH or its config/state under ~/.copilot; governed = a CAGIS preToolUse
//                gate for Copilot covering bash that Copilot will run (root-owned policy.d file, or a user hooks
//                file / inline settings hooks not switched off by settings or managed policy), whose runtime exists.
// Pure module: nothing runs at import time; never imports agent-registry.mjs (it imports this) nor another adapter.

import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, renameSync, rmSync, copyFileSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { win32, posix, dirname, basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { claudeShapedEvent, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, detectPresence } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";
import { readApplyPatch, APPLY_PATCH_PROBLEM } from "./apply-patch.mjs";

const ID = "copilot";
const LABEL = "GitHub Copilot";
const REWIRE = "re-run `cagis install --agent copilot`";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_ASK = "CAGIS: explicit approval required.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const WITHHELD = "[CAGIS DLP: tool output withheld]";
const MAX_CONTEXT = 8000; // additionalContext is capped at 10 KB by Copilot; CAGIS notices are far shorter
const GATE_TIMEOUT_SEC = 60; // what the gate is wired with (timeoutSec)
const MIN_GATE_TIMEOUT = 15; // seconds: below this a slow policy call risks Copilot's fail-open hook timeout
const GITHUB_MCP = "github-mcp-server-";

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const firstStr = (o, keys) => { for (const k of keys) if (typeof o[k] === "string") return o[k]; return undefined; };

// ---- canonical tools -------------------------------------------------------------------------------

// Canonical results of calls whose arguments CAGIS could not read at all: the gate must DENY them, never ask
// (research failure_semantics 11). Marked here, carried from parse() to render() below — never inferred from text.
const DENIED = new WeakSet();
const denied = (r) => { DENIED.add(r); return r; };
const unreadable = (name, why) => `could not read the arguments of ${JSON.stringify(name)} (toolArgs ${why})`;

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

// One edit: its old / new text, or — when it carries neither under a name CAGIS knows — the whole object as the
// "new" text, so DLP and the rules still scan every byte (never silently emptied).
function oneEdit(e) {
  if (!isPlainObject(e)) return { old_string: "", new_string: safeJson(e) };
  const o = firstStr(e, OLD_KEYS);
  const n = firstStr(e, NEW_KEYS);
  if (o === undefined && n === undefined) return { old_string: "", new_string: safeJson(e) };
  return { old_string: o ?? "", new_string: n ?? "" };
}

function edit(name, rd, cwd) {
  const { args } = rd;
  const fp = fileTarget(args, cwd);
  const problem = rd.problem || (fp ? null : noPath(name));
  if (Array.isArray(args.edits)) return result("MultiEdit", { file_path: fp, edits: args.edits.map(oneEdit) }, problem);
  return result("Edit", { file_path: fp, ...oneEdit(args) }, problem);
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

// ---- apply_patch -----------------------------------------------------------------------------------
// Copilot's apply_patch (GPT models) takes the freeform patch grammar: *** Begin Patch / *** Add File: p /
// *** Update File: p [*** Move to: q] / *** Delete File: p / *** End Patch. Copilot's parser is not published, so it
// is read by the shared reader (apply-patch.mjs) as the SUPERSET of any plausible reading: a header at any
// indentation adds its path, a Move adds its target, a header in another spelling adds its path too — an extra path
// can only make the gate stricter. Text outside every section is still scanned. What CAGIS cannot read with
// confidence (a header-like line in another spelling, a control character in a path, text with no file section at
// all) is a problem, and the call is DENIED.
function patchText(input) {
  if (typeof input === "string") return input;
  if (isPlainObject(input)) for (const k of ["input", "patch", "command"]) if (typeof input[k] === "string") return input[k];
  return input === undefined || input === null ? "" : safeJson(input);
}

// toolArgs is the patch (raw freeform text, or a JSON string of it) or an object carrying it ({input|patch|command}).
// Every problem here is a deny: a patch CAGIS cannot split into files cannot have its path rules checked.
function applyPatch(raw, cwd) {
  let input = raw;
  if (typeof raw === "string") {
    const v = parseJsonSafe(raw, undefined);
    if (isPlainObject(v) || typeof v === "string") input = v;
  } else if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    return denied(result("MultiEdit", { file_path: "", edits: [{ old_string: "", new_string: safeJson(raw) }] }, unreadable("apply_patch", "is not an object")));
  }
  const { paths, edits, problems } = readApplyPatch(patchText(input), { resolve: (p) => resolvePath(p, cwd), agent: "Copilot" });
  const toolInput = { file_path: paths.join("\n"), edits };
  const why = problems.length ? APPLY_PATCH_PROBLEM + problems[0] : toolInput.file_path ? null : noPath("apply_patch");
  return why ? denied(result("MultiEdit", toolInput, why)) : result("MultiEdit", toolInput);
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

function canonicalOf(name, rd, cwd) {
  const handler = HANDLERS.get(name);
  if (handler) return handler(name, rd, cwd);
  if (RENAMES.has(name)) return result(RENAMES.get(name), rd.args, rd.problem);
  const mcp = mcpName(name);
  if (mcp && mcp.ambiguous) {
    return result(name, rd.args, rd.problem || `the MCP tool name ${JSON.stringify(name)} cannot be split into server and tool unambiguously (Copilot joins them with "-")`);
  }
  return result(mcp ? mcp.name : name, rd.args, rd.problem);
}

// `cwd` (optional) anchors relative file paths, so path rules see /repo/.env, not .env.
function toCanonical(rawName, rawInput, cwd = null) {
  const name = typeof rawName === "string" && rawName ? rawName : rawName === undefined || rawName === null || rawName === "" ? "unknown" : String(rawName);
  if (name === "apply_patch") return applyPatch(rawInput, cwd);
  const rd = readArgs(rawInput, name);
  const out = canonicalOf(name, rd, cwd);
  return rd.problem ? denied(out) : out; // every handler carries rd.problem as its problem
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

// "This call's arguments could not be read at all" travels from parse to render ON THE EVENT: the core raises
// an unreadable call to ask at most, and passes the NormalizedEvent it parsed as render's third argument. A
// module-private symbol marks it — spread copies keep it, JSON never shows it, and nothing outside this adapter
// (a server reason, the core's own parseProblem) can set it. No module state is carried between calls.
const UNREADABLE = Symbol("cagis.copilot.unreadable");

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
  let canon = null;
  const ev = claudeShapedEvent(ID, hook, shaped, (n, i) => (canon = toCanonical(n, i, cwd)));
  const out = { ...ev, raw: payload };
  if (hook === "approval" && canon && DENIED.has(canon)) out[UNREADABLE] = true;
  return out;
}

// A Copilot camelCase event: sessionId + numeric (epoch-ms) timestamp + cwd + a tool or prompt field, and none
// of the snake_case / other-agent keys (Claude Code, Codex, Cursor, Gemini, Cline…). Catches a CAGIS hook that
// reaches Copilot without --agent (hand-made or imported wiring), which would otherwise answer in Claude's format.
const FOREIGN_KEYS = ["hook_event_name", "hookEventName", "session_id", "tool_name", "tool_input", "transcript_path", "conversation_id", "taskId", "hookName"];
function sniffCamel(payload) {
  if (FOREIGN_KEYS.some((k) => own(payload, k))) return false;
  if (typeof payload.sessionId !== "string" || !payload.sessionId) return false;
  if (typeof payload.timestamp !== "number" || typeof payload.cwd !== "string") return false;
  return typeof payload.toolName === "string" || typeof payload.prompt === "string" || typeof payload.transformedPrompt === "string";
}

// A Copilot PascalCase event — what Copilot sends the Claude-format hooks it loads from a repository's
// .claude/settings.json: Claude's field names and Claude tool names, so no single field is Copilot's own. The
// Copilot signal is therefore its documented shape and NOTHING else: an ISO `timestamp` (Claude Code never sends
// one) and only the keys Copilot sends on these events — Claude Code always adds transcript_path / permission_mode
// (and tool_use_id on tool events; Copilot's PascalCase payload has no tool-call id), Gemini CLI transcript_path,
// Codex turn_id + model, and any other agent its own ids. Without this a CAGIS Claude hook there would answer
// Copilot in Claude's nested format at exit 0, whose handling Copilot does not define.
const PASCAL_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "UserPromptSubmit"]);
const PASCAL_KEYS = new Set(["hook_event_name", "session_id", "timestamp", "cwd", "tool_name", "tool_input", "tool_result", "error", "prompt", "agent_id", "agent_type", "parent_agent_id"]);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
function sniffPascal(payload) {
  if (!PASCAL_EVENTS.has(payload.hook_event_name)) return false;
  if (Object.keys(payload).some((k) => !PASCAL_KEYS.has(k))) return false;
  if (typeof payload.session_id !== "string" || !payload.session_id) return false;
  if (typeof payload.timestamp !== "string" || !ISO_TIME.test(payload.timestamp) || Number.isNaN(Date.parse(payload.timestamp))) return false;
  return typeof payload.tool_name === "string" || typeof payload.prompt === "string";
}

const sniff = (payload) => isPlainObject(payload) && (sniffCamel(payload) || sniffPascal(payload));

// ---- render ----------------------------------------------------------------------------------------

const json = (o) => ({ stdout: JSON.stringify(o), stderr: "", exitCode: 0 });
// The core's default ask wording names the calling agent's label; a reason that still says "confirm in Claude Code"
// (an older CAGIS core, a server-written reason) is reworded too — Copilot's users confirm in Copilot.
const forCopilot = (reason) => reason.replace(/confirm in Claude Code/g, "confirm in GitHub Copilot");

function deny(reason) {
  const r = forCopilot(str(reason).trim()) || DEFAULT_DENY;
  return { stdout: JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: r }), stderr: r + "\n", exitCode: 2 };
}

function render(hook, res, ev) {
  const r = isPlainObject(res) ? res : {};
  if (hook === "approval") {
    const why = isPlainObject(ev) && ev[UNREADABLE] === true ? str(ev.parseProblem).trim() || "could not read this call's arguments" : "";
    // Arguments Copilot sent but CAGIS cannot read: a deny, whatever allow / ask the policy reached on a guess.
    if (why && r.decision !== "deny") return deny(`CAGIS: ${why} — blocked: CAGIS cannot check a tool call it cannot read.`);
    if (r.decision === "allow") return { stdout: "{}", stderr: "", exitCode: 0 };
    if (r.decision === "ask") return json({ permissionDecision: "ask", permissionDecisionReason: forCopilot(str(r.reason).trim()) || DEFAULT_ASK });
    return deny(r.reason); // deny, and anything that is not allow / ask (fail closed)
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
  return { dir, hooksDir, gateFile: p.join(hooksDir, "cagis-gate.json"), file: p.join(hooksDir, "cagis.json"), settings: p.join(dir, "settings.json"), config: p.join(dir, "config.json") };
}

// Admin-managed locations. `managedDir` (or CAGIS_COPILOT_MANAGED_DIR, absolute) holds policy.d/,
// managed-settings.json and com.github.copilot.plist in one place — test isolation and checking a staged policy;
// the real ones never decide a test. MDM on macOS = forced managed preferences, device-wide and per user.
function managedLocations({ platform, env, managedDir, home }) {
  const p = pathApi(platform);
  const envDir = str(env?.CAGIS_COPILOT_MANAGED_DIR).trim();
  const override = typeof managedDir === "string" && managedDir ? managedDir : envDir && p.isAbsolute(envDir) ? envDir : "";
  if (override) return { policyDir: p.join(override, "policy.d"), settings: p.join(override, "managed-settings.json"), mdm: [p.join(override, "com.github.copilot.plist")] };
  if (platform === "win32") {
    return {
      policyDir: win32.join(str(env?.ProgramData) || "C:\\ProgramData", "GitHub", "Copilot", "policy.d"),
      settings: win32.join(str(env?.ProgramFiles) || "C:\\Program Files", "GitHubCopilot", "managed-settings.json"),
      mdm: [], // HKLM\SOFTWARE\Policies\GitHubCopilot: the registry is not read (docs.limits)
    };
  }
  if (platform === "darwin") {
    const user = str(env?.USER).trim() || posix.basename(str(home));
    const mp = "/Library/Managed Preferences";
    return {
      policyDir: "/etc/github-copilot/policy.d",
      settings: "/Library/Application Support/GitHubCopilot/managed-settings.json",
      mdm: [posix.join(mp, "com.github.copilot.plist"), ...(user ? [posix.join(mp, user, "com.github.copilot.plist")] : [])],
    };
  }
  return { policyDir: "/etc/github-copilot/policy.d", settings: "/etc/github-copilot/managed-settings.json", mdm: [] };
}

// Copilot compiles a matcher as ^(?:PATTERN)$ against toolName. The gate: every mutating built-in, run_program,
// and every MCP tool (any name with "-" or "/"); read-only tools stay ungated (the output hook scans them).
export const COPILOT_MATCHERS = Object.freeze({
  approval: "bash|powershell|write_bash|write_powershell|create|edit|str_replace_editor|apply_patch|web_fetch|task|run_program|mcp__.*|.+[-/].+",
  output: "bash|powershell|read_bash|read_powershell|write_bash|write_powershell|view|str_replace_editor|web_fetch|web_search|grep|rg|glob|task|run_program|mcp__.*|.+[-/].+",
  usage: "task|skill|mcp__.*|.+[-/].+",
});

// The command Copilot runs for one CAGIS hook. POSIX entries go in `bash`; Windows entries in `powershell`, which
// needs the call operator to run a quoted path — and must not contain $ or ` (expanded inside double quotes), nor
// a typographic double quote U+201C / U+201D / U+201E, which PowerShell reads as a double quote: it would end the
// "…" path early (an ASCII " is refused by hookCommandLine).
const PS_DQ = /[\u201C\u201D\u201E]/;
export function copilotCommand(hook, { cliDir, binaryPath = null, nodePath = process.execPath, platform = process.platform } = {}) {
  const line = hookCommandLine({ hook, agentId: ID, cliDir, binaryPath, nodePath, platform });
  if (platform !== "win32") return line;
  if (/[$`]/.test(line)) throw new TypeError(`copilotCommand: a path containing "$" or "\`" cannot be used in a PowerShell hook command (PowerShell expands it inside double quotes): ${line}`);
  const dq = line.match(PS_DQ);
  if (dq) throw new TypeError(`copilotCommand: a path containing the typographic double quote U+${dq[0].codePointAt(0).toString(16).toUpperCase()} cannot be used in a PowerShell hook command (PowerShell reads it as a double quote and would end the quoted path early) — install node and the CAGIS CLI under paths without it: ${line}`);
  return `& ${line}`;
}

// Every CAGIS hook, by event (the union of both files).
export function copilotHookPlan(command, platform = process.platform) {
  const field = platform === "win32" ? "powershell" : "bash";
  const entry = (hook, timeoutSec, matcher) => ({ type: "command", ...(matcher ? { matcher } : {}), [field]: command(hook), timeoutSec });
  return {
    sessionStart: [entry("inventory", 15)],
    userPromptTransformed: [entry("prompt", 30)],
    preToolUse: [entry("approval", GATE_TIMEOUT_SEC, COPILOT_MATCHERS.approval)],
    postToolUse: [entry("output", 30, COPILOT_MATCHERS.output), entry("usage", 10, COPILOT_MATCHERS.usage)],
    sessionEnd: [entry("session-end", 10)],
  };
}

// By file: `gate` → cagis-gate.json (preToolUse alone), `hooks` → cagis.json (the best-effort hooks). Copilot
// rejects a whole file for a structural error and does not document what an unknown event name does, so an
// optional event (userPromptTransformed has no changelog entry) never shares — and can never take down — the gate.
export function copilotFilePlans(command, platform = process.platform) {
  const { preToolUse, ...hooks } = copilotHookPlan(command, platform);
  return { gate: { preToolUse }, hooks };
}

function wirePlan({ command, platform = process.platform } = {}) {
  return {
    files: [{ path: "~/.copilot/hooks/cagis-gate.json", kind: "json" }, { path: "~/.copilot/hooks/cagis.json", kind: "json" }],
    hooks: copilotHookPlan(command, platform),
  };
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

const fsWhy = (e) => e?.code || e?.message || e; // what a failed fs call says, for an error message

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${fsWhy(e)}) — left untouched.`);
  }
}
const isBlank = (raw) => raw === null || raw.replace(/^\uFEFF/, "").trim() === "";

function writeAtomic(path, text) {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.cagis-tmp`; // not *.json: Copilot never loads it
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    throw new Error(`could not write ${path} (${fsWhy(e)}) — left untouched.`);
  }
}

function parseExisting(raw, path, action) {
  try { return JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${path} is not valid JSON — left untouched. ${action}`);
  }
}

// One of our files, read and checked: { raw (null = absent), before (the parsed object, {} when absent / blank) }.
// Throws, touching nothing, on a file that cannot be read or that Copilot would reject.
function readForWire(path) {
  const raw = readExisting(path);
  if (isBlank(raw)) return { raw, before: {} };
  const before = parseExisting(raw, path, `Fix it (or move it aside), then ${REWIRE}.`);
  const problems = copilotFileProblems(before);
  if (problems.length) throw new Error(`${path} would be rejected by Copilot (${problems.join("; ")}) — left untouched. Fix it, then ${REWIRE}.`);
  return { raw, before };
}

// Is `e` exactly an entry CAGIS writes for `event` — the plan's entry for some runtime (node + cagis-bin.mjs, or the
// cagis binary), on either platform's field, with nothing added or changed? Narrower on purpose than isOurs (which
// also claims a user's own entry that merely mentions CAGIS: `CAGIS_SOURCE=ci …`, a path under ~/.cagis/cli, a wrapper
// around cagis-bin.mjs): it decides whether a file holds anything of the user's worth a backup.
function cagisWritten(e, event) {
  if (!isPlainObject(e)) return false;
  for (const platform of ["linux", "win32"]) {
    const raw = e[platform === "win32" ? "powershell" : "bash"];
    if (typeof raw !== "string") continue;
    const found = hookCommandPaths(platform === "win32" ? raw.replace(/^& /, "") : raw, platform);
    if (!found) continue;
    const at = found.entry ? { cliDir: pathApi(platform).dirname(found.entry), nodePath: found.runtime } : { binaryPath: found.runtime };
    let plan;
    try { plan = copilotHookPlan((hook) => copilotCommand(hook, { ...at, platform }), platform); } catch { continue; } // a path CAGIS refuses to write
    if (own(plan, event) && plan[event].some((p) => isDeepStrictEqual(p, e))) return true;
  }
  return false;
}

// Does VALID JSON text repeat a key inside one object? JSON.parse keeps the LAST value, so an earlier one (a user's
// entry under a second "sessionStart") is invisible to every check made on the parsed object.
function hasDuplicateKeys(text) {
  const stack = []; // per open container: the keys seen (object) or null (array)
  let key = false; // is the next string an object key?
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (key && top) {
        const k = JSON.parse(text.slice(i, j + 1));
        if (top.has(k)) return true;
        top.add(k);
        key = false;
      }
      i = j;
    } else if (c === "{") { stack.push(new Set()); key = true; }
    else if (c === "[") { stack.push(null); key = false; }
    else if (c === "}" || c === "]") { stack.pop(); key = false; }
    else if (c === ",") key = Boolean(stack[stack.length - 1]);
  }
  return false;
}

// A file that holds nothing but what CAGIS itself writes ("version": 1 and "hooks" only, every entry exactly one of
// CAGIS's, no key repeated) — nothing of the user's to keep a backup of. Anything else is backed up before it is
// rewritten or removed: a few hundred bytes of clutter cost less than a user's entry lost.
function cagisOnly(raw) {
  const text = raw.replace(/^\uFEFF/, "");
  const obj = parseJsonSafe(text, null);
  if (!isPlainObject(obj) || !isPlainObject(obj.hooks) || obj.version !== 1 || !Object.keys(obj).every((k) => k === "version" || k === "hooks")) return false;
  if (hasDuplicateKeys(text)) return false;
  return Object.entries(obj.hooks).every(([event, list]) => Array.isArray(list) && list.every((e) => cagisWritten(e, event)));
}

// What a rewrite drops of the user's: the entries the strip removes (isOurs, in an event list) that are not exactly
// one CAGIS writes — [{ event, e }]. null when that cannot be listed: a repeated key hides values the parse lost.
function strippedUserEntries(raw) {
  const text = raw.replace(/^\uFEFF/, "");
  const obj = parseJsonSafe(text, null);
  if (!isPlainObject(obj) || hasDuplicateKeys(text)) return null;
  const out = [];
  for (const [event, list] of Object.entries(Object(obj.hooks))) { // no "hooks": nothing stripped
    if (Array.isArray(list)) for (const e of list) if (isOurs(e) && !cagisWritten(e, event)) out.push({ event, e });
  }
  return out;
}

// The text of each backup of `path` that exists — <file>.pre-cagis.bak, then <file>.pre-cagis.<n>.bak in order of n —
// null for one that cannot be read (it holds nothing, as far as a later backup decision goes).
function backupTexts(path) {
  const dir = dirname(path);
  const prefix = `${basename(path)}.pre-cagis.`;
  const order = (name) => {
    if (!name.startsWith(prefix)) return null;
    const rest = name.slice(prefix.length);
    if (rest === "bak") return 1;
    const m = rest.match(/^(\d+)\.bak$/);
    return m ? Number(m[1]) : null;
  };
  const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
  return readdirSync(dir).map((n) => [n, order(n)]).filter(([, o]) => o !== null).sort(([, a], [, b]) => a - b).map(([n]) => read(join(dir, n)));
}
function backupHolds(text, event, e) {
  const obj = parseJsonSafe(String(text).replace(/^\uFEFF/, ""), null);
  const list = isPlainObject(obj) && isPlainObject(obj.hooks) ? obj.hooks[event] : null;
  return Array.isArray(list) && list.some((x) => isDeepStrictEqual(x, e));
}

// Back up the file about to be rewritten / removed (raw: its text). The original goes to <file>.pre-cagis.bak ONCE,
// never overwritten. A later rewrite that drops something of the user's that no backup holds yet — an entry the strip
// removes that is not exactly one CAGIS writes (a `CAGIS_SOURCE=…` command, a script under ~/.cagis/cli), or a value a
// repeated key hides — keeps the file in the next free <file>.pre-cagis.<n>.bak (n = 2, 3, …): no rewrite removes a
// user's entry with no copy anywhere. One that drops nothing of the user's adds no backup. → the path written, or null.
function backUp(path, raw) {
  const first = `${path}.pre-cagis.bak`;
  if (!existsSync(first)) { copyFileSync(path, first); return first; }
  const kept = backupTexts(path);
  if (kept.includes(raw)) return null; // kept as it is (the user restored a backup)
  const lost = strippedUserEntries(raw);
  if (lost && lost.every(({ event, e }) => kept.some((t) => backupHolds(t, event, e)))) return null;
  let n = 2;
  while (existsSync(`${path}.pre-cagis.${n}.bak`)) n++;
  copyFileSync(path, `${path}.pre-cagis.${n}.bak`);
  return `${path}.pre-cagis.${n}.bak`;
}

// Write each changed target (in order) — or remove it (t.remove: unwire left nothing in it) — backing it up first
// (backUp), unless only CAGIS wrote it. → the numbered backups written ([] usually).
function commit(targets, hooksDir) {
  if (targets.some((t) => t.changed && !t.remove)) mkdirSync(hooksDir, { recursive: true });
  const numbered = [];
  for (const t of targets) {
    if (!t.changed) continue;
    if (t.raw !== null && !cagisOnly(t.raw)) {
      const b = backUp(t.path, t.raw);
      if (b && b !== `${t.path}.pre-cagis.bak`) numbered.push(b);
    }
    if (t.remove) removeFile(t.path);
    else writeAtomic(t.path, t.text);
  }
  return numbered;
}
function removeFile(path) {
  try { rmSync(path, { force: true }); } catch (e) {
    throw new Error(`could not remove ${path} (${fsWhy(e)}) — left as it is.`);
  }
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

// The node runtime of the CAGIS entries already in our files (node form, first found), else null.
function wiredNode(files, platform) {
  for (const file of files) {
    const events = isPlainObject(file) && isPlainObject(file.hooks) ? file.hooks : {};
    for (const list of Object.values(events)) {
      for (const e of Array.isArray(list) ? list : []) {
        if (!isOurs(e)) continue;
        const found = hookCommandPaths(stripCall(platformCommand(e, platform).cmd), platform);
        if (found && found.entry) return found.runtime;
      }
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

// ---- managed policy (file + MDM) ---------------------------------------------------------------------

const HOOK_KEYS = Object.freeze(["allowManagedHooksOnly", "strictPluginOnlyCustomization"]);
const STRICT_LABEL = "strictPluginOnlyCustomization for hooks";
const settingsBlocks = (settings) => {
  const s = isPlainObject(settings) ? settings : {};
  const strict = s.strictPluginOnlyCustomization === true || (Array.isArray(s.strictPluginOnlyCustomization) && s.strictPluginOnlyCustomization.includes("hooks"));
  return { managedOnly: s.allowManagedHooksOnly === true, strict };
};

// One key of an XML plist → true / false, or undefined when CAGIS cannot read its value. MDM values are strings
// (dot-keys for nested settings); <true/>/<false/> and an <array> of strings are read too.
function plistFlag(text, key, hooksListMeansOn) {
  const m = text.match(new RegExp(`<key>\\s*${key}\\s*</key>\\s*(?:(<true\\s*/>)|(<false\\s*/>)|<string>([^<]*)</string>|<array>([\\s\\S]*?)</array>|(<array\\s*/>))`));
  if (!m) return undefined;
  if (m[1]) return true;
  if (m[2] || m[5]) return false;
  const value = (m[3] ?? m[4]).trim();
  if (/^(true|1|yes)$/i.test(value)) return true;
  if (/^(false|0|no|)$/i.test(value)) return false;
  if (hooksListMeansOn) return /\bhooks\b/.test(value); // ["skills","hooks"] or <string>hooks</string> items
  return undefined;
}

// MDM-managed Copilot settings (macOS plist): an XML plist is read; of a binary one CAGIS only learns WHETHER a
// hook-blocking key is set — then whether user hooks run is unverified, and never reported as governed.
function mdmPolicy(text, path) {
  const none = { managedOnly: false, strict: false, unverified: null };
  const keys = HOOK_KEYS.filter((k) => text.includes(k));
  if (!keys.length) return none;
  const cannot = (why) => ({ ...none, unverified: `${path} (MDM-managed Copilot settings) sets ${keys.join(" / ")}, but CAGIS cannot read its value (${why}) — if it is on, Copilot ignores user hooks and CAGIS does not govern; check with \`plutil -p '${path}'\`, or deploy the CAGIS gate as a root-owned policy.d hook` });
  if (!/^\s*(?:<\?xml|<!DOCTYPE plist|<plist)/.test(text)) return cannot("a binary plist");
  const managedOnly = keys.includes(HOOK_KEYS[0]) ? plistFlag(text, HOOK_KEYS[0], false) : false;
  const strict = keys.includes(HOOK_KEYS[1]) ? plistFlag(text, HOOK_KEYS[1], true) : false;
  if (managedOnly === undefined || strict === undefined) return cannot("an unrecognised value");
  return { managedOnly, strict, unverified: null };
}

// What admin policy says about user hooks → { blocks: [{ path, key }], unverified: [message] }.
function managedPolicy(io, m) {
  const blocks = [];
  const unverified = [];
  const file = settingsBlocks(parseJsonSafe(io.read(m.settings), null));
  if (file.managedOnly) blocks.push({ path: m.settings, key: HOOK_KEYS[0] });
  if (file.strict) blocks.push({ path: m.settings, key: STRICT_LABEL });
  for (const path of m.mdm) {
    const r = mdmPolicy(io.read(path), path);
    if (r.managedOnly) blocks.push({ path, key: HOOK_KEYS[0] });
    if (r.strict) blocks.push({ path, key: STRICT_LABEL });
    if (r.unverified) unverified.push(r.unverified);
  }
  return { blocks, unverified };
}

// ---- wire / unwire ---------------------------------------------------------------------------------

// Wire CAGIS into Copilot's user hooks: cagis-gate.json (the gate) and cagis.json (the rest). Throws, writing
// nothing, when Copilot is not installed (code CAGIS_AGENT_NOT_INSTALLED) or EITHER existing file is unreadable /
// not JSON / one Copilot would reject. Writes a file only when its merged text differs (backing the original up
// ONCE, and a later user entry it strips again — see backUp), the gate first. Node mode keeps the node CAGIS already
// wired while it still runs (see stableNodePath).
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync, managedDir, readText, listDir } = {}) {
  const paths = copilotPaths({ home, env, platform });
  if (!copilotInstalled({ home, env, platform, exists }).installed) throw notInstalled(paths);

  const targets = [{ path: paths.gateFile, plan: "gate" }, { path: paths.file, plan: "hooks" }].map((t) => ({ ...t, ...readForWire(t.path) }));
  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing: wiredNode(targets.map((t) => t.before), platform) });
  const cli = cliDir || pathApi(platform).join(home, ".cagis", "cli");
  const command = (hook) => copilotCommand(hook, { cliDir: cli, binaryPath, nodePath: runtime, platform });
  const plans = copilotFilePlans(command, platform);
  for (const t of targets) {
    t.file = mergeCopilotHooks(t.before, plans[t.plan]);
    t.text = JSON.stringify(t.file, null, 2) + "\n";
    t.changed = t.raw !== t.text;
  }
  const numbered = commit(targets, paths.hooksDir);
  const backups = [...targets.map((t) => t.path + ".pre-cagis.bak").filter((b) => existsSync(b)), ...numbered];

  const io = fsReaders({ readText, listDir });
  const warnings = [];
  const [gate, rest] = targets;
  if (gate.file.disableAllHooks === true) warnings.push(`${gate.path} sets "disableAllHooks": true — Copilot skips every hook in it, the CAGIS gate included. CAGIS left it as is; remove it so the gate runs.`);
  if (rest.file.disableAllHooks === true) warnings.push(`${rest.path} sets "disableAllHooks": true — Copilot skips every hook in it (prompt / output DLP, inventory, session end; the gate is in ${gate.path}). CAGIS left it as is; remove it so they run.`);
  for (const other of jsonFilesIn(io, paths.hooksDir, platform)) {
    if (other === paths.file || other === paths.gateFile) continue;
    const obj = parseJsonSafe(io.read(other), null);
    const events = isPlainObject(obj) && isPlainObject(obj.hooks) ? Object.values(obj.hooks) : [];
    if (events.some((l) => Array.isArray(l) && l.some(isOurs))) warnings.push(`${other} also holds CAGIS hook entries — Copilot runs those too, and \`cagis install\` / \`cagis unwire\` manage only ${paths.gateFile} and ${paths.file}; remove them.`);
  }
  const userSettings = parseJsonSafe(io.read(paths.settings), null);
  if (isPlainObject(userSettings) && userSettings.disableAllHooks === true) warnings.push(`${paths.settings} sets "disableAllHooks": true — Copilot runs no user hooks, CAGIS included. CAGIS left it as is.`);
  const m = managedLocations({ platform, env, managedDir, home });
  const policy = managedPolicy(io, m);
  for (const b of policy.blocks) warnings.push(`${b.path} sets ${b.key} — Copilot ignores user hooks; deploy ${paths.gateFile} as a root-owned file in ${m.policyDir} instead.`);
  warnings.push(...policy.unverified);

  const commands = Object.fromEntries(["approval", "prompt", "output", "usage", "inventory", "session-end"].map((h) => [h, command(h)]));
  return {
    copilotHome: paths.dir, gatePath: paths.gateFile, hooksPath: paths.file, files: [paths.gateFile, paths.file],
    changed: targets.some((t) => t.changed), backup: backups[0] ?? null, backups,
    command: commands.approval, commands, warnings,
    summary: "gate (ask supported; cagis-gate.json): shell, file create/edit/apply_patch, web_fetch, task, run_program, MCP tools · prompt DLP (userPromptTransformed) · tool-output DLP (postToolUse modifiedResult)",
    nextSteps: [
      "Restart Copilot to apply (hooks load when a session starts). Needs Copilot CLI ≥ 1.0.86.",
      `A repository can switch user hooks off ("disableAllHooks" in .github/copilot/settings.json). To enforce CAGIS, deploy ${paths.gateFile} as a root-owned, not group/world-writable ${m.policyDir}${platform === "win32" ? "\\" : "/"}cagis-gate.json and set allowManagedHooksOnly in managed settings.`,
    ],
  };
}

// Remove every CAGIS entry (any event, any form) from cagis-gate.json and cagis.json; everything else stays. Never
// creates a file; writes a file only when something was removed from it (backup once, unless only CAGIS wrote it),
// and removes it when nothing is left in it (no hooks, no key but "version"): both are CAGIS's own files. Throws,
// writing nothing to EITHER, when one of them is not a JSON object.
function unwire({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const paths = copilotPaths({ home, env, platform });
  const targets = [paths.gateFile, paths.file].map((path) => ({ path, raw: readExisting(path) })).filter((t) => !isBlank(t.raw));
  for (const t of targets) {
    t.obj = parseExisting(t.raw, t.path, "Remove the CAGIS entries (commands containing `hook … --agent copilot`) by hand.");
    if (!isPlainObject(t.obj)) throw new Error(`${t.path} is not a JSON object — left untouched.`);
  }
  let removed = 0;
  for (const t of targets) {
    if (!isPlainObject(t.obj.hooks)) continue;
    const hooks = {};
    let n = 0;
    for (const [event, list] of Object.entries(t.obj.hooks)) {
      if (!Array.isArray(list)) { hooks[event] = list; continue; }
      const kept = list.filter((e) => !isOurs(e));
      n += list.length - kept.length;
      if (kept.length || kept.length === list.length) hooks[event] = kept; // an event CAGIS emptied is dropped
    }
    removed += n;
    t.changed = n > 0;
    t.text = JSON.stringify({ ...t.obj, hooks }, null, 2) + "\n";
    t.remove = !Object.keys(hooks).length && Object.keys(t.obj).every((k) => k === "version" || k === "hooks");
  }
  commit(targets, paths.hooksDir);
  const files = targets.filter((t) => t.changed).map((t) => t.path);
  return { changed: files.length > 0, removed, files, gatePath: paths.gateFile, hooksPath: paths.file };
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
const AGENT_ARG = /--agent(?:\s+|=)["']?([A-Za-z0-9_.-]*)/;

// camelCase events: ^(?:m)$ against Copilot's own tool name. PascalCase events: Claude matcher semantics against
// the Claude tool name Copilot sends them ("*", "**" or empty = every tool), anchored the same way.
function matcherCovers(m, name) {
  if (m === undefined) return true; // no matcher: every tool
  if (typeof m !== "string") return false; // a malformed entry: Copilot drops it
  try { return new RegExp(`^(?:${m})$`).test(name); } catch { return false; } // an invalid regex skips the entry
}
const pascalCovers = (m, name) => m === "" || m === "*" || m === "**" || matcherCovers(m, name);
// [the camelCase tool name, the Claude name a PascalCase hook sees]
const SHELL = ["bash", "Bash"];
const CREATE = ["create", "Write"];
const EDIT = ["edit", "Edit"];
const MCP = ["server-tool", "server-tool"];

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

// The CAGIS gate in one source's events → { gate (the entry that governs bash) | null, problems }. A gate wired
// with ANOTHER agent's id answers in that agent's format, which Copilot does not define: it does not count.
function gateIn(events, label, platform, exists) {
  const listOf = (v) => (Array.isArray(v) ? v : []);
  const entries = [...listOf(events.preToolUse).map((e) => ({ e, pascal: false })), ...listOf(events.PreToolUse).map((e) => ({ e, pascal: true }))];
  const problems = [];
  const gates = [];
  for (const x of entries) {
    if (!isGateEntry(x.e, platform)) continue;
    const agent = platformCommand(x.e, platform).cmd.match(AGENT_ARG)?.[1];
    if (agent !== undefined && agent !== ID) {
      problems.push(`${label}: a CAGIS gate wired with --agent ${agent} answers in that agent's format, not Copilot's (Copilot may ignore its deny) — ${REWIRE}`);
      continue;
    }
    gates.push(x);
  }
  const covers = (x, [camel, claude]) => (x.pascal ? pascalCovers(x.e.matcher, claude) : matcherCovers(x.e.matcher, camel));
  const found = gates.find((x) => covers(x, SHELL));
  if (!found) {
    if (gates.length) problems.push(`${label}: the CAGIS gate does not cover ${gates[0].pascal ? SHELL[1] : SHELL[0]} (matcher ${safeJson(gates[0].e.matcher)}) — ${REWIRE}`);
    return { gate: null, problems };
  }
  const gate = found.e;
  const gone = missingRuntime(gate, platform, exists);
  if (gone) return { gate: null, wired: true, problems: [...problems, `${label}: wired, but ${gone} — Copilot cannot start the CAGIS gate (every gated tool call fails); ${REWIRE}`] };
  const all = (tool) => gates.some((x) => covers(x, tool));
  if (!all(CREATE) || !all(EDIT)) problems.push(`${label}: file edits (create / edit) are not gated — ${REWIRE}`);
  if (!all(MCP)) problems.push(`${label}: MCP tools are not gated — ${REWIRE}`);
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
    const m = managedLocations({ platform, env, managedDir, home });
    const policy = managedPolicy(io, m);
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
    const ours = (path) => path === paths.file || path === paths.gateFile;
    for (const path of jsonFilesIn(io, paths.hooksDir, platform)) sources.push({ label: path, managed: false, ...fileSource(io.read(path), path, ours(path)) });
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
        if (policy.blocks.length) { for (const b of policy.blocks) problems.push(`${s.label}: ${b.path} sets ${b.key} — Copilot ignores user hooks; deploy the CAGIS gate as a root-owned file in ${m.policyDir}`); continue; }
        if (policy.unverified.length) { problems.push(...policy.unverified.map((u) => `${s.label}: ${u}`)); continue; }
        if (userOff) { problems.push(`${s.label}: ${paths.settings} sets "disableAllHooks": true — Copilot runs no user hooks`); continue; }
      }
      governing = governing || s;
    }
    if (!wired && !problems.length) problems.push(`no CAGIS gate in ${paths.gateFile} — run \`cagis install --agent copilot\``);
    return { installed: true, governed: Boolean(governing), via: (governing || wired)?.label ?? null, problems, userWired: [paths.gateFile, paths.file].some((p) => holdsCagis(io.read(p))) };
  } catch (e) {
    return { installed, governed: false, via: null, problems: installed ? [`could not inspect Copilot's hook configuration (${e?.message || e})`] : [], userWired: false };
  }
}

// userWired: one of our files holds a CAGIS entry on any event, in any form CAGIS has written (read leniently),
// so `cagis install --no-config` (self-update) re-wires a machine that predates config.json `agents`.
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
    // channel both: exit 2 denies whatever stdout says; exit 0 → top-level permissionDecision. A timeout fails open.
    approval: Object.freeze({ ask: true, updatedInput: false, channel: "both", timeoutMs: GATE_TIMEOUT_SEC * 1000, readOnly: Object.freeze(["view", "Read", "grep", "rg", "glob"]) }), // interactive ask; no re-injection (docs.limits)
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
      "a hook that times out is fail-open in Copilot (the tool runs): the gate is wired with timeoutSec 60 and bounds its policy call (CAGIS_EVAL_TIMEOUT_MS, 6 s by default — a larger value set in the environment is not clamped), and the gate's own watchdog renders the CAGIS_FAIL_MODE decision (deny by default) at 48 s, before timeoutSec — only a gate stuck in synchronous work, or one that never got to start, still reaches the timeout and lets the call through; a gate that crashes or cannot start denies",
      "any repository the user opens can switch every non-policy hook off — CAGIS included — with \"disableAllHooks\": true in .github/copilot/settings.json; only admin-deployed policy hooks survive it: for enforcement deploy cagis-gate.json as a root-owned, not group/world-writable /etc/github-copilot/policy.d/cagis-gate.json (Windows: C:\\ProgramData\\GitHub\\Copilot\\policy.d) and set allowManagedHooksOnly in managed settings",
      "user hooks are also off when ~/.copilot/settings.json sets disableAllHooks or managed settings set allowManagedHooksOnly / strictPluginOnlyCustomization — detect reads the managed-settings.json file and, on macOS, the MDM plist (com.github.copilot; a binary plist that sets one of those keys is reported as unverified, not governed); server-managed settings (copilot/managed-settings.json in the enterprise's .github-private repo) and the Windows registry policy (HKLM\\SOFTWARE\\Policies\\GitHubCopilot) cannot be read locally, so a governed machine there can still have user hooks switched off",
      "the gate is in its own file (hooks/cagis-gate.json) and the best-effort hooks in hooks/cagis.json: Copilot rejects a whole file for a structural error and does not document unknown event names, so a CLI that rejects userPromptTransformed (no changelog entry names its first release) loses only prompt / output DLP, never the gate",
      "the Copilot cloud agent (GitHub.com) runs only the repository's .github/hooks from the default branch — user hooks, and so CAGIS, do not run there; repository .github/hooks files are not inspected by detect",
      "an MCP tool whose `server-tool` name cannot be split unambiguously (more than one \"-\", e.g. brave-search-brave_web_search) keeps its raw name: mcp__server__tool rules do not match it, and the gate never auto-allows it (ask; deny when Copilot cannot ask)",
      "Copilot's built-in GitHub MCP server reports its tools as github-mcp-server-<tool> and is gated as mcp__github-mcp-server__<tool> — its own server name, not github — so an org rule meant for \"the GitHub MCP\" must name both servers, e.g. ^mcp__(github|github-mcp-server)__ (a rule on ^mcp__github__ alone does not stop Copilot's built-in GitHub tools)",
      "toolArgs that CAGIS cannot read (not JSON, not an object) and an apply_patch it cannot split into files are denied whatever the policy says; a call with no recognisable command / file path / url is never auto-allowed (ask)",
      "a gate payload that is not JSON at all is an ask (the core's rule for every agent), not a deny — Copilot always sends JSON",
      "the argument names of create / edit / str_replace_editor (path, file_text, old_str, new_str) are not documented by GitHub — CAGIS reads several spellings, scans an unrecognised shape whole, and treats a call without a path as unreadable",
      "ask is interactive only: Copilot turns it into a deny in autopilot and the cloud agent",
      "detokenized input is never re-injected (no updatedInput): CAGIS renders an allow as `{}` so the user's own deny rules still apply, and re-injecting would mean answering with modifiedArgs in Copilot's own (undocumented) argument names — the tool sees the CGS_ token instead of the value",
      "not gated: read-only built-ins (view, grep / rg, glob, web_search, read_bash, list_bash), ask_user, update_todo, skill, list / read / write_agent, and any future single-word built-in (the gate matcher lists the mutating tools; every MCP name with \"-\" or \"/\" is gated)",
      "postToolUse fires only on success: failed tool results (postToolUseFailure) are not DLP-scanned; permissionRequest, agentStop / subagentStop and notification are not wired",
      "sessionEnd hooks share a 1.5 s budget when Copilot quits (the vault / trail wipe runs first; the end beacon may be cut off), and in -p mode sessionEnd fires after every turn",
      "the VS Code-compatible PascalCase events are not wired by CAGIS; their payloads are read when routed to --agent copilot, and recognised (sniffed) when a CAGIS Claude-style hook in a repository's .claude/settings.json runs under Copilot; hooks in the VS Code Copilot agent and the Copilot app are unverified — CAGIS targets the Copilot CLI",
    ]),
    minVersion: "1.0.86",
    capture: 'Save as ~/.copilot/hooks/cagis-capture.json, then restart Copilot: {"version":1,"hooks":{"preToolUse":[{"type":"command","bash":"cagis hook capture --agent copilot --event preToolUse","powershell":"cagis hook capture --agent copilot --event preToolUse"}]}}',
  }),
});
