// agent-kiro.mjs — the Kiro adapter (Kiro CLI V3; DESIGN §2.2). Hook contract from kiro.dev (Dec 2026) and the
// verified research (research/long-tail.verify.json); every fact relied on is listed with its source in
// fixtures/agents/kiro/README.md.
//
//   hooks file   ~/.kiro/hooks/cagis.json — Kiro CLI V3 loads every ~/.kiro/hooks/*.json alongside the workspace's
//                .kiro/hooks/ ("version":"v1", hooks:[{name, trigger, matcher, action:{type:"command", command},
//                timeout, enabled}]). The Kiro IDE / Web load ONLY workspace hooks, so they are not governed here.
//   toCanonical  execute_bash / execute_pwsh (+ aliases) → Bash {command}; fs_write → Write {file_path, content}
//                (2.x `command: str_replace|insert|append` → Edit); str_replace / fs_append → Edit; read_file /
//                fs_read → Read; web_fetch → WebFetch; use_subagent / invoke_sub_agent / delegate → Task;
//                mcp_<server>_<tool> → mcp__<server>__<tool> (an id whose split is ambiguous carries a `problem`,
//                so the gate never auto-allows it); anything else keeps its raw name. V3 tool input schemas are
//                undocumented, so path / content keys are read defensively and a write without a recognisable
//                path (or a shell call without a command string) carries a `problem`.
//   render       approval: allow → silent exit 0 (exit-0 stdout would become model context); anything else → exit
//                2 + the reason on stderr (Kiro's documented PreToolUse block; the decision JSON key is
//                undocumented, so the Claude-style JSON deny rides along on stdout). prompt: block → exit 2 +
//                stderr. Everything else is the silent pass-through (no output DLP: Kiro's PostToolUse cannot
//                replace the result the model sees).
//   wire         gate (PreToolUse, matcher "*"), prompt (UserPromptSubmit), usage (PostToolUse), inventory
//                (SessionStart), session-end (SessionEnd). Merges into cagis.json (the user's keys and hooks
//                survive), removes stale CAGIS governance hooks from the user's other ~/.kiro/hooks files (a second
//                gate would evaluate — and chain-record — every call twice), backs each file up once, writes
//                atomically (0600 for cagis.json).
//   detect       installed = kiro-cli (PATH or ~/.local/bin), ~/.kiro, or the IDE's `kiro` command; governed = kiro-cli
//                present AND an enabled CAGIS gate for every tool whose runtime still exists in a hooks file Kiro
//                can load.
// Pure module: nothing runs at import time; never imports agent-registry.mjs (it imports this).

import { existsSync, readFileSync, readdirSync, writeFileSync, renameSync, copyFileSync, mkdirSync, rmSync, chmodSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { win32, posix } from "node:path";
import { claudeShapedEvent, dualFormDeny, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, detectPresence } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";

const ID = "kiro";
export const KIRO_HOOK_FILE = "cagis.json";
const VERSION = "v1";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const REWIRE = "re-run `cagis install --agent kiro`";

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const pathApi = (platform) => (platform === "win32" ? win32 : posix);
const firstString = (obj, keys) => {
  if (!isPlainObject(obj)) return undefined;
  for (const k of keys) if (typeof obj[k] === "string") return obj[k];
  return undefined;
};
const problemOf = (name, why) => `could not fully read this Kiro ${name} call: ${why}`;

// ---- canonical tools -------------------------------------------------------------------------------
// V3 names (kiro.dev/docs/tools), CLI 2.x names and aliases (built-in tools reference), and the camelCase names
// older Kiro IDE builds used. Shell tools are the security-critical set: a Bash deny rule must see the command.

const SHELL = new Set(["execute_bash", "execute_pwsh", "execute_cmd", "shell", "executeBash", "executePwsh"]);
const PROCESS = new Set(["control_bash_process", "control_pwsh_process", "controlBashProcess", "controlPwshProcess"]);
const WRITE = new Set(["fs_write", "write", "fsWrite"]);
const APPEND = new Set(["fs_append", "fsAppend"]);
const REPLACE = new Set(["str_replace", "strReplace"]);
const READ = new Set(["read_file", "fs_read", "read", "readFile", "readMultipleFiles", "read_multiple_files"]);
const FETCH = new Set(["web_fetch", "webFetch"]);
const SUBAGENT = new Set(["use_subagent", "invoke_sub_agent", "invokeSubAgent", "subagent", "delegate"]);

const PATH_KEYS = ["path", "file_path", "filePath", "targetFile", "target_file", "file"];
const CONTENT_KEYS = ["file_text", "content", "text", "fileText", "contents"];
const OLD_KEYS = ["old_str", "oldStr", "old_string"];
const NEW_KEYS = ["new_str", "newStr", "new_string"];
const APPEND_KEYS = ["content", "text", "new_str", "newStr", "file_text", "fileText"];

// A known text key, else the whole input as JSON — an unrecognised key never hides content from DLP.
const textOr = (input, keys) => firstString(input, keys) ?? (input === undefined || input === null ? "" : safeJson(input));

// Relative paths resolve against the session cwd so path rules see /repo/.env, not .env. A ~ path is kept as
// sent (a .ssh / .aws rule still matches it); with no cwd the path is kept as sent.
function resolvePath(p, cwd) {
  if (!p || !cwd || p.startsWith("~")) return p;
  const api = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? win32 : posix;
  return api.resolve(cwd, p);
}

function shellCall(name, input) {
  if (typeof input === "string") return { toolName: "Bash", toolInput: { command: input } };
  const c = isPlainObject(input) ? input.command : undefined;
  if (typeof c === "string") return { toolName: "Bash", toolInput: { command: c } };
  if (Array.isArray(c)) return { toolName: "Bash", toolInput: { command: c.map(String).join(" ") } };
  const command = input === undefined || input === null ? "" : safeJson(input); // keep every byte visible
  return { toolName: "Bash", toolInput: { command }, problem: problemOf(name, "no shell command string in its input") };
}

function writeCall(name, input, cwd) {
  const i = isPlainObject(input) ? input : {};
  const rawPath = firstString(i, PATH_KEYS);
  const file_path = rawPath ? resolvePath(rawPath, cwd) : "";
  const why = [];
  if (!rawPath) why.push("no file path in its input");
  let out;
  if (APPEND.has(name)) out = { toolName: "Edit", toolInput: { file_path, old_string: "", new_string: textOr(input, APPEND_KEYS) } };
  else if (REPLACE.has(name) || i.command === "str_replace") out = { toolName: "Edit", toolInput: { file_path, old_string: firstString(i, OLD_KEYS) ?? "", new_string: textOr(input, NEW_KEYS) } };
  else if (i.command === "insert" || i.command === "append") out = { toolName: "Edit", toolInput: { file_path, old_string: "", new_string: textOr(input, [...NEW_KEYS, ...CONTENT_KEYS]) } };
  else if (i.command === undefined || i.command === "create") out = { toolName: "Write", toolInput: { file_path, content: textOr(input, CONTENT_KEYS) } };
  else {
    out = { toolName: "Write", toolInput: { file_path, content: safeJson(input) } };
    why.push(`unrecognised fs_write command ${JSON.stringify(i.command)}`);
  }
  return why.length ? { ...out, problem: problemOf(name, why.join("; ")) } : out;
}

// Read keeps the native input (several paths stay visible to the gate's JSON subject) plus the first path.
function readCall(input, cwd) {
  const i = isPlainObject(input) ? input : {};
  const paths = [];
  const one = firstString(i, PATH_KEYS);
  if (one) paths.push(one);
  if (Array.isArray(i.paths)) paths.push(...i.paths.filter((p) => typeof p === "string"));
  if (Array.isArray(i.operations)) for (const op of i.operations) if (isPlainObject(op) && typeof op.path === "string") paths.push(op.path);
  return { toolName: "Read", toolInput: { ...i, file_path: paths.length ? resolvePath(paths[0], cwd) : "" } };
}

function fetchCall(name, input) {
  const i = isPlainObject(input) ? input : {};
  const url = firstString(i, ["url", "uri"]);
  const prompt = firstString(i, ["prompt", "search_terms", "query"]);
  const out = { toolName: "WebFetch", toolInput: { url: url ?? "", ...(prompt !== undefined ? { prompt } : {}) } };
  return url ? out : { ...out, problem: problemOf(name, "no URL in its input") };
}

// Sub-agent launches: the agent name(s) and the task; the whole request is the DLP-scanned prompt.
function taskCall(input) {
  const i = isPlainObject(input) ? input : {};
  const subs = isPlainObject(i.content) && Array.isArray(i.content.subagents) ? i.content.subagents.filter(isPlainObject) : [];
  const names = [firstString(i, ["subagent_type", "agent_name", "agentName", "agent", "name"]), ...subs.map((s) => firstString(s, ["agent_name", "agentName", "name"]))].filter(Boolean);
  const description = firstString(i, ["description", "task", "query", "prompt"]) ?? subs.map((s) => firstString(s, ["query", "task", "prompt"])).find(Boolean) ?? "";
  return { toolName: "Task", toolInput: { description, prompt: input === undefined || input === null ? "" : safeJson(input), subagent_type: [...new Set(names)].join(", ") } };
}

function mcpArgs(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "string") return input;
  const v = parseJsonSafe(input, undefined);
  return isPlainObject(v) ? v : { input };
}

// Kiro names an MCP tool by its sanitized internal id `mcp_<server>_<tool>` (hook types page); CLI 2.x used the
// display form `@<server>/<tool>`. With one "_" after the prefix the split is certain; with more, a server tag
// (`@<server>` in tool_tags — V2 harness only) can settle it; otherwise it is ambiguous and flagged.
const SELECTORS = new Set(["@mcp", "@builtin", "@powers"]);
const sanitize = (s) => s.replace(/[^A-Za-z0-9_]/g, "_");
function mcpCall(name, input, tags) {
  const toolInput = mcpArgs(input);
  if (name.startsWith("mcp__")) return { toolName: name, toolInput };
  const bad = (toolName) => ({ toolName, toolInput, problem: problemOf("MCP", `"${name}" does not name a server and tool`) });
  if (name.startsWith("@")) {
    const body = name.slice(1);
    const at = body.indexOf("/");
    return at > 0 && at < body.length - 1 ? { toolName: `mcp__${body.slice(0, at)}__${body.slice(at + 1)}`, toolInput } : bad(`mcp__${body || "unknown"}`);
  }
  const rest = name.slice("mcp_".length);
  for (const t of tags) {
    if (typeof t !== "string" || !t.startsWith("@") || SELECTORS.has(t)) continue;
    const server = sanitize(t.slice(1));
    if (server && rest.startsWith(`${server}_`) && rest.length > server.length + 1) return { toolName: `mcp__${server}__${rest.slice(server.length + 1)}`, toolInput };
  }
  const parts = rest.split("_");
  if (parts.length === 2 && parts[0] && parts[1]) return { toolName: `mcp__${parts[0]}__${parts[1]}`, toolInput };
  const at = rest.indexOf("_");
  if (at > 0 && at < rest.length - 1) {
    return {
      toolName: `mcp__${rest.slice(0, at)}__${rest.slice(at + 1)}`, toolInput,
      problem: `ambiguous MCP tool id "${name}" — Kiro's mcp_<server>_<tool> id cannot be split into server and tool when either contains "_", so server-specific MCP rules may not apply`,
    };
  }
  return bad(`mcp__${rest || "unknown"}`);
}

// `opts.cwd` anchors relative file paths; `opts.tags` is the payload's tool_tags (V2 harness).
function toCanonical(rawName, rawInput, opts) {
  const o = isPlainObject(opts) ? opts : {};
  const cwd = typeof o.cwd === "string" && o.cwd ? o.cwd : null;
  const tags = Array.isArray(o.tags) ? o.tags : [];
  if (typeof rawName !== "string" || rawName === "") {
    const toolName = rawName === undefined || rawName === null || rawName === "" ? "unknown" : String(rawName);
    return { toolName, toolInput: rawInput ?? {}, problem: problemOf("tool", "the tool name is missing or not a string") };
  }
  const name = rawName;
  if (SHELL.has(name)) return shellCall(name, rawInput);
  if (PROCESS.has(name) && isPlainObject(rawInput) && typeof rawInput.command === "string") return { toolName: "Bash", toolInput: { command: rawInput.command } };
  if (WRITE.has(name) || APPEND.has(name) || REPLACE.has(name)) return writeCall(name, rawInput, cwd);
  if (READ.has(name)) return readCall(rawInput, cwd);
  if (FETCH.has(name)) return fetchCall(name, rawInput);
  if (SUBAGENT.has(name)) return taskCall(rawInput);
  if (name.startsWith("mcp_") || /^@[^/]/.test(name)) return mcpCall(name, rawInput, tags);
  return { toolName: name, toolInput: rawInput ?? {} };
}

// Kiro sends Claude-like snake_case fields (hook_event_name, cwd, session_id, tool_name, tool_input, tool_response).
// The prompt of a UserPromptSubmit command action arrives in env USER_PROMPT (hook types page); stdin `prompt`
// (CLI 2.x lineage) wins when present. `env` is a test seam — the hook process's own environment by default.
function parse(hook, payload, env = process.env) {
  const p = isPlainObject(payload) ? payload : {};
  const roots = Array.isArray(p.workspace_roots) ? p.workspace_roots : [];
  const cwd = str(p.cwd) || str(roots[0]) || null;
  const tags = Array.isArray(p.tool_tags) ? p.tool_tags : [];
  const ev = claudeShapedEvent(ID, hook, payload, (n, i) => toCanonical(n, i, { cwd, tags }));
  let prompt = typeof p.prompt === "string" ? p.prompt : typeof p.user_prompt === "string" ? p.user_prompt : null;
  if (prompt === null && hook === "prompt" && env && typeof env === "object" && typeof env.USER_PROMPT === "string") prompt = env.USER_PROMPT;
  const resp = ev.toolResponse;
  return { ...ev, cwd, prompt, isError: ev.isError || (isPlainObject(resp) && resp.success === false) };
}

// ---- render ----------------------------------------------------------------------------------------

function render(hook, result) {
  const r = isPlainObject(result) ? result : {};
  if (hook === "approval") {
    if (r.decision === "allow") return passThrough();
    return dualFormDeny(str(r.reason).trim() || DEFAULT_DENY); // anything that is not an allow is a deny (fail closed)
  }
  if (hook === "prompt" && r.block === true) {
    return { stdout: "", stderr: `${str(r.reason).trim() || DEFAULT_PROMPT_BLOCK}\n`, exitCode: 2 };
  }
  return passThrough();
}

// ---- wiring plan -----------------------------------------------------------------------------------

// "*" is the only multi-tool matcher Kiro documents for JSON hook files (wildcard); a tool subset would depend
// on undocumented matcher syntax, and a matcher Kiro reads differently would silently skip the gate.
const PLAN = Object.freeze([
  { name: "cagis-approval-gate", trigger: "PreToolUse", matcher: "*", hook: "approval", timeout: 30, description: "CAGIS approval gate — every tool call (deny-only)" },
  { name: "cagis-prompt", trigger: "UserPromptSubmit", hook: "prompt", timeout: 15, description: "CAGIS prompt DLP and injection scan" },
  { name: "cagis-usage", trigger: "PostToolUse", matcher: "*", hook: "usage", timeout: 10, description: "CAGIS MCP and sub-agent usage telemetry" },
  { name: "cagis-session-start", trigger: "SessionStart", hook: "inventory", timeout: 30, description: "CAGIS policy-cache sync and signed self-update" },
  { name: "cagis-session-end", trigger: "SessionEnd", hook: "session-end", timeout: 10, description: "CAGIS session cleanup (token vault, chain trail)" },
]);

export function kiroHookPlan(command) {
  return {
    version: VERSION,
    hooks: PLAN.map((h) => ({
      name: h.name, description: h.description, trigger: h.trigger, ...(h.matcher ? { matcher: h.matcher } : {}),
      action: { type: "command", command: command(h.hook) }, timeout: h.timeout, enabled: true,
    })),
  };
}

function wirePlan({ command }) {
  const document = kiroHookPlan(command);
  return { files: [{ path: `~/.kiro/hooks/${KIRO_HOOK_FILE}`, kind: "json" }], hooks: Object.fromEntries(document.hooks.map((h) => [h.trigger, [h]])), document };
}

export function kiroPaths({ home = homedir(), platform = process.platform } = {}) {
  const p = pathApi(platform);
  const dir = p.join(home, ".kiro");
  const hooksDir = p.join(dir, "hooks");
  return { dir, hooksDir, file: p.join(hooksDir, KIRO_HOOK_FILE) };
}

// ---- hook-file entries -----------------------------------------------------------------------------

const entryCommand = (h) => (!isPlainObject(h) ? "" : isPlainObject(h.action) && typeof h.action.command === "string" ? h.action.command : str(h.command));
const isCagisEntry = (h) => isCagisCommand(entryCommand(h));
const isCapture = (h) => /\bhook\s+capture\b/.test(entryCommand(h));
const isGovernance = (h) => isCagisEntry(h) && !isCapture(h); // a capture hook is a debugging aid, not governance
const isGateEntry = (h) => isCagisEntry(h) && ["PreToolUse", "preToolUse"].includes(h.trigger) && /\bhook\s+approval\b|claude-approval-hook-v2\.mjs/.test(entryCommand(h));

// Why Kiro could not load this hooks document as v1, else null.
function docProblem(doc) {
  if (!isPlainObject(doc)) return "is not a JSON object";
  if (doc.version !== undefined && doc.version !== VERSION) return `has version ${JSON.stringify(doc.version)} (Kiro hook files are "${VERSION}")`;
  if (doc.hooks !== undefined && !Array.isArray(doc.hooks)) return `— its "hooks" is not a list`;
  return null;
}

// *.json names in a directory (sorted), cagis.json first when asked. Never throws.
function jsonFiles(dir, listDir = readdirSync, ours = false) {
  let names = [];
  try { const l = listDir(dir); names = Array.isArray(l) ? l.filter((n) => typeof n === "string" && /\.json$/i.test(n)) : []; } catch { names = []; }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return ours ? [KIRO_HOOK_FILE, ...names.filter((n) => n !== KIRO_HOOK_FILE)] : names.filter((n) => n !== KIRO_HOOK_FILE);
}

// ---- filesystem ------------------------------------------------------------------------------------

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

// Write next to the target, then rename over it: Kiro never loads a half-written file (the temp name does not
// end in .json, so Kiro ignores it), and the target is never left truncated.
function atomicWrite(path, text, mode) {
  const tmp = `${path}.cagis-tmp-${process.pid}`;
  try {
    writeFileSync(tmp, text, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup; the original error is what matters */ }
    throw e;
  }
}

function backupOnce(path) {
  const backup = `${path}.pre-cagis.bak`;
  if (!existsSync(backup)) {
    copyFileSync(path, backup);
    try { chmodSync(backup, 0o600); } catch { /* best-effort: Windows ignores modes */ }
  }
  return backup;
}

const modeOf = (path) => { try { return statSync(path).mode & 0o777; } catch { return 0o600; } };
const toText = (doc) => `${JSON.stringify(doc, null, 2)}\n`;

// Merge our hooks into a (validated) cagis.json document without mutating it: the first CAGIS entry's slot
// takes our block, every other CAGIS entry is dropped, the user's entries and top-level keys stay in order.
function mergeDoc(src, ours) {
  const list = Array.isArray(src.hooks) ? src.hooks : [];
  const hooks = [];
  let placed = false;
  for (const h of list) {
    if (!isCagisEntry(h)) { hooks.push(h); continue; }
    if (!placed) { hooks.push(...ours); placed = true; }
  }
  if (!placed) hooks.push(...ours);
  const out = src.version === undefined ? { version: VERSION } : {};
  for (const [k, v] of Object.entries(src)) out[k] = k === "hooks" ? hooks : v;
  if (!("hooks" in out)) out.hooks = hooks;
  return out;
}

// The node runtime of the CAGIS hooks already wired (node form, first found), else null.
function wiredNode(entries, platform) {
  for (const h of entries) {
    if (!isCagisEntry(h)) continue;
    const found = hookCommandPaths(entryCommand(h), platform);
    if (found && found.entry) return found.runtime;
  }
  return null;
}

// ---- install detection -----------------------------------------------------------------------------

// kiro-cli on PATH or at ~/.local/bin/kiro-cli (installation docs); ~/.kiro (Kiro's own config folder); the
// IDE's `kiro` command. The IDE app bundle is only reported (problems), never counted as "installed": it alone
// runs no global hooks, and a machine-wide /Applications path would leak into tests with a throwaway HOME.
function kiroInstall({ home, env, platform, has }) {
  const p = pathApi(platform);
  const cli = detectPresence({ home, exists: has, env, platform }, { paths: [".local/bin/kiro-cli"], bins: ["kiro-cli"] });
  const ideCmd = detectPresence({ home, exists: has, env, platform }, { bins: ["kiro"] });
  const dotKiro = has(p.join(home, ".kiro"));
  const apps = [];
  if (platform === "darwin") apps.push("/Applications/Kiro.app", posix.join(home, "Applications", "Kiro.app"));
  if (platform === "win32") {
    const local = str(env?.LOCALAPPDATA);
    if (local) apps.push(win32.join(local, "Programs", "Kiro"));
    apps.push(win32.join(str(env?.ProgramFiles) || "C:\\Program Files", "Kiro"));
  }
  const app = apps.find((a) => has(a)) || null;
  const installed = cli.installed || dotKiro || ideCmd.installed;
  return { installed, cli: cli.installed, ide: Boolean(app || ideCmd.installed), ideVia: app || ideCmd.via, via: cli.via || (dotKiro ? "~/.kiro" : ideCmd.via) };
}

function notInstalled() {
  const e = new Error("Kiro was not found (no `kiro-cli` or `kiro` on PATH, no ~/.local/bin/kiro-cli, no ~/.kiro) — skipped. Install Kiro CLI, then re-run `cagis install --agent kiro`.");
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

const NO_CLI = "kiro-cli was not found (PATH or ~/.local/bin) — only Kiro CLI V3 loads ~/.kiro/hooks; the Kiro IDE does not, so IDE sessions are NOT governed by this wiring";
const ideNote = (via) => `Kiro IDE (${via}) does not load ~/.kiro/hooks — IDE and Web sessions are not governed (only Kiro CLI V3 sessions are)`;

// ---- wire ------------------------------------------------------------------------------------------

const WIRE_SUMMARY = "gate (deny-only): every Kiro CLI tool call — shell, file writes, MCP, web, sub-agents, reads · prompt DLP · session-start sync · session-end cleanup · MCP / sub-agent usage";

// Wire CAGIS into ~/.kiro/hooks/cagis.json. Throws (writing nothing) when Kiro is not installed (code
// CAGIS_AGENT_NOT_INSTALLED) or when cagis.json exists but Kiro could not load it. Writes only what changed.
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync } = {}) {
  const has = (p) => { try { return exists(p) === true; } catch { return false; } };
  const inst = kiroInstall({ home, env, platform, has });
  if (!inst.installed) throw notInstalled();
  const paths = kiroPaths({ home, platform });
  const p = pathApi(platform);
  const fix = `Fix it (or move it aside), then ${REWIRE}.`;

  const raw = readExisting(paths.file);
  let before = {};
  if (raw !== null && raw.trim() !== "") {
    try { before = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch { throw new Error(`${paths.file} is not valid JSON — left untouched. ${fix}`); }
    const why = docProblem(before);
    if (why) throw new Error(`${paths.file} ${why} — left untouched. ${fix}`);
  }

  // The user's other hook files: stale CAGIS governance hooks there would run a second gate.
  const warnings = [];
  const siblings = [];
  for (const name of jsonFiles(paths.hooksDir)) {
    const path = p.join(paths.hooksDir, name);
    let text;
    try { text = readFileSync(path, "utf8"); } catch { continue; } // unreadable: not ours to touch
    const doc = parseJsonSafe(text, undefined);
    const why = doc === undefined ? "is not valid JSON" : docProblem(doc);
    if (why) {
      if (isCagisCommand(text)) warnings.push(`${path} ${why} — left untouched; if it holds a CAGIS hook, remove it by hand.`);
      continue;
    }
    const list = Array.isArray(doc.hooks) ? doc.hooks : [];
    const kept = list.filter((h) => !isGovernance(h));
    siblings.push({ path, doc, list, kept });
  }

  const ownEntries = Array.isArray(before.hooks) ? before.hooks : [];
  const existing = wiredNode([...ownEntries, ...siblings.flatMap((s) => s.list)], platform);
  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing });
  const command = (hook) => hookCommandLine({ hook, agentId: ID, cliDir: cliDir || p.join(home, ".cagis", "cli"), binaryPath, nodePath: runtime, platform });
  const text = toText(mergeDoc(before, kiroHookPlan(command).hooks));

  const files = [paths.file];
  const ownChanged = raw !== text;
  const backup = `${paths.file}.pre-cagis.bak`;
  if (ownChanged) {
    mkdirSync(paths.hooksDir, { recursive: true });
    if (raw !== null) backupOnce(paths.file);
    atomicWrite(paths.file, text, 0o600);
  }
  let siblingsChanged = false;
  for (const s of siblings) {
    if (s.kept.length === s.list.length) continue;
    const mode = modeOf(s.path);
    backupOnce(s.path);
    atomicWrite(s.path, toText({ ...s.doc, hooks: s.kept }), mode);
    files.push(s.path);
    siblingsChanged = true;
  }

  if (!inst.cli) warnings.push(`${NO_CLI}.`);
  else if (inst.ide) warnings.push(`${ideNote(inst.ideVia)}.`);
  const nextSteps = [
    "Start a new kiro-cli session to load the hooks (Kiro CLI V3 reads ~/.kiro/hooks when a session starts). Needs Kiro CLI V3.",
    "Do not run kiro-cli with --workspace-trust=untrusted: Kiro then runs NO hooks — the CAGIS gate included.",
  ];
  return {
    kiroHome: paths.dir, hooksPath: paths.file, files, changed: ownChanged || siblingsChanged,
    command: command("approval"), commands: Object.fromEntries(PLAN.map((h) => [h.hook, command(h.hook)])),
    warnings, backup: existsSync(backup) ? backup : null, summary: WIRE_SUMMARY, nextSteps,
  };
}

// ---- unwire ----------------------------------------------------------------------------------------

// Remove every CAGIS hook (capture hooks included) from ~/.kiro/hooks/*.json and leave everything else exactly
// as it was. cagis.json is deleted when nothing of the user's is left in it. Never creates a file or a folder.
// Throws, writing nothing, when cagis.json is not a JSON object; another unreadable file is skipped.
function unwire({ home = homedir(), platform = process.platform } = {}) {
  const paths = kiroPaths({ home, platform });
  const p = pathApi(platform);
  const res = { changed: false, removed: 0, files: [], warnings: [] };
  const plans = [];
  for (const name of jsonFiles(paths.hooksDir, readdirSync, true)) {
    const path = p.join(paths.hooksDir, name);
    const ours = name === KIRO_HOOK_FILE;
    const raw = ours ? readExisting(path) : readTextSafe(path);
    if (raw === null || !raw.trim()) continue;
    const doc = parseJsonSafe(raw, undefined);
    if (!isPlainObject(doc)) {
      if (ours) throw new Error(`${path} is not valid JSON — left untouched. Remove the CAGIS hooks (commands containing \`--agent kiro\`) by hand.`);
      if (isCagisCommand(raw)) res.warnings.push(`${path} is not valid JSON — left untouched; remove its CAGIS hooks by hand.`);
      continue;
    }
    if (!Array.isArray(doc.hooks)) continue;
    const kept = doc.hooks.filter((h) => !isCagisEntry(h));
    if (kept.length !== doc.hooks.length) plans.push({ path, ours, doc: { ...doc, hooks: kept }, removed: doc.hooks.length - kept.length });
  }
  for (const pl of plans) {
    const empty = pl.ours && !pl.doc.hooks.length && Object.keys(pl.doc).every((k) => k === "version" || k === "hooks");
    if (empty) rmSync(pl.path);
    else {
      const mode = modeOf(pl.path);
      backupOnce(pl.path);
      atomicWrite(pl.path, toText(pl.doc), mode);
    }
    res.removed += pl.removed;
    res.files.push(pl.path);
    res.changed = true;
  }
  return res;
}

// ---- detect ----------------------------------------------------------------------------------------

// Why a wired command cannot start (the node runtime, cagis-bin.mjs or the binary is gone), else null. Only
// absolute paths are checked: a PATH- or $HOME-relative word is resolved by the shell at run time.
function missingRuntime(cmd, platform, has) {
  const found = hookCommandPaths(cmd, platform);
  if (!found) return null;
  const abs = pathApi(platform).isAbsolute;
  const gone = (x) => typeof x === "string" && abs(x) && !/[$%]/.test(x) && !has(x);
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  return null;
}

function gateProblem(h, platform, has) {
  if (h.enabled === false) return `the CAGIS gate is disabled ("enabled": false) — ${REWIRE}`;
  if (!isPlainObject(h.action) || h.action.type !== "command") return `the CAGIS gate is not a command action — Kiro will not run it as a gate; ${REWIRE}`;
  const m = h.matcher;
  if (!(m === undefined || m === null || m === "" || m === "*")) return `the CAGIS gate's matcher was changed to ${JSON.stringify(m)} — CAGIS cannot confirm it covers every shell, write and MCP tool; ${REWIRE}`;
  const cmd = h.action.command;
  if (/CAGIS_SOURCE=|claude-approval-hook-v2\.mjs/.test(cmd) || !/--agent[\s=]kiro(?=\s|$)/.test(cmd)) return `old CAGIS wiring (no \`--agent kiro\`) — the gate would answer in another agent's format; ${REWIRE}`;
  const gone = missingRuntime(cmd, platform, has);
  return gone ? `wired, but ${gone} — Kiro cannot start the CAGIS gate; ${REWIRE}` : null;
}

function detectKiro({ home, readText, exists, env, platform, listDir }) {
  const has = (p) => { try { return exists(p) === true; } catch { return false; } };
  const inst = kiroInstall({ home, env, platform, has });
  if (!inst.installed) return { installed: false, governed: false, via: null, problems: [], userWired: false };
  const paths = kiroPaths({ home, platform });
  const p = pathApi(platform);
  const read = (f) => { try { const t = readText(f); return typeof t === "string" ? t : ""; } catch { return ""; } };
  const problems = [];
  const gates = [];
  let userWired = false;
  for (const name of jsonFiles(paths.hooksDir, listDir, true)) {
    const file = p.join(paths.hooksDir, name);
    const text = read(file);
    if (!text.trim()) continue;
    const doc = parseJsonSafe(text, undefined);
    const why = doc === undefined ? "is not valid JSON" : docProblem(doc);
    if (why) {
      if (isCagisCommand(text)) problems.push(`${file} ${why} — Kiro cannot load the CAGIS hooks in it; fix it, then ${REWIRE}`);
      continue;
    }
    for (const h of Array.isArray(doc.hooks) ? doc.hooks : []) {
      if (isGovernance(h)) userWired = true;
      if (isGateEntry(h)) gates.push({ h, file });
    }
  }
  const valid = [];
  for (const g of gates) {
    const why = gateProblem(g.h, platform, has);
    if (why) problems.push(`${g.file}: ${why}`);
    else valid.push(g);
  }
  if (!gates.length) problems.push(`no CAGIS gate in ${paths.hooksDir} — run \`cagis install --agent kiro\``);
  if (valid.length > 1) problems.push(`${valid.length} CAGIS gates are wired (${valid.map((g) => g.file).join(", ")}) — every tool call is evaluated once per gate; ${REWIRE} to keep one`);
  if (!inst.cli) problems.push(NO_CLI);
  if (inst.ide) problems.push(ideNote(inst.ideVia));
  return { installed: true, governed: Boolean(inst.cli && valid.length), via: valid.length ? valid[0].file : null, problems, userWired };
}

// Never throws: a failure while reading the machine reports "not governed" with the reason.
function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform, listDir = readdirSync } = {}) {
  try {
    return detectKiro({ home, readText, exists, env, platform, listDir });
  } catch (e) {
    return { installed: false, governed: false, via: null, problems: [`could not inspect Kiro (${e?.message || e})`], userWired: false };
  }
}

// ---- adapter ---------------------------------------------------------------------------------------

export default Object.freeze({
  id: ID,
  label: "Kiro",
  status: "beta",
  caps: Object.freeze({
    approval: Object.freeze({ ask: false, updatedInput: false }), // decision key undocumented; updatedInput must be the full native input
    prompt: Object.freeze({ block: true }),
    output: null, // PostToolUse can only add a reason beside the result — the model still sees the original
  }),
  toCanonical,
  parse,
  render,
  wirePlan,
  wire,
  unwire,
  detect,
  docs: Object.freeze({
    coverage: "Kiro CLI V3 (global ~/.kiro/hooks/cagis.json): PreToolUse gate on every tool call, deny-only (exit 2 + reason) — shell (execute_bash / execute_pwsh), file writes (fs_write / fs_append / str_replace), MCP tools, web_fetch, sub-agents and reads; prompt DLP (UserPromptSubmit, blocks with exit 2); no tool-output DLP; the Kiro IDE and Web are not governed.",
    limits: Object.freeze([
      "deny-only: ask is enforced as deny — Kiro's PreToolUse decision JSON key is undocumented, so CAGIS blocks with exit 2 + the reason on stderr (the documented block); PermissionRequest, which could prompt, is not wired",
      "a kiro-cli run with --workspace-trust=untrusted (CLI 3.11.0+) runs NO hooks — the CAGIS gate is skipped entirely; so does a user who deletes ~/.kiro/hooks/cagis.json or sets \"enabled\": false (`cagis agents` reports both)",
      "Kiro's docs contradict each other on non-zero exits: per the exit-codes reference only exit 2 blocks, so a gate that crashes (exit 1) or times out (30 s; timeout behaviour is undocumented) may let the tool run",
      "only Kiro CLI V3 loads ~/.kiro/hooks — the Kiro IDE and Kiro Web load workspace .kiro/hooks only (repo-controlled), so IDE / Web sessions are NOT governed by `cagis install`",
      "MCP tools arrive as mcp_<server>_<tool>; when the server or tool name contains \"_\" (and no tool_tags name the server) the split is ambiguous and the call is denied (fail closed)",
      "every tool call goes through the gate (matcher \"*\", the only multi-tool matcher Kiro documents for JSON hook files) — reads included (read_file → Read; list_directory / grep_search / file_search keep their names); an org whose default effect is ask must allow read-only tools, because ask is a deny here",
      "V3 built-in tool input schemas are undocumented: path / content / old_str / new_str (and camelCase forms) are read defensively; a write without a recognisable path or a shell call without a command string is denied, and an unknown content key is DLP-scanned as JSON",
      "delete_file, use_aws and other built-ins without a canonical equivalent keep their raw names (the gate scans their whole input at medium risk)",
      "no tool-output DLP: Kiro's PostToolUse cannot replace the tool result the model sees",
      "detokenized input is never re-injected (Kiro's updatedInput must be the complete native input object)",
      "prompt DLP blocks with exit 2, which the exit-codes reference lists as PreToolUse-only — on some Kiro versions a blocked prompt may only show a warning (detections are still reported)",
      "Windows is unverified: hook commands use cmd.exe quoting and Kiro does not document which shell runs hooks",
      "no BYOK / custom base URL in Kiro: the CAGIS LLM gateway cannot see Kiro's model traffic",
    ]),
    minVersion: "Kiro CLI 3.0 (V3 global hooks)",
    capture: 'Save as ~/.kiro/hooks/cagis-capture.json, start a new kiro-cli session, then delete it (capture records stdin only — a prompt Kiro passes in env USER_PROMPT is not captured): {"version":"v1","hooks":[{"name":"cagis-capture-pre","trigger":"PreToolUse","matcher":"*","action":{"type":"command","command":"cagis hook capture --agent kiro --event PreToolUse"}},{"name":"cagis-capture-prompt","trigger":"UserPromptSubmit","action":{"type":"command","command":"cagis hook capture --agent kiro --event UserPromptSubmit"}},{"name":"cagis-capture-post","trigger":"PostToolUse","matcher":"*","action":{"type":"command","command":"cagis hook capture --agent kiro --event PostToolUse"}},{"name":"cagis-capture-start","trigger":"SessionStart","action":{"type":"command","command":"cagis hook capture --agent kiro --event SessionStart"}},{"name":"cagis-capture-end","trigger":"SessionEnd","action":{"type":"command","command":"cagis hook capture --agent kiro --event SessionEnd"}}]}',
  }),
});
