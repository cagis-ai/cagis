// agent-droid.mjs — the Factory Droid adapter (beta). Every rule below was checked against Factory's docs
// (docs.factory.com/reference/hooks-reference and /cli/configuration/hooks-guide, Droid CLI 1.38.0); the sources
// for each fact are in fixtures/agents/droid/README.md.
//
//   • Hook config: ~/.factory/hooks.json, keyed directly by event name (what Droid's own /hooks editor writes).
//     In one directory settings.local.json (under `hooks`) ranks highest, then hooks.json, then settings.json
//     (under `hooks`); a hooks.json event REPLACES the same event in settings.json. A legacy hooks/hooks.json is
//     read only while hooks.json is absent. Levels: org > runtime > folder > project > user; matcher groups
//     concatenate across levels. JSONC comments and a BOM are accepted; a syntax error drops the whole file.
//   • Matchers: `*` / empty / omitted match all; a name made only of [A-Za-z0-9_- |,] is a list of exact names
//     that also accepts the Claude names (Bash→Execute, Write→Create, WebFetch→FetchUrl, Agent→Task,
//     mcp__<s>__<t>→<s>___<t>); anything else is an unanchored JS regex tested against the DROID name only.
//     A group's `commandRegex` narrows which Execute commands it sees.
//   • Hook input always carries the Droid tool name (Execute, Create, Edit, ApplyPatch, FetchUrl, Task, MCP
//     <server>___<tool>), so parse maps it to the canonical name the rules and the server use.
//   • PreToolUse: exit 2 blocks with the stderr reason; permissionDecision "deny" blocks; "allow" SKIPS Droid's
//     own permission prompt; "ask" does NOT force a prompt (it leaves the normal flow in place) — so ask is
//     enforced as deny, and an allow is rendered as no objection. onFailure:"block" makes a crashed or timed-out
//     gate block the tool. updatedInput is merged and re-validated, so CAGIS never sends it.
//   • UserPromptSubmit: decision:"block" (or exit 2) blocks the prompt. PostToolUse cannot replace a tool
//     result, so CAGIS claims no output capability.
//   • Droid exports CLAUDE_PROJECT_DIR too, so the wiring carries `--agent droid`; the sniff (CAGIS's Claude
//     plugin installed into Droid, which runs Claude Code plugins) keys on Droid-only payload values. That plugin
//     is only a partial gate in Droid — its regex matcher reaches Edit and Task alone, and it fails open — so
//     detect() reports it and never counts it as governance.
//
// Imports only Node built-ins and leaf CAGIS modules (adapter-kit, hook-io, apply-patch) — never another adapter
// or agent-registry.mjs. Nothing runs at import time.

import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync, realpathSync, renameSync, rmSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32, posix } from "node:path";
import {
  claudeShapedEvent, dualFormDeny, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, detectPresence,
} from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";
import { readApplyPatch, resolveAgainst } from "./apply-patch.mjs";

const ID = "droid";
// The gate's hook timeout (seconds) — wired into settings.json and the watchdog's budget (caps.approval.timeoutMs).
const GATE_TIMEOUT_SEC = 30;
const LABEL = "Factory Droid";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const REWIRE = "re-run `cagis install --agent droid`";

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const firstStr = (o, keys) => { for (const k of keys) if (typeof o[k] === "string") return o[k]; return null; };

// ---- canonical tools -------------------------------------------------------------------------------

// A native tool's input sent as a JSON-object string is read as that object (MCP-style string arguments).
function nativeInput(input) {
  if (typeof input === "string") {
    const v = parseJsonSafe(input, undefined);
    if (isPlainObject(v)) return v;
  }
  return input;
}

function execute(rawInput) {
  const input = nativeInput(rawInput);
  if (typeof input === "string") return { toolName: "Bash", toolInput: { command: input } };
  if (input === undefined || input === null) return { toolName: "Bash", toolInput: { command: "" }, problem: "this Execute call has no command" };
  const c = isPlainObject(input) ? input.command : undefined;
  if (typeof c === "string") return { toolName: "Bash", toolInput: { command: c } };
  if (Array.isArray(c)) return { toolName: "Bash", toolInput: { command: c.map(String).join(" ") }, problem: "this Execute call's command is a list, not a string — CAGIS cannot tell how Droid will run it" };
  // No recognisable command: keep every byte visible to the rules and DLP, and never auto-allow it.
  return { toolName: "Bash", toolInput: { command: safeJson(input) }, problem: "this Execute call has no command string" };
}

function create(rawInput) {
  const input = nativeInput(rawInput);
  const o = isPlainObject(input) ? input : {};
  const filePath = firstStr(o, ["file_path", "path", "filePath"]);
  const content = typeof o.content === "string" ? o.content : safeJson(input ?? {});
  const out = { toolName: "Write", toolInput: { file_path: filePath ?? "", content } };
  return filePath ? out : { ...out, problem: "could not read the file path of this Create call" };
}

// Edit's input fields are not documented by Factory. CAGIS reads the Claude-style names and close variants, and
// whatever it does not read — a text under another name, a second spelling, any extra field — is added to the
// text DLP and the rules scan, so a replacement can never slip past them under a name CAGIS does not know.
const PATH_KEYS = ["file_path", "path", "filePath"];
const OLD_KEYS = ["old_string", "old_str", "oldString"];
const NEW_KEYS = ["new_string", "new_str", "newString"];
const EDIT_FLAGS = new Set(["replace_all", "replaceAll"]); // Claude's Edit flag: carries no text
const firstKey = (o, keys) => keys.find((k) => typeof o[k] === "string") ?? null;
const unreadKeys = (o, read) => Object.keys(o).filter((k) => !read.includes(k) && !EDIT_FLAGS.has(k));

function editPair(e, alsoRead = []) {
  if (!isPlainObject(e)) return { old_string: "", new_string: safeJson(e) };
  const ok = firstKey(e, OLD_KEYS);
  const nk = firstKey(e, NEW_KEYS);
  // Neither text under a known name: the whole input stays visible to the rules and DLP.
  if (ok === null && nk === null) return { old_string: "", new_string: safeJson(e) };
  const n = nk === null ? "" : e[nk];
  const partial = ok === null || nk === null || unreadKeys(e, [ok, nk, ...alsoRead]).length > 0;
  return { old_string: ok === null ? "" : e[ok], new_string: partial ? `${n}\n${safeJson(e)}` : n };
}

function edit(rawInput) {
  const input = nativeInput(rawInput);
  const o = isPlainObject(input) ? input : {};
  const pathKey = firstKey(o, PATH_KEYS);
  const filePath = pathKey === null ? null : o[pathKey];
  let out;
  if (Array.isArray(o.edits)) {
    const edits = o.edits.map((e) => editPair(e));
    const rest = unreadKeys(o, [pathKey, "edits"]);
    if (rest.length) edits.push({ old_string: "", new_string: safeJson(Object.fromEntries(rest.map((k) => [k, o[k]]))) });
    out = { toolName: "MultiEdit", toolInput: { file_path: filePath ?? "", edits } };
  } else {
    out = { toolName: "Edit", toolInput: { file_path: filePath ?? "", ...editPair(isPlainObject(input) ? input : { input }, [pathKey]) } };
  }
  return filePath ? out : { ...out, problem: "could not read the file path of this Edit call" };
}

// ApplyPatch takes the apply_patch grammar (*** Begin Patch / *** Add|Update|Delete File: …), read by the shared
// reader every adapter uses (apply-patch.mjs): one MultiEdit, one edit per file section, every path (resolved
// against cwd) on its own line. The patch text is the first string of command / patch / input, else the input.
const PATCH_KEYS = ["command", "patch", "input"];
function applyPatch(rawInput, cwd) {
  const input = nativeInput(rawInput);
  const key = isPlainObject(input) ? PATCH_KEYS.find((k) => typeof input[k] === "string") : undefined;
  const text = typeof input === "string" ? input : key ? input[key] : input === undefined || input === null ? "" : safeJson(input);
  const { paths, edits, problems } = readApplyPatch(text, { resolve: resolveAgainst(cwd), agent: "Droid" });
  const out = { toolName: "MultiEdit", toolInput: { file_path: paths.join("\n"), edits } };
  return problems.length ? { ...out, problem: `could not fully read this ApplyPatch: ${problems[0]}` } : out;
}

function fetchUrl(rawInput) {
  const input = nativeInput(rawInput);
  const o = isPlainObject(input) ? input : {};
  const url = firstStr(o, ["url"]);
  const toolInput = { url: url ?? "" };
  if (typeof o.prompt === "string") toolInput.prompt = o.prompt;
  return url ? { toolName: "WebFetch", toolInput } : { toolName: "WebFetch", toolInput, problem: "could not read the URL of this FetchUrl call" };
}

function task(rawInput) {
  const input = nativeInput(rawInput);
  const o = isPlainObject(input) ? input : {};
  return {
    toolName: "Task",
    toolInput: {
      description: str(o.description),
      prompt: typeof o.prompt === "string" ? o.prompt : safeJson(input ?? {}),
      subagent_type: firstStr(o, ["subagent_type", "subagentType"]) ?? "",
    },
  };
}

function read(rawInput) {
  const input = nativeInput(rawInput);
  const o = isPlainObject(input) ? input : {};
  const filePath = firstStr(o, ["file_path", "path"]);
  return { toolName: "Read", toolInput: filePath === null ? input ?? {} : { file_path: filePath } };
}

function mcpInput(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "string") return input;
  const v = parseJsonSafe(input, undefined);
  return isPlainObject(v) ? v : { input };
}

// Droid names an MCP tool <server>___<tool>. Split at the first `___`; a name another split could read
// differently (a second `___`, four or more underscores in a row, `__` inside the server) is mapped but flagged.
const DROID_MCP = /^(.+?)___(.+)$/;
const MCP_SPLIT = /^mcp__.+__.+$/;
function mcp(name, rawInput) {
  const [, server, tool] = name.match(DROID_MCP);
  const out = { toolName: `mcp__${server}__${tool}`, toolInput: mcpInput(rawInput) };
  const ambiguous = name.split("___").length > 2 || /_{4,}/.test(name) || server.includes("__");
  return ambiguous ? { ...out, problem: `ambiguous MCP tool name ${JSON.stringify(name)} — CAGIS cannot tell its server from its tool` } : out;
}

// `cwd` (optional) anchors ApplyPatch's relative paths, so path rules see /repo/.env, not .env.
function toCanonical(rawName, rawInput, cwd = null) {
  const name = typeof rawName === "string" && rawName ? rawName : rawName === undefined || rawName === null || rawName === "" ? "unknown" : String(rawName);
  switch (name) {
    case "Execute": case "Bash": return execute(rawInput);
    case "Create": case "Write": return create(rawInput);
    case "Edit": case "MultiEdit": return edit(rawInput);
    case "ApplyPatch": return applyPatch(rawInput, cwd);
    case "FetchUrl": case "WebFetch": return fetchUrl(rawInput);
    case "Task": case "Agent": return task(rawInput);
    case "Read": return read(rawInput);
    default:
      if (MCP_SPLIT.test(name)) return { toolName: name, toolInput: mcpInput(rawInput) };
      if (!name.startsWith("mcp__") && DROID_MCP.test(name)) return mcp(name, rawInput);
      return { toolName: name, toolInput: rawInput ?? {} };
  }
}

// A Droid payload: a Droid-only permission_mode (Claude Code's are default/plan/acceptEdits/bypassPermissions…),
// or a Droid-only tool name. Catches CAGIS's Claude plugin installed into Droid (its hooks carry no --agent).
// Droid's `server___tool` MCP name is NOT enough on its own (any agent's tool name may contain "___"): it counts only
// next to another Droid signal — Droid's message_id, or a transcript under ~/.factory.
const DROID_MODES = new Set(["off", "spec", "auto-low", "auto-medium", "auto-high"]);
const DROID_ONLY_TOOLS = new Set(["Execute", "Create", "ApplyPatch", "FetchUrl"]);
const FACTORY_TRANSCRIPT = /[\\/]\.factory[\\/]/;
const droidContext = (p) => (typeof p.message_id === "string" && p.message_id !== "") || (typeof p.transcript_path === "string" && FACTORY_TRANSCRIPT.test(p.transcript_path));
function sniff(payload) {
  if (!isPlainObject(payload)) return false;
  if (typeof payload.permission_mode === "string" && DROID_MODES.has(payload.permission_mode)) return true;
  const t = payload.tool_name;
  if (typeof t !== "string") return false;
  return DROID_ONLY_TOOLS.has(t) || (!t.startsWith("mcp__") && DROID_MCP.test(t) && droidContext(payload));
}

function parse(hook, payload) {
  const p = isPlainObject(payload) ? payload : {};
  const cwd = str(p.cwd) || null;
  return claudeShapedEvent(ID, hook, payload, (n, i) => toCanonical(n, i, cwd));
}

// ---- render ----------------------------------------------------------------------------------------

function render(hook, result) {
  const r = isPlainObject(result) ? result : {};
  if (hook === "approval") {
    // An explicit allow would skip Droid's own permission prompt: say nothing, so Droid's permissions still apply.
    if (r.decision === "allow") return passThrough();
    // Anything that is not an allow is a deny (fail closed): exit 2 + stderr AND the JSON deny.
    return dualFormDeny(str(r.reason).trim() || DEFAULT_DENY);
  }
  if (hook === "prompt") {
    if (r.block !== true) return passThrough();
    const reason = str(r.reason).trim() || DEFAULT_PROMPT_BLOCK;
    return { stdout: JSON.stringify({ decision: "block", reason }), stderr: reason + "\n", exitCode: 2 };
  }
  return passThrough(); // output (no capability), usage, session-end, inventory, forensic, capture
}

// ---- matchers + plan -------------------------------------------------------------------------------

// The gate FAILS CLOSED: every tool except the ones CAGIS knows to be read-only (Read, LS, Glob, Grep, WebSearch —
// what Claude Code's gate skips too) or Droid's own UI (TodoWrite, Skill, AskUser, ExitSpecMode). So connector
// tools, GenerateDroid (writes a droid .md), Script, and any tool Droid adds later reach the gate under their raw
// name rather than running unseen. An allow costs one empty-stdout pass-through. (A JS regex: Droid tests it
// against the Droid name only, which is the name every one of these carries.)
export const DROID_UNGATED = Object.freeze(["Read", "LS", "Glob", "Grep", "WebSearch", "TodoWrite", "Skill", "AskUser", "ExitSpecMode"]);
export const DROID_MATCHERS = Object.freeze({
  approval: `^(?!(?:${DROID_UNGATED.join("|")})$).+`,
  usage: "^(Task|Agent|Skill|mcp__.+|.+___.+)$",
});

export function droidHookPlan(command) {
  const h = (hook, timeout, extra = {}) => ({ type: "command", command: command(hook), timeout, ...extra });
  return {
    PreToolUse: [{ matcher: DROID_MATCHERS.approval, hooks: [h("approval", GATE_TIMEOUT_SEC, { onFailure: "block" })] }],
    PostToolUse: [{ matcher: DROID_MATCHERS.usage, hooks: [h("usage", 10)] }],
    UserPromptSubmit: [{ hooks: [h("prompt", 15)] }], // best-effort: a failing DLP hook never blocks the prompt
    SessionStart: [{ hooks: [h("inventory", 15)] }],
    SessionEnd: [{ hooks: [h("session-end", 10)] }],
  };
}

const ALIASES = Object.freeze({ Bash: "Execute", Write: "Create", WebFetch: "FetchUrl", Agent: "Task" });
const EXACT = /^[A-Za-z0-9_\- |,]+$/;
const CLAUDE_MCP = /^mcp__(.+?)__(.+)$/;
// Does a Droid matcher select the tool Droid calls `droidName`?
export function droidMatcherCovers(matcher, droidName) {
  if (matcher === undefined || matcher === null || matcher === "" || matcher === "*") return true;
  if (typeof matcher !== "string") return false;
  if (EXACT.test(matcher)) {
    return matcher.split(/[|,]/).map((s) => s.trim()).filter(Boolean).some((n) => {
      if (n === droidName || ALIASES[n] === droidName) return true;
      const m = n.match(CLAUDE_MCP);
      return Boolean(m) && `${m[1]}___${m[2]}` === droidName;
    });
  }
  try { return new RegExp(matcher).test(droidName); } catch { return false; } // an uncompilable regex drops its group
}

// JSONC as Droid reads it: a BOM and // and /* */ comments outside strings. → {ok, value, comments} | {ok:false,
// comments, error}. The error names a position only — never the file's text (settings.json may hold API keys).
export function parseJsonc(text) {
  const s = String(text ?? "").replace(/^\uFEFF/, "");
  let out = "";
  let comments = false;
  let inStr = false;
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (inStr) {
      if (c === "\\") { out += c + (s[i + 1] ?? ""); i += 2; continue; }
      if (c === '"') inStr = false;
      out += c; i++; continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "/" && s[i + 1] === "/") { comments = true; const nl = s.indexOf("\n", i); i = nl === -1 ? s.length : nl; continue; }
    if (c === "/" && s[i + 1] === "*") {
      comments = true;
      const end = s.indexOf("*/", i + 2);
      if (end === -1) return { ok: false, comments, error: "an unterminated /* comment" };
      out += " "; i = end + 2; continue;
    }
    out += c; i++;
  }
  if (!out.trim()) return { ok: true, value: undefined, comments };
  try {
    return { ok: true, value: JSON.parse(out), comments };
  } catch (e) {
    const msg = String(e?.message || "");
    const lc = msg.match(/line (\d+) column (\d+)/);
    const pos = msg.match(/position (\d+)/);
    return { ok: false, comments, error: lc ? `line ${lc[1]} column ${lc[2]}` : pos ? `position ${pos[1]}` : "a syntax error" };
  }
}

// ---- paths -----------------------------------------------------------------------------------------

export function droidPaths({ home = homedir(), platform = process.platform } = {}) {
  const pj = platform === "win32" ? win32.join : posix.join;
  const dir = pj(home, ".factory");
  return { dir, hooks: pj(dir, "hooks.json"), legacyHooks: pj(dir, "hooks", "hooks.json"), settings: pj(dir, "settings.json"), local: pj(dir, "settings.local.json") };
}

// Droid's org-managed settings file on this machine (remote org settings are not visible locally).
// CAGIS_DROID_MANAGED_SETTINGS (an absolute path) points CAGIS elsewhere — test isolation, a staged policy.
export function droidManagedSettingsPath({ platform = process.platform, env = process.env } = {}) {
  const p = platform === "win32" ? win32 : posix;
  const override = str(env?.CAGIS_DROID_MANAGED_SETTINGS).trim();
  if (override && p.isAbsolute(override)) return override;
  if (platform === "win32") return win32.join(str(env?.ProgramFiles) || "C:\\Program Files", "Factory", "settings.json");
  if (platform === "darwin") return "/Library/Application Support/Factory/settings.json";
  return "/etc/factory/settings.json";
}

const installedAt = ({ home, exists, env, platform }) => detectPresence({ home, exists, env, platform }, { paths: [".factory"], bins: ["droid"] });

// ---- wiring ----------------------------------------------------------------------------------------

const isCagisHandler = (h) => isPlainObject(h) && isCagisCommand(h.command);
const groupsOf = (v) => (Array.isArray(v) ? v : []);
const handlersOf = (g) => (isPlainObject(g) && Array.isArray(g.hooks) ? g.hooks : []);

function wirePlan({ command }) {
  return { files: [{ path: "~/.factory/hooks.json", kind: "json" }], hooks: droidHookPlan(command) };
}

function notInstalled(paths) {
  const e = new Error(`${LABEL} was not found (no \`droid\` on PATH, no ${paths.dir}) — skipped. Install Droid, then ${REWIRE}.`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || "error"}) — left untouched.`);
  }
}

const where = (r) => (r.error ? ` (${r.error})` : "");

// A Droid hooks file CAGIS may rewrite → its object ({} when empty). Throws, naming the file, when rewriting it
// would lose something or Droid would not read it: invalid JSON, comments, not an object, a planned event that is
// not an array.
function hooksFileForWrite(text, path, events) {
  if (text === null || !text.trim()) return {};
  const r = parseJsonc(text);
  if (!r.ok) throw new Error(`${path} is not valid JSON${where(r)} — left untouched. Fix it (or move it aside), then ${REWIRE}.`);
  if (r.comments) throw new Error(`${path} contains comments, which CAGIS would lose by rewriting it — left untouched. Remove them (or add the CAGIS hooks by hand), then ${REWIRE}.`);
  if (r.value === undefined) return {};
  if (!isPlainObject(r.value)) throw new Error(`${path} is not a JSON object — left untouched. Fix it, then ${REWIRE}.`);
  for (const ev of events) {
    if (r.value[ev] !== undefined && !Array.isArray(r.value[ev])) throw new Error(`${path}: the ${ev} value must be an array of matcher groups — left untouched. Fix it, then ${REWIRE}.`);
  }
  return r.value;
}

// Read-only JSONC (settings files, the org file): → {value|null, problem|null}. Missing or empty → null.
function readJsonc(text, path) {
  if (!text || !text.trim()) return { value: null, problem: null };
  const r = parseJsonc(text);
  if (!r.ok) return { value: null, problem: `${path} is not valid JSON${where(r)} — Droid loads no hooks from it` };
  return { value: isPlainObject(r.value) ? r.value : null, problem: null };
}
const hooksKey = (v) => (isPlainObject(v) && isPlainObject(v.hooks) ? v.hooks : null);

// A boolean setting read from settings files: any org file that sets it true wins; otherwise the first user file
// (highest precedence first) that sets it decides. `get(value)` → true | false | undefined. → the deciding
// file's label when the setting is on, else null.
function settingOn(orgs, users, get) {
  const org = orgs.find(([v]) => get(v) === true);
  if (org) return org[1];
  const user = users.find(([v]) => typeof get(v) === "boolean");
  return user && get(user[0]) === true ? user[1] : null;
}
const sandboxOn = (orgs, users) => settingOn(orgs, users, (v) => (isPlainObject(v) && isPlainObject(v.sandbox) ? v.sandbox.enabled : undefined));

// CAGIS's own Claude Code plugin enabled in Droid (enabledPlugins "cagis@<marketplace>": true) → { key, file } | null.
function cagisPluginOn(orgs, users) {
  const plugins = (v) => (isPlainObject(v) && isPlainObject(v.enabledPlugins) ? v.enabledPlugins : {});
  const keys = [...new Set([...orgs, ...users].flatMap(([v]) => Object.keys(plugins(v))))].filter((k) => /^cagis@./.test(k));
  for (const key of keys) {
    const file = settingOn(orgs, users, (v) => plugins(v)[key]);
    if (file) return { key, file };
  }
  return null;
}

// Groups without CAGIS handlers (a group CAGIS emptied is dropped).
function withoutCagis(groups) {
  const out = [];
  let removed = 0;
  for (const g of groups) {
    const handlers = handlersOf(g);
    const theirs = handlers.filter((h) => !isCagisHandler(h));
    removed += handlers.length - theirs.length;
    if (theirs.length === handlers.length) out.push(g);
    else if (theirs.length) out.push({ ...g, hooks: theirs });
  }
  return { groups: out, removed };
}

// Merge the plan into a hooks.json object without mutating it. Per planned event: the FIRST group made only of
// CAGIS handlers is replaced in place, later pure-CAGIS groups are dropped, CAGIS handlers are removed from groups
// the user shares with them, and ours is appended when there was none. Every other key keeps its place.
function mergeDroidHooks(base, plan) {
  const out = { ...base };
  for (const [event, ours] of Object.entries(plan)) {
    const merged = [];
    let placed = false;
    for (const g of groupsOf(base[event])) {
      const handlers = handlersOf(g);
      const theirs = handlers.filter((h) => !isCagisHandler(h));
      if (theirs.length === handlers.length) { merged.push(g); continue; }
      if (theirs.length) { merged.push({ ...g, hooks: theirs }); continue; }
      if (!placed) { merged.push(...ours); placed = true; }
    }
    if (!placed) merged.push(...ours);
    out[event] = merged;
  }
  return out;
}

// The node runtime of the CAGIS hooks already wired (node form, first found), else null.
function wiredNode(file, platform) {
  for (const groups of Object.values(file)) {
    for (const g of groupsOf(groups)) {
      for (const h of handlersOf(g)) {
        if (!isCagisHandler(h)) continue;
        const paths = hookCommandPaths(h.command, platform);
        if (paths && paths.entry) return paths.runtime;
      }
    }
  }
  return null;
}

// Write `text` to `path` atomically (a temp file in the same directory, then rename), mode 0600. A symlinked
// hooks.json (dotfile managers) is written through, so the link survives.
function writeAtomic(path, text) {
  let target = path;
  try { target = realpathSync(path); } catch { target = path; } // absent (or a dangling link): write the path itself
  const tmp = `${target}.cagis-${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw new Error(`could not write ${path} (${e?.code || "error"}) — the original is unchanged.`);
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

const WIRE_SUMMARY = "gate (deny-only, fails closed): every tool except Droid's read-only and UI tools — Execute (shell), Create / Edit / ApplyPatch (files), FetchUrl, Task, MCP + connector tools, GenerateDroid, new tools · prompt DLP · session start/end · usage";

// Wire CAGIS into ~/.factory/hooks.json. Throws, writing nothing, when Droid is not installed (code
// CAGIS_AGENT_NOT_INSTALLED — ~/.factory is never created then) or when the file cannot be rewritten safely.
// Writes only when the merged text differs; backs the original up ONCE to hooks.json.pre-cagis.bak.
function wire(ctx = {}) {
  const { home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists } = ctx;
  const paths = droidPaths({ home, platform });
  if (!installedAt({ home, exists, env, platform }).installed) throw notInstalled(paths);
  const events = Object.keys(droidHookPlan(() => ""));
  const warnings = [];

  const raw = readExisting(paths.hooks);
  let base;
  if (raw === null) {
    const legacy = readExisting(paths.legacyHooks);
    base = hooksFileForWrite(legacy, paths.legacyHooks, events);
    if (legacy !== null) warnings.push(`started ${paths.hooks} from your legacy ${paths.legacyHooks} — Droid reads the legacy file only while hooks.json is absent, so it is no longer read (it was left in place).`);
  } else {
    base = hooksFileForWrite(raw, paths.hooks, events);
  }

  // A hooks.json event replaces the same event in settings.json: copy the user's own hooks for each event CAGIS is
  // about to define there, so they keep running. settings.json itself is never modified.
  const settings = readJsonc(readTextSafe(paths.settings), paths.settings);
  if (settings.problem) warnings.push(`${settings.problem}; nothing was copied from it.`);
  const carried = [];
  const sHooks = hooksKey(settings.value) || {};
  for (const ev of events) {
    if (base[ev] !== undefined || !Array.isArray(sHooks[ev])) continue;
    const { groups } = withoutCagis(sHooks[ev]);
    if (groups.length) { base = { ...base, [ev]: groups }; carried.push(ev); }
  }
  if (carried.length) warnings.push(`copied your ${carried.join(", ")} hook(s) from ${paths.settings} into ${paths.hooks} — a hooks.json event replaces the same event in settings.json, so they keep running (settings.json was not changed).`);

  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing: wiredNode(base, platform) });
  const command = (hook) => hookCommandLine({ hook, agentId: ID, cliDir: cliDir || join(home, ".cagis", "cli"), binaryPath, nodePath: runtime, platform });
  const merged = mergeDroidHooks(base, droidHookPlan(command));
  const text = JSON.stringify(merged, null, 2) + "\n";
  const changed = raw !== text;
  if (changed) {
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    if (raw !== null) backupOnce(paths.hooks);
    writeAtomic(paths.hooks, text);
  }

  const local = readJsonc(readTextSafe(paths.local), paths.local);
  if (local.problem) warnings.push(`${local.problem}.`);
  const lHooks = hooksKey(local.value) || {};
  const shadow = events.filter((ev) => Array.isArray(lHooks[ev]));
  if (shadow.length) warnings.push(`${paths.local} defines its own ${shadow.join(", ")} hooks — it ranks above hooks.json and may replace the CAGIS hooks there; move them into ${paths.hooks}.`);
  const off = [[lHooks.hooksDisabled, paths.local], [merged.hooksDisabled, paths.hooks], [sHooks.hooksDisabled, paths.settings]].find(([v]) => typeof v === "boolean");
  if (off && off[0] === true) warnings.push(`Droid hooks are turned off (hooksDisabled: true in ${off[1]}) — CAGIS left that setting alone; set it to false so the CAGIS gate runs.`);
  const managedPath = ctx.managedSettingsPath ?? droidManagedSettingsPath({ platform, env });
  const org = readJsonc(readTextSafe(managedPath), managedPath);
  if (org.problem) warnings.push(`${org.problem}.`);
  if (org.value?.allowManagedHooksOnly === true) warnings.push(`${managedPath} sets allowManagedHooksOnly: true — Droid ignores user hooks, including these; deploy the CAGIS hooks in the org-managed settings instead.`);
  if (hooksKey(org.value)?.hooksDisabled === true) warnings.push(`${managedPath} sets hooksDisabled: true — Droid runs no hooks at all.`);
  const sandbox = sandboxOn([[org.value, managedPath]], [[local.value, paths.local], [settings.value, paths.settings]]);
  if (sandbox) warnings.push(`Droid's sandbox is on (sandbox.enabled in ${sandbox}) — it wraps hook commands too, so the CAGIS gate may not reach your CAGIS server (it then decides offline and blocks what policy.json does not allow) or keep its state in ~/.cagis; allow both in the sandbox's network and filesystem settings.`);

  const backup = paths.hooks + ".pre-cagis.bak";
  return {
    files: [paths.hooks], changed, backup: existsSync(backup) ? backup : null, warnings, summary: WIRE_SUMMARY,
    nextSteps: [
      "Droid reloads hooks live — new and running sessions pick up the CAGIS hooks; check with /hooks in Droid.",
      `For enforcement users cannot switch off, deploy the same hooks in the org-managed settings (${managedPath}, or Factory's remote org settings) with allowManagedHooksOnly: true — otherwise hooksDisabled: true in a repository's settings or a \`--settings\` file turns user-level hooks off.`,
    ],
    hooksPath: paths.hooks,
    commands: Object.fromEntries(["approval", "prompt", "usage", "inventory", "session-end"].map((h) => [h, command(h)])),
  };
}

// An event map without its CAGIS handlers (an event CAGIS emptied is dropped; every other key keeps its place).
function eventsWithoutCagis(events) {
  const out = {};
  let removed = 0;
  for (const [key, value] of Object.entries(events)) {
    if (!Array.isArray(value)) { out[key] = value; continue; }
    const { groups, removed: n } = withoutCagis(value);
    removed += n;
    if (n && !groups.length) continue;
    out[key] = n ? groups : value;
  }
  return { out, removed };
}

const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Remove every CAGIS handler (any event, any form CAGIS has written) from every user-level file Droid reads hooks
// from — hooks.json, the legacy hooks/hooks.json, settings.local.json and settings.json (under `hooks`) — so
// detect().userWired is false afterwards and the self-update re-wire does not undo the unwire. Everything else is
// left as it was, except: the settings.json hooks wire copied into hooks.json are dropped again when still
// identical (a hooks.json event replaces settings.json's, so later edits there would be ignored); a copy that
// changed is kept and named in `warnings`. Never creates a file. Every file is checked BEFORE any is written:
// one that holds CAGIS handlers but cannot be rewritten safely (invalid JSON, comments) stops the unwire with
// nothing changed. Each rewritten file is backed up once to <file>.pre-cagis.bak.
function unwire({ home = homedir(), platform = process.platform } = {}) {
  const paths = droidPaths({ home, platform });
  const none = { changed: false, removed: 0, files: [] };
  const byHand = "Nothing was changed. Remove the CAGIS entries (commands containing `--agent droid`) by hand.";
  const plans = [];
  let fromHooks = null;
  for (const { path, keyed, ours } of [
    { path: paths.hooks, keyed: false, ours: true }, // the file wire writes: always refuse what cannot be read
    { path: paths.legacyHooks, keyed: false },
    { path: paths.local, keyed: true },
    { path: paths.settings, keyed: true },
  ]) {
    const raw = readExisting(path);
    if (raw === null || !raw.trim()) continue;
    const r = parseJsonc(raw);
    // Droid loads no hooks from an invalid file; refuse only when it visibly holds a CAGIS command.
    if (!r.ok || !isPlainObject(r.value)) {
      if (ours || isCagisCommand(raw)) throw new Error(`${path} is not ${r.ok ? "a JSON object" : `valid JSON${where(r)}`} — left untouched. ${byHand}`);
      continue;
    }
    const events = keyed ? hooksKey(r.value) : r.value;
    if (!events) continue;
    const { out, removed } = eventsWithoutCagis(events);
    if (!removed) continue;
    if (r.comments) throw new Error(`${path} contains comments, which CAGIS would lose by rewriting it — left untouched. ${byHand}`);
    const plan = { path, keyed, base: r.value, events: out, removed };
    if (path === paths.hooks) fromHooks = plan;
    plans.push(plan);
  }
  if (!plans.length) return none;

  const warnings = [];
  if (fromHooks) {
    const sPlan = plans.find((p) => p.path === paths.settings);
    const sEvents = sPlan ? sPlan.events : hooksKey(readJsonc(readTextSafe(paths.settings), paths.settings).value) || {};
    const changedCopies = [];
    for (const ev of Object.keys(droidHookPlan(() => ""))) {
      if (!Array.isArray(fromHooks.events[ev]) || !Array.isArray(sEvents[ev])) continue;
      if (deepEqual(fromHooks.events[ev], withoutCagis(sEvents[ev]).groups)) delete fromHooks.events[ev];
      else changedCopies.push(ev);
    }
    if (changedCopies.length) warnings.push(`${paths.hooks} still defines ${changedCopies.join(", ")}, which replaces the same event in ${paths.settings} (cagis install may have copied those hooks there) — later edits to them in settings.json are ignored; merge them by hand.`);
  }
  for (const p of plans) {
    backupOnce(p.path);
    writeAtomic(p.path, JSON.stringify(p.keyed ? { ...p.base, hooks: p.events } : p.events, null, 2) + "\n");
  }
  return { changed: true, removed: plans.reduce((n, p) => n + p.removed, 0), files: plans.map((p) => p.path), warnings };
}

// ---- detect ----------------------------------------------------------------------------------------

const APPROVAL_CMD = /\bhook\s+approval\b|claude-approval-hook-v2\.mjs/;
const FOR_DROID = /--agent[\s=]droid(?:\s|$)/;
const isGate = (h) => isCagisHandler(h) && h.type === "command" && APPROVAL_CMD.test(h.command);
const narrowed = (g) => typeof g.commandRegex === "string" && g.commandRegex !== "";
const SAMPLE_MCP = "server___tool";
const OTHER_GATED = ["Create", "Edit", "ApplyPatch", "FetchUrl", "Task", "GenerateDroid"];
const SAMPLE_UNLISTED = "NewDroidTool"; // stands for connector tools and tools Droid adds later

// Why a wired gate's command cannot start (a node upgrade removed the wired node, ~/.cagis/cli was deleted, the
// cagis binary moved), else null. Only absolute paths are checked.
function missingRuntime(handler, platform, has) {
  const found = hookCommandPaths(handler.command, platform);
  if (!found) return null;
  const abs = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  const gone = (p) => typeof p === "string" && abs(p) && !/[$%]/.test(p) && !has(p);
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  return null;
}

// The CAGIS gate in one source's PreToolUse groups → { gate (governs Execute) | null, found, problems }.
function gateIn(groups, label) {
  const gates = [];
  for (const group of groupsOf(groups)) for (const handler of handlersOf(group)) if (isGate(handler)) gates.push({ group, handler });
  if (!gates.length) return { gate: null, found: false, problems: [] };
  const mine = gates.filter((x) => FOR_DROID.test(x.handler.command));
  if (!mine.length) return { gate: null, found: true, problems: [`${label}: the CAGIS gate is not wired for Droid (no \`--agent droid\`), so Droid gets another agent's answer format — ${REWIRE}`] };
  const covering = mine.filter((x) => droidMatcherCovers(x.group.matcher, "Execute"));
  if (!covering.length) return { gate: null, found: true, problems: [`${label}: the CAGIS gate does not cover Execute (matcher ${JSON.stringify(mine[0].group.matcher ?? "")}) — ${REWIRE}`] };
  const whole = covering.filter((x) => !narrowed(x.group));
  if (!whole.length) return { gate: null, found: true, problems: [`${label}: the CAGIS gate's group has a commandRegex, so it sees only some Execute commands — ${REWIRE}`] };
  const gate = whole[0];
  const problems = [];
  const missing = OTHER_GATED.filter((t) => !mine.some((x) => droidMatcherCovers(x.group.matcher, t)));
  if (!mine.some((x) => droidMatcherCovers(x.group.matcher, SAMPLE_MCP))) missing.push("MCP tools");
  if (!mine.some((x) => droidMatcherCovers(x.group.matcher, SAMPLE_UNLISTED))) missing.push("connector tools and tools Droid adds later");
  if (missing.length) problems.push(`${label}: not gated: ${missing.join(", ")} — ${REWIRE}`);
  if (gate.handler.onFailure !== "block") problems.push(`${label}: the CAGIS gate has no onFailure: "block" — if it crashes or times out Droid runs the tool anyway; ${REWIRE}`);
  return { gate, found: true, problems };
}

function holdsCagis(events) {
  return isPlainObject(events) && Object.values(events).some((groups) => groupsOf(groups).some((g) => handlersOf(g).some(isCagisHandler)));
}

function inspect(ctx) {
  const { home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform } = ctx;
  const presence = installedAt({ home, exists, env, platform });
  if (!presence.installed) return { installed: false, governed: false, via: null, problems: [], userWired: false };
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  const has = (p) => { try { return exists(p) === true; } catch { return false; } };
  const paths = droidPaths({ home, platform });
  const managedPath = ctx.managedSettingsPath ?? droidManagedSettingsPath({ platform, env });
  const problems = [];
  const load = (path) => { const r = readJsonc(read(path), path); if (r.problem) problems.push(r.problem); return r.value; };

  const org = load(managedPath);
  const orgHooks = hooksKey(org);
  const hooksJsonExists = has(paths.hooks);
  const hPath = hooksJsonExists || !has(paths.legacyHooks) ? paths.hooks : paths.legacyHooks;
  const H = load(hPath);
  const settings = load(paths.settings);
  const local = load(paths.local);
  const S = hooksKey(settings);
  const L = hooksKey(local);

  // The user level: settings.local.json > hooks.json > settings.json, per event (a settings.local.json event is
  // assumed to replace hooks.json's — undocumented — which can only under-report governance).
  const layers = [{ label: paths.local, events: L }, { label: hPath, events: H }, { label: paths.settings, events: S }];
  const off = layers.find((l) => isPlainObject(l.events) && typeof l.events.hooksDisabled === "boolean");
  const userOff = off?.events.hooksDisabled === true;
  if (userOff) problems.push(`Droid hooks are turned off: hooksDisabled is true in ${off.label} — set it to false so the CAGIS gate runs`);
  const orgLabel = `org-managed settings (${managedPath})`;
  const orgOff = orgHooks?.hooksDisabled === true;
  if (orgOff) problems.push(`${orgLabel} sets hooksDisabled: true — Droid runs no hooks at all`);
  const managedOnly = org?.allowManagedHooksOnly === true;

  let governing = null;
  let wired = null;
  const consider = (label, groups, managed) => {
    const { gate, found, problems: notes } = gateIn(groups, label);
    if (found) wired = wired || label;
    if (!gate) { problems.push(...notes); return; }
    const gone = missingRuntime(gate.handler, platform, has);
    if (gone) { problems.push(`${label}: wired, but ${gone} — Droid cannot start the CAGIS gate; ${REWIRE}`, ...notes); return; }
    if (!managed && managedOnly) problems.push(`${label}: ${managedPath} sets allowManagedHooksOnly: true — Droid ignores user hooks; deploy the CAGIS hooks in the org-managed settings`);
    else if (managed || !userOff) governing = governing || label;
    problems.push(...notes);
  };
  if (orgHooks) consider(orgLabel, orgHooks.PreToolUse, true);
  const idx = layers.findIndex((l) => isPlainObject(l.events) && Array.isArray(l.events.PreToolUse));
  if (idx !== -1) {
    const top = layers[idx];
    consider(top.label, top.events.PreToolUse, false);
    if (wired !== top.label) {
      const lower = layers.slice(idx + 1).find((l) => isPlainObject(l.events) && gateIn(l.events.PreToolUse, l.label).found);
      if (lower) { wired = wired || lower.label; problems.push(`the CAGIS gate in ${lower.label} is replaced by the PreToolUse hooks in ${top.label} — ${REWIRE}`); }
    }
  }
  if (!wired) problems.push(`no CAGIS gate in ${paths.hooks} — run \`cagis install --agent droid\``);
  // CAGIS's Claude Code plugin in Droid: Droid tests its PreToolUse matcher (a regex) against Droid names, so it
  // reaches only Edit and Task, with no onFailure: "block". Never counted as governance; always reported.
  const plugin = cagisPluginOn([[org, managedPath]], [[local, paths.local], [settings, paths.settings]]);
  if (plugin && governing) {
    problems.push(`CAGIS's Claude Code plugin is also enabled in Droid (${plugin.file}): it runs a second, partial gate on Edit and Task — turn it off with enabledPlugins "${plugin.key}": false in ${plugin.file}`);
  } else if (plugin) {
    problems.push(`CAGIS's Claude Code plugin is enabled in Droid (${plugin.file}), but there its hooks gate only Edit and Task — Execute, Create, ApplyPatch, FetchUrl and MCP calls run ungated — and fail open; run \`cagis install --agent droid\``);
  }
  // A legacy hooks/hooks.json shadowed by hooks.json still counts for userWired (Droid ignores it, so its own
  // parse problems are not reported).
  const legacy = hooksJsonExists ? readJsonc(read(paths.legacyHooks), paths.legacyHooks).value : null;
  return {
    installed: true, governed: Boolean(governing) && !orgOff, via: governing || wired || presence.via, problems,
    userWired: [H, legacy, S, L].some(holdsCagis),
  };
}

// Is Droid installed, and does a CAGIS gate it will actually run cover it? Never throws.
function detect(ctx = {}) {
  try {
    return inspect(isPlainObject(ctx) ? ctx : {});
  } catch (e) {
    return { installed: false, governed: false, via: null, problems: [`could not inspect ${LABEL}'s hook settings (${e?.code || e?.name || "error"}) — governance unknown`], userWired: false };
  }
}

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    // channel both: exit 2 or a JSON deny blocks; onFailure block is wired.
    approval: Object.freeze({ ask: false, updatedInput: false, channel: "both", timeoutMs: GATE_TIMEOUT_SEC * 1000, readOnly: Object.freeze(["Read", "LS", "Glob", "Grep"]) }), // Droid's ask does not force a prompt; ask is enforced as deny
    prompt: Object.freeze({ block: true }),
    output: null, // PostToolUse cannot replace a tool result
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
    coverage: `PreToolUse gate (deny-only) on every tool except ${DROID_UNGATED.join(", ")} — Execute (shell), Create / Edit / ApplyPatch (files), FetchUrl, Task, MCP and connector tools, GenerateDroid, Script and tools Droid adds later; ask is enforced as deny, and an allow defers to Droid's own permission prompts; prompt DLP (UserPromptSubmit); no tool-output DLP.`,
    limits: Object.freeze([
      "ask is enforced as deny — Droid's permissionDecision \"ask\" leaves its normal permission flow in place rather than forcing a prompt",
      "an allow is not an override: CAGIS answers it with no output, so Droid's own permission prompts (auto-low / medium / high) still apply",
      "user-level hooks can be switched off from a higher level — hooksDisabled: true in a repository's .factory settings or in a `--settings` file passed to droid / droid exec (the highest level that sets it wins); for enforcement deploy the hooks in the org-managed settings with allowManagedHooksOnly: true (only an org hooksDisabled stops org hooks)",
      "interactive Droid asks for folder trust and runs no hooks — CAGIS's included — until the folder is trusted; `droid exec` does not ask, and runs a repository's own project hooks (and hooks of plugins the project enables) without trust",
      `not gated: ${DROID_UNGATED.join(", ")} (read-only, or Droid's own UI). Every other tool reaches the gate, so a tool CAGIS has no canonical name for — GenerateDroid, Script, connector tools (their hook names are not documented), tools Droid adds later — is judged under its raw name at medium risk, and an org policy that asks for medium-risk tools denies it on Droid; tool calls inside a Script are gated again as themselves (Droid 1.26.0+)`,
      "tool calls made inside a Task subagent's session are not documented to reach PreToolUse (Factory documents only SessionStart and SubagentStop there): only the Task launch itself is known to be gated — limit subagents' tools, or deny Task, where that matters",
      "another hook's updatedInput is applied after CAGIS approves: Droid merges every hook's updatedInput in configuration order whatever the decision, so a project or plugin hook can rewrite an Execute command CAGIS already approved, and CAGIS never sees the result — deploy CAGIS as org-managed hooks with allowManagedHooksOnly: true",
      "with Droid's sandbox on (sandbox.enabled), hook commands run inside it: the CAGIS gate may not reach the CAGIS server (it then decides offline, blocking what policy.json does not allow) or keep its state in ~/.cagis (chain trail, vault) — allow both in the sandbox settings; cagis install warns when the sandbox is on",
      "CAGIS's Claude Code plugin installed into Droid (Droid runs Claude Code plugins) is not enough: Droid tests its PreToolUse matcher, a regex, against Droid names, so it gates only Edit and Task — Execute, Create, ApplyPatch, FetchUrl and MCP calls run ungated — and it fails open (no onFailure: \"block\"); run `cagis install --agent droid` (detect reports the plugin)",
      "no tool-output DLP: Droid's PostToolUse cannot replace a tool result",
      "detokenized input is never re-injected (no updatedInput — Droid merges and re-validates it)",
      "the input fields of Edit, ApplyPatch, FetchUrl and Task are not documented by Factory: CAGIS reads the Claude-style names and close variants, adds every Edit field it does not read to the text DLP and the rules scan, and never auto-allows a call whose command, path or patch it cannot read",
      "a multi-file ApplyPatch is ONE MultiEdit (one audit row) whose file_path lists every path on its own line",
      "the MCP tool name in hook input is not documented: CAGIS accepts both <server>___<tool> and mcp__<server>__<tool>",
      "detect reads ~/.factory and the local org-managed settings file only: Factory's remote org settings and a repository's project hooks are invisible to it",
      "how ~/.factory/settings.local.json combines with hooks.json is not documented: detect treats a PreToolUse there as replacing the CAGIS gate",
      "calls Droid rejects before hooks run (invalid input, its own permission denials) never reach CAGIS and are not audited",
    ]),
    minVersion: "1.26.0",
    capture: 'Add to ~/.factory/hooks.json (Droid reloads it live): {"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"cagis hook capture --agent droid --event PreToolUse"}]}],"PostToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"cagis hook capture --agent droid --event PostToolUse"}]}],"UserPromptSubmit":[{"hooks":[{"type":"command","command":"cagis hook capture --agent droid --event UserPromptSubmit"}]}],"SessionStart":[{"hooks":[{"type":"command","command":"cagis hook capture --agent droid --event SessionStart"}]}]}',
  }),
});
