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
//   toCanonical  pre/post_run_command → Bash {command}; pre/post_write_code → MultiEdit {file_path, edits};
//                pre/post_mcp_tool_use → mcp__<server>__<tool> (names normalised the way Claude Code names them,
//                arguments as an object); pre/post_read_code → Read {file_path}; anything else keeps its raw name.
//                A gated call it cannot fully read carries a `problem` (the gate then never auto-allows it).
//   render       approval: allow → exit 0, silent; anything else → exit 2 with the reason on stderr (+ the JSON deny
//                on stdout, which Cascade ignores). prompt: block → exit 2 + reason. Every other hook: exit 0.
//   wire         ~/.codeium/windsurf/hooks.json (editor) and ~/.codeium/hooks.json (JetBrains plugin), whichever is
//                installed: the gate on pre_run_command / pre_write_code / pre_mcp_tool_use, prompt DLP on
//                pre_user_prompt, MCP usage telemetry on post_mcp_tool_use. On Windows Cascade runs `command`
//                through `powershell -Command`, so the command is written in PowerShell form and ends in
//                `exit $LASTEXITCODE` (without it PowerShell turns the gate's exit 2 into 1 — the action proceeds).
//   unwire       removes only CAGIS entries from both user files.
//   detect       installed = the editor folder / binary, or the JetBrains plugin (~/.codeium plus a JetBrains IDE);
//                governed = a CAGIS gate on pre_run_command that Cascade will actually run in every installed
//                surface's file (or in the admin's system hooks.json).
// Pure module: Node built-ins and core helpers only, nothing runs at import time; never imports agent-registry.mjs.

import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, win32, posix } from "node:path";
import { dualFormDeny, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, stableSessionId, detectPresence } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";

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

function runCall(info, rawInput) {
  if (!info) return { toolName: "Bash", toolInput: { command: visible(rawInput) }, problems: ["tool_info is missing or not an object"] };
  const c = info.command_line;
  if (typeof c === "string") return { toolName: "Bash", toolInput: { command: c }, problems: [] };
  return { toolName: "Bash", toolInput: { command: visible(c) }, problems: [isNil(c) ? "no command_line" : "command_line is not a string"] };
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
  const toolInput = info ? mcpArgs(i.mcp_tool_arguments) : isNil(rawInput) ? {} : { input: rawInput };
  return { toolName, toolInput, problems };
}

function readCall(info, rawInput) {
  if (!info) return { toolName: "Read", toolInput: { file_path: visible(rawInput) }, problems: ["tool_info is missing or not an object"] };
  const fp = info.file_path;
  return { toolName: "Read", toolInput: { file_path: visible(fp) }, problems: typeof fp === "string" && fp.trim() ? [] : ["no file_path"] };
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

// The command line for one hook. macOS/Linux: exactly hookCommandLine (Cascade runs it with `bash -c`). Windows:
// Cascade runs it with `powershell -Command`, where a quoted path is not a command (`&` is needed) and a native
// exit code other than 0/1 is reported as 1 unless the command ends with `exit $LASTEXITCODE`.
export function windsurfCommand(hook, { cliDir, binaryPath = null, nodePath = process.execPath, platform = process.platform } = {}) {
  // hookCommandLine validates the hook name, cliDir and every path (non-empty, no NUL/CR/LF) for both forms.
  const line = hookCommandLine({ hook, agentId: ID, cliDir, binaryPath, nodePath, platform });
  if (platform !== "win32") return line;
  const words = binaryPath ? [binaryPath] : [nodePath, win32.join(cliDir, "cagis-bin.mjs")];
  return `& ${words.map(psQuote).join(" ")} hook ${hook} --agent ${ID}; exit $LASTEXITCODE`;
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

// The admin (system) hooks file. CAGIS_WINDSURF_SYSTEM_DIR (absolute) or ctx.systemDir point detect elsewhere —
// test isolation and checking a staged policy — so a machine's real system file never decides a test's result.
export function windsurfPaths({ home = homedir(), env = process.env, platform = process.platform, systemDir } = {}) {
  const codeium = join(home, ".codeium");
  const override = str(env?.CAGIS_WINDSURF_SYSTEM_DIR).trim();
  const isAbs = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  let systemHooks;
  if (typeof systemDir === "string" && systemDir) systemHooks = join(systemDir, "hooks.json");
  else if (override && isAbs(override)) systemHooks = join(override, "hooks.json");
  else if (platform === "win32") systemHooks = win32.join(str(env?.ProgramData) || "C:\\ProgramData", "Windsurf", "hooks.json");
  else if (platform === "darwin") systemHooks = "/Library/Application Support/Windsurf/hooks.json";
  else systemHooks = "/etc/windsurf/hooks.json";
  return { codeium, editorDir: join(codeium, "windsurf"), editorHooks: join(codeium, "windsurf", "hooks.json"), jetbrainsHooks: join(codeium, "hooks.json"), systemHooks };
}

// JetBrains IDE configuration roots (under home). The Windsurf plugin itself leaves no documented marker, so the
// JetBrains surface counts as installed when a JetBrains IDE is present AND ~/.codeium exists, or when the
// plugin's own ~/.codeium/hooks.json already does.
const JETBRAINS_DIRS = Object.freeze({
  darwin: [["Library", "Application Support", "JetBrains"]],
  win32: [["AppData", "Roaming", "JetBrains"]],
  other: [[".config", "JetBrains"], [".local", "share", "JetBrains"]],
});

function presence({ home, exists, env, platform }) {
  const has = (p) => { try { return Boolean(exists(p)); } catch { return false; } };
  const paths = windsurfPaths({ home, env, platform });
  const onPath = (bin) => detectPresence({ home, exists, env, platform }, { bins: [bin] }).installed;
  const editor = has(paths.editorDir) || onPath("windsurf");
  const ide = (JETBRAINS_DIRS[platform] || JETBRAINS_DIRS.other).some((rel) => has(join(home, ...rel)));
  const jetbrains = has(paths.codeium) && (has(paths.jetbrainsHooks) || ide);
  const devin = has(join(home, ".config", "devin")) || onPath("devin");
  return { editor, jetbrains, devin, paths };
}

const DEVIN_NOTE = "Devin Desktop / Devin CLI found: Devin Desktop ≥ 3.9.19 removed Cascade, so these hooks govern only Windsurf ≤ 3.8 and the JetBrains plugin, not Devin Local — run `cagis install --agent devin` for it.";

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

// Remove every CAGIS entry. An event CAGIS empties is dropped; anything that is not a list stays as it is.
function stripCagis(hooks) {
  const out = {};
  let removed = 0;
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) { out[event] = list; continue; }
    const kept = list.filter((e) => !isCagisEntry(e));
    removed += list.length - kept.length;
    if (kept.length || !list.length) out[event] = kept;
  }
  return { hooks: out, removed };
}

// Merge the plan into a (validated) hooks file without mutating it: older CAGIS entries anywhere are removed, ours
// take the place of the first one on each planned event (else are appended); every other key, event and the
// user's own hooks are kept in their order.
function mergeWindsurfHooks(obj, plan) {
  const original = isPlainObject(obj.hooks) ? obj.hooks : {};
  const hooks = stripCagis(original).hooks;
  for (const [event, ours] of Object.entries(plan)) {
    const out = [];
    let placed = false;
    for (const e of Array.isArray(original[event]) ? original[event] : []) {
      if (!isCagisEntry(e)) out.push(e);
      else if (!placed) { out.push(...ours); placed = true; }
    }
    if (!placed) out.push(...ours);
    hooks[event] = out;
  }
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

// {runtime, entry} of a CAGIS command line (POSIX/cmd or the PowerShell form), else null.
function commandPaths(cmd, platform) {
  const ps = cmd.match(/^\s*&\s+/);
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
  const e = new Error(`Windsurf (legacy Cascade) was not found (no ${paths.editorDir}, no \`windsurf\` on PATH, no JetBrains IDE with ${paths.codeium}) — skipped. Install Windsurf or its JetBrains plugin, then re-run ${INSTALL_HINT}.`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

const WIRE_SUMMARY = "gate (deny-only, exit 2): terminal commands, file writes/edits, MCP tools · prompt DLP (block) · MCP usage telemetry — no tool-output DLP (Cascade post-hooks cannot redact)";

// Wire CAGIS into the installed surfaces' user hooks files. Throws, writing NOTHING, when Windsurf is not installed
// (code CAGIS_AGENT_NOT_INSTALLED) or when any target file is unreadable / invalid. Writes only a file whose merged
// text differs; backs each original up ONCE to <file>.pre-cagis.bak. Node mode keeps the node already wired while
// it still runs (stableNodePath), so a self-update re-wire leaves the file byte-identical.
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync } = {}) {
  const pres = presence({ home, exists, env, platform });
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
    warnings: pres.devin ? [DEVIN_NOTE] : [],
    summary: WIRE_SUMMARY,
    nextSteps: [
      "Restart Windsurf (and any JetBrains IDE running the Windsurf plugin) so Cascade reloads its hooks.",
      "Needs Windsurf ≥ 1.12.41 (the gate itself works from 1.12.31). A crashed or timed-out CAGIS hook lets the action through — Cascade has no fail-closed option; for tamper resistance deploy the same entries in the system hooks.json.",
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
const isApproval = (c) => isCagisCommand(c) && /(^|\s)hook\s+approval(\s|;|$)/.test(c);
const PS_FORM = /^\s*&\s[\s\S]*;\s*exit\s+\$LASTEXITCODE\s*$/i;

// Why a CAGIS gate command cannot block, else null.
function cannotRun(cmd, platform, exists) {
  if (platform === "win32" && !PS_FORM.test(cmd)) {
    return "it is not in the PowerShell form Windsurf runs on Windows (`& '<runtime>' … ; exit $LASTEXITCODE`) — a deny's exit 2 would not reach Cascade";
  }
  const found = commandPaths(cmd, platform);
  if (!found) return null;
  const isAbs = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  const there = (p) => { try { return Boolean(exists(p)); } catch { return true; } }; // unknown: do not claim it is gone
  const gone = (p) => isAbs(p) && !/[$%]/.test(p) && !there(p);
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  return null;
}

// The gates on one event: the first CAGIS gate Cascade will run and start, why the others cannot, and whether a
// gate sits only in the field this platform skips.
function analyse(list, platform, exists) {
  const out = { live: null, broken: [], skipped: false };
  for (const e of Array.isArray(list) ? list : []) {
    const eff = effectiveCommand(e, platform);
    if (!eff || !isApproval(eff)) {
      if (isPlainObject(e) && (isApproval(e.command) || isApproval(e.powershell))) out.skipped = true;
      continue;
    }
    const why = cannotRun(eff, platform, exists);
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
    const problems = run.broken.map((why) => `${label}: wired, but ${why} — Windsurf cannot start the CAGIS gate; ${rewire}`);
    if (!problems.length && run.skipped) {
      problems.push(platform === "win32"
        ? `${label}: the CAGIS gate is in "command", but "powershell" (which Windsurf runs instead on Windows) is not — ${rewire}`
        : `${label}: the CAGIS gate is only in "powershell", which Windsurf skips on macOS/Linux — ${rewire}`);
    }
    if (!problems.length && !managed) problems.push(`${label}: no CAGIS gate on pre_run_command (terminal commands) — run ${INSTALL_HINT}`);
    return { live: false, wired: run.broken.length > 0 || run.skipped, problems };
  }
  const problems = [];
  for (const [event, what] of [["pre_write_code", "file writes"], ["pre_mcp_tool_use", "MCP tools"]]) {
    if (!analyse(hooks[event], platform, exists).live) problems.push(`${label}: ${event} (${what}) is not gated — ${rewire}`);
  }
  if (!/--agent[\s=]windsurf(\s|;|$)/.test(run.live)) {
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

function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform, systemDir } = {}) {
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  const pres = presence({ home, exists, env, platform });
  const paths = windsurfPaths({ home, env, platform, systemDir });
  const userWired = [paths.editorHooks, paths.jetbrainsHooks].some((p) => holdsCagisEntry(read(p)));
  if (!pres.editor && !pres.jetbrains) return { installed: false, governed: false, via: null, problems: [], userWired };
  const notes = pres.devin ? [DEVIN_NOTE] : [];

  // The admin's system hooks run for every user and cannot be removed without root: a live gate there governs.
  const sysLabel = `${paths.systemHooks} (system)`;
  const sys = gateState(read(paths.systemHooks), sysLabel, platform, exists, true);
  if (sys.live) return { installed: true, governed: true, via: sysLabel, problems: [...sys.problems, ...notes], userWired };

  const targets = [
    ...(pres.editor ? [{ path: paths.editorHooks, label: "~/.codeium/windsurf/hooks.json", name: "Windsurf editor" }] : []),
    ...(pres.jetbrains ? [{ path: paths.jetbrainsHooks, label: "~/.codeium/hooks.json", name: "JetBrains plugin" }] : []),
  ];
  const states = targets.map((t) => ({ t, s: gateState(read(t.path), `${t.label} (${t.name})`, platform, exists) }));
  const problems = [...sys.problems, ...states.flatMap(({ s }) => s.problems), ...notes];
  const governed = states.every(({ s }) => s.live);
  const via = governed ? states.map(({ t }) => t.label).join(" + ") : states.find(({ s }) => s.wired)?.t.label ?? null;
  return { installed: true, governed, via, problems, userWired };
}

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    approval: Object.freeze({ ask: false, updatedInput: false }), // exit codes only: no ask, no input rewrite
    prompt: Object.freeze({ block: true }), // pre_user_prompt: exit 2 blocks the prompt
    output: null, // post hooks are observational: Cascade cannot be told to redact a result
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
    coverage: "Exit-code gate (deny-only) on Cascade terminal commands (pre_run_command → Bash), file writes/edits (pre_write_code → MultiEdit) and MCP tool calls (pre_mcp_tool_use → mcp__<server>__<tool>); prompt DLP block (pre_user_prompt); MCP usage telemetry (post_mcp_tool_use); no tool-output DLP (Cascade post-hooks cannot redact).",
    limits: Object.freeze([
      "ask is enforced as deny (Cascade hooks can only block with exit 2), and detokenized input is never re-injected (no input rewrite)",
      "fails open: a CAGIS hook that crashes, times out or exits with anything but 2 lets the action through — Cascade has no timeout field and no fail-closed option",
      "file reads (pre_read_code) are not gated — parity with Claude Code's PreToolUse matcher; a read of a secret file is not blocked",
      "no hook exists for Cascade web search, URL reads, @web/@docs, codebase search, browser previews or deploys — those are not governed",
      "no tool-output DLP: post_run_command carries no output and post_mcp_tool_use cannot redact its result",
      "no session events: capability / DLP-policy caches refresh only when Claude Code starts a session or on `cagis sync`, and a Cascade conversation's chain trail is not wiped when it ends",
      "workspace .windsurf/hooks.json and the system hooks.json also run (merged, system → user → workspace); a workspace can add hooks but not remove the user's. The user file is user-writable — deploy the same entries in the system hooks.json (/Library/Application Support/Windsurf, /etc/windsurf, C:\\ProgramData\\Windsurf) for tamper resistance",
      "Devin Desktop ≥ 3.9.19 removed Cascade: these hooks do not govern Devin Local (use `cagis install --agent devin`)",
      "on macOS/Linux a hook with only \"powershell\" is skipped; on Windows Cascade runs hooks through powershell -Command, so CAGIS writes `& '<runtime>' … ; exit $LASTEXITCODE` (without it a deny's exit 2 becomes 1 and the action proceeds)",
      "the JetBrains plugin is detected from a JetBrains IDE config folder plus ~/.codeium (the plugin leaves no documented marker); ~/.codeium/hooks.json is wired for it",
      "pre_user_prompt (prompt DLP) needs Windsurf 1.12.41+; the gate works from 1.12.31",
    ]),
    minVersion: "1.12.41",
    capture: 'Add to ~/.codeium/windsurf/hooks.json (JetBrains plugin: ~/.codeium/hooks.json), then restart Windsurf: {"hooks":{"pre_run_command":[{"command":"cagis hook capture --agent windsurf --event pre_run_command","show_output":false}],"pre_write_code":[{"command":"cagis hook capture --agent windsurf --event pre_write_code","show_output":false}],"pre_mcp_tool_use":[{"command":"cagis hook capture --agent windsurf --event pre_mcp_tool_use","show_output":false}],"pre_user_prompt":[{"command":"cagis hook capture --agent windsurf --event pre_user_prompt","show_output":false}],"post_mcp_tool_use":[{"command":"cagis hook capture --agent windsurf --event post_mcp_tool_use","show_output":false}]}}',
  }),
});
