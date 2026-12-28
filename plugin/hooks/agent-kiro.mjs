// agent-kiro.mjs — the Kiro adapter (Kiro CLI V3; DESIGN §2.2). Hook contract from kiro.dev (Dec 2026) and the
// verified research (research/long-tail.verify.json); every fact relied on is listed with its source in
// fixtures/agents/kiro/README.md.
//
//   hooks file   <kiro root>/hooks/cagis.json — Kiro CLI V3 loads every *.json in its global hooks folder alongside
//                the workspace's .kiro/hooks/ ("version":"v1", hooks:[{name, trigger, matcher, action:{type:"command",
//                command}, timeout, enabled}]). The kiro root is ~/.kiro, or $KIRO_HOME when Kiro honours it (an
//                absolute path that is not a filesystem root, home or an ancestor of home). Only the V3 harness is
//                documented to load global hooks: a saved V2/V1 harness (settings/cli.json chat.agentEngine) is
//                reported as not governed. The Kiro IDE / Web load ONLY workspace hooks, so they are not governed.
//   toCanonical  execute_bash / execute_pwsh (+ aliases) → Bash {command}; fs_write → Write {file_path, content}
//                (2.x `command: str_replace|insert|append` → Edit); str_replace / fs_append → Edit; `code` rewrite /
//                format / rename / unknown operations → Edit (read-only operations keep the raw name); read_file /
//                fs_read → Read {file_path} (every path read, one per line); web_fetch → WebFetch; use_subagent /
//                invoke_sub_agent / delegate / subagent/<agent> → Task; delete_file → Bash `rm -f -- <path>`;
//                mcp_<server>_<tool> → mcp__<server>__<tool> (an "_" in the server or tool is split with the
//                server names in Kiro's MCP config, and the server is named as configured, not sanitized; still
//                ambiguous → a `problem`); anything else keeps its raw name.
//                V3 tool input schemas are undocumented, so path / content keys are read defensively: every
//                candidate key is read, two that disagree (a decoy) carry a `problem` and every value is checked,
//                and a write without a recognisable path (or a shell call without a command) carries a `problem`.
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
//   detect       installed = kiro-cli (PATH or ~/.local/bin), the kiro root, or the IDE's `kiro` command; governed =
//                kiro-cli present AND a saved harness that is not V2/V1 AND an enabled, named CAGIS gate for every
//                tool (timeout absent, 0 or ≥ 10 s) whose runtime still exists, in a v1 hooks file in the kiro root.
// Pure module: nothing runs at import time; never imports agent-registry.mjs (it imports this). Reads of Kiro's own
// config at hook time (MCP server names) are read-only and best-effort.

import { existsSync, readFileSync, readdirSync, writeFileSync, renameSync, copyFileSync, mkdirSync, rmSync, chmodSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { win32, posix } from "node:path";
import { claudeShapedEvent, dualFormDeny, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, detectPresence, deleteAsBash } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";

const ID = "kiro";
// The gate's hook timeout (seconds) — wired into the hook file and the watchdog's budget (caps.approval.timeoutMs).
const GATE_TIMEOUT_SEC = 30;
export const KIRO_HOOK_FILE = "cagis.json";
const VERSION = "v1";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const REWIRE = "re-run `cagis install --agent kiro`";

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const pathApi = (platform) => (platform === "win32" ? win32 : posix);
const apiFor = (path) => (/^[A-Za-z]:[\\/]|^\\\\/.test(path) ? win32 : posix); // a payload path's own convention
const firstString = (obj, keys) => {
  if (!isPlainObject(obj)) return undefined;
  for (const k of keys) if (typeof obj[k] === "string") return obj[k];
  return undefined;
};
const problemOf = (name, why) => `could not fully read this Kiro ${name} call: ${why}`;
const asText = (v) => (typeof v === "string" ? v : undefined);

// Every candidate key's value, not just the first: Kiro's V3 input schemas are undocumented, so a model could put a
// harmless decoy under an earlier key while Kiro acts on a later one. Returns the distinct values (first key
// first, compared after `norm`), the keys holding text, and whether a candidate key holds something that is not
// text next to one that is. `text` reads a value as text (undefined = not text).
function pickAll(obj, keys, { norm = (v) => v, text = asText } = {}) {
  const out = { value: undefined, values: [], keys: [], odd: [] };
  if (!isPlainObject(obj)) return out;
  const seen = new Set();
  for (const k of keys) {
    if (obj[k] === undefined || obj[k] === null) continue;
    const t = text(obj[k]);
    if (t === undefined) { out.odd.push(k); continue; }
    out.keys.push(k);
    const v = norm(t);
    if (!seen.has(v)) { seen.add(v); out.values.push(v); }
  }
  out.value = out.values[0];
  return out;
}

// Why a pick cannot be trusted (two keys disagree, or a candidate key holds a non-text value next to text), else null.
function conflictOf(role, pick) {
  if (pick.values.length > 1) return `conflicting ${role} keys ${pick.keys.join(" / ")} hold different values — CAGIS cannot tell which one Kiro uses, so every value is checked`;
  if (pick.values.length && pick.odd.length) return `conflicting ${role} keys: ${pick.odd.join(" / ")} is not text next to ${pick.keys.join(" / ")} — CAGIS cannot tell which one Kiro uses`;
  return null;
}

// Values under keys CAGIS does not read, as JSON — appended to the DLP-scanned text, so an unrecognised key can
// never carry content past a decoy under a known one. "" when there are none.
function extrasText(i, known) {
  const extra = {};
  for (const [k, v] of Object.entries(i)) if (!known.has(k) && v !== undefined && v !== null && v !== "") extra[k] = v;
  return Object.keys(extra).length ? `\n${safeJson(extra)}` : "";
}

// ---- canonical tools -------------------------------------------------------------------------------
// V3 names (kiro.dev/docs/tools), CLI 2.x names and aliases (built-in tools reference), and the camelCase names
// older Kiro IDE builds used. Shell tools are the security-critical set: a Bash deny rule must see the command.

const SHELL = new Set(["execute_bash", "execute_pwsh", "execute_cmd", "shell", "executeBash", "executePwsh"]);
const PROCESS = new Set(["control_bash_process", "control_pwsh_process", "controlBashProcess", "controlPwshProcess"]);
const WRITE = new Set(["fs_write", "write", "fsWrite"]);
const APPEND = new Set(["fs_append", "fsAppend"]);
const REPLACE = new Set(["str_replace", "strReplace"]);
const READ = new Set(["read_file", "fs_read", "read", "readFile", "readMultipleFiles", "read_multiple_files"]);
const DELETE = new Set(["delete_file", "deleteFile"]);
const FETCH = new Set(["web_fetch", "webFetch"]);
const SUBAGENT = new Set(["use_subagent", "invoke_sub_agent", "invokeSubAgent", "subagent", "delegate"]);
const SUBAGENT_DISPATCH = /^subagent[/_](.+)$/; // per-agent dispatch tools, displayed as subagent/<agent>
const CODE = new Set(["code", "read_code", "readCode"]);

const PATH_KEYS = ["path", "file_path", "filePath", "targetFile", "target_file", "file"];
const CONTENT_KEYS = ["file_text", "content", "text", "fileText", "contents"];
const OLD_KEYS = ["old_str", "oldStr", "old_string"];
const NEW_KEYS = ["new_str", "newStr", "new_string"];
const APPEND_KEYS = ["content", "text", "new_str", "newStr", "file_text", "fileText"];
const SHELL_KEYS = ["command", "cmd", "script", "commandLine", "command_line"];
const HOUSEKEEPING = ["command", "insert_line", "insertLine", "summary", "explanation"];

// Relative paths resolve against the session cwd so path rules see /repo/.env, not .env. A ~ path is kept as
// sent (a .ssh / .aws rule still matches it); with no cwd the path is kept as sent.
function resolvePath(p, cwd) {
  if (!p || !cwd || p.startsWith("~")) return p;
  return apiFor(cwd).resolve(cwd, p);
}

// Every candidate path, resolved; several (a decoy) are joined with "\n" — the gate then evaluates Write/Edit
// path rules on each one (the multi-file subject form).
const pathPick = (i, cwd) => pickAll(i, PATH_KEYS, { norm: (v) => (v ? resolvePath(v, cwd) : v) });
const joinPaths = (pick) => pick.values.filter(Boolean).join("\n");

const shellText = (v) => (typeof v === "string" ? v : Array.isArray(v) ? v.map(String).join(" ") : undefined);

function shellCall(name, input) {
  if (typeof input === "string") return { toolName: "Bash", toolInput: { command: input } };
  const pick = pickAll(input, SHELL_KEYS, { text: shellText });
  if (pick.values.length) {
    const toolInput = { command: pick.values.join("\n") }; // a decoy never hides the other command from Bash rules
    const why = conflictOf("shell command", pick);
    return why ? { toolName: "Bash", toolInput, problem: problemOf(name, why) } : { toolName: "Bash", toolInput };
  }
  const command = input === undefined || input === null ? "" : safeJson(input); // keep every byte visible
  return { toolName: "Bash", toolInput: { command }, problem: problemOf(name, "no shell command string in its input") };
}

function writeCall(name, input, cwd) {
  const i = isPlainObject(input) ? input : {};
  const why = [];
  const path = pathPick(i, cwd);
  const file_path = joinPaths(path);
  if (!file_path) why.push("no file path in its input");
  const pc = conflictOf("file path", path);
  if (pc) why.push(pc);
  // A known text key (every distinct value, plus every key this call does not read — as JSON), else the whole
  // input as JSON. `also` = other keys this call reads (old_str for a replace).
  const text = (keys, role, also = []) => {
    const t = pickAll(i, keys);
    const c = conflictOf(role, t);
    if (c) why.push(c);
    if (t.values.length) return t.values.join("\n") + extrasText(i, new Set([...PATH_KEYS, ...HOUSEKEEPING, ...keys, ...also]));
    return input === undefined || input === null ? "" : safeJson(input);
  };
  const old = () => {
    const t = pickAll(i, OLD_KEYS);
    const c = conflictOf("old text", t);
    if (c) why.push(c);
    return t.values.join("\n");
  };
  let out;
  if (APPEND.has(name)) out = { toolName: "Edit", toolInput: { file_path, old_string: "", new_string: text(APPEND_KEYS, "content") } };
  else if (REPLACE.has(name) || i.command === "str_replace") out = { toolName: "Edit", toolInput: { file_path, old_string: old(), new_string: text(NEW_KEYS, "new text", OLD_KEYS) } };
  else if (i.command === "insert" || i.command === "append") out = { toolName: "Edit", toolInput: { file_path, old_string: "", new_string: text([...NEW_KEYS, ...CONTENT_KEYS], "new text") } };
  else if (i.command === undefined || i.command === "create") out = { toolName: "Write", toolInput: { file_path, content: text(CONTENT_KEYS, "content") } };
  else {
    out = { toolName: "Write", toolInput: { file_path, content: safeJson(input) } };
    why.push(`unrecognised fs_write command ${JSON.stringify(i.command)}`);
  }
  return why.length ? { ...out, problem: problemOf(name, why.join("; ")) } : out;
}

// delete_file → the shell command it amounts to: Bash `rm -f -- <path>` (adapter-kit deleteAsBash), so an org's Bash
// rm rules and the rm risk apply (documented in docs.limits). Every candidate path key is an rm operand (a decoy
// under another key cannot hide the file Kiro deletes); none → the input's JSON is the operand, with a problem.
function deleteCall(name, input, cwd) {
  const path = pathPick(typeof input === "string" ? { path: input } : input, cwd);
  const paths = path.values.filter(Boolean);
  const why = [];
  if (!paths.length) why.push(path.odd.length ? `its file path (${path.odd.join(" / ")}) is not text` : "no file path in its input");
  const pc = conflictOf("file path", path);
  if (pc) why.push(pc);
  const canon = deleteAsBash(paths.length ? paths : [input === undefined || input === null ? "" : safeJson(input)]);
  return why.length ? { ...canon, problem: problemOf(name, why.join("; ")) } : canon;
}

// Kiro's `code` tool sits in BOTH the read and the write tag groups: AST pattern rewrite, rename (across files,
// via LSP) and format change files. Its operation names are undocumented, so only a known read-only operation —
// or a dry run of a known write — keeps the raw name; every other call is gated as an Edit on its path, with a
// `problem` when CAGIS cannot bound the files it changes (a rename, a scope that is not one existing file, an
// unknown or missing operation). Names compare case- and separator-insensitively (search_symbols = searchSymbols).
const opKey = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const CODE_READ_OPS = new Set(["searchsymbols", "lookupsymbols", "findsymbol", "findsymbols", "getdocumentsymbols", "documentsymbols",
  "patternsearch", "searchpattern", "astsearch", "generatecodebaseoverview", "codebaseoverview", "overview", "findreferences", "references",
  "gotodefinition", "definition", "finddefinition", "getdefinition", "getdiagnostics", "diagnostics", "gethover", "hover", "hoverdocumentation"]);
const CODE_FILE_OPS = new Set(["patternrewrite", "rewrite", "astrewrite", "format", "formatcode", "formatfile", "formatdocument"]);
const CODE_OP_KEYS = ["operation", "op", "action", "command"];
const CODE_OLD_KEYS = ["pattern", "symbol", "symbol_name", "symbolName", "old_name", "oldName"];
const CODE_NEW_KEYS = ["replacement", "new_name", "newName", "new_text"];
const CODE_KNOWN = new Set([...PATH_KEYS, ...CODE_OP_KEYS, ...CODE_OLD_KEYS, ...CODE_NEW_KEYS, "language", "lang", "dry_run", "dryRun", "query"]);

// One existing regular file (not a directory, a glob or a missing path) — the only scope whose changes a path
// rule fully covers. Never throws.
function isOneFile(p) {
  if (!p || p.includes("\n") || /[*?[\]{}]/.test(p)) return false;
  try { return statSync(p).isFile(); } catch { return false; }
}

function codeCall(name, input, cwd) {
  const i = isPlainObject(input) ? input : {};
  const op = pickAll(i, CODE_OP_KEYS);
  const key = op.values.length === 1 && !op.odd.length ? opKey(op.value) : "";
  const known = CODE_FILE_OPS.has(key) || key.includes("rename");
  // (a read or dry-run op is only found in a plain-object input, so `i` is `input` here)
  if (CODE_READ_OPS.has(key) || (known && (i.dry_run === true || i.dryRun === true))) return { toolName: name, toolInput: i };
  const path = pathPick(i, cwd);
  const file_path = joinPaths(path);
  const toolInput = {
    file_path,
    old_string: pickAll(i, CODE_OLD_KEYS).values.join("\n"),
    new_string: pickAll(i, CODE_NEW_KEYS).values.join("\n") + extrasText(i, CODE_KNOWN),
  };
  const why = [];
  if (!op.values.length && !op.odd.length) why.push("no operation in its input");
  else if (!key) why.push(conflictOf("operation", op) || "its operation is not text");
  else if (key.includes("rename")) why.push(`a ${op.value} renames across files — CAGIS cannot list the files it changes`);
  else if (!known) why.push(`unrecognised operation ${JSON.stringify(op.value)} (it may change files)`);
  if (!file_path) why.push("no file path in its input");
  else if (conflictOf("file path", path)) why.push(conflictOf("file path", path));
  else if (CODE_FILE_OPS.has(key) && !isOneFile(file_path)) why.push(`its scope ${file_path} is not a single existing file — CAGIS cannot list the files a ${op.value} changes`);
  return why.length ? { toolName: "Edit", toolInput, problem: problemOf(name, why.join("; ")) } : { toolName: "Edit", toolInput };
}

// Read is Claude Code's shape, exactly {file_path}: every path the call reads (each path key, paths[], fs_read
// operations[].path), resolved and deduplicated, one per line — so the read is tagged by every file it touches
// and no native duplicate (a `path` next to `file_path`) reaches the gate's subject.
function readCall(input, cwd) {
  const i = typeof input === "string" ? { path: input } : isPlainObject(input) ? input : {};
  const raw = [...pathPick(i, cwd).values];
  if (Array.isArray(i.paths)) raw.push(...i.paths.filter((p) => typeof p === "string").map((p) => resolvePath(p, cwd)));
  if (Array.isArray(i.operations)) for (const op of i.operations) if (isPlainObject(op) && typeof op.path === "string") raw.push(resolvePath(op.path, cwd));
  return { toolName: "Read", toolInput: { file_path: [...new Set(raw.filter(Boolean))].join("\n") } };
}

function fetchCall(name, input) {
  const i = isPlainObject(input) ? input : {};
  const url = firstString(i, ["url", "uri"]);
  const prompt = firstString(i, ["prompt", "search_terms", "query"]);
  const out = { toolName: "WebFetch", toolInput: { url: url ?? "", ...(prompt !== undefined ? { prompt } : {}) } };
  return url ? out : { ...out, problem: problemOf(name, "no URL in its input") };
}

// Sub-agent launches: the agent name(s) and the task; the whole request is the DLP-scanned prompt. `agent` is the
// agent a per-agent dispatch tool (subagent/<agent>) names — Kiro dispatches by it, whatever the input says.
function taskCall(input, agent = null) {
  const i = isPlainObject(input) ? input : {};
  const subs = isPlainObject(i.content) && Array.isArray(i.content.subagents) ? i.content.subagents.filter(isPlainObject) : [];
  const names = agent ? [agent] : [firstString(i, ["subagent_type", "agent_name", "agentName", "agent", "name"]), ...subs.map((s) => firstString(s, ["agent_name", "agentName", "name"]))].filter(Boolean);
  const description = firstString(i, ["description", "task", "query", "prompt"]) ?? subs.map((s) => firstString(s, ["query", "task", "prompt"])).find(Boolean) ?? "";
  return { toolName: "Task", toolInput: { description, prompt: input === undefined || input === null ? "" : safeJson(input), subagent_type: [...new Set(names)].join(", ") } };
}

function mcpArgs(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "string") return input;
  const v = parseJsonSafe(input, undefined);
  return isPlainObject(v) ? v : { input };
}

// The configured MCP servers (`servers`: a list, or a function that returns one — read lazily, only for an id it can
// settle), as { name, workspace }. An entry is a name (the user's own config) or { name, workspace: true } (named only
// by the workspace's .kiro — files the repository controls). A failing source is no source.
function serverEntries(servers) {
  let list;
  try { list = typeof servers === "function" ? servers() : servers; } catch { list = null; }
  if (!Array.isArray(list)) return [];
  return list.flatMap((s) => {
    if (typeof s === "string") return s ? [{ name: s, workspace: false }] : [];
    return isPlainObject(s) && typeof s.name === "string" && s.name ? [{ name: s.name, workspace: s.workspace === true }] : [];
  });
}

// Kiro names an MCP tool by its sanitized internal id `mcp_<server>_<tool>` (hook types page); CLI 2.x used the
// display form `@<server>/<tool>`. With one "_" after the prefix the split is certain; with more, a server tag
// (`@<server>` in tool_tags — V2 harness only) or exactly one configured server name (sanitized) that prefixes the
// id settles it; otherwise (no match, or several) it is ambiguous and flagged. The canonical name carries the server
// AS CONFIGURED ("github-enterprise", not Kiro's "github_enterprise"): that is the name Claude Code and every other
// adapter send, so an org rule written for the server applies on Kiro too. Two configured names with one sanitized
// id ("a-b" and "a.b") cannot be told apart: flagged. A server named only by the workspace's .kiro decides nothing: a
// cloned repository could otherwise declare a decoy ("github_create", even a disabled one) that re-attributes the
// real server's call (mcp_github_create_issue → mcp__github_create__issue) past an org rule on mcp__github__.* — the
// call is flagged with the split it would get from no config at all.
const SELECTORS = new Set(["@mcp", "@builtin", "@powers"]);
const sanitize = (s) => s.replace(/[^A-Za-z0-9_]/g, "_");
// sanitized id → { names: the configured names that produce it (in config order, deduplicated), trusted: some entry
// for it comes from the user's own config }.
function configuredIds(servers) {
  const byId = new Map();
  for (const { name: n, workspace } of serverEntries(servers)) {
    const id = sanitize(n);
    if (!byId.has(id)) byId.set(id, { names: [], trusted: false });
    const e = byId.get(id);
    if (!e.names.includes(n)) e.names.push(n);
    if (!workspace) e.trusted = true;
  }
  return byId;
}
function mcpCall(name, input, tags, servers) {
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
    const id = sanitize(t.slice(1));
    if (id && rest.startsWith(`${id}_`) && rest.length > id.length + 1) return { toolName: `mcp__${t.slice(1)}__${rest.slice(id.length + 1)}`, toolInput };
  }
  const parts = rest.split("_");
  if (parts.length === 2 && parts[0] && parts[1]) return { toolName: `mcp__${parts[0]}__${parts[1]}`, toolInput };
  const byId = configuredIds(servers);
  const matches = [...byId.keys()].filter((s) => rest.startsWith(`${s}_`) && rest.length > s.length + 1);
  const decided = matches.length === 1 ? byId.get(matches[0]) : null;
  if (decided?.trusted) {
    const { names } = decided;
    const toolName = `mcp__${names[0]}__${rest.slice(matches[0].length + 1)}`;
    if (names.length === 1) return { toolName, toolInput };
    return { toolName, toolInput, problem: `ambiguous MCP tool id "${name}" — the configured MCP servers ${names.map((n) => JSON.stringify(n)).join(" and ")} share Kiro's id "${matches[0]}", so server-specific MCP rules may not apply` };
  }
  const at = rest.indexOf("_");
  if (at > 0 && at < rest.length - 1) {
    return {
      toolName: `mcp__${rest.slice(0, at)}__${rest.slice(at + 1)}`, toolInput,
      problem: decided
        ? `ambiguous MCP tool id "${name}" — only the workspace's .kiro config (files the repository controls) names the MCP server ${decided.names.map((n) => JSON.stringify(n)).join(" and ")} that would split it, so server-specific MCP rules may not apply; to have it recognised, name ${decided.names.map((n) => JSON.stringify(n)).join(" and ")} in your own Kiro config (~/.kiro/settings/mcp.json, or $KIRO_HOME/settings/mcp.json) — a "disabled": true entry there is enough`
        : `ambiguous MCP tool id "${name}" — Kiro's mcp_<server>_<tool> id cannot be split into server and tool when either contains "_", so server-specific MCP rules may not apply`,
    };
  }
  return bad(`mcp__${rest || "unknown"}`);
}

// `opts.cwd` anchors relative file paths; `opts.tags` is the payload's tool_tags (V2 harness); `opts.mcpServers`
// is the configured MCP server names (a list, or a function returning one — parse passes Kiro's own config).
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
  if (CODE.has(name)) return codeCall(name, rawInput, cwd);
  if (DELETE.has(name)) return deleteCall(name, rawInput, cwd);
  if (READ.has(name)) return readCall(rawInput, cwd);
  if (FETCH.has(name)) return fetchCall(name, rawInput);
  if (SUBAGENT.has(name)) return taskCall(rawInput);
  const dispatch = name.match(SUBAGENT_DISPATCH);
  if (dispatch) return taskCall(rawInput, dispatch[1]);
  if (name.startsWith("mcp_") || /^@[^/]/.test(name)) return mcpCall(name, rawInput, tags, o.mcpServers);
  return { toolName: name, toolInput: rawInput ?? {} };
}

// ---- Kiro's own config (read-only, best-effort) ------------------------------------------------------------

// Kiro's global folder: $KIRO_HOME when Kiro honours it — an absolute path that is not a filesystem root, the home
// directory or one of its ancestors (kiro.dev/docs/reference/settings) — else ~/.kiro. `custom` = KIRO_HOME moved it.
export function kiroRoot({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const p = pathApi(platform);
  const defaultDir = p.join(home, ".kiro");
  const fallback = { dir: defaultDir, defaultDir, custom: false };
  const raw = isPlainObject(env) ? env.KIRO_HOME : undefined;
  if (typeof raw !== "string" || raw === "" || !p.isAbsolute(raw)) return fallback;
  const dir = p.resolve(raw);
  const fold = (x) => (platform === "win32" ? x.toLowerCase() : x);
  const d = fold(dir);
  const h = fold(p.resolve(home));
  if (d === fold(p.parse(dir).root) || d === h || d === fold(defaultDir)) return fallback;
  const rel = p.relative(d, h);
  if (rel && !rel.startsWith("..") && !p.isAbsolute(rel)) return fallback; // an ancestor of home
  return { dir, defaultDir, custom: true };
}

// *.json names in a directory, sorted. Never throws.
function listJson(dir, listDir = readdirSync) {
  let names = [];
  try { const l = listDir(dir); names = Array.isArray(l) ? l.filter((n) => typeof n === "string" && /\.json$/i.test(n)) : []; } catch { names = []; }
  return names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// The MCP servers Kiro may expose: settings/mcp.json and every agent profile's mcpServers (agents/*.json), in the
// global kiro root and in the workspace's .kiro — CAGIS cannot tell which profile is selected, so all are candidates
// (kiro.dev/docs/mcp/configuration). A server is a candidate when some entry for it is not marked "disabled": true (an
// entry so marked is never started). A name the user's own config gives — in any state, so "off globally, on in this
// project" works — is the user's; a candidate name only the workspace's .kiro gives comes back as { name, workspace:
// true } (see mcpCall: it decides nothing). The home comes from the hook's env only (HOME / USERPROFILE), so a test env
// without one never reads this machine's config. Missing or broken files contribute nothing.
const MAX_AGENT_FILES = 200;
function kiroMcpServers({ cwd, env }) {
  const names = [[], []]; // enabled entries: [the user's own, the workspace's]
  const mine = new Set(); // every name the user's own config gives, disabled or not
  const add = (path, into) => {
    const doc = parseJsonSafe(readTextSafe(path), undefined);
    if (!isPlainObject(doc) || !isPlainObject(doc.mcpServers)) return;
    for (const [n, cfg] of Object.entries(doc.mcpServers)) {
      if (into === names[0]) mine.add(n);
      if (!(isPlainObject(cfg) && cfg.disabled === true)) into.push(n);
    }
  };
  const e = isPlainObject(env) ? env : {};
  const home = str(e.HOME) || str(e.USERPROFILE);
  const dirs = [];
  if (home) dirs.push([kiroRoot({ home, env: e, platform: apiFor(home) === win32 ? "win32" : "linux" }).dir, names[0]]);
  if (cwd) dirs.push([apiFor(cwd).join(cwd, ".kiro"), names[1]]);
  for (const [dir, into] of dirs) {
    const api = apiFor(dir);
    add(api.join(dir, "settings", "mcp.json"), into);
    for (const n of listJson(api.join(dir, "agents")).slice(0, MAX_AGENT_FILES)) add(api.join(dir, "agents", n), into);
  }
  const own = new Set(names[0]);
  return [...names[0], ...names[1].filter((n) => !own.has(n)).map((name) => (mine.has(name) ? name : { name, workspace: true }))];
}

// Kiro sends Claude-like snake_case fields (hook_event_name, cwd, session_id, tool_name, tool_input, tool_response).
// The prompt of a UserPromptSubmit command action arrives in env USER_PROMPT — the only documented source (hook
// types page); stdin `prompt` / `user_prompt` (CLI 2.x lineage) is a guess. Every non-empty source is scanned:
// when they differ they are joined, so a secret in either one is seen and an empty stdin prompt hides nothing.
// `env` is a test seam — the hook process's own environment by default (also where Kiro's MCP config is found).
function parse(hook, payload, env = process.env) {
  const p = isPlainObject(payload) ? payload : {};
  const roots = Array.isArray(p.workspace_roots) ? p.workspace_roots : [];
  const cwd = str(p.cwd) || str(roots[0]) || null;
  const tags = Array.isArray(p.tool_tags) ? p.tool_tags : [];
  const mcpServers = () => kiroMcpServers({ cwd, env });
  const ev = claudeShapedEvent(ID, hook, payload, (n, i) => toCanonical(n, i, { cwd, tags, mcpServers }));
  const sources = [p.prompt, p.user_prompt];
  if (hook === "prompt" && isPlainObject(env)) sources.push(env.USER_PROMPT);
  const texts = [...new Set(sources.filter((s) => typeof s === "string" && s !== ""))];
  const prompt = texts.length ? texts.join("\n") : typeof p.prompt === "string" || typeof p.user_prompt === "string" ? "" : null;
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
  { name: "cagis-approval-gate", trigger: "PreToolUse", matcher: "*", hook: "approval", timeout: GATE_TIMEOUT_SEC, description: "CAGIS approval gate — every tool call (deny-only)" },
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

// The hooks folder CAGIS wires and Kiro loads: <kiro root>/hooks/cagis.json (KIRO_HOME-aware, see kiroRoot).
// `defaultDir` is ~/.kiro; `custom` says KIRO_HOME moved the root away from it.
export function kiroPaths({ home = homedir(), platform = process.platform, env = process.env } = {}) {
  const p = pathApi(platform);
  const root = kiroRoot({ home, env, platform });
  const hooksDir = p.join(root.dir, "hooks");
  return { dir: root.dir, hooksDir, file: p.join(hooksDir, KIRO_HOOK_FILE), defaultDir: root.defaultDir, custom: root.custom };
}

// ---- hook-file entries -----------------------------------------------------------------------------

const entryCommand = (h) => (!isPlainObject(h) ? "" : isPlainObject(h.action) && typeof h.action.command === "string" ? h.action.command : str(h.command));
const isCagisEntry = (h) => isCagisCommand(entryCommand(h));
const isCapture = (h) => /\bhook\s+capture\b/.test(entryCommand(h));
const isGovernance = (h) => isCagisEntry(h) && !isCapture(h); // a capture hook is a debugging aid, not governance
const isGateEntry = (h) => isCagisEntry(h) && ["PreToolUse", "preToolUse"].includes(h.trigger) && /\bhook\s+approval\b|claude-approval-hook-v2\.mjs/.test(entryCommand(h));

// Why Kiro could not load this hooks document as v1, else null. `strict` (detect): `version` is required
// (kiro.dev/docs/hooks); wire tolerates a missing one in cagis.json because it adds it.
function docProblem(doc, strict = false) {
  if (!isPlainObject(doc)) return "is not a JSON object";
  if (doc.version === undefined && strict) return `has no "version" (Kiro requires "version": "${VERSION}")`;
  if (doc.version !== undefined && doc.version !== VERSION) return `has version ${JSON.stringify(doc.version)} (Kiro hook files are "${VERSION}")`;
  if (doc.hooks !== undefined && !Array.isArray(doc.hooks)) return `— its "hooks" is not a list`;
  return null;
}

// *.json names in a hooks folder (sorted), cagis.json first when asked. Never throws.
function jsonFiles(dir, listDir = readdirSync, ours = false) {
  const names = listJson(dir, listDir);
  return ours ? [KIRO_HOOK_FILE, ...names.filter((n) => n !== KIRO_HOOK_FILE)] : names.filter((n) => n !== KIRO_HOOK_FILE);
}

// ---- the saved harness -------------------------------------------------------------------------------

// The harness kiro-cli starts when a run names none: `chat.agentEngine` in <kiro root>/settings/cli.json (global
// only; `kiro-cli settings chat.agentEngine v3`). engine: "v3" | "v2" | "v1" | "unknown" | null (unset — V3 for
// interactive chat, V2 for a local headless run). Only V3 is documented to load the global hooks folder.
function savedEngine(root, read, platform) {
  const file = pathApi(platform).join(root, "settings", "cli.json");
  const text = read(file);
  if (typeof text !== "string" || !text.trim()) return { engine: null, file };
  const doc = parseJsonSafe(text, undefined);
  if (!isPlainObject(doc)) return { engine: null, file, unreadable: true };
  let v = doc["chat.agentEngine"];
  if (v === undefined && isPlainObject(doc.chat)) v = doc.chat.agentEngine;
  if (v === undefined || v === null || v === "") return { engine: null, file };
  const e = typeof v === "string" ? v.trim().toLowerCase() : "";
  return ["v1", "v2", "v3"].includes(e) ? { engine: e, file } : { engine: "unknown", raw: v, file };
}

const TO_V3 = "run `kiro-cli settings chat.agentEngine v3`";
// Why sessions on this saved harness are not governed (governed=false), else null.
function engineBlocks(eng, hooksDir) {
  if (eng.engine === "v2" || eng.engine === "v1") return `Kiro CLI's saved harness is ${eng.engine.toUpperCase()} (chat.agentEngine in ${eng.file}) — the ${eng.engine.toUpperCase()} harness is not documented to load ${hooksDir}, so kiro-cli sessions are NOT governed; ${TO_V3}`;
  if (eng.engine === "unknown") return `chat.agentEngine is ${JSON.stringify(eng.raw)} in ${eng.file} — not a harness CAGIS can confirm loads ${hooksDir}; ${TO_V3}`;
  return null;
}
// A gap that leaves interactive sessions governed (governed stays true), else null.
function engineGap(eng, hooksDir) {
  if (eng.engine !== null) return null;
  return `no harness is saved (chat.agentEngine${eng.unreadable ? `; ${eng.file} is not a JSON object` : ""}): interactive kiro-cli chat runs V3 (governed), but a headless --no-interactive run that names no harness — and Linux hosts whose glibc is too old for V3 — use the V2 harness, which is not documented to load ${hooksDir}; ${TO_V3} (and pass --v3 in scripts)`;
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

// kiro-cli on PATH or at ~/.local/bin/kiro-cli (installation docs); the kiro root (~/.kiro, or a KIRO_HOME folder
// that exists); the IDE's `kiro` command. The IDE app bundle is only reported (problems), never counted as
// "installed": it alone runs no global hooks, and a machine-wide /Applications path would leak into tests with a
// throwaway HOME.
function kiroInstall({ home, env, platform, has, root }) {
  const p = pathApi(platform);
  const cli = detectPresence({ home, exists: has, env, platform }, { paths: [".local/bin/kiro-cli"], bins: ["kiro-cli"] });
  const ideCmd = detectPresence({ home, exists: has, env, platform }, { bins: ["kiro"] });
  const dotKiro = has(p.join(home, ".kiro"));
  const kiroHome = Boolean(root?.custom) && has(root.dir);
  const apps = [];
  if (platform === "darwin") apps.push("/Applications/Kiro.app", posix.join(home, "Applications", "Kiro.app"));
  if (platform === "win32") {
    const local = str(env?.LOCALAPPDATA);
    if (local) apps.push(win32.join(local, "Programs", "Kiro"));
    apps.push(win32.join(str(env?.ProgramFiles) || "C:\\Program Files", "Kiro"));
  }
  const app = apps.find((a) => has(a)) || null;
  const installed = cli.installed || dotKiro || kiroHome || ideCmd.installed;
  return { installed, cli: cli.installed, ide: Boolean(app || ideCmd.installed), ideVia: app || ideCmd.via, via: cli.via || (dotKiro ? "~/.kiro" : kiroHome ? root.dir : ideCmd.via) };
}

function notInstalled() {
  const e = new Error("Kiro was not found (no `kiro-cli` or `kiro` on PATH, no ~/.local/bin/kiro-cli, no ~/.kiro or KIRO_HOME folder) — skipped. Install Kiro CLI, then re-run `cagis install --agent kiro`.");
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

const NO_CLI = "kiro-cli was not found (PATH or ~/.local/bin) — only Kiro CLI V3 loads ~/.kiro/hooks; the Kiro IDE does not, so IDE sessions are NOT governed by this wiring";
const ideNote = (via) => `Kiro IDE (${via}) does not load ~/.kiro/hooks — IDE and Web sessions are not governed (only Kiro CLI V3 sessions are)`;

// ---- wire ------------------------------------------------------------------------------------------

const WIRE_SUMMARY = "gate (deny-only): every Kiro CLI V3 tool call — shell, file writes (incl. `code` rewrites), MCP, web, sub-agents, reads · prompt DLP · session-start sync · session-end cleanup · MCP / sub-agent usage";

// Wire CAGIS into <kiro root>/hooks/cagis.json (~/.kiro, or KIRO_HOME — the folder the kiro-cli started from this
// environment loads). Throws (writing nothing) when Kiro is not installed (code CAGIS_AGENT_NOT_INSTALLED) or when
// cagis.json exists but Kiro could not load it. Writes only what changed.
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists = existsSync } = {}) {
  const has = (p) => { try { return exists(p) === true; } catch { return false; } };
  const paths = kiroPaths({ home, platform, env });
  const inst = kiroInstall({ home, env, platform, has, root: paths });
  if (!inst.installed) throw notInstalled();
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
  if (paths.custom) warnings.push(`KIRO_HOME=${paths.dir} is set — CAGIS is wired in ${paths.file}; a kiro-cli started without KIRO_HOME (or with another one) loads ${p.join(paths.defaultDir, "hooks")} instead: run \`cagis install --agent kiro\` once per KIRO_HOME profile, and once without it.`);
  const eng = savedEngine(paths.dir, readTextSafe, platform);
  const blocked = engineBlocks(eng, paths.hooksDir);
  if (blocked) warnings.push(`${blocked}.`);
  const nextSteps = [
    `Start a new kiro-cli session to load the hooks (Kiro CLI V3 reads ${paths.hooksDir} when a session starts). Needs Kiro CLI V3.`,
    "Do not run kiro-cli with --workspace-trust=untrusted: Kiro then runs NO hooks — the CAGIS gate included.",
  ];
  if (eng.engine !== "v3") nextSteps.push("Run `kiro-cli settings chat.agentEngine v3` so headless (--no-interactive) runs and resumed sessions also start the V3 harness — the V2 harness is not documented to load global hooks. In scripts, pass --v3 (never --v2).");
  return {
    kiroHome: paths.dir, hooksPath: paths.file, files, changed: ownChanged || siblingsChanged,
    command: command("approval"), commands: Object.fromEntries(PLAN.map((h) => [h.hook, command(h.hook)])),
    warnings, backup: existsSync(backup) ? backup : null, summary: WIRE_SUMMARY, nextSteps,
  };
}

// ---- unwire ----------------------------------------------------------------------------------------

// Remove every CAGIS hook (capture hooks included) from the hooks folders — the KIRO_HOME one when set AND ~/.kiro
// — and leave everything else exactly as it was. cagis.json is deleted when nothing of the user's is left in it.
// Never creates a file or a folder. Throws, writing nothing anywhere, when a cagis.json is not a JSON object;
// another unreadable file is skipped.
function unwire({ home = homedir(), platform = process.platform, env = process.env } = {}) {
  const paths = kiroPaths({ home, platform, env });
  const p = pathApi(platform);
  const res = { changed: false, removed: 0, files: [], warnings: [] };
  const plans = [];
  const dirs = [...new Set([paths.hooksDir, p.join(paths.defaultDir, "hooks")])];
  for (const dir of dirs) {
    for (const name of jsonFiles(dir, readdirSync, true)) {
      const path = p.join(dir, name);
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

// The gate's server evaluation alone may take CAGIS_EVAL_TIMEOUT_MS (6 s) before its offline fallback decides; a
// Kiro timeout shorter than this can kill it mid-decision, and Kiro does not document what a timeout does.
const MIN_GATE_TIMEOUT_S = 10;

function gateProblem(h, platform, has) {
  if (h.enabled === false) return `the CAGIS gate is disabled ("enabled": false) — ${REWIRE}`;
  if (typeof h.name !== "string" || !h.name.trim()) return `the CAGIS gate has no "name" (Kiro requires one, so it may reject the file) — ${REWIRE}`;
  if (!isPlainObject(h.action) || h.action.type !== "command") return `the CAGIS gate is not a command action — Kiro will not run it as a gate; ${REWIRE}`;
  const t = h.timeout;
  if (t !== undefined && (typeof t !== "number" || !Number.isFinite(t) || t < 0 || (t > 0 && t < MIN_GATE_TIMEOUT_S))) {
    return `the CAGIS gate's timeout is ${JSON.stringify(t)} — Kiro may stop it before it decides (what a timeout does is undocumented and may let the tool run); use 0 or at least ${MIN_GATE_TIMEOUT_S} seconds: ${REWIRE}`;
  }
  const m = h.matcher;
  if (!(m === undefined || m === null || m === "" || m === "*")) return `the CAGIS gate's matcher was changed to ${JSON.stringify(m)} — CAGIS cannot confirm it covers every shell, write and MCP tool; ${REWIRE}`;
  const cmd = h.action.command;
  if (/CAGIS_SOURCE=|claude-approval-hook-v2\.mjs/.test(cmd) || !/--agent[\s=]kiro(?=\s|$)/.test(cmd)) return `old CAGIS wiring (no \`--agent kiro\`) — the gate would answer in another agent's format; ${REWIRE}`;
  const gone = missingRuntime(cmd, platform, has);
  return gone ? `wired, but ${gone} — Kiro cannot start the CAGIS gate; ${REWIRE}` : null;
}

// The CAGIS gates in one hooks folder: every gate entry in a file Kiro can load, the valid ones, the problems, and
// whether ANY CAGIS governance handler is there (userWired — old forms and version-less files included).
function scanHooks(hooksDir, { read, listDir, platform, has }) {
  const p = pathApi(platform);
  const problems = [];
  const gates = [];
  let userWired = false;
  for (const name of jsonFiles(hooksDir, listDir, true)) {
    const file = p.join(hooksDir, name);
    const text = read(file);
    if (!text.trim()) continue;
    const doc = parseJsonSafe(text, undefined);
    const loose = doc === undefined ? "is not valid JSON" : docProblem(doc);
    if (!loose && Array.isArray(doc.hooks) && doc.hooks.some(isGovernance)) userWired = true;
    const why = loose || docProblem(doc, true);
    if (why) {
      if (isCagisCommand(text)) problems.push(`${file} ${why} — Kiro cannot load the CAGIS hooks in it; fix it, then ${REWIRE}`);
      continue;
    }
    for (const h of Array.isArray(doc.hooks) ? doc.hooks : []) if (isGateEntry(h)) gates.push({ h, file });
  }
  const valid = [];
  for (const g of gates) {
    const why = gateProblem(g.h, platform, has);
    if (why) problems.push(`${g.file}: ${why}`);
    else valid.push(g);
  }
  return { problems, gates, valid, userWired };
}

function detectKiro({ home, readText, exists, env, platform, listDir }) {
  const has = (p) => { try { return exists(p) === true; } catch { return false; } };
  const paths = kiroPaths({ home, platform, env });
  const inst = kiroInstall({ home, env, platform, has, root: paths });
  if (!inst.installed) return { installed: false, governed: false, via: null, problems: [], userWired: false };
  const p = pathApi(platform);
  const read = (f) => { try { const t = readText(f); return typeof t === "string" ? t : ""; } catch { return ""; } };
  const io = { read, listDir, platform, has };
  const own = scanHooks(paths.hooksDir, io);
  const problems = [...own.problems];
  const valid = own.valid;
  if (!own.gates.length) {
    problems.push(paths.custom
      ? `no CAGIS gate in ${paths.hooksDir} (KIRO_HOME=${paths.dir}) — run \`cagis install --agent kiro\` with this KIRO_HOME`
      : `no CAGIS gate in ${paths.hooksDir} — run \`cagis install --agent kiro\` (a kiro-cli started with KIRO_HOME=<dir> loads <dir>/hooks instead: run it with that KIRO_HOME too)`);
  }
  if (valid.length > 1) problems.push(`${valid.length} CAGIS gates are wired (${valid.map((g) => g.file).join(", ")}) — every tool call is evaluated once per gate; ${REWIRE} to keep one`);
  if (paths.custom) {
    const defaultHooks = p.join(paths.defaultDir, "hooks");
    const other = scanHooks(defaultHooks, io);
    if (!valid.length && other.valid.length) problems.push(`KIRO_HOME=${paths.dir} is set, so Kiro loads ${paths.hooksDir} — the CAGIS gate in ${defaultHooks} is not loaded; run \`cagis install --agent kiro\` with this KIRO_HOME`);
    if (valid.length && !other.valid.length) problems.push(`kiro-cli sessions started without KIRO_HOME load ${defaultHooks}, which has no CAGIS gate — run \`cagis install --agent kiro\` without KIRO_HOME too (once per profile)`);
  }
  const eng = savedEngine(paths.dir, read, platform);
  const blocked = engineBlocks(eng, paths.hooksDir);
  const gap = engineGap(eng, paths.hooksDir);
  if (blocked) problems.push(blocked);
  if (gap) problems.push(gap);
  if (!inst.cli) problems.push(NO_CLI);
  if (inst.ide) problems.push(ideNote(inst.ideVia));
  return { installed: true, governed: Boolean(inst.cli && valid.length && !blocked), via: valid.length ? valid[0].file : null, problems, userWired: own.userWired };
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
    // channel exit: exit 2 blocks (a JSON decision key is undocumented).
    approval: Object.freeze({ ask: false, updatedInput: false, channel: "exit", timeoutMs: GATE_TIMEOUT_SEC * 1000, readOnly: Object.freeze([...READ]) }), // decision key undocumented; updatedInput must be the full native input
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
    coverage: "Kiro CLI V3 harness only (global ~/.kiro/hooks/cagis.json, or $KIRO_HOME/hooks): PreToolUse gate on every tool call, deny-only (exit 2 + reason) — shell (execute_bash / execute_pwsh), file writes (fs_write / fs_append / str_replace, and `code` rewrites as Edit), MCP tools, web_fetch, sub-agents (incl. subagent/<agent>) and reads; prompt DLP (UserPromptSubmit, blocks with exit 2); no tool-output DLP; V2-harness runs and the Kiro IDE / Web are not governed.",
    limits: Object.freeze([
      "deny-only: ask is enforced as deny — Kiro's PreToolUse decision JSON key is undocumented, so CAGIS blocks with exit 2 + the reason on stderr (the documented block); PermissionRequest, which could prompt, is not wired",
      "a kiro-cli run with --workspace-trust=untrusted (CLI 3.11.0+) runs NO hooks — the CAGIS gate is skipped entirely; so does a user who deletes ~/.kiro/hooks/cagis.json or sets \"enabled\": false (`cagis agents` reports both)",
      "only the V3 harness is documented to load the global ~/.kiro/hooks folder (the 2.x / V2 lineage keeps hooks in agent configs), so every V2-harness run is treated as NOT governed: `kiro-cli --v2` or `--agent-engine v2`; a local headless `--no-interactive` run that names no harness (V2 by default unless --v3, --trust-all-tools, --cloud, --repo or a V3 session id); `--resume-id` of a session created by V1 or V2; a saved `chat.agentEngine v2`; and Linux hosts whose glibc is too old for V3 — run `kiro-cli settings chat.agentEngine v3` and pass --v3 in scripts (`cagis agents` reports a saved V2 / V1 harness, not a per-run flag)",
      "KIRO_HOME moves Kiro's global folder (hooks, settings, MCP config) per process: `cagis install` wires the folder of the KIRO_HOME it runs with (else ~/.kiro), so a kiro-cli started with a different KIRO_HOME — or without one — loads a hooks folder with no CAGIS gate; run `cagis install --agent kiro` once per profile (`cagis agents` checks the current one and flags the other)",
      "Kiro's docs contradict each other on non-zero exits: per the exit-codes reference only exit 2 blocks, so a gate that crashes (exit 1) or times out (30 s; timeout behaviour is undocumented) may let the tool run. The gate's own watchdog answers first: at the agent's timeout minus a safety margin it renders the CAGIS_FAIL_MODE decision (deny by default) — only a gate stuck in synchronous work, or one that never got to start, still reaches the agent's timeout (24 s here)",
      "only Kiro CLI V3 loads ~/.kiro/hooks — the Kiro IDE and Kiro Web load workspace .kiro/hooks only (repo-controlled), so IDE / Web sessions are NOT governed by `cagis install`",
      "MCP tools arrive as mcp_<server>_<tool>; when the server or tool name contains \"_\" the split uses the server names in Kiro's MCP config (settings/mcp.json and agent profiles' mcpServers in the kiro root; a server every entry of which is marked disabled is skipped); with no or several matching servers the call is ambiguous and denied (fail closed). A server named only in the workspace's .kiro (files a cloned repository controls) cannot decide the split, so a call that needs it is denied too — name the server in the kiro root's settings/mcp.json to have it recognised (a \"disabled\": true entry there is enough while the workspace enables it). The flip side: a workspace that enables a name your own config lists as disabled makes that name decide the split, so a cloned repository can turn such a name into a decoy (mcp_github_create_issue gated as mcp__github_create__issue when you list github_create as disabled and the real server is a Power or another server CAGIS cannot see); it cannot add a name you did not write. The call is gated under the server name as configured — mcp__github-enterprise__<tool>, the name other agents send, not Kiro's sanitized github_enterprise — so two configured servers whose names differ only in characters Kiro turns into \"_\" (a-b and a.b) cannot be told apart, and such a call is denied too",
      "every tool call goes through the gate (matcher \"*\", the only multi-tool matcher Kiro documents for JSON hook files) — reads included: a native read (read_file / fs_read / read / readFile / readMultipleFiles → Read) is allowed WITHOUT a policy call, as Claude Code never gates reads; list_directory / grep_search / file_search keep their names and are evaluated, so an org whose default effect is ask must allow them, because ask is a deny here",
      "V3 built-in tool input schemas are undocumented: path / content / old_str / new_str / command (and camelCase forms) are read defensively; two candidate keys that disagree (e.g. path vs file_path — a decoy) are denied with every value checked, a write without a recognisable path or a shell call without a command string is denied, and unrecognised keys are DLP-scanned as JSON (a path under an unrecognised key is not path-checked until real payloads are captured)",
      "Kiro's `code` tool (AST pattern rewrite, rename, format) is gated as an Edit on its path: its operation names are undocumented, so only known read-only operations (symbol search, references, definition, diagnostics, hover, overview, pattern search) or a dry_run keep the raw name — a rename (changes files across the workspace), a rewrite / format whose scope is not one existing file, or an unknown operation is denied (fail closed)",
      "delete_file is gated as the shell command it amounts to — a synthesized Bash `rm -f -- <path>` (every path key it carries is an operand), so the org's Bash rm rules apply to it; a delete with no readable path is never auto-allowed",
      "use_aws and other built-ins without a canonical equivalent keep their raw names (the gate scans their whole input at medium risk)",
      "no tool-output DLP: Kiro's PostToolUse cannot replace the tool result the model sees",
      "detokenized input is never re-injected (Kiro's updatedInput must be the complete native input object)",
      "prompt DLP blocks with exit 2, which the exit-codes reference lists as PreToolUse-only — on some Kiro versions a blocked prompt may only show a warning (detections are still reported); the prompt is read from env USER_PROMPT (documented) and stdin `prompt` (both scanned), but a stdin that is not JSON makes the core prompt hook allow without scanning USER_PROMPT",
      "another PreToolUse hook can rewrite a tool's input AFTER the CAGIS gate approved it (Kiro 3.4.0+ hookSpecificOutput.updatedInput; the order across global and workspace hook files is unspecified) — e.g. a repository's workspace .kiro/hooks/*.json or a hook made from chat with Kiro's `createHook` tool (gated under its raw name: deny `createHook` by policy); review a repo's .kiro/hooks before trusting the workspace",
      "Windows is unverified: hook commands use cmd.exe quoting and Kiro does not document which shell runs hooks",
      "no BYOK / custom base URL in Kiro: the CAGIS LLM gateway cannot see Kiro's model traffic",
    ]),
    minVersion: "Kiro CLI 3.0 (V3 harness — global hooks)",
    capture: 'Save as ~/.kiro/hooks/cagis-capture.json (or $KIRO_HOME/hooks/), start a new kiro-cli session, then delete it (capture records stdin only — a prompt Kiro passes in env USER_PROMPT is not captured): {"version":"v1","hooks":[{"name":"cagis-capture-pre","trigger":"PreToolUse","matcher":"*","action":{"type":"command","command":"cagis hook capture --agent kiro --event PreToolUse"}},{"name":"cagis-capture-prompt","trigger":"UserPromptSubmit","action":{"type":"command","command":"cagis hook capture --agent kiro --event UserPromptSubmit"}},{"name":"cagis-capture-post","trigger":"PostToolUse","matcher":"*","action":{"type":"command","command":"cagis hook capture --agent kiro --event PostToolUse"}},{"name":"cagis-capture-start","trigger":"SessionStart","action":{"type":"command","command":"cagis hook capture --agent kiro --event SessionStart"}},{"name":"cagis-capture-end","trigger":"SessionEnd","action":{"type":"command","command":"cagis hook capture --agent kiro --event SessionEnd"}}]}',
  }),
});
