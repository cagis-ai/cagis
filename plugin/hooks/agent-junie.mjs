// agent-junie.mjs — the JetBrains Junie CLI adapter (beta). Contract from the Junie CLI docs (hooks, configuration,
// environment variables — pages dated 2026-12-15) and the verified research (long-tail.verify.json); the facts and
// their sources are listed in fixtures/agents/junie/README.md.
//
//   toCanonical  Bash / powershell → Bash {command} (unknown fields appended as JSON so DLP scans them); Write /
//                Edit / Read → the Claude names with their inputs normalised (relative paths resolved against the
//                payload cwd, else the hook's working directory — Junie's tool events carry no cwd; content under
//                an unknown field name is kept as JSON so DLP still scans it); apply_patch → MultiEdit, one edit per
//                file section of a `*** Begin Patch` body OR a unified diff (the format is undocumented — both are
//                read, and every header either reading could take is a path: an extra path only tightens; fields
//                next to the patch are scanned); Junie's MCP name mcp_<server>_<tool> → mcp__<server>__<tool>
//                (server told apart via Junie's mcp.json files), mcp__<server>__<tool> passes through (JSON-string
//                args parsed); anything else keeps its raw name and input. A call it cannot fully read (no
//                command, no file path, no file header, a path-bearing field next to a patch, unreadable MCP args,
//                an MCP name it cannot split) carries a `problem` — the gate then never auto-allows it.
//   render       approval: Junie reads a TOP-LEVEL {decision, reason} and drops Claude's hookSpecificOutput, and exit 2
//                blocks regardless of stdout → deny = exit 2 + reason on stderr + {"decision":"deny","reason"};
//                allow = "{}" (no decision: Junie's own permission flow is left exactly as the user set it). prompt:
//                block → {"decision":"block","reason"}. output: hookSpecificOutput.updatedToolOutput AND
//                updatedMCPToolOutput (render is not told which kind of tool ran) + additionalContext.
//   wire         <JUNIE_HOME or ~/.junie>/config.json only: SessionStart (inventory), UserPromptSubmit (prompt),
//                PreToolUse (the gate — NO matcher, so every tool whatever Junie names its MCP tools, with
//                blockOnError + strictJsonOutput so a crashed / timed-out / garbled gate blocks), PostToolUse
//                (output), SessionEnd (session-end). Never PermissionRequest: exit 0 there AUTO-APPROVES.
//   unwire       removes only CAGIS handlers (every event, every form CAGIS has written); the user's stay.
//   detect       installed = Junie CLI evidence (an existing JUNIE_HOME, the launcher's data dir, or `junie` on PATH —
//                never a bare ~/.junie, which the IDE plugin creates too); governed = a sync "command" CAGIS gate
//                with --agent junie covering Bash whose runtime still exists, in a config Junie will load. Other
//                PreToolUse / extension hooks that could rewrite a checked call are reported.
// Pure module: nothing runs at import time; imports only node built-ins and core helpers (never the registry).

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, realpathSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { win32, posix, dirname } from "node:path";
import { claudeShapedEvent, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, detectPresence } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";

const ID = "junie";
// The gate's hook timeout (seconds) — wired into the hooks file and the watchdog's budget (caps.approval.timeoutMs).
const GATE_TIMEOUT_SEC = 30;
const LABEL = "JetBrains Junie";
const REWIRE = "`cagis install --agent junie`";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const WITHHELD = "[CAGIS DLP: tool output withheld]";

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const rawText = (v) => (typeof v === "string" ? v : v === undefined || v === null ? "" : safeJson(v));
const pathApi = (platform) => (platform === "win32" ? win32 : posix);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// ---- canonical tools -------------------------------------------------------------------------------

const SHELL_TOOLS = new Set(["bash", "powershell", "pwsh"]);
const PATH_KEYS = ["file_path", "filePath", "path"];
const PATH_CONTROL = /[\x00-\x1f\x7f\u0085\u2028\u2029]/;
const WS = "\\s\\u0085";
const TRIM = new RegExp(`^[${WS}]+|[${WS}]+$`, "g");
const trimAll = (s) => s.replace(TRIM, "");

// A relative path is resolved against the payload's cwd when that is absolute (POSIX or Windows); otherwise it
// is kept as written (an anchored allow rule then does not match it — stricter, never looser).
function resolvePath(p, cwd) {
  if (!p || typeof cwd !== "string") return p;
  const api = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? win32 : posix;
  return api.isAbsolute(cwd) ? api.resolve(cwd, p) : p;
}

// The fields of `input` not consumed, as JSON — content under a field name CAGIS does not know, or a known field
// with a non-string value (an array of lines, an object), is scanned, never dropped. `used` = keys whose STRING
// value was taken; `flags` = { key: typeof } — a documented flag WITH its documented type carries no content.
function restJson(input, used, flags = {}) {
  const isFlag = (k, v) => hasOwn(flags, k) && typeof v === flags[k];
  const rest = Object.fromEntries(Object.entries(input).filter(([k, v]) => !used.includes(k) && !isFlag(k, v)));
  return Object.keys(rest).length ? safeJson(rest) : "";
}
// The first of `keys` holding a string → { key, value }, else { key: null, value: null }.
function pick(input, keys) {
  const key = keys.find((k) => typeof input[k] === "string") ?? null;
  return { key, value: key === null ? null : input[key] };
}

function withPath(toolName, toolInput, rawPath) {
  if (rawPath === null || !trimAll(rawPath)) return { toolName, toolInput, problem: `the ${toolName} call names no file path` };
  if (PATH_CONTROL.test(rawPath)) return { toolName, toolInput, problem: `the ${toolName} file path contains a control character` };
  return { toolName, toolInput };
}

// The documented Bash input is { command, run_in_background, timeout } (hooks doc, PreToolUse example). Any other
// field (an env, a working dir, content) is appended to the command on its own line as JSON, so the rules and DLP
// see it — never looser than the command alone (an anchored allow rule then no longer matches).
const SHELL_FLAGS = { run_in_background: "boolean", timeout: "number" };
function shellCall(input) {
  if (typeof input === "string") return { toolName: "Bash", toolInput: { command: input } };
  if (isPlainObject(input)) {
    const c = input.command;
    const cmd = typeof c === "string" ? c : Array.isArray(c) && c.every((x) => typeof x === "string") ? c.join(" ") : null;
    if (cmd !== null) {
      const hasDescription = typeof input.description === "string";
      const rest = restJson(input, hasDescription ? ["command", "description"] : ["command"], SHELL_FLAGS);
      const description = hasDescription ? { description: input.description } : {};
      return { toolName: "Bash", toolInput: { command: rest ? `${cmd}\n${rest}` : cmd, ...description } };
    }
  }
  // No readable command: keep every byte visible to the rules and DLP, and say so.
  return { toolName: "Bash", toolInput: { command: rawText(input) }, problem: "the shell call carries no command string" };
}

function writeCall(input, cwd) {
  if (!isPlainObject(input)) return { toolName: "Write", toolInput: { file_path: "", content: rawText(input) }, problem: "the Write call names no file path" };
  const p = pick(input, PATH_KEYS);
  const c = pick(input, ["content"]);
  const content = [c.value ?? "", restJson(input, [p.key, c.key])].filter(Boolean).join("\n");
  return withPath("Write", { file_path: resolvePath(p.value ?? "", cwd), content }, p.value);
}

const EDIT_FLAGS = { replace_all: "boolean", replaceAll: "boolean" };
function editCall(input, cwd) {
  if (!isPlainObject(input)) return { toolName: "Edit", toolInput: { file_path: "", old_string: "", new_string: rawText(input) }, problem: "the Edit call names no file path" };
  const p = pick(input, PATH_KEYS);
  const o = pick(input, ["old_string", "oldString"]);
  const n = pick(input, ["new_string", "newString"]);
  const newString = [n.value ?? "", restJson(input, [p.key, o.key, n.key], EDIT_FLAGS)].filter(Boolean).join("\n");
  return withPath("Edit", { file_path: resolvePath(p.value ?? "", cwd), old_string: o.value ?? "", new_string: newString }, p.value);
}

// Read never carries a problem (it does not mutate); without a path its raw input is kept whole for the scan.
function readCall(input, cwd) {
  if (!isPlainObject(input)) return { toolName: "Read", toolInput: input ?? {} };
  const p = pick(input, PATH_KEYS);
  if (p.key === null) return { toolName: "Read", toolInput: input };
  const out = Object.fromEntries(Object.entries(input).filter(([k]) => k !== p.key));
  out.file_path = resolvePath(p.value, cwd);
  return { toolName: "Read", toolInput: out };
}

// -- apply_patch --------------------------------------------------------------------------------------
// `*** Begin Patch` bodies, read as a SUPERSET of Codex's grammar: any line that trims to something shaped like
// `*** Add|Update|Delete File: p` or `*** Move to: p` (any case or spacing, any indentation) names a file.
const V4A_FILE = /^\*{2,}\s*(?:add|delete|update)\s*file\s*:(.*)$/i;
const V4A_MOVE = /^\*{2,}\s*move\s*to\s*:(.*)$/i;
const V4A_FENCE = /^\*\*\* (?:Begin|End) Patch$/;

function newParse() {
  return { paths: [], sections: [], problems: [], covered: new Set() };
}
function addPath(out, p) {
  if (!trimAll(p)) out.problems.push("a file header names no path");
  else if (PATH_CONTROL.test(p)) out.problems.push("a file path contains a control character");
  out.paths.push(p);
}

function parseV4A(lines) {
  const out = newParse();
  let cur = null;
  lines.forEach((line, i) => {
    const t = trimAll(line);
    const file = t.match(V4A_FILE);
    const move = file ? null : t.match(V4A_MOVE);
    if (file || move) {
      addPath(out, trimAll((file || move)[1]));
      if (file) { cur = []; out.sections.push(cur); }
    } else if (V4A_FENCE.test(t)) {
      out.covered.add(i);
      if (t.endsWith("End Patch")) cur = null;
      return;
    }
    if (cur) { cur.push(line); out.covered.add(i); }
  });
  return out;
}

// Unified diffs: a `--- a` line directly followed by `+++ b` is a file header anywhere (even where a strict
// reader would count it as hunk content — superset), as are `diff --git`, `rename|copy from|to` and `Index:`.
// git's a/ b/ prefixes are stripped when the pair uses them; /dev/null is not a file. A lone `--- x` (a removed
// "-- x" SQL comment line) is content.
const DEV_NULL = "/dev/null";
const GIT_PATHS = /^a\/(.+) b\/(.+)$/;
const MOVED = /^(?:rename|copy) (?:from|to) (.*)$/;
function headerPath(raw, out) {
  let p = raw.split("\t")[0]; // a timestamp follows a tab
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    p = p.slice(1, -1);
    if (p.includes("\\")) out.problems.push("a quoted path uses escapes CAGIS does not decode");
  }
  return p;
}

function parseUnified(lines) {
  const out = newParse();
  let cur = null;
  const open = (extra = {}) => { cur = { lines: [], named: false, paired: false, ...extra }; out.sections.push(cur); };
  const take = (i) => { cur.lines.push(lines[i]); out.covered.add(i); };
  const closeGit = () => {
    if (!cur || cur.git === undefined || cur.named) return;
    const m = cur.git.match(GIT_PATHS);
    if (!m) { out.problems.push('could not read the file paths of a "diff --git" header'); return; }
    addPath(out, m[1]);
    addPath(out, m[2]);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      closeGit();
      open({ git: line.slice("diff --git ".length) });
      take(i);
      continue;
    }
    if (line.startsWith("--- ") && i + 1 < lines.length && lines[i + 1].startsWith("+++ ")) {
      if (!cur || cur.paired) { closeGit(); open(); }
      const a = headerPath(line.slice(4), out);
      const b = headerPath(lines[i + 1].slice(4), out);
      const git = (a === DEV_NULL || a.startsWith("a/")) && (b === DEV_NULL || b.startsWith("b/"));
      for (const p of [a, b]) if (p !== DEV_NULL) addPath(out, git ? p.slice(2) : p);
      cur.named = true;
      cur.paired = true;
      take(i);
      take(++i);
      continue;
    }
    const moved = line.match(MOVED);
    if (moved && cur && cur.git !== undefined) {
      addPath(out, moved[1]);
      cur.named = true;
      take(i);
      continue;
    }
    if (line.startsWith("Index: ")) {
      closeGit();
      open();
      addPath(out, trimAll(line.slice("Index: ".length)));
      cur.named = true;
      take(i);
      continue;
    }
    if (cur) take(i);
  }
  closeGit();
  out.sections = out.sections.map((s) => s.lines);
  return out;
}

// The patch text and everything around it. Junie documents only "the raw `patch` input"; `input` / `command` are
// read too (other agents' names). Every OTHER field is returned as JSON to be scanned (never dropped), and two
// kinds of sibling are flagged — the gate then never auto-allows the call: a second patch body (which one does
// Junie apply?) and a field that can change what the patch's relative paths mean (a working dir, a target path).
const PATCH_KEYS = ["patch", "input", "command"];
const PATH_FIELD = /^(?:work_?dir|cwd|dir|directory|root|base_?(?:dir|path)?|paths?|file_?paths?|files?|target(?:_?(?:dir|path))?)$/i;
function patchInput(input) {
  if (typeof input === "string") return { text: input, rest: "", problems: [] };
  const bodies = isPlainObject(input) ? PATCH_KEYS.filter((k) => typeof input[k] === "string") : [];
  if (!bodies.length) return { text: rawText(input), rest: "", problems: [] };
  const problems = [];
  if (bodies.length > 1) problems.push(`more than one patch body (${bodies.join(", ")}) — CAGIS cannot tell which one Junie applies`);
  const pathKey = Object.keys(input).find((k) => k !== bodies[0] && PATH_FIELD.test(k));
  if (pathKey !== undefined) problems.push(`a ${JSON.stringify(pathKey)} field next to the patch can change what its paths mean`);
  return { text: input[bodies[0]], rest: restJson(input, [bodies[0]]), problems };
}

function applyPatchCall(input, cwd) {
  const { text, rest, problems: inputProblems } = patchInput(input);
  const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const v4a = parseV4A(lines);
  const uni = parseUnified(lines);
  const problems = [...inputProblems, ...v4a.problems, ...uni.problems];
  const raw = [...v4a.paths, ...uni.paths];
  if (!raw.length && trimAll(text)) problems.push("no file header (*** Add/Update/Delete File: <path>, or a ---/+++ diff header) in the patch text");
  const paths = [...new Set(raw.filter((p) => trimAll(p)).map((p) => resolvePath(p, cwd)))];
  const strip = (s) => { const c = [...s]; while (c.length > 1 && c[c.length - 1] === "") c.pop(); return c.join("\n"); };
  const edits = [...v4a.sections, ...uni.sections].map((s) => ({ old_string: "", new_string: strip(s) }));
  // Text outside every file section (a preamble, stray lines) is scanned too.
  const leftover = lines.filter((l, i) => !v4a.covered.has(i) && !uni.covered.has(i) && trimAll(l)).join("\n");
  if (!edits.length) edits.push({ old_string: "", new_string: text });
  else if (leftover) edits.push({ old_string: "", new_string: leftover });
  if (rest) edits.push({ old_string: "", new_string: rest }); // the fields next to the patch body
  const out = { toolName: "MultiEdit", toolInput: { file_path: paths.join("\n"), edits } };
  return problems.length ? { ...out, problem: `could not fully read this apply_patch: ${problems[0]}` } : out;
}

// -- MCP ----------------------------------------------------------------------------------------------
// Junie names an MCP tool `mcp_<server>_<tool>` (the --allowed-tools form, CLI parameters page); CAGIS rules are
// keyed on `mcp__<server>__<tool>`. Single underscores do not say where the server ends, so the split uses the
// MCP servers configured for Junie; a name that splits only one way needs none. Anything else is flagged (the
// gate then never auto-allows it) — with the best-guess canonical name, so an `mcp__.*` rule still applies.
// Claude's own `mcp__<server>__<tool>` form passes through, in case Junie reports that one.
const MCP_NAME = /^mcp__(.+?)__(.+)$/;
function mcpCall(name, input, problems = []) {
  const out = [...problems];
  let args;
  if (input === undefined || input === null) args = {};
  else if (isPlainObject(input)) args = input;
  else {
    const v = typeof input === "string" ? parseJsonSafe(input, undefined) : undefined;
    if (isPlainObject(v)) args = v;
    else { args = { input }; out.push("the MCP arguments are not a JSON object"); }
  }
  return out.length ? { toolName: name, toolInput: args, problem: out[0] } : { toolName: name, toolInput: args };
}

// `servers` = a list of configured server names, or a function returning one (read lazily — only for an MCP call).
function serverNames(servers) {
  let list;
  try { list = typeof servers === "function" ? servers() : servers; } catch { list = null; }
  return Array.isArray(list) ? [...new Set(list.filter((s) => typeof s === "string" && s))] : [];
}

function junieMcpCall(name, input, servers) {
  const rest = name.slice("mcp_".length);
  const known = serverNames(servers).filter((s) => rest.startsWith(s + "_") && rest.length > s.length + 1).sort((a, b) => b.length - a.length);
  const canon = (server) => `mcp__${server}__${rest.slice(server.length + 1)}`;
  if (known.length === 1) return mcpCall(canon(known[0]), input);
  if (known.length > 1) return mcpCall(canon(known[0]), input, [`ambiguous MCP tool name ${name} (it fits the configured MCP servers ${known.map((s) => JSON.stringify(s)).join(" and ")})`]);
  const i = rest.indexOf("_");
  if (i <= 0 || i === rest.length - 1) return mcpCall(name, input, [`ambiguous MCP tool name ${JSON.stringify(name)} (expected mcp_<server>_<tool>)`]);
  const server = rest.slice(0, i);
  if (!rest.slice(i + 1).includes("_")) return mcpCall(canon(server), input);
  return mcpCall(canon(server), input, [`cannot tell the MCP server from the tool in ${name} (no MCP server configured for Junie fits it, and it splits more than one way)`]);
}

// `cwd` (optional, absolute) anchors relative file paths, so path rules see /repo/.env, not .env. `mcpServers`
// (optional: a list or a function returning one) = the MCP server names configured for Junie.
function toCanonical(rawName, rawInput, cwd = null, opts = {}) {
  const name = typeof rawName === "string" && rawName ? rawName : rawName === undefined || rawName === null || rawName === "" ? "unknown" : String(rawName);
  const lower = name.toLowerCase();
  if (SHELL_TOOLS.has(lower)) return shellCall(rawInput);
  if (lower === "write") return writeCall(rawInput, cwd);
  if (lower === "edit") return editCall(rawInput, cwd);
  if (lower === "read") return readCall(rawInput, cwd);
  if (lower === "apply_patch") return applyPatchCall(rawInput, cwd);
  if (name.startsWith("mcp__")) return mcpCall(name, rawInput, MCP_NAME.test(name) ? [] : ["ambiguous MCP tool name (expected mcp__<server>__<tool>)"]);
  if (name.startsWith("mcp_")) return junieMcpCall(name, rawInput, isPlainObject(opts) ? opts.mcpServers : null);
  return { toolName: name, toolInput: rawInput ?? {} };
}

// The MCP server names Junie is configured with: the `mcpServers` keys of <Junie home>/mcp/mcp.json, the
// JetBrains-shared ~/.jetbrains/mcp/mcp.json and, given the project dir `base`, <base>/.junie/mcp/mcp.json.
// Best-effort: an unreadable or invalid file contributes nothing (a name that then splits more than one way is
// flagged, never guessed silently).
export function junieMcpServers({ home = homedir(), env = process.env, platform = process.platform, base = null, readText = readTextSafe } = {}) {
  const p = pathApi(platform);
  const files = [p.join(juniePaths({ home, env, platform }).dir, "mcp", "mcp.json"), p.join(home, ".jetbrains", "mcp", "mcp.json")];
  if (typeof base === "string" && p.isAbsolute(base)) files.push(p.join(base, ".junie", "mcp", "mcp.json"));
  const names = [];
  for (const f of files) {
    let text = null;
    try { text = readText(f); } catch { /* deliberate: an unreadable file names no server */ }
    const obj = typeof text === "string" ? parseJsonSafe(text.replace(/^\uFEFF/, ""), null) : null;
    if (isPlainObject(obj) && isPlainObject(obj.mcpServers)) names.push(...Object.keys(obj.mcpServers));
  }
  return [...new Set(names)];
}

// ---- parse -----------------------------------------------------------------------------------------

// Junie documents session_id / cwd / project_path only on SessionStart, UserPromptSubmit and ModelResolve — its
// tool events carry none. Without a session id the core keys the session on the cwd, else the hook's own working
// directory — the same key on every event of a run, SessionEnd included.
const cwdOf = (p) => [p.cwd, p.project_path].find((v) => typeof v === "string" && v.trim()) ?? null;
const ownCwd = () => { try { return process.cwd(); } catch { return null; } }; // throws if the dir was deleted

function parse(hook, payload) {
  const p = isPlainObject(payload) ? payload : {};
  const cwd = cwdOf(p);
  // Relative paths are anchored on the payload cwd when Junie sends one, else on the hook's working directory:
  // Junie runs hooks through `sh -c`, which inherits Junie's own (ASSUMED to be the dir it was started in — the
  // dir its relative paths are relative to; see the fixtures README). An anchored path rule then still fires.
  const base = cwd ?? ownCwd();
  let servers = null;
  const mcpServers = () => (servers ??= junieMcpServers({ base }));
  const ev = claudeShapedEvent(ID, hook, { ...p, cwd: cwd ?? undefined }, (n, i) => toCanonical(n, i, base, { mcpServers }));
  return { ...ev, raw: payload };
}

// ---- render ----------------------------------------------------------------------------------------

const json = (o) => ({ stdout: JSON.stringify(o), stderr: "", exitCode: 0 });

function render(hook, result) {
  const r = isPlainObject(result) ? result : {};
  if (hook === "approval") {
    if (r.decision === "allow") return { stdout: "{}", stderr: "", exitCode: 0 };
    // Anything that is not an allow is a deny (fail closed): exit 2 blocks whatever stdout says.
    const reason = str(r.reason).trim() || DEFAULT_DENY;
    return { stdout: JSON.stringify({ decision: "deny", reason }), stderr: reason + "\n", exitCode: 2 };
  }
  if (hook === "prompt") return r.block === true ? json({ decision: "block", reason: str(r.reason).trim() || DEFAULT_PROMPT_BLOCK }) : passThrough();
  if (hook === "output") {
    const out = { hookEventName: "PostToolUse" };
    if (typeof r.redactedText === "string") {
      const text = r.redactedText.trim() ? r.redactedText : WITHHELD;
      out.updatedToolOutput = text;
      out.updatedMCPToolOutput = text;
    }
    const notice = str(r.notice).trim();
    if (notice) out.additionalContext = notice;
    return Object.keys(out).length > 1 ? json({ hookSpecificOutput: out }) : passThrough();
  }
  return passThrough();
}

// ---- paths + install detection ---------------------------------------------------------------------

// JUNIE_HOME (non-blank) relocates ~/.junie; config.json is the user config Junie loads by default.
export function juniePaths({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const p = pathApi(platform);
  const override = str(env?.JUNIE_HOME).trim();
  const dir = override ? p.resolve(override) : p.join(home, ".junie");
  return { dir, config: p.join(dir, "config.json") };
}

// The managed launcher's data dir (installed versions + update archives): JUNIE_DATA, default ~/.local/share/junie.
function launcherDataDir({ home, env, platform }) {
  const pa = pathApi(platform);
  const override = str(env?.JUNIE_DATA).trim();
  return override ? pa.resolve(override) : pa.join(home, ".local", "share", "junie");
}

// Installed = Junie CLI evidence only: an explicit JUNIE_HOME that exists ("Home directory for Junie CLI"), the
// launcher's data dir, or `junie` on PATH. A bare ~/.junie is NOT: the JetBrains Junie IDE plugin creates it too
// (Tools | Junie | MCP Settings saves ~/.junie/mcp/mcp.json) and runs no hooks — `ideOnly` then says so.
function junieInstalled({ home, env, platform, exists }) {
  const has = (p) => { try { return Boolean(exists(p)); } catch { return false; } };
  const pa = pathApi(platform);
  const override = str(env?.JUNIE_HOME).trim();
  if (override && has(pa.resolve(override))) return { installed: true, via: pa.resolve(override) };
  const data = launcherDataDir({ home, env, platform });
  if (has(data)) return { installed: true, via: data };
  const onPath = detectPresence({ home, exists, env: env || {}, platform }, { bins: ["junie"] });
  if (onPath.installed) return onPath;
  return { installed: false, via: null, ideOnly: has(juniePaths({ home, env, platform }).dir) };
}

const defaultLocationsOff = (env) => /^(?:false|0|no|off)$/i.test(str(env?.JUNIE_CONFIG_DEFAULT_LOCATIONS).trim());

// ---- the wiring plan + config validation -----------------------------------------------------------

// The hooks CAGIS adds. The gate has NO matcher (every tool — the MCP tool name format is undocumented, and a
// regex that missed it would be a silent bypass), blockOnError (a crash, timeout, launch error or other exit
// blocks the tool) and strictJsonOutput (garbled stdout is a failure, not context). The other hooks are
// best-effort and never block. PermissionRequest is deliberately absent: exit 0 there auto-approves.
export function junieHookPlan(command) {
  return {
    SessionStart: [{ hooks: [{ type: "command", command: command("inventory"), timeout: 10 }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: command("prompt"), timeout: 15 }] }],
    PreToolUse: [{ hooks: [{ type: "command", command: command("approval"), timeout: GATE_TIMEOUT_SEC, blockOnError: true, strictJsonOutput: true }] }],
    PostToolUse: [{ hooks: [{ type: "command", command: command("output"), timeout: 30 }] }],
    SessionEnd: [{ hooks: [{ type: "command", command: command("session-end") }] }],
  };
}

// What Junie needs to read the hooks (entries {matcher?, when?, hooks:[…], id?}; handlers {type, command, …}).
// A file that breaks this is refused rather than written into: a hook added to it might never run.
function configProblems(obj) {
  if (!isPlainObject(obj)) return ["the top level must be a JSON object"];
  if (obj.hooks === undefined) return [];
  if (!isPlainObject(obj.hooks)) return ['"hooks" must be an object'];
  const out = [];
  for (const [event, entries] of Object.entries(obj.hooks)) {
    if (!Array.isArray(entries)) { out.push(`hooks.${event} must be an array`); continue; }
    entries.forEach((e, i) => {
      const where = `hooks.${event}[${i}]`;
      if (!isPlainObject(e)) { out.push(`${where} must be an object`); return; }
      if (e.matcher !== undefined && e.matcher !== null && typeof e.matcher !== "string") out.push(`${where}.matcher must be a string`);
      if (!Array.isArray(e.hooks)) { out.push(`${where}.hooks must be an array`); return; }
      e.hooks.forEach((h, j) => {
        const w = `${where}.hooks[${j}]`;
        if (!isPlainObject(h)) out.push(`${w} must be an object`);
        else if (typeof h.type !== "string") out.push(`${w}: "type" must be a string`);
        else if (h.type === "command" && typeof h.command !== "string") out.push(`${w}: "command" must be a string`);
      });
    });
  }
  return out;
}

// ---- merge -----------------------------------------------------------------------------------------

const isCagisHandler = (h) => isPlainObject(h) && isCagisCommand(h.command);

// Drop every CAGIS handler from a list of entries → { entries, removed }. An entry left with no handler goes;
// an entry shared with the user keeps the user's handlers and every other key (matcher, when, id).
function stripCagis(entries) {
  const out = [];
  let removed = 0;
  for (const e of entries) {
    const hs = isPlainObject(e) && Array.isArray(e.hooks) ? e.hooks : null;
    if (!hs) { out.push(e); continue; }
    const theirs = hs.filter((h) => !isCagisHandler(h));
    removed += hs.length - theirs.length;
    if (theirs.length === hs.length) out.push(e);
    else if (theirs.length) out.push({ ...e, hooks: theirs });
  }
  return { entries: out, removed };
}

// Our entries for one planned event: the FIRST entry made only of CAGIS handlers is replaced in place, later ones
// are dropped, CAGIS handlers are removed from entries shared with the user, and ours is appended if none was.
function placeOurs(entries, ours) {
  const out = [];
  let placed = false;
  for (const e of entries) {
    const hs = isPlainObject(e) && Array.isArray(e.hooks) ? e.hooks : [];
    if (!hs.some(isCagisHandler)) { out.push(e); continue; }
    const theirs = hs.filter((h) => !isCagisHandler(h));
    if (theirs.length) { out.push({ ...e, hooks: theirs }); continue; }
    if (!placed) { out.push(...ours); placed = true; }
  }
  if (!placed) out.push(...ours);
  return out;
}

// Merge the plan into a (validated) config object without mutating it. Every top-level key and its order are
// kept; events keep their order (new ones are appended); CAGIS handlers on events CAGIS no longer wires (an older
// PermissionRequest gate, a capture hook) are removed. Built from entries, never by assignment, so an event
// named "__proto__" stays an ordinary key.
export function mergeJunieHooks(obj, plan) {
  const src = isPlainObject(obj) ? obj : {};
  const pairs = [];
  for (const [event, entries] of Object.entries(isPlainObject(src.hooks) ? src.hooks : {})) {
    if (hasOwn(plan, event) || !Array.isArray(entries)) { pairs.push([event, entries]); continue; }
    const r = stripCagis(entries);
    if (!r.removed) pairs.push([event, entries]);
    else if (r.entries.length) pairs.push([event, r.entries]);
  }
  for (const [event, ours] of Object.entries(plan)) {
    const at = pairs.findIndex(([e]) => e === event);
    const merged = placeOurs(at === -1 || !Array.isArray(pairs[at][1]) ? [] : pairs[at][1], ours);
    if (at === -1) pairs.push([event, merged]);
    else pairs[at] = [event, merged];
  }
  return { ...src, hooks: Object.fromEntries(pairs) };
}

// ---- filesystem ------------------------------------------------------------------------------------

const IDE_ONLY = (dir) => `only ${dir} was found, which the JetBrains Junie IDE plugin also creates (its MCP settings) — the IDE plugin runs no hooks, so it is not governed`;

function notInstalled({ home, env, platform }, ideOnly) {
  const paths = juniePaths({ home, env, platform });
  const why = ideOnly ? `; ${IDE_ONLY(paths.dir)}` : "";
  const e = new Error(`${LABEL} CLI was not found (no \`junie\` on PATH, no launcher data dir ${launcherDataDir({ home, env, platform })}, no JUNIE_HOME)${why} — skipped. Install the Junie CLI, then re-run ${REWIRE}.`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched. Fix it, then re-run ${REWIRE}.`);
  }
}

// config.json can hold BYOK API keys: write it 0600, atomically (temp file + rename, so Junie's live reload never
// reads half a file), and through a symlink (a dotfiles-managed config stays a link).
function writeConfig(path, text) {
  let target = path;
  try { target = realpathSync(path); } catch { /* not there yet: write the path itself */ }
  const tmp = `${target}.cagis-${process.pid}-${Date.now().toString(36)}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* deliberate: the temp file may never have been created */ }
    throw new Error(`could not write ${path} (${e?.code || e?.message || e}) — left untouched. Check the permissions of ${dirname(target)}, then re-run ${REWIRE}.`);
  }
}

// The original, once: never overwritten by a later wire (it is the user's pre-CAGIS config). 0600 like the file.
function backupOnce(path, raw) {
  const backup = path + ".pre-cagis.bak";
  if (raw === null || existsSync(backup)) return;
  try { writeFileSync(backup, raw, { mode: 0o600, flag: "wx" }); } catch (e) {
    throw new Error(`could not write ${backup} (${e?.code || e?.message || e}) — ${path} left untouched.`);
  }
}

function parseConfig(raw, path) {
  try { return JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${path} is not valid JSON — left untouched. Fix it (or move it aside), then re-run ${REWIRE}.`);
  }
}

// The node runtime of the CAGIS hooks already in the config (node form, first one found), else null.
function wiredNode(cfg, platform) {
  const events = isPlainObject(cfg) && isPlainObject(cfg.hooks) ? cfg.hooks : {};
  for (const entries of Object.values(events)) {
    for (const e of Array.isArray(entries) ? entries : []) {
      for (const h of isPlainObject(e) && Array.isArray(e.hooks) ? e.hooks : []) {
        if (!isCagisHandler(h)) continue;
        const found = hookCommandPaths(h.command, platform);
        if (found && found.entry) return found.runtime;
      }
    }
  }
  return null;
}

function wirePlan({ command }) {
  return { files: [{ path: "~/.junie/config.json", kind: "json" }], hooks: junieHookPlan(command) };
}

const WIRE_SUMMARY = "gate (deny-only, fails closed): every tool call — shell, Write/Edit/apply_patch, MCP · prompt DLP (TUI prompts) · tool-output DLP (successful calls)";

// Wire CAGIS into the Junie user config. Throws (writing nothing) when Junie is not installed (code
// CAGIS_AGENT_NOT_INSTALLED — its config dir is never created), or when the existing config cannot be read, is
// not valid JSON or is not a config Junie can read hooks from. Writes only when the merged text differs.
// Node mode never pins a node the next upgrade deletes: it keeps the runtime CAGIS already wired while that still
// runs, else the package manager's stable PATH link, else the running node (stableNodePath).
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync } = {}) {
  const paths = juniePaths({ home, env, platform });
  const inst = junieInstalled({ home, env, platform, exists });
  if (!inst.installed) throw notInstalled({ home, env, platform }, inst.ideOnly);
  const raw = readExisting(paths.config);
  let before = {};
  if (raw !== null && raw.trim() !== "") {
    before = parseConfig(raw, paths.config);
    const problems = configProblems(before);
    if (problems.length) {
      const more = problems.length > 1 ? ` and ${problems.length - 1} more` : "";
      throw new Error(`${paths.config} is not a config Junie can read hooks from (${problems[0]}${more}) — left untouched. Fix it, then re-run ${REWIRE}.`);
    }
  }
  const cli = cliDir || pathApi(platform).join(home, ".cagis", "cli");
  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing: wiredNode(before, platform) });
  const command = (hook) => hookCommandLine({ hook, agentId: ID, cliDir: cli, binaryPath, nodePath: runtime, platform });
  const text = JSON.stringify(mergeJunieHooks(before, junieHookPlan(command)), null, 2) + "\n";
  const changed = raw !== text;
  const backup = paths.config + ".pre-cagis.bak";
  if (changed) {
    mkdirSync(paths.dir, { recursive: true });
    backupOnce(paths.config, raw);
    writeConfig(paths.config, text);
  }
  const warnings = [];
  if (defaultLocationsOff(env)) warnings.push(`JUNIE_CONFIG_DEFAULT_LOCATIONS is off in this environment — Junie started from it skips ${paths.config} and every CAGIS hook in it.`);
  return {
    files: [paths.config], changed, backup: existsSync(backup) ? backup : null, warnings,
    summary: WIRE_SUMMARY,
    nextSteps: [
      `Start a new Junie CLI session (TUI, \`junie -p\` or ACP) to apply ${paths.config}.`,
      "Only the Junie CLI runs these hooks (the JetBrains IDE plugin does not), and a run started with --config-default-locations false (or JUNIE_CONFIG_DEFAULT_LOCATIONS=false) skips this file — on a managed fleet, also pass it with JUNIE_CONFIG_LOCATION.",
    ],
  };
}

// Remove every CAGIS handler (any event, any form CAGIS has written) from the Junie user config and leave
// everything else as it was. Works whether or not Junie is still installed; never creates a file. Writes only
// when something was removed (backing the original up once). Throws, writing nothing, on a file it cannot parse.
function unwire({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const paths = juniePaths({ home, env, platform });
  const none = { changed: false, removed: 0, files: [] };
  const raw = readExisting(paths.config);
  if (raw === null || raw.trim() === "") return none;
  const obj = parseConfig(raw, paths.config);
  if (!isPlainObject(obj)) throw new Error(`${paths.config} is not a JSON object — left untouched. Remove the CAGIS hooks (commands with \`hook … --agent junie\`) by hand.`);
  if (!isPlainObject(obj.hooks)) return none;
  const pairs = [];
  let removed = 0;
  for (const [event, entries] of Object.entries(obj.hooks)) {
    if (!Array.isArray(entries)) { pairs.push([event, entries]); continue; }
    const r = stripCagis(entries);
    removed += r.removed;
    if (!r.removed) pairs.push([event, entries]);
    else if (r.entries.length) pairs.push([event, r.entries]);
  }
  if (!removed) return none;
  backupOnce(paths.config, raw);
  writeConfig(paths.config, JSON.stringify({ ...obj, hooks: Object.fromEntries(pairs) }, null, 2) + "\n");
  return { changed: true, removed, files: [paths.config] };
}

// ---- detect ----------------------------------------------------------------------------------------

const APPROVAL_CMD = /\bhook\s+approval\b|claude-approval-hook-v2\.mjs/;
const AGENT_ARG = /--agent[\s=]+["']?junie\b/;
// Tools the gate must also reach, as [a sample tool name, how to name it in a problem].
const ALSO_COVERED = [["powershell", "powershell"], ["Write", "Write"], ["Edit", "Edit"], ["apply_patch", "apply_patch"], ["mcp_server_tool", "MCP tools (mcp_<server>_<tool>)"]];

// Does a Junie matcher select this tool? Only an OMITTED matcher is documented as "every value"; "" / null are
// not (a full-match "" selects nothing). Junie documents a regex but not whether it is anchored, so a FULL match
// is required here: detect never claims coverage Junie might not give.
function covers(matcher, name) {
  if (matcher === undefined) return true;
  if (typeof matcher !== "string" || matcher === "") return false;
  try { return new RegExp(`^(?:${matcher})$`).test(name); } catch { return false; }
}
const restricted = (entry) => entry.when !== undefined && !(isPlainObject(entry.when) && Object.keys(entry.when).length === 0);
const positiveTimeout = (t) => t === undefined || (typeof t === "number" && Number.isFinite(t) && t > 0);

// Why a wired gate's command cannot start (a node upgrade removed the wired node, ~/.cagis/cli was deleted, the
// cagis binary moved), else null. Only absolute paths are checked: a PATH-relative word is resolved at run time.
function missingRuntime(command, platform, exists) {
  const found = hookCommandPaths(command, platform);
  if (!found) return null;
  const abs = pathApi(platform).isAbsolute;
  const gone = (p) => abs(p) && !/[$%]/.test(p) && !(() => { try { return exists(p) === true; } catch { return true; } })();
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  return null;
}

// Why one CAGIS gate handler cannot govern Junie, or null when it can.
function unusable({ entry, handler }) {
  if (!AGENT_ARG.test(handler.command)) return `the CAGIS gate is wired without --agent junie — it answers in Claude Code's format, which Junie ignores (the tool runs); re-run ${REWIRE}`;
  if (handler.type !== "command") return `the CAGIS gate has type ${JSON.stringify(handler.type)} — Junie runs a PreToolUse hook command only with type "command"; re-run ${REWIRE}`;
  if (!positiveTimeout(handler.timeout)) return `the CAGIS gate's timeout ${JSON.stringify(handler.timeout) ?? String(handler.timeout)} is not a positive number of seconds — Junie reports it as a hook config error; re-run ${REWIRE}`;
  if (handler.async === true) return `the CAGIS gate is async — Junie cannot block with it; re-run ${REWIRE}`;
  if (restricted(entry)) return `the CAGIS gate entry is restricted by \`when\` conditions — it does not run for every call; re-run ${REWIRE}`;
  if (entry.matcher === "" || entry.matcher === null) return `the CAGIS gate's matcher ${JSON.stringify(entry.matcher)} is not documented to select every tool (only an omitted matcher is); re-run ${REWIRE}`;
  if (!covers(entry.matcher, "Bash")) return `the CAGIS gate does not cover Bash (matcher ${JSON.stringify(entry.matcher)}); re-run ${REWIRE}`;
  return null;
}

const listDirSafe = (dir) => { try { return readdirSync(dir); } catch { return []; } };

// The hooks/hooks.json of every installed extension: <extensions dir>/<marketplace>/<extension>/hooks/hooks.json
// (extensions dir = JUNIE_EXTENSIONS_DEFAULT_LOCATION, else <Junie home>/extensions; `marketplaces/` holds
// marketplace caches, not installed extensions). Best-effort and bounded to that layout.
function extensionHookFiles({ home, env, platform, exists, listDir }) {
  const pa = pathApi(platform);
  const override = str(env?.JUNIE_EXTENSIONS_DEFAULT_LOCATION).trim();
  const root = override ? pa.resolve(override) : pa.join(juniePaths({ home, env, platform }).dir, "extensions");
  const has = (p) => { try { return exists(p) === true; } catch { return false; } };
  const found = [];
  for (const mp of listDir(root)) {
    if (mp === "marketplaces") continue;
    for (const ext of listDir(pa.join(root, mp))) {
      const f = pa.join(root, mp, ext, "hooks", "hooks.json");
      if (has(f)) found.push(f);
    }
  }
  return found;
}

// Other hooks that run with the gate and could rewrite the call after it was checked (informational: governed is
// unchanged). Junie runs config hooks in list order, then extension hooks; it does not document how several
// PreToolUse results (decisions, updatedInput) combine.
function otherHookProblems(events, ctx, configPath) {
  const out = [];
  const others = (Array.isArray(events.PreToolUse) ? events.PreToolUse : []).flatMap((e) => e.hooks).filter((h) => !isCagisHandler(h)).length;
  if (others) out.push(`${others} other PreToolUse hook${others > 1 ? "s" : ""} in ${configPath} run${others > 1 ? "" : "s"} alongside the CAGIS gate — one that returns updatedInput can change the call in a way the gate never evaluated (how Junie combines several PreToolUse results is undocumented)`);
  const ext = extensionHookFiles(ctx);
  if (ext.length) out.push(`Junie extension hooks (${ext.join(", ")}) run after the CAGIS gate — one that returns updatedInput can change the call in a way the gate never evaluated; review them with /extensions`);
  return out;
}

function detectIn({ home, readText, exists, env, platform, listDir }) {
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  const inst = junieInstalled({ home, env, platform, exists });
  const paths = juniePaths({ home, env, platform });
  const text = read(paths.config);
  let cfg = {};
  let invalid = false;
  if (text.trim()) {
    try { cfg = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { invalid = true; }
  }
  const events = !invalid && isPlainObject(cfg) && isPlainObject(cfg.hooks) ? cfg.hooks : {};
  const holdsCagis = (entries) => Array.isArray(entries) && entries.some((e) => isPlainObject(e) && Array.isArray(e.hooks) && e.hooks.some(isCagisHandler));
  const userWired = Object.values(events).some(holdsCagis);
  // No Junie CLI: nothing runs these hooks (the IDE plugin does not), so never governed — even when wired.
  if (!inst.installed) return { installed: false, governed: false, via: null, problems: inst.ideOnly ? [`${IDE_ONLY(paths.dir)}; install the Junie CLI (\`junie\`), then run ${REWIRE}`] : [], userWired };
  const notGoverned = (problems) => ({ installed: true, governed: false, via: inst.via, problems, userWired });
  if (invalid) return notGoverned([`${paths.config} is not valid JSON — Junie cannot load the CAGIS hooks from it; fix it, then re-run ${REWIRE}`]);
  const shape = configProblems(cfg);
  if (shape.length) return notGoverned([`${paths.config} is not a config Junie can read hooks from (${shape[0]}); fix it, then re-run ${REWIRE}`]);

  const problems = [];
  const gates = [];
  for (const entry of Array.isArray(events.PreToolUse) ? events.PreToolUse : []) {
    for (const handler of entry.hooks) if (isCagisHandler(handler) && APPROVAL_CMD.test(handler.command)) gates.push({ entry, handler });
  }
  const gate = gates.find((g) => !unusable(g)) || null;
  let governed = false;
  if (!gates.length) problems.push(`no CAGIS gate in ${paths.config} — run ${REWIRE}`);
  else if (!gate) problems.push(...new Set(gates.map(unusable)));
  else {
    const gone = missingRuntime(gate.handler.command, platform, exists);
    if (gone) problems.push(`${paths.config}: wired, but ${gone} — Junie cannot start the CAGIS gate (with blockOnError every tool call is then blocked); re-run ${REWIRE}`);
    governed = !gone;
    for (const [name, label] of ALSO_COVERED) if (!covers(gate.entry.matcher, name)) problems.push(`the CAGIS gate's matcher ${JSON.stringify(gate.entry.matcher)} does not cover ${label} — re-run ${REWIRE}`);
    if (gate.handler.blockOnError !== true) problems.push(`the CAGIS gate lacks blockOnError: true — a crashed or timed-out gate lets the tool run; re-run ${REWIRE}`);
    if (gate.handler.strictJsonOutput !== true) problems.push(`the CAGIS gate lacks strictJsonOutput: true — garbled gate output is read as context and the tool runs; re-run ${REWIRE}`);
    problems.push(...otherHookProblems(events, { home, env, platform, exists, listDir }, paths.config));
  }
  if (holdsCagis(events.PermissionRequest)) problems.push(`a CAGIS handler is wired on PermissionRequest, where exit 0 auto-approves Junie's permission prompts — re-run ${REWIRE} to remove it`);
  if (defaultLocationsOff(env)) {
    governed = false;
    problems.push(`JUNIE_CONFIG_DEFAULT_LOCATIONS is off in this environment — Junie started from it skips ${paths.config} and every CAGIS hook in it`);
  }
  return { installed: true, governed, via: governed ? paths.config : inst.via, problems, userWired };
}

// Never throws: anything unexpected (a hostile env or filesystem) reads as "not governed".
function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform, listDir = listDirSafe } = {}) {
  try { return detectIn({ home, readText, exists, env, platform, listDir }); } catch (e) {
    return { installed: false, governed: false, via: null, problems: [`could not inspect ${LABEL}'s configuration (${e?.message || e})`], userWired: false };
  }
}

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    // Deny-only: whether Junie's "ask" really prompts in batch (-p) or brave runs is undocumented, and an ask that
    // auto-approves would be an allow. No updatedInput: render is not given the native tool shape to rebuild.
    // channel both: exit 2 blocks; strictJsonOutput + blockOnError are wired.
    approval: Object.freeze({ ask: false, updatedInput: false, channel: "both", timeoutMs: GATE_TIMEOUT_SEC * 1000, readOnly: Object.freeze(["Read", "Glob", "Grep"]) }),
    prompt: Object.freeze({ block: true }),
    output: Object.freeze({ rewrite: true, via: "updatedToolOutput" }),
  }),
  toCanonical,
  parse,
  render,
  wirePlan,
  wire,
  unwire,
  detect,
  docs: Object.freeze({
    coverage: "PreToolUse gate on every tool call of the Junie CLI (shell — Bash / powershell —, Write / Edit / apply_patch edits, MCP and any other tool), deny-only (ask is enforced as deny) and fail-closed on a crashed or timed-out gate (blockOnError); prompt DLP on interactive prompts (UserPromptSubmit); tool-output DLP on successful tool calls (PostToolUse updatedToolOutput).",
    limits: Object.freeze([
      "ask is enforced as deny: whether Junie's ask prompts in batch (-p) or brave runs is undocumented, so CAGIS never relies on it",
      "detokenized input is never re-injected (no updatedInput): a tool that receives a CGS_ token runs with the token",
      "a run started with --config-default-locations false (or JUNIE_CONFIG_DEFAULT_LOCATIONS=false) skips ~/.junie/config.json and so every CAGIS hook; Junie has no managed config — on a fleet also set JUNIE_CONFIG_LOCATION (or JUNIE_PROXY_CONFIG) through MDM",
      "only the Junie CLI (TUI, -p, ACP) runs hooks; the JetBrains Junie IDE plugin is not governed",
      "under ACP only SessionStart, PreToolUse and SessionEnd fire (no prompt or output DLP); UserPromptSubmit fires only in the interactive TUI",
      "PermissionRequest is never wired (exit 0 there auto-approves Junie's prompt); a CAGIS handler found on it is removed on the next install",
      "MCP calls are recognised by Junie's documented MCP name mcp_<server>_<tool> (the --allowed-tools form; the PreToolUse tool_name format itself is undocumented) and gated as mcp__<server>__<tool>: the server is told apart from the tool by the servers in Junie's mcp.json files (user, project, ~/.jetbrains), and a name that splits more than one way with no configured server deciding it (e.g. an ACP client's server) is denied; server-specific org rules rely on that split. An MCP call Junie reported under a bare name (no mcp_ prefix) would be gated under that raw name, so org rules on mcp__* would not apply to it",
      "the Edit / Read / powershell input fields and the apply_patch body format are undocumented: a call CAGIS cannot fully read (no command, no file path, no file header, two patch bodies, or a working-dir / path field next to the patch) is denied; any other unknown field is scanned",
      "tool events carry no cwd: relative file paths are anchored on the hook's working directory — the directory Junie runs in, which its `sh -c` hook launch inherits (assumed, not documented) — so absolute path rules apply to them",
      "another PreToolUse hook — a user hook in ~/.junie/config.json (run in list order alongside the CAGIS gate) or an installed extension's hooks/hooks.json (run after every config hook) — can return updatedInput that the CAGIS gate never evaluated: how Junie combines several PreToolUse decisions and updatedInputs is undocumented (`cagis agents` lists such hooks)",
      "PostToolUse fires only after a successful tool call: output DLP never sees the output of a failed call (a shell command that ran and exited non-zero still counts as successful)",
      "tool events carry no documented session id: the chain trail and token vault are keyed on the working directory, so concurrent Junie sessions in one project share them",
      "the prompt and output hooks are best-effort: a crash or timeout there leaves the prompt or tool output unchanged",
    ]),
    minVersion: "a Junie CLI with hooks (hooks docs dated 2026-12-15; no minimum version is published)",
    capture: 'Add to ~/.junie/config.json: {"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"cagis hook capture --agent junie --event PreToolUse"}]}],"PostToolUse":[{"hooks":[{"type":"command","command":"cagis hook capture --agent junie --event PostToolUse"}]}],"SessionEnd":[{"hooks":[{"type":"command","command":"cagis hook capture --agent junie --event SessionEnd"}]}]}}',
  }),
});
