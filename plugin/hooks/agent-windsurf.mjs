// agent-windsurf.mjs — the LEGACY Windsurf Cascade hooks adapter: the Windsurf editor up to 3.8.x (Devin Desktop
// 3.9.19 removed Cascade) and the Windsurf JetBrains plugin. Every fact below is from the research and the sources
// listed in fixtures/agents/windsurf/README.md (archived Windsurf "Cascade Hooks" docs, a third-party live test,
// Microsoft's powershell.exe reference).
//
//   contract     one list of hooks per event, no matcher: {"hooks":{"pre_run_command":[{command, powershell?,
//                show_output?, working_directory?}]}}. stdin: {agent_action_name, trajectory_id, execution_id,
//                timestamp, model_name, tool_info}. EXIT CODES ONLY: 2 blocks a pre-hook and Cascade shows the
//                agent stderr; any other code (a crash, a timeout, exit 1) lets the action PROCEED; stdout is never
//                read. So there is no ask, no input rewrite and no output redaction.
//   toCanonical  pre/post_run_command → Bash {command}; pre/post_write_code → MultiEdit {file_path, edits}, or
//                Write {file_path, content} for a new file (one edit with old_string "");
//                pre/post_mcp_tool_use → mcp__<server>__<tool> (names normalised the way Claude Code names them,
//                arguments as an object); pre/post_read_code → Read {file_path}; anything else keeps its raw name.
//                A gated call it cannot fully read — odd types, no edits, a tool_info field beyond the documented
//                ones — carries a `problem` (the gate then never auto-allows it).
//   render       approval: allow → exit 0, silent; anything else → exit 2 with the reason on stderr (+ the JSON deny
//                on stdout, which Cascade ignores). prompt: block → exit 2 + reason. Every other hook: exit 0.
//   wire         ~/.codeium/windsurf/hooks.json (editor) and ~/.codeium/hooks.json (JetBrains plugin), whichever is
//                installed: the gate on pre_run_command / pre_write_code / pre_mcp_tool_use, prompt DLP on
//                pre_user_prompt, MCP usage telemetry on post_mcp_tool_use. Cascade proceeds on ANY exit code but 2,
//                so the gate command maps every failure to 2: `<cmd> || exit 2` under `bash -c`, and
//                `& <cmd>; if ($LASTEXITCODE -eq 0) { exit 0 } else { exit 2 }` under Windows' `powershell -Command`
//                (bare, PowerShell turns exit 2 into 1, and a node.exe that never ran leaves $LASTEXITCODE unset).
//                CAGIS hooks it does not wire itself (forensic, capture, inventory) are left where the user put them.
//   unwire       removes every CAGIS entry from both user files.
//   detect       installed = the editor folder / binary, or the JetBrains plugin (its folder in a JetBrains IDE's
//                plugins directory, or ~/.codeium/hooks.json); governed = a CAGIS gate for windsurf on
//                pre_run_command that Cascade will actually run, in every installed surface's file (or in the admin's
//                system hooks.json). A Devin Desktop install (Cascade removed in 3.9.19) is never governed.
// Pure module: Node built-ins and core helpers only, nothing runs at import time; never imports agent-registry.mjs.

import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync, realpathSync, renameSync, unlinkSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, win32, posix } from "node:path";
import { dualFormDeny, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, stableSessionId, detectPresence } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, splitCommandLine, stableNodePath } from "./hook-io.mjs";

const ID = "windsurf";
const LABEL = "Windsurf (legacy Cascade hooks)";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const INSTALL_HINT = "`cagis install --agent windsurf`";

// Every documented Cascade hook event (agent_action_name).
export const WINDSURF_EVENTS = Object.freeze([
  "pre_read_code", "post_read_code", "pre_write_code", "post_write_code", "pre_run_command", "post_run_command",
  "pre_mcp_tool_use", "post_mcp_tool_use", "pre_user_prompt", "post_cascade_response", "post_cascade_response_with_transcript",
  "post_setup_worktree",
]);
const EVENT_SET = new Set(WINDSURF_EVENTS);
// The tool each tool event is about (a Map: a plain object would answer for agent_action_name "constructor").
const KIND = new Map([
  ["pre_run_command", "run"], ["post_run_command", "run"], ["pre_write_code", "write"], ["post_write_code", "write"],
  ["pre_mcp_tool_use", "mcp"], ["post_mcp_tool_use", "mcp"], ["pre_read_code", "read"], ["post_read_code", "read"],
]);

const str = (v) => (typeof v === "string" ? v : "");
const isNil = (v) => v === undefined || v === null;
function safeJson(v) {
  try { const s = JSON.stringify(v); if (s !== undefined) return s; } catch { /* cyclic / BigInt: fall through */ }
  try { return String(v); } catch { return "[unprintable]"; }
}
// A value kept VISIBLE to the rules and DLP: a string as is, anything else as JSON, nothing as "".
const visible = (v) => (typeof v === "string" ? v : isNil(v) ? "" : safeJson(v));

// ---- canonical tools -------------------------------------------------------------------------------------

// The tool_info fields each tool event documents (archived Cascade Hooks docs; the rosetta live capture shows
// exactly {command_line, cwd} and {edits, file_path}). Any other field may carry something the rules and DLP never
// see (content, a second path, an environment), so a call that has one is never auto-allowed.
const KNOWN_FIELDS = Object.freeze({
  run: new Set(["command_line", "cwd"]),
  write: new Set(["file_path", "edits"]),
  mcp: new Set(["mcp_server_name", "mcp_tool_name", "mcp_tool_arguments", "mcp_result"]),
  read: new Set(["file_path"]),
});
const unknownFields = (info, kind) => Object.keys(info).filter((k) => !KNOWN_FIELDS[kind].has(k));
function unknownProblem(keys) {
  const shown = keys.slice(0, 5).map((k) => JSON.stringify(k.length > 40 ? `${k.slice(0, 40)}…` : k)).join(", ");
  return `unknown tool_info field(s) ${shown}${keys.length > 5 ? ` (+${keys.length - 5} more field(s))` : ""}`;
}

function runCall(info, rawInput) {
  if (!info) return { toolName: "Bash", toolInput: { command: visible(rawInput) }, problems: ["tool_info is missing or not an object"] };
  const c = info.command_line;
  const problems = typeof c === "string" ? [] : [isNil(c) ? "no command_line" : "command_line is not a string"];
  const extra = unknownFields(info, "run");
  if (extra.length) problems.push(unknownProblem(extra)); // stays in rawToolInput; the rule subject stays the command
  return { toolName: "Bash", toolInput: { command: typeof c === "string" ? c : visible(c) }, problems };
}

function writeCall(info, rawInput) {
  if (!info) {
    const edits = isNil(rawInput) ? [] : [{ old_string: "", new_string: visible(rawInput) }];
    return { toolName: "MultiEdit", toolInput: { file_path: "", edits }, problems: ["tool_info is missing or not an object"] };
  }
  const problems = [];
  const fp = info.file_path;
  if (typeof fp !== "string" || !fp.trim()) problems.push(isNil(fp) || fp === "" ? "no file_path" : "file_path is not a usable path");
  const raw = info.edits;
  const edits = [];
  if (!Array.isArray(raw)) {
    problems.push(isNil(raw) ? "no edits" : "edits is not a list");
    if (!isNil(raw)) edits.push({ old_string: "", new_string: visible(raw) });
  } else {
    if (!raw.length) problems.push("no edits"); // a write CAGIS cannot see the content of
    raw.forEach((e, i) => {
      if (!isPlainObject(e)) {
        problems.push(`edit ${i} is not an object`);
        edits.push({ old_string: "", new_string: visible(e) });
        return;
      }
      const o = e.old_string;
      const n = e.new_string;
      if (isNil(o) && isNil(n)) {
        problems.push(`edit ${i} has neither old_string nor new_string`);
        edits.push({ old_string: "", new_string: safeJson(e) });
        return;
      }
      if ((!isNil(o) && typeof o !== "string") || (!isNil(n) && typeof n !== "string")) problems.push(`edit ${i} has a non-string old_string/new_string`);
      edits.push({ old_string: visible(o), new_string: visible(n) });
    });
  }
  // Undocumented fields become one synthetic edit, so scannableText(MultiEdit) DLP-scans whatever they carry.
  const extra = unknownFields(info, "write");
  if (extra.length) {
    problems.push(unknownProblem(extra));
    edits.push({ old_string: "", new_string: safeJson(Object.fromEntries(extra.map((k) => [k, info[k]]))) });
  }
  // A NEW file — exactly one edit whose old_string Cascade sent as "" (README: how it reports a creation) — is the
  // whole file's content: Write {file_path, content}, as Claude Code and the other adapters report a creation, so a
  // Write rule governs it too. Only a call CAGIS read completely; anything else stays MultiEdit.
  if (!problems.length && raw.length === 1 && raw[0].old_string === "" && typeof raw[0].new_string === "string") {
    return { toolName: "Write", toolInput: { file_path: fp, content: raw[0].new_string }, problems };
  }
  return { toolName: "MultiEdit", toolInput: { file_path: visible(fp), edits }, problems };
}

function mcpArgs(a) {
  if (isNil(a)) return {};
  if (isPlainObject(a)) return a;
  if (typeof a === "string") {
    const v = parseJsonSafe(a, undefined);
    return isPlainObject(v) ? v : { input: a };
  }
  return { input: a };
}

// Claude Code names an MCP tool mcp__<server>__<tool> with every character outside [A-Za-z0-9_-] replaced by "_";
// CAGIS rules are written against those names. A server name that does not split back out of the joined name
// (it contains "__" or ends in "_") would let a rule written for one server apply to another: flagged.
const MCP_SPLIT = /^mcp__(.+?)__(.+)$/;
const mcpPart = (v) => v.replace(/[^A-Za-z0-9_-]/g, "_");
function mcpCall(info, rawInput) {
  const problems = info ? [] : ["tool_info is missing or not an object"];
  const i = info || {};
  const part = (v, what) => {
    if (typeof v !== "string" || !v.trim()) { problems.push(`no MCP ${what} name`); return "unknown"; }
    return mcpPart(v);
  };
  const server = part(i.mcp_server_name, "server");
  const tool = part(i.mcp_tool_name, "tool");
  const toolName = `mcp__${server}__${tool}`;
  if (!problems.length) {
    const m = toolName.match(MCP_SPLIT);
    if (!m || m[1] !== server || m[2] !== tool) problems.push(`the MCP server name ${JSON.stringify(i.mcp_server_name)} makes mcp__<server>__<tool> ambiguous`);
  }
  const extra = info ? unknownFields(info, "mcp") : [];
  if (extra.length) problems.push(unknownProblem(extra));
  const toolInput = info ? mcpArgs(i.mcp_tool_arguments) : isNil(rawInput) ? {} : { input: rawInput };
  return { toolName, toolInput, problems };
}

function readCall(info, rawInput) {
  if (!info) return { toolName: "Read", toolInput: { file_path: visible(rawInput) }, problems: ["tool_info is missing or not an object"] };
  const fp = info.file_path;
  const problems = typeof fp === "string" && fp.trim() ? [] : ["no file_path"];
  const extra = unknownFields(info, "read");
  if (extra.length) problems.push(unknownProblem(extra));
  return { toolName: "Read", toolInput: { file_path: visible(fp) }, problems };
}

const CALLS = { run: runCall, write: writeCall, mcp: mcpCall, read: readCall };

function nameOf(rawName) {
  if (typeof rawName === "string" && rawName) return rawName;
  if (isNil(rawName) || rawName === "") return "unknown";
  try { return String(rawName) || "unknown"; } catch { return "unknown"; }
}

// (agent_action_name, tool_info) → { toolName, toolInput, problem? }. Never throws.
function toCanonical(rawName, rawInput) {
  const name = nameOf(rawName);
  const kind = KIND.get(name);
  if (!kind) return { toolName: name, toolInput: rawInput ?? {} };
  const r = CALLS[kind](isPlainObject(rawInput) ? rawInput : null, rawInput);
  if (!r.problems.length) return { toolName: r.toolName, toolInput: r.toolInput };
  const more = r.problems.length > 1 ? ` (+${r.problems.length - 1} more)` : "";
  return { toolName: r.toolName, toolInput: r.toolInput, problem: `could not fully read this ${name} payload: ${r.problems[0]}${more}` };
}

// The event a Cascade payload is about (cagis-capture names an unflagged capture after it): its agent_action_name,
// when that is a non-empty string. Cascade payloads carry no hook_event_name. Never throws.
function eventName(payload) {
  const name = isPlainObject(payload) ? payload.agent_action_name : undefined;
  return typeof name === "string" && name !== "" ? name : undefined;
}

// A Cascade hook payload: a documented agent_action_name with a tool_info object. No Claude Code or Codex payload
// has agent_action_name; this catches a hand-written CAGIS command (no --agent) in a Cascade hooks file, which
// would otherwise answer in Claude Code's format — exit 0, which Cascade runs as "proceed".
function sniff(payload) {
  return isPlainObject(payload) && typeof payload.agent_action_name === "string" && EVENT_SET.has(payload.agent_action_name) && isPlainObject(payload.tool_info);
}

function parse(hook, payload) {
  const p = isPlainObject(payload) ? payload : {};
  const action = typeof p.agent_action_name === "string" && p.agent_action_name ? p.agent_action_name : null;
  const rawInfo = p.tool_info === undefined ? null : p.tool_info;
  const info = isPlainObject(rawInfo) ? rawInfo : {};
  let canon;
  let problem = null;
  if (!action) {
    canon = { toolName: "unknown", toolInput: info };
    problem = "this is not a Windsurf Cascade hook payload (no agent_action_name)";
  } else {
    canon = toCanonical(action, rawInfo);
    if (canon.problem) problem = canon.problem;
  }
  // The hook runs in the workspace root by default; the payload names a directory only for commands and worktrees.
  const cwd = str(info.cwd) || str(info.worktree_path) || str(info.root_workspace_path) || null;
  const transcriptPath = str(info.transcript_path) || null;
  const response = action === "post_mcp_tool_use" ? info.mcp_result ?? null : null;
  return {
    agent: ID, hook,
    // trajectory_id is the Cascade conversation (the Devin CLI changelog pairs it with session_id).
    sessionId: stableSessionId({ sessionId: p.trajectory_id, transcriptPath, cwd }),
    cwd,
    toolName: canon.toolName,
    toolInput: canon.toolInput,
    rawToolName: action,
    rawToolInput: rawInfo,
    prompt: typeof info.user_prompt === "string" ? info.user_prompt : null,
    toolResponse: response,
    toolResponseText: isNil(response) ? null : visible(response),
    isError: false,
    transcriptPath,
    raw: payload,
    ...(problem ? { parseProblem: problem } : {}),
  };
}

// ---- render ----------------------------------------------------------------------------------------------

function render(hook, result) {
  const r = isPlainObject(result) ? result : {};
  if (hook === "approval") {
    if (r.decision === "allow") return passThrough();
    return dualFormDeny(str(r.reason).trim() || DEFAULT_DENY); // anything that is not an allow blocks (fail closed)
  }
  if (hook === "prompt" && r.block === true) return { stdout: "", stderr: (str(r.reason).trim() || DEFAULT_PROMPT_BLOCK) + "\n", exitCode: 2 };
  return passThrough(); // exit 0 = proceed; Cascade post-hooks cannot change anything
}

// ---- commands + the wiring plan --------------------------------------------------------------------------

// PowerShell single quotes are literal ($ and ` do not expand); a quote inside is doubled. PowerShell also treats
// the typographic single quotes as quote characters, so those are doubled too.
const PS_QUOTE = /['\u2018\u2019\u201A\u201B]/g;
const psQuote = (value) => `'${value.replace(PS_QUOTE, "$&$&")}'`;

// The gate itself only ever exits 0 (allow) or 2 (anything else). Every other code means it never decided — the
// runtime or cagis-bin.mjs is gone (127 / 1), or it failed to load — and Cascade would run the action unchecked.
// So the GATE's command maps every non-zero exit to 2 (fail closed); best-effort hooks stay fail-open.
const POSIX_GATE_TAIL = " || exit 2";
// PowerShell: a node.exe that never ran leaves $LASTEXITCODE unset, which `exit $LASTEXITCODE` would turn into 0.
const PS_GATE_TAIL = "; if ($LASTEXITCODE -eq 0) { exit 0 } else { exit 2 }";
const PS_PASS_TAIL = "; exit $LASTEXITCODE"; // without it PowerShell reports a native exit 2 (a prompt block) as 1

// The command line for one hook. macOS/Linux: hookCommandLine (Cascade runs it with `bash -c`), the gate + `|| exit 2`.
// Windows: Cascade runs it with `powershell -Command`, where a quoted path is not a command (`&` is needed) and a
// native exit code other than 0/1 is reported as 1 unless the command ends by exiting with it explicitly.
export function windsurfCommand(hook, { cliDir, binaryPath = null, nodePath = process.execPath, platform = process.platform } = {}) {
  // hookCommandLine validates the hook name, cliDir and every path (non-empty, no NUL/CR/LF) for both forms.
  const line = hookCommandLine({ hook, agentId: ID, cliDir, binaryPath, nodePath, platform });
  const gate = hook === "approval";
  if (platform !== "win32") return gate ? line + POSIX_GATE_TAIL : line;
  const words = binaryPath ? [binaryPath] : [nodePath, win32.join(cliDir, "cagis-bin.mjs")];
  return `& ${words.map(psQuote).join(" ")} hook ${hook} --agent ${ID}${gate ? PS_GATE_TAIL : PS_PASS_TAIL}`;
}

// What CAGIS adds to a Cascade hooks file. show_output:false keeps the gate's output out of the Cascade UI (the
// reason still reaches the agent through stderr on a block). On Windows the same PowerShell command goes in
// `powershell` (which wins there) and in `command` (Cascade's fallback, also run through PowerShell).
export function windsurfHookPlan(command, platform = process.platform) {
  const entry = (hook) => {
    const c = command(hook);
    return platform === "win32" ? { command: c, powershell: c, show_output: false } : { command: c, show_output: false };
  };
  return {
    pre_run_command: [entry("approval")],
    pre_write_code: [entry("approval")],
    pre_mcp_tool_use: [entry("approval")],
    pre_user_prompt: [entry("prompt")],
    post_mcp_tool_use: [entry("usage")],
  };
}

function wirePlan({ command, platform = process.platform } = {}) {
  return {
    files: [{ path: "~/.codeium/windsurf/hooks.json", kind: "json" }, { path: "~/.codeium/hooks.json", kind: "json" }],
    hooks: windsurfHookPlan(command, platform),
  };
}

// ---- paths + presence ------------------------------------------------------------------------------------

// The admin (system) hooks file at the vendor's fixed, root-owned location. Only an explicit ctx.systemDir (tests,
// checking a staged policy) moves it — never an environment variable, which would let a user-writable file count as
// the administrator's.
export function windsurfPaths({ home = homedir(), env = process.env, platform = process.platform, systemDir } = {}) {
  const codeium = join(home, ".codeium");
  let systemHooks;
  if (typeof systemDir === "string" && systemDir) systemHooks = join(systemDir, "hooks.json");
  else if (platform === "win32") systemHooks = win32.join(str(env?.ProgramData) || "C:\\ProgramData", "Windsurf", "hooks.json");
  else if (platform === "darwin") systemHooks = "/Library/Application Support/Windsurf/hooks.json";
  else systemHooks = "/etc/windsurf/hooks.json";
  return { codeium, editorDir: join(codeium, "windsurf"), editorHooks: join(codeium, "windsurf", "hooks.json"), jetbrainsHooks: join(codeium, "hooks.json"), systemHooks };
}

// JetBrains IDE plugin directories (JetBrains, "Directories used by the IDE"): <root>/<product><version>/plugins on
// macOS and Windows, <root>/<product><version> itself on Linux. The Windsurf plugin counts as installed when one
// of them holds a codeium/windsurf folder or jar, or when its own ~/.codeium/hooks.json already exists. A bare IDE
// next to ~/.codeium is not enough: the Windsurf editor and the Codeium extension create ~/.codeium too.
const JETBRAINS_PLUGINS = Object.freeze({
  darwin: [["Library", "Application Support", "JetBrains"], "plugins"],
  win32: [["AppData", "Roaming", "JetBrains"], "plugins"],
  other: [[".local", "share", "JetBrains"], null],
});
const WINDSURF_PLUGIN = /codeium|windsurf/i;

function jetbrainsPlugin({ home, platform, has, list }) {
  const [rel, sub] = JETBRAINS_PLUGINS[platform] || JETBRAINS_PLUGINS.other;
  const root = join(home, ...rel);
  if (!has(root)) return null;
  for (const ide of list(root)) {
    const dir = sub ? join(root, ide, sub) : join(root, ide);
    const hit = has(dir) ? list(dir).find((n) => WINDSURF_PLUGIN.test(n)) : undefined;
    if (hit) return join(dir, hit);
  }
  return null;
}

// Devin Desktop — the renamed Windsurf editor, which REMOVED Cascade in 3.9.19 (2026-09-08) and auto-updates. The
// documented markers (verified research, install_detection): the devin-desktop shim in ~/.codeium/windsurf/bin, the
// per-user IDE data folder, and Devin.app. The data folder name collides with the Devin CLI's config folder
// (~/.config/devin, %APPDATA%\devin) on case-insensitive filesystems, so Linux needs the exact-case "Devin" entry and
// Windows its User\ subfolder (a VS Code-style IDE data folder; the CLI's has none). CAGIS cannot read the app
// version, so a Devin Desktop pinned at ≤ 3.8 is reported as well — not governed is the safe answer.
const defaultAppDirs = (home, platform) => (platform === "darwin" ? ["/Applications", join(home, "Applications")] : []);
function devinDesktopMarker({ home, platform, has, list, appDirs }) {
  const shim = join(home, ".codeium", "windsurf", "bin", "devin-desktop");
  const found = [shim, ...(platform === "win32" ? [`${shim}.cmd`, `${shim}.exe`] : [])].find(has);
  if (found) return found;
  if (platform === "darwin") {
    const data = join(home, "Library", "Application Support", "Devin");
    if (has(data)) return data;
    const dirs = Array.isArray(appDirs) ? appDirs : defaultAppDirs(home, platform);
    return dirs.filter((d) => typeof d === "string" && d).map((d) => join(d, "Devin.app")).find(has) ?? null;
  }
  if (platform === "win32") {
    const data = join(home, "AppData", "Roaming", "Devin", "User");
    return has(data) ? data : null;
  }
  return list(join(home, ".config")).includes("Devin") ? join(home, ".config", "Devin") : null;
}

function presence({ home, exists, env, platform, appDirs, listDir = readdirSync }) {
  const has = (p) => { try { return Boolean(exists(p)); } catch { return false; } };
  const list = (p) => {
    try { const r = listDir(p); return Array.isArray(r) ? r.filter((n) => typeof n === "string") : []; } catch { return []; }
  };
  const paths = windsurfPaths({ home, env, platform });
  const onPath = (bin) => detectPresence({ home, exists, env, platform }, { bins: [bin] }).installed;
  const editor = has(paths.editorDir) || onPath("windsurf");
  const jetbrains = has(paths.jetbrainsHooks) || jetbrainsPlugin({ home, platform, has, list }) !== null;
  const desktop = editor ? devinDesktopMarker({ home, platform, has, list, appDirs }) : null;
  const devinCli = has(join(home, ".config", "devin")) || onPath("devin");
  return { editor, jetbrains, desktop, devinCli, paths };
}

const DEVIN_NOTE = "Devin Desktop / Devin CLI found: Devin Desktop ≥ 3.9.19 removed Cascade, so these hooks govern only Windsurf ≤ 3.8 and the JetBrains plugin, not Devin Local — run `cagis install --agent devin` for it.";
const tilde = (p, home) => (p.startsWith(home) ? `~${p.slice(home.length)}` : p);
const desktopNote = (marker, home) => `Devin Desktop found (${tilde(marker, home)}): Cascade was removed in Devin Desktop 3.9.19, so ~/.codeium/windsurf/hooks.json does not govern its agent (only a Windsurf / Devin Desktop pinned at 3.8 or earlier still runs it; CAGIS cannot read the version) — Devin Local needs \`cagis install --agent devin\``;

// ---- hooks.json: validation, merge -------------------------------------------------------------------------

// What a Cascade hooks file must look like for the hooks in it to load (a hook with neither command nor
// powershell is a validation error in Cascade; what else it rejects is undocumented, so types are checked too).
export function windsurfHooksFileProblems(obj) {
  if (!isPlainObject(obj)) return ["the top level must be a JSON object"];
  if (obj.hooks === undefined) return [];
  if (!isPlainObject(obj.hooks)) return ['"hooks" must be an object'];
  const out = [];
  for (const [event, list] of Object.entries(obj.hooks)) {
    if (!Array.isArray(list)) { out.push(`${event} must be an array`); continue; }
    list.forEach((e, i) => {
      const where = `${event}[${i}]`;
      if (!isPlainObject(e)) { out.push(`${where} must be an object`); return; }
      for (const k of ["command", "powershell", "working_directory"]) if (e[k] !== undefined && typeof e[k] !== "string") out.push(`${where}: "${k}" must be a string`);
      if (e.show_output !== undefined && typeof e.show_output !== "boolean") out.push(`${where}: "show_output" must be true or false`);
      if (!str(e.command).trim() && !str(e.powershell).trim()) out.push(`${where} needs "command" or "powershell"`);
    });
  }
  return out;
}

const isCagisEntry = (e) => isPlainObject(e) && (isCagisCommand(e.command) || isCagisCommand(e.powershell));
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// An own, enumerable key even for "__proto__" (JSON.parse makes that an ordinary key; `o[k] = v` would not).
const setOwn = (o, k, v) => Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });

// The hooks CAGIS itself wires here. Other CAGIS hooks (forensic, capture, inventory, output, session-end) are only
// ever added by hand — an admin's forensic hook, the docs.capture snippet — and wire must leave them alone.
const WIRED_VERBS = new Set(["approval", "prompt", "usage"]);
// The hook verb CAGIS would run for this entry, or null: `… hook <verb> …`, and the pre-cagis-bin gate script.
function cagisVerb(cmd) {
  const v = hookVerb(cmd);
  return v ?? (/claude-approval-hook-v2\.mjs/.test(cmd) ? "approval" : null);
}
const isReplaceable = (e) => isCagisEntry(e) && [e.command, e.powershell].some((c) => isCagisCommand(c) && WIRED_VERBS.has(cagisVerb(c)));

// Remove every CAGIS entry (unwire). An event CAGIS empties is dropped; anything that is not a list stays as it is.
function stripCagis(hooks) {
  const out = {};
  let removed = 0;
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) { setOwn(out, event, list); continue; }
    const kept = list.filter((e) => !isCagisEntry(e));
    removed += list.length - kept.length;
    if (kept.length || !list.length) setOwn(out, event, kept);
  }
  return { hooks: out, removed };
}

// Merge the plan into a (validated) hooks file without mutating it. On every event the entries for the hooks CAGIS
// wires (approval / prompt / usage, any form, any --agent) are removed; ours take the place of the first one on each
// planned event (else are appended). Every other key, event, the user's own hooks and the CAGIS hooks CAGIS does not
// wire itself are kept in their order. An event left empty by the removal is dropped.
function mergeWindsurfHooks(obj, plan) {
  const original = isPlainObject(obj.hooks) ? obj.hooks : {};
  const hooks = {};
  for (const [event, list] of Object.entries(original)) {
    if (!Array.isArray(list)) { setOwn(hooks, event, list); continue; }
    const ours = hasOwn(plan, event) ? plan[event] : null;
    const out = [];
    let placed = false;
    for (const e of list) {
      if (!isReplaceable(e)) out.push(e);
      else if (ours && !placed) { out.push(...ours); placed = true; }
    }
    if (ours && !placed) out.push(...ours);
    if (out.length || !list.length) setOwn(hooks, event, out);
  }
  for (const [event, ours] of Object.entries(plan)) if (!hasOwn(hooks, event)) setOwn(hooks, event, [...ours]);
  return { ...obj, hooks };
}

// ---- reading CAGIS commands back ---------------------------------------------------------------------------

const PS_Q = /['\u2018\u2019\u201A\u201B]/;
// The words of the PowerShell form windsurfCommand writes (`& '<a>' '<b>' hook …`): '…' groups, a doubled quote
// is one literal quote. Never throws.
function psWords(s) {
  const words = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let w = "";
    if (PS_Q.test(s[i])) {
      i++;
      while (i < s.length) {
        if (PS_Q.test(s[i])) {
          if (i + 1 < s.length && PS_Q.test(s[i + 1])) { w += s[i]; i += 2; continue; }
          i++;
          break;
        }
        w += s[i++];
      }
    } else {
      while (i < s.length && !/\s/.test(s[i])) w += s[i++];
    }
    words.push(w);
  }
  return words;
}

const PS_CALL = /^\s*&\s+/;
// The words of a hook command: the PowerShell form after its `&`, else POSIX/cmd quoting (a quoted path that
// contains " hook " stays one word). Never throws.
function cmdWords(cmd) {
  const ps = cmd.match(PS_CALL);
  return ps ? psWords(cmd.slice(ps[0].length)) : splitCommandLine(cmd, "linux");
}
const OPERATORS = new Set([";", "||", "&&", "|", "&"]);
// The hook verb (`hook <verb>`), else null.
function hookVerb(cmd) {
  const w = cmdWords(cmd);
  const i = w.indexOf("hook");
  return i >= 0 && i + 1 < w.length ? w[i + 1].replace(/;$/, "") : null;
}
// Normalised the way agent-registry.mjs resolveAgent bounds an id (lower-case, printable, 64 chars).
const normId = (v) => String(v).trim().toLowerCase().replace(/[^\x20-\x7e]/g, "").slice(0, 64);
// Which adapter CAGIS will answer with: the `--agent` value after `hook <verb>` (the last one wins, "" = given
// without a value) and a leading `CAGIS_SOURCE=` assignment — each null when absent.
function selectorsOf(cmd) {
  const w = cmdWords(cmd);
  let source = null;
  for (const word of w) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) break;
    if (word.startsWith("CAGIS_SOURCE=")) source = normId(word.slice("CAGIS_SOURCE=".length));
  }
  let agent = null;
  const i = w.indexOf("hook");
  for (let j = i < 0 ? w.length : i + 2; j < w.length; j++) {
    if (OPERATORS.has(w[j])) break;
    const end = w[j].endsWith(";");
    const word = end ? w[j].slice(0, -1) : w[j];
    if (word.startsWith("--agent=")) agent = normId(word.slice(8));
    else if (word === "--agent") {
      const next = end ? undefined : w[j + 1];
      agent = next === undefined || next.startsWith("--") || OPERATORS.has(next) ? "" : normId(next.replace(/;$/, ""));
    }
    if (end) break;
  }
  return { agent, source };
}

// {runtime, entry} of a CAGIS command line (POSIX/cmd or the PowerShell form), else null.
function commandPaths(cmd, platform) {
  const ps = cmd.match(PS_CALL);
  if (!ps) return hookCommandPaths(cmd, platform === "win32" ? "win32" : "linux");
  const w = psWords(cmd.slice(ps[0].length));
  if (w.length >= 3 && /(^|[\\/])cagis-bin\.mjs$/.test(w[1]) && w[2] === "hook") return { runtime: w[0], entry: w[1] };
  if (w.length >= 2 && w[1] === "hook") return { runtime: w[0], entry: null };
  return null;
}

// The node runtime of the CAGIS hooks already in the files (node form, first one found), else null.
function wiredNode(objs, platform) {
  for (const obj of objs) {
    for (const list of Object.values(isPlainObject(obj.hooks) ? obj.hooks : {})) {
      for (const e of Array.isArray(list) ? list : []) {
        for (const c of isCagisEntry(e) ? [e.command, e.powershell] : []) {
          const found = isCagisCommand(c) ? commandPaths(c, platform) : null;
          if (found?.entry) return found.runtime;
        }
      }
    }
  }
  return null;
}

// ---- filesystem --------------------------------------------------------------------------------------------

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

// Read + validate one hooks file for wiring. Throws (nothing written) when Cascade could not use it.
function loadForWire(path) {
  const raw = readExisting(path);
  if (raw === null || !raw.trim()) return { path, raw, obj: {} };
  let obj;
  try { obj = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${path} is not valid JSON — left untouched. Fix it (or move it aside), then re-run ${INSTALL_HINT}.`);
  }
  const problems = windsurfHooksFileProblems(obj);
  if (problems.length) {
    const more = problems.length > 1 ? ` and ${problems.length - 1} more` : "";
    throw new Error(`${path} may be rejected by Windsurf (${problems[0]}${more}) — left untouched. Fix it, then re-run ${INSTALL_HINT}.`);
  }
  return { path, raw, obj };
}

// Write through a symlink (dotfiles), atomically (temp file + rename in the same folder), owner-only (0600).
function writeAtomic(path, text) {
  let target = path;
  try { target = realpathSync(path); } catch { /* a new file */ }
  const tmp = `${target}.cagis-${process.pid}-${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw new Error(`could not write ${path} (${e?.code || e?.message || e}) — the previous file is unchanged.`);
  }
}

function backupOnce(path) {
  const backup = path + ".pre-cagis.bak";
  if (!existsSync(backup)) copyFileSync(path, backup);
}

function notInstalled(paths) {
  const e = new Error(`Windsurf (legacy Cascade) was not found (no ${paths.editorDir}, no \`windsurf\` on PATH, no Windsurf plugin in a JetBrains IDE's plugins folder, no ${paths.jetbrainsHooks}) — skipped. Install Windsurf or its JetBrains plugin, then re-run ${INSTALL_HINT}.`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

const WIRE_SUMMARY = "gate (deny-only, exit 2): terminal commands, file writes/edits, MCP tools · prompt DLP (block) · MCP usage telemetry — no tool-output DLP (Cascade post-hooks cannot redact)";

// Wire CAGIS into the installed surfaces' user hooks files. Throws, writing NOTHING, when Windsurf is not installed
// (code CAGIS_AGENT_NOT_INSTALLED) or when any target file is unreadable / invalid. Writes only a file whose merged
// text differs; backs each original up ONCE to <file>.pre-cagis.bak. Node mode keeps the node already wired while
// it still runs (stableNodePath), so a self-update re-wire leaves the file byte-identical. A Devin Desktop editor is
// still wired (a version pinned at ≤ 3.8 runs Cascade; CAGIS cannot tell) — with a warning that it is not governed.
// appDirs / listDir: where Devin.app may be and how a folder is listed (tests keep both inside a throwaway home).
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync, appDirs, listDir } = {}) {
  const pres = presence({ home, exists, env, platform, appDirs, listDir });
  const { paths } = pres;
  if (!pres.editor && !pres.jetbrains) throw notInstalled(paths);
  const targets = [...(pres.editor ? [paths.editorHooks] : []), ...(pres.jetbrains ? [paths.jetbrainsHooks] : [])];
  const loaded = targets.map(loadForWire); // validate EVERY file before writing ANY
  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing: wiredNode(loaded.map((l) => l.obj), platform) });
  const cli = cliDir || join(home, ".cagis", "cli");
  const command = (hook) => windsurfCommand(hook, { cliDir: cli, binaryPath, nodePath: runtime, platform });
  const plan = windsurfHookPlan(command, platform);
  let changed = false;
  for (const l of loaded) {
    const text = JSON.stringify(mergeWindsurfHooks(l.obj, plan), null, 2) + "\n";
    if (text === l.raw) continue;
    if (l.raw === null) mkdirSync(dirname(l.path), { recursive: true });
    else backupOnce(l.path);
    writeAtomic(l.path, text);
    changed = true;
  }
  const backups = targets.map((p) => p + ".pre-cagis.bak").filter((p) => existsSync(p));
  return {
    files: targets, changed, backup: backups[0] ?? null, backups,
    warnings: pres.desktop ? [desktopNote(pres.desktop, home)] : pres.devinCli ? [DEVIN_NOTE] : [],
    summary: WIRE_SUMMARY,
    nextSteps: [
      "Restart Windsurf (and any JetBrains IDE running the Windsurf plugin) so Cascade reloads its hooks.",
      "Needs Windsurf ≥ 1.12.41 (the gate itself works from 1.12.31). A CAGIS gate that cannot start blocks (it ends in `|| exit 2`), but one Cascade times out lets the action through — Cascade has no fail-closed option; for tamper resistance deploy the same entries in the system hooks.json.",
    ],
    command: command("approval"),
    commands: { approval: command("approval"), prompt: command("prompt"), usage: command("usage") },
  };
}

// Remove every CAGIS entry from both user files, whether or not Windsurf is still installed; never creates a file.
// Throws, writing nothing, when a file is not a JSON object.
function unwire({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const paths = windsurfPaths({ home, env, platform });
  const loaded = [];
  for (const path of [paths.editorHooks, paths.jetbrainsHooks]) {
    const raw = readExisting(path);
    if (raw === null || !raw.trim()) continue;
    let obj;
    try { obj = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
      throw new Error(`${path} is not valid JSON — left untouched. Remove the CAGIS entries (commands containing \`--agent windsurf\`) by hand.`);
    }
    if (!isPlainObject(obj)) throw new Error(`${path} is not a JSON object — left untouched.`);
    loaded.push({ path, obj });
  }
  let removed = 0;
  const files = [];
  for (const { path, obj } of loaded) {
    if (!isPlainObject(obj.hooks)) continue;
    const r = stripCagis(obj.hooks);
    if (!r.removed) continue;
    backupOnce(path);
    writeAtomic(path, JSON.stringify({ ...obj, hooks: r.hooks }, null, 2) + "\n");
    removed += r.removed;
    files.push(path);
  }
  return { changed: removed > 0, removed, files };
}

// ---- detect ------------------------------------------------------------------------------------------------

// The command Cascade actually runs for an entry on this platform (null = the entry is skipped): `command` on
// macOS/Linux (a powershell-only hook is silently skipped there); `powershell`, else `command`, on Windows.
function effectiveCommand(e, platform) {
  if (!isPlainObject(e)) return null;
  const c = str(e.command).trim() ? e.command : null;
  const ps = str(e.powershell).trim() ? e.powershell : null;
  return platform === "win32" ? ps ?? c : c;
}
const isApproval = (c) => isCagisCommand(c) && hookVerb(c) === "approval";
// The PowerShell form Windsurf can run on Windows: the call operator, then an explicit exit with the gate's code —
// CAGIS's exit-2 mapping, or the older `exit $LASTEXITCODE`.
const PS_GATE_END = /;\s*if\s*\(\s*\$LASTEXITCODE\s+-eq\s+0\s*\)\s*\{\s*exit\s+0\s*\}\s*else\s*\{\s*exit\s+2\s*\}\s*$/i;
const PS_FORM = /^\s*&\s[\s\S]*;\s*exit\s+\$LASTEXITCODE\s*$/i;
// A gate that blocks when it cannot start (missing runtime / cagis-bin.mjs, a load error) instead of letting through.
const failsClosed = (cmd, platform) => (platform === "win32" ? PS_GATE_END.test(cmd) : /\|\|\s*exit\s+2\s*$/.test(cmd));
const shownId = (v) => v.slice(0, 40);

// Why a CAGIS gate command cannot decide a Cascade call, else null.
function gateFault(cmd, platform, exists) {
  if (platform === "win32" && !PS_GATE_END.test(cmd) && !PS_FORM.test(cmd)) {
    return "it is not in the PowerShell form Windsurf runs on Windows (`& '<runtime>' … ; exit $LASTEXITCODE`, or CAGIS's exit-2 mapping) — a deny's exit 2 would not reach Cascade";
  }
  // An explicit --agent wins over CAGIS_SOURCE, and either one wins over recognising the Cascade payload
  // (agent-registry.mjs resolveAgent): the gate then answers in THAT agent's format, e.g. Claude Code's exit-0 JSON.
  const sel = selectorsOf(cmd);
  if (sel.agent === "") return "it has --agent with no value, so CAGIS blocks every call without evaluating it";
  if (sel.agent !== null && sel.agent !== ID) return `it is wired for another agent (--agent ${shownId(sel.agent)}) — Cascade does not read that agent's answer, so calls are not decided by policy`;
  if (sel.agent === null && sel.source && sel.source !== ID) return `it sets CAGIS_SOURCE=${shownId(sel.source)} without --agent windsurf, so CAGIS answers for that agent — Cascade does not read that answer, so calls are not decided by policy`;
  const found = commandPaths(cmd, platform);
  if (!found) return null;
  const isAbs = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  const there = (p) => { try { return Boolean(exists(p)); } catch { return true; } }; // unknown: do not claim it is gone
  const gone = (p) => isAbs(p) && !/[$%]/.test(p) && !there(p);
  const what = found.entry === null
    ? (gone(found.runtime) ? `the cagis binary ${found.runtime}` : null)
    : gone(found.runtime) ? `its node runtime ${found.runtime}` : gone(found.entry) ? `its entry point ${found.entry}` : null;
  if (!what) return null;
  return `${what} no longer exists — Windsurf cannot start the CAGIS gate ${failsClosed(cmd, platform) ? "(so every gated action is BLOCKED)" : "and lets every action through"}`;
}

// The gates on one event: the first CAGIS gate Cascade will run and that decides, why the others cannot, and
// whether a gate sits only in the field this platform skips.
function analyse(list, platform, exists) {
  const out = { live: null, broken: [], skipped: false };
  for (const e of Array.isArray(list) ? list : []) {
    const eff = effectiveCommand(e, platform);
    if (!eff || !isApproval(eff)) {
      if (isPlainObject(e) && (isApproval(e.command) || isApproval(e.powershell))) out.skipped = true;
      continue;
    }
    const why = gateFault(eff, platform, exists);
    if (why) out.broken.push(why);
    else out.live ??= eff;
  }
  return out;
}

// One hooks file's gate → { live, wired, problems }. `managed` (the admin's system file): no gate there is not a
// problem, and fixing it is the administrator's job.
function gateState(text, label, platform, exists, managed = false) {
  const repair = managed ? "your administrator must fix it" : `fix it, then re-run ${INSTALL_HINT}`;
  const rewire = managed ? "your administrator must fix it" : `re-run ${INSTALL_HINT}`;
  const none = { live: false, wired: false };
  if (!text.trim()) return { ...none, problems: managed ? [] : [`no CAGIS gate in ${label} — run ${INSTALL_HINT}`] };
  const obj = parseJsonSafe(text, undefined);
  if (obj === undefined) return { ...none, problems: [`${label} is not valid JSON — Windsurf ignores it; ${repair}`] };
  const fileProblems = windsurfHooksFileProblems(obj);
  if (fileProblems.length) return { ...none, problems: [`${label} may be rejected by Windsurf (${fileProblems[0]}) — ${repair}`] };
  const hooks = isPlainObject(obj.hooks) ? obj.hooks : {};
  const run = analyse(hooks.pre_run_command, platform, exists);
  if (!run.live) {
    const problems = run.broken.map((why) => `${label}: wired, but ${why} — ${rewire}`);
    if (!problems.length && run.skipped) {
      problems.push(platform === "win32"
        ? `${label}: the CAGIS gate is in "command", but "powershell" (which Windsurf runs instead on Windows) is not — ${rewire}`
        : `${label}: the CAGIS gate is only in "powershell", which Windsurf skips on macOS/Linux — ${rewire}`);
    }
    if (!problems.length && !managed) problems.push(`${label}: no CAGIS gate on pre_run_command (terminal commands) — run ${INSTALL_HINT}`);
    return { live: false, wired: run.broken.length > 0 || run.skipped, problems };
  }
  const problems = [];
  const lives = [["pre_run_command", run.live]];
  for (const [event, what] of [["pre_write_code", "file writes"], ["pre_mcp_tool_use", "MCP tools"]]) {
    const live = analyse(hooks[event], platform, exists).live;
    if (live) lives.push([event, live]);
    else problems.push(`${label}: ${event} (${what}) is not gated — ${rewire}`);
  }
  // An older or hand-written gate without the exit-2 mapping still blocks a deny, but not its own failure to start.
  const ending = platform === "win32" ? "`exit $LASTEXITCODE` exits 0 when node never ran" : "no `|| exit 2`";
  const append = platform === "win32" ? "end it with `; if ($LASTEXITCODE -eq 0) { exit 0 } else { exit 2 }`" : "append `|| exit 2`";
  for (const [event, live] of lives) {
    if (!failsClosed(live, platform)) problems.push(`${label}: ${event}: the CAGIS gate lets actions through if it cannot start (${ending}) — ${managed ? `your administrator can ${append}` : rewire}`);
  }
  if (selectorsOf(run.live).agent !== ID) {
    const update = managed ? "your administrator can add --agent windsurf" : `${rewire} to update it`;
    problems.push(`${label}: the CAGIS gate is a hand-written form without --agent windsurf (it still works — CAGIS recognises Cascade payloads) — ${update}`);
  }
  return { live: true, wired: true, problems };
}

// userWired: a USER hooks file holds a CAGIS entry on any event, in any form — read leniently, so
// `cagis install --no-config` (self-update) re-wires a machine wired before config.json remembered agents.
function holdsCagisEntry(text) {
  const file = parseJsonSafe(text, null);
  const events = isPlainObject(file) && isPlainObject(file.hooks) ? Object.values(file.hooks) : [];
  return events.some((list) => Array.isArray(list) && list.some(isCagisEntry));
}

// Governed = EVERY installed surface runs a CAGIS gate for windsurf: from the admin's system hooks.json (it runs for
// every Cascade surface and cannot be removed without root) or from that surface's user file. A Devin Desktop editor
// is never governed here — its Cascade is gone, whatever the files hold.
function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform, systemDir, appDirs, listDir } = {}) {
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  const pres = presence({ home, exists, env, platform, appDirs, listDir });
  const paths = windsurfPaths({ home, env, platform, systemDir });
  const userWired = [paths.editorHooks, paths.jetbrainsHooks].some((p) => holdsCagisEntry(read(p)));
  if (!pres.editor && !pres.jetbrains) return { installed: false, governed: false, via: null, problems: [], userWired };

  const sysLabel = `${paths.systemHooks} (system)`;
  const sys = gateState(read(paths.systemHooks), sysLabel, platform, exists, true);
  const surfaces = [
    ...(pres.editor ? [{ path: paths.editorHooks, label: "~/.codeium/windsurf/hooks.json", name: "Windsurf editor", desktop: pres.desktop }] : []),
    ...(pres.jetbrains ? [{ path: paths.jetbrainsHooks, label: "~/.codeium/hooks.json", name: "JetBrains plugin", desktop: null }] : []),
  ];
  const states = surfaces.map((t) => {
    const full = `${t.label} (${t.name})`;
    if (t.desktop) {
      const s = gateState(read(t.path), full, platform, exists);
      return { t, live: false, via: null, wired: s.live || s.wired, problems: [`${full}: ${desktopNote(t.desktop, home)}`] };
    }
    if (sys.live) return { t, live: true, via: sysLabel, wired: true, problems: [] };
    const s = gateState(read(t.path), full, platform, exists);
    return { t, live: s.live, via: t.label, wired: s.wired, problems: s.problems };
  });
  const problems = [...sys.problems, ...states.flatMap((s) => s.problems), ...(pres.devinCli && !pres.desktop ? [DEVIN_NOTE] : [])];
  const governed = states.every((s) => s.live);
  const via = governed
    ? (sys.live ? sysLabel : states.map((s) => s.t.label).join(" + "))
    : states.find((s) => s.live)?.via ?? states.find((s) => s.wired)?.t.label ?? null;
  return { installed: true, governed, via, problems, userWired };
}

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    // channel exit: exit 2 blocks, stdout is never read. Cascade hooks have no timeout field and no documented
    // default: the watchdog assumes 30 s, like the other agents.
    approval: Object.freeze({ ask: false, updatedInput: false, channel: "exit", timeoutMs: 30000, readOnly: Object.freeze(["pre_read_code"]) }), // exit codes only: no ask, no input rewrite
    prompt: Object.freeze({ block: true }), // pre_user_prompt: exit 2 blocks the prompt
    output: null, // post hooks are observational: Cascade cannot be told to redact a result
  }),
  sniff,
  eventName,
  toCanonical,
  parse,
  render,
  wirePlan,
  wire,
  unwire,
  detect,
  docs: Object.freeze({
    coverage: "Exit-code gate (deny-only) on Cascade terminal commands (pre_run_command → Bash), file writes/edits (pre_write_code → MultiEdit; a new file → Write) and MCP tool calls (pre_mcp_tool_use → mcp__<server>__<tool>); prompt DLP block (pre_user_prompt); MCP usage telemetry (post_mcp_tool_use); no tool-output DLP (Cascade post-hooks cannot redact).",
    limits: Object.freeze([
      "ask is enforced as deny (Cascade hooks can only block with exit 2), and detokenized input is never re-injected (no input rewrite)",
      "Cascade proceeds on any exit code but 2, so the wired gate maps every failure to 2 — `<cmd> || exit 2` (bash -c), `…; if ($LASTEXITCODE -eq 0) { exit 0 } else { exit 2 }` (powershell -Command): a gate whose node, cagis-bin.mjs or binary is gone BLOCKS every gated action until `cagis install` re-wires it. It still fails open when Cascade times out or kills the hook (no timeout field, no fail-closed option — the gate's own watchdog denies at 24 s, assuming a 30 s budget), and when an older or hand-written entry lacks the mapping (detect flags it). The prompt and usage hooks fail open by design",
      "file reads (pre_read_code) are not gated — parity with Claude Code's PreToolUse matcher; a read of a secret file is not blocked",
      "no hook exists for Cascade web search, URL reads, @web/@docs, codebase search, browser previews or deploys — those are not governed",
      "no tool-output DLP: post_run_command carries no output and post_mcp_tool_use cannot redact its result",
      "no session events: capability / DLP-policy caches refresh only when Claude Code starts a session or on `cagis sync`, and a Cascade conversation's chain trail is not wiped when it ends",
      "workspace .windsurf/hooks.json and the system hooks.json also run (merged, system → user → workspace); a workspace can add hooks but not remove the user's. The user file is user-writable — deploy the same entries in the system hooks.json (/Library/Application Support/Windsurf, /etc/windsurf, C:\\ProgramData\\Windsurf) for tamper resistance",
      "Devin Desktop ≥ 3.9.19 removed Cascade: these hooks do not govern Devin Local (use `cagis install --agent devin`). When Devin Desktop is found (Devin.app, its per-user data folder or ~/.codeium/windsurf/bin/devin-desktop) the editor surface is reported NOT governed — CAGIS cannot read the app version, so a Devin Desktop pinned at 3.8 or earlier is reported too",
      "on macOS/Linux a hook with only \"powershell\" is skipped; on Windows Cascade runs hooks through powershell -Command, so CAGIS writes `& '<runtime>' … ; exit $LASTEXITCODE` (without it a deny's exit 2 becomes 1 and the action proceeds)",
      "the JetBrains plugin is detected from a codeium/windsurf folder in a JetBrains IDE's default plugins folder (<config>/<IDE><ver>/plugins; ~/.local/share/JetBrains/<IDE><ver> on Linux) or an existing ~/.codeium/hooks.json — a plugin installed elsewhere (a custom idea.plugins.path, Android Studio) is not found: create ~/.codeium/hooks.json as {} and re-run `cagis install --agent windsurf`",
      "pre_user_prompt (prompt DLP) needs Windsurf 1.12.41+; the gate works from 1.12.31",
      "a gated call whose tool_info has a field beyond the documented ones (or a write with no edits) is never auto-allowed — deny-only, so it is blocked until the adapter learns the field",
    ]),
    minVersion: "1.12.41",
    capture: 'Add to ~/.codeium/windsurf/hooks.json (JetBrains plugin: ~/.codeium/hooks.json), then restart Windsurf: {"hooks":{"pre_run_command":[{"command":"cagis hook capture --agent windsurf --event pre_run_command","show_output":false}],"pre_write_code":[{"command":"cagis hook capture --agent windsurf --event pre_write_code","show_output":false}],"pre_mcp_tool_use":[{"command":"cagis hook capture --agent windsurf --event pre_mcp_tool_use","show_output":false}],"pre_user_prompt":[{"command":"cagis hook capture --agent windsurf --event pre_user_prompt","show_output":false}],"post_mcp_tool_use":[{"command":"cagis hook capture --agent windsurf --event post_mcp_tool_use","show_output":false}]}}',
  }),
});
