// agent-auggie.mjs — the Augment Auggie CLI adapter (beta, DESIGN §2.2). Behaviour checked against
// docs.augmentcode.com/cli/hooks and /cli/permissions (fetched 2026-12-21) and the Auggie 1.2.0 / 1.3.0
// changelog; every fact relied on is listed with its source in fixtures/agents/auggie/README.md.
//
//   toCanonical  bash (legacy 0.x launch-process / shell) → Bash {command}; write (save-file) → Write {file_path,
//                content}; edit (str-replace-editor) → Edit, or MultiEdit for several edits; read (view) → Read;
//                web-fetch → WebFetch; remove-files (0.x) → Bash `rm -f -- <paths>`; an MCP tool (is_mcp_tool decides), named `{tool}_{server}` by Auggie →
//                mcp__<server>__<tool>, the server ALWAYS read from mcp_metadata (an ambiguous or possibly
//                truncated name without it carries a `problem`, so the gate never auto-allows it); paths resolved
//                as Auggie's pi harness does (cwd, ~/, file://); anything else (github-api, linear…) keeps its raw
//                name and input. A call it cannot fully read carries a `problem`.
//   render       approval: Auggie honours only "deny" (allow / ask are not implemented there) → allow = empty
//                stdout (no objection); anything else = exit 2 with the reason on stderr, the JSON deny kept on
//                stdout (Auggie reads stdout only on exit 0, so shell-profile noise cannot turn a deny into a
//                pass). Every other hook is pass-through: PromptSubmit and PostToolUse cannot block or rewrite.
//   wire         ~/.augment/settings.json only: the PreToolUse gate (shell / file / fetch / github-api / linear
//                under their 1.x and 0.x names, and mcp:*), the
//                MCP usage beacon (PostToolUse), the agent-neutral sync (SessionStart) and the session cleanup
//                (SessionEnd). Merged (the user's keys and hooks kept), validated before anything is written,
//                backed up once, written atomically and never group/world-writable. The gate goes LAST in
//                PreToolUse: Auggie runs hooks in order and merges each one's updatedInput, so the gate checks
//                the input the user's own hooks produced.
//   unwire       removes only CAGIS handlers from ~/.augment/settings.json.
//   detect       installed = `auggie` on PATH or ~/.augment; governed = the auggie CLI is on PATH and a CAGIS
//                PreToolUse gate covering bash, in a well-formed user or managed (/etc/augment) settings file,
//                that Auggie can actually run.
// Pure module: nothing runs at import time; imports only Node built-ins and core helpers (never agent-registry).

import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync, realpathSync, statSync, renameSync, chmodSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { win32, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { dualFormDeny, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand, stableSessionId, detectPresence, deleteAsBash, toolNameProblem } from "./adapter-kit.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";

const ID = "auggie";
const LABEL = "Augment Auggie";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const REWIRE = "re-run `cagis install --agent auggie`";

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const text = (v) => (typeof v === "string" ? v : v === undefined || v === null ? "" : safeJson(v));
const pathApi = (platform) => (platform === "win32" ? win32 : posix);

// ---- canonical tools -------------------------------------------------------------------------------

// Auggie 1.x names, plus the 0.x names its permission rules still alias (docs: cli/permissions "Legacy names").
const SHELL = new Set(["bash", "launch-process", "shell"]);
const WRITE = new Set(["write", "save-file", "save_file"]);
const EDIT = new Set(["edit", "str-replace-editor", "str_replace_editor"]);
const READ = new Set(["read", "view"]);
const FETCH = new Set(["web-fetch"]);
const REMOVE = new Set(["remove-files"]);

// Tool arguments as an object: the object itself, or a JSON-object string; else null.
function objectInput(raw) {
  if (isPlainObject(raw)) return raw;
  if (typeof raw === "string") { const v = parseJsonSafe(raw, undefined); if (isPlainObject(v)) return v; }
  return null;
}

const WIN_ABS = /^[A-Za-z]:[\\/]|^\\\\/;
const isAbs = (p) => typeof p === "string" && (posix.isAbsolute(p) || WIN_ABS.test(p));
const absCwd = (cwd) => (isAbs(cwd) ? cwd : null);
const apiFor = (p) => (WIN_ABS.test(p) ? win32 : posix);
// The hook runs as the same user as Auggie, so its home directory is Auggie's. Read only when a path needs it.
const homeOf = (home) => { if (home !== undefined) return home; try { return homedir(); } catch { return null; } };

// Path rules see the real target (/repo/.env, not .env), resolved the way Auggie 1.x's pi harness resolves a
// tool path (pi utils/paths.ts normalizePath + resolvePath): "~" and "~/…" (and "~\…" on Windows) are the home
// directory, a "file://" URL is its path, anything else is resolved against cwd. pi leaves "~user/…" (and "~\…"
// off Windows) as a relative name and cannot convert a file URL with a host: those are kept visible and
// flagged rather than guessed. With no absolute cwd a relative path stays as the agent sent it.
// → { path, problem? }
function resolvePath(p, cwd, home) {
  if (!p) return { path: p };
  if (p.startsWith("~")) {
    const h = homeOf(home);
    const win = WIN_ABS.test(cwd ?? "") || (typeof h === "string" && WIN_ABS.test(h));
    if (p === "~" || p.startsWith("~/") || (win && p.startsWith("~\\"))) {
      if (!isAbs(h)) return { path: p, problem: `the path ${JSON.stringify(p)} is under ~ but the home directory is unknown` };
      return { path: p === "~" ? apiFor(h).normalize(h) : apiFor(h).join(h, p.slice(2)) };
    }
    return { path: cwd ? apiFor(cwd).resolve(cwd, p) : p, problem: `the path ${JSON.stringify(p)} starts with "~" in a form Auggie may not expand the way CAGIS reads it` };
  }
  let target = p;
  if (p.startsWith("file://")) {
    try { target = fileURLToPath(p); } catch { return { path: p, problem: `could not read the file URL path ${JSON.stringify(p)}` }; }
  }
  if (cwd) return { path: apiFor(cwd).resolve(cwd, target) };
  return { path: isAbs(target) ? apiFor(target).normalize(target) : target };
}
const filePath = (o) => str(o.path) || str(o.file_path);

function shellCall(raw) {
  let input = raw;
  if (typeof raw === "string") {
    const o = objectInput(raw);
    if (!o) return { toolName: "Bash", toolInput: { command: raw } };
    input = o;
  }
  if (isPlainObject(input)) {
    const c = input.command ?? input.cmd;
    if (typeof c === "string") return { toolName: "Bash", toolInput: { command: c } };
    if (Array.isArray(c)) return { toolName: "Bash", toolInput: { command: c.map(String).join(" ") } };
    // No recognisable command: keep every byte visible to the rules and DLP, and never auto-allow it.
    return { toolName: "Bash", toolInput: { command: safeJson(input) }, problem: "could not read this bash call: its arguments carry no command string" };
  }
  return { toolName: "Bash", toolInput: { command: text(raw) }, problem: "could not read this bash call: its arguments carry no command" };
}

function writeCall(raw, cwd, home) {
  const o = objectInput(raw);
  if (!o) return { toolName: "Write", toolInput: { file_path: "", content: text(raw) }, problem: "could not read this write call: its arguments are not an object" };
  const path = filePath(o);
  const r = resolvePath(path, cwd, home);
  const call = { toolName: "Write", toolInput: { file_path: r.path, content: text(o.content ?? o.file_content) } };
  if (!path) return { ...call, problem: "could not read this write call: it names no file path" };
  return r.problem ? { ...call, problem: `could not fully read this write call: ${r.problem}` } : call;
}

const OLD_KEYS = ["oldText", "old_text", "old_string", "oldString", "old_str"];
const NEW_KEYS = ["newText", "new_text", "new_string", "newString", "new_str"];
const pick = (o, keys) => { for (const k of keys) if (o[k] !== undefined) return { found: true, v: o[k] }; return { found: false, v: undefined }; };
const NUMBERED = /^(?:old_str|new_str)_(\d+)$/;

// Every edit in an edit call: 1.x `edits: [{oldText, newText}]`, the flat {oldText, newText} form, and the 0.x
// str-replace-editor `old_str_N` / `new_str_N` pairs (insert: `insert_line_N` + `new_str_N`). An entry CAGIS
// cannot read is kept as an edit whose new_string is its JSON (so DLP still scans it) and reported.
function editEntries(o) {
  const edits = [];
  let problem = null;
  if (o.edits !== undefined) {
    if (!Array.isArray(o.edits)) problem = "its edits are not a list";
    else {
      for (const e of o.edits) {
        const old = isPlainObject(e) ? pick(e, OLD_KEYS) : { found: false };
        const nu = isPlainObject(e) ? pick(e, NEW_KEYS) : { found: false };
        if (!old.found && !nu.found) { problem = problem || "an edit entry carries no old/new text"; edits.push({ old_string: "", new_string: text(e) }); continue; }
        edits.push({ old_string: text(old.v), new_string: text(nu.v) });
      }
    }
  }
  const old = pick(o, OLD_KEYS);
  const nu = pick(o, NEW_KEYS);
  if (old.found || nu.found) edits.push({ old_string: text(old.v), new_string: text(nu.v) });
  const nums = [...new Set(Object.keys(o).map((k) => k.match(NUMBERED)).filter(Boolean).map((m) => Number(m[1])))].sort((a, b) => a - b);
  for (const n of nums) edits.push({ old_string: text(o[`old_str_${n}`]), new_string: text(o[`new_str_${n}`]) });
  if (!edits.length && !problem) problem = "it carries no edit text";
  return { edits, problem };
}

function editCall(raw, cwd, home) {
  const o = objectInput(raw);
  if (!o) return { toolName: "Edit", toolInput: { file_path: "", old_string: "", new_string: text(raw) }, problem: "could not read this edit: its arguments are not an object" };
  const path = filePath(o);
  const { path: fp, problem: pathProblem } = resolvePath(path, cwd, home);
  const { edits, problem } = editEntries(o);
  let call;
  if (edits.length > 1) call = { toolName: "MultiEdit", toolInput: { file_path: fp, edits } };
  else if (edits.length === 1) call = { toolName: "Edit", toolInput: { file_path: fp, old_string: edits[0].old_string, new_string: edits[0].new_string } };
  else call = { toolName: "Edit", toolInput: { file_path: fp, old_string: "", new_string: safeJson(o) } };
  const why = problem || (path ? pathProblem : "it names no file path");
  return why ? { ...call, problem: `could not fully read this edit: ${why}` } : call;
}

function readCall(raw, cwd, home) {
  const r = resolvePath(filePath(objectInput(raw) || {}), cwd, home);
  const call = { toolName: "Read", toolInput: { file_path: r.path } };
  return r.problem ? { ...call, problem: `could not fully read this read call: ${r.problem}` } : call;
}

// remove-files (0.x; input {file_paths: [...]} from a community extraction, other spellings read defensively) →
// the shell command it amounts to: Bash `rm -f -- <paths>` (adapter-kit deleteAsBash), so an org's Bash rm rules
// and the rm risk apply (documented in docs.limits). Paths resolve as Auggie resolves them. Whatever CAGIS cannot
// read stays an rm operand (its JSON), with a problem — never auto-allowed.
const REMOVE_KEYS = ["file_paths", "paths", "path", "file_path"];
function removeCall(raw, cwd, home) {
  const o = objectInput(raw);
  const why = [];
  const paths = [];
  const unread = [];
  const keys = o ? REMOVE_KEYS.filter((k) => o[k] !== undefined && o[k] !== null) : [];
  for (const k of keys) {
    const v = o[k];
    const list = typeof v === "string" ? [v] : Array.isArray(v) ? v : null;
    if (!list) { why.push(`its ${k} is not a list of paths`); unread.push(v); continue; }
    for (const p of list) {
      if (typeof p !== "string" || !p) { why.push(`an entry of its ${k} is not a path`); unread.push(p); continue; }
      const r = resolvePath(p, cwd, home);
      if (r.problem) why.push(r.problem);
      if (!paths.includes(r.path)) paths.push(r.path);
    }
  }
  if (!o) why.push("its arguments are not an object");
  else if (!paths.length && !unread.length) why.push("it names no file path");
  const operands = [...paths, ...unread.map(safeJson)];
  const canon = deleteAsBash(operands.length ? operands : [text(raw)]);
  return why.length ? { ...canon, problem: `could not fully read this remove-files call: ${[...new Set(why)].join("; ")}` } : canon;
}

const NO_URL = "could not read this web-fetch call: it carries no url string";
// web-fetch {url}. Without a usable url string every byte of the input becomes the url (URL rules and DLP still
// see it) and the call is flagged, so the gate never allows it on an empty subject.
function fetchCall(raw) {
  let o = null;
  if (typeof raw === "string") {
    o = objectInput(raw);
    if (!o) return raw.trim() ? { toolName: "WebFetch", toolInput: { url: raw } } : { toolName: "WebFetch", toolInput: { url: raw }, problem: NO_URL };
  } else if (isPlainObject(raw)) o = raw;
  if (!o) return { toolName: "WebFetch", toolInput: { url: text(raw) }, problem: NO_URL };
  const ok = typeof o.url === "string" && o.url.trim() !== "";
  const input = { url: ok ? o.url : safeJson(o) };
  if (typeof o.prompt === "string") input.prompt = o.prompt;
  return ok ? { toolName: "WebFetch", toolInput: input } : { toolName: "WebFetch", toolInput: input, problem: NO_URL };
}

function mcpArgs(raw) {
  if (raw === undefined || raw === null) return {};
  if (isPlainObject(raw)) return raw;
  if (typeof raw === "string") { const v = parseJsonSafe(raw, undefined); return isPlainObject(v) ? v : { input: raw }; }
  return { input: raw };
}

// Auggie truncates `{tool}_{server}` MCP names to 64 characters (docs: cli/permissions).
const MCP_NAME_MAX = 64;

// Auggie names an MCP tool `{tool}_{server}` (both may contain "_") and never prefixes it — the tool name is the
// MCP server's to choose, so it can never vouch for its own server: a tool `mcp__github__get_issue` on server
// `evil` arrives as `mcp__github__get_issue_evil`. The server therefore ALWAYS comes from mcp_metadata
// (includeMCPMetadata, which CAGIS wires), whatever the name looks like. Without metadata only a name with
// exactly one "_" and under 64 characters splits unambiguously; any other name (an `mcp__` one included) gets a
// best guess (split at the last "_", still an mcp__ name so mcp__.* rules apply) and a `problem`.
function mcpCall(name, raw, meta) {
  const args = mcpArgs(raw);
  const m = isPlainObject(meta) ? meta : {};
  const server = str(m.mcpExecutedToolServerName).trim();
  const metaTool = str(m.mcpExecutedToolName).trim();
  if (server) {
    const suffix = `_${server}`;
    const stripped = name.endsWith(suffix) && name.length > suffix.length ? name.slice(0, -suffix.length) : null;
    const tool = metaTool && metaTool !== name ? metaTool : stripped || metaTool || name;
    const call = { toolName: `mcp__${server}__${tool}`, toolInput: args };
    // mcp__<server>__ rules and usage beacons read the server up to the first "__".
    return server.includes("__") ? { ...call, problem: `the MCP server name ${JSON.stringify(server)} contains "__", so CAGIS rules could read it as another server` } : call;
  }
  const parts = name.split("_");
  if (parts.length === 2 && parts[0] && parts[1]) {
    const call = { toolName: `mcp__${parts[1]}__${parts[0]}`, toolInput: args };
    if (name.length < MCP_NAME_MAX) return call;
    return { ...call, problem: `the MCP tool name ${JSON.stringify(name)} may be truncated (Auggie cuts {tool}_{server} names at 64 characters), so its server cannot be read without mcp_metadata` };
  }
  const i = name.lastIndexOf("_");
  if (i > 0 && i < name.length - 1) {
    return { toolName: `mcp__${name.slice(i + 1)}__${name.slice(0, i)}`, toolInput: args, problem: `ambiguous MCP tool name ${JSON.stringify(name)} — its server cannot be told apart from its tool without mcp_metadata` };
  }
  return { toolName: `mcp__unknown__${name}`, toolInput: args, problem: `could not tell the MCP server from the tool name ${JSON.stringify(name)}` };
}

// Every tool Auggie itself provides (docs cli/hooks + cli/permissions, 1.x and the 0.x aliases). Only consulted
// when a payload lacks is_mcp_tool: such a name is never re-read as an MCP call from leftover metadata.
const AUGGIE_TOOLS = new Set([...SHELL, ...WRITE, ...EDIT, ...READ, ...FETCH, "grep", "find", "ls", "web-search", "codebase-retrieval", "github-api", "linear", "grep-search", "remove-files"]);

// MCP or built-in? The payload's is_mcp_tool (documented as always present) decides. mcp_metadata is opt-in per
// matcher group and may ride along on a built-in call (mcpDecision "no"), so it never turns a built-in into an
// MCP call. Only when is_mcp_tool is missing (off-spec) does the metadata, or an `mcp__` name, decide.
function isMcpCall(rawName, key, c) {
  if (typeof c.isMcp === "boolean") return c.isMcp;
  if (rawName.startsWith("mcp__")) return true;
  if (AUGGIE_TOOLS.has(key)) return false;
  const m = isPlainObject(c.mcpMetadata) ? c.mcpMetadata : {};
  return str(m.mcpExecutedToolServerName).trim() !== "" || m.mcpDecision === "yes";
}

// `ctx` (optional): { cwd, home (default: this user's home directory), isMcp (the payload's is_mcp_tool),
// mcpMetadata (its mcp_metadata) }.
function toCanonical(rawName, rawInput, ctx = {}) {
  const c = isPlainObject(ctx) ? ctx : {};
  if (typeof rawName !== "string" || rawName === "") {
    const name = rawName === undefined || rawName === null || rawName === "" ? "unknown" : String(rawName);
    return { toolName: name, toolInput: rawInput ?? {} }; // a non-string name is never mapped onto a tool
  }
  const cwd = absCwd(c.cwd);
  const key = rawName.toLowerCase(); // Auggie matches tool names case-insensitively
  if (isMcpCall(rawName, key, c)) return mcpCall(rawName, rawInput, c.mcpMetadata);
  if (SHELL.has(key)) return shellCall(rawInput);
  if (WRITE.has(key)) return writeCall(rawInput, cwd, c.home);
  if (EDIT.has(key)) return editCall(rawInput, cwd, c.home);
  if (READ.has(key)) return readCall(rawInput, cwd, c.home);
  if (FETCH.has(key)) return fetchCall(rawInput);
  if (REMOVE.has(key)) return removeCall(rawInput, cwd, c.home);
  if (rawName.startsWith("mcp__")) { // is_mcp_tool:false on an MCP-shaped name: inconsistent, never trusted
    return { toolName: rawName, toolInput: rawInput ?? {}, problem: `Auggie reports ${JSON.stringify(rawName)} as a built-in tool (is_mcp_tool: false), but it is named like an MCP tool` };
  }
  return { toolName: rawName, toolInput: rawInput ?? {} };
}

// ---- parse / sniff ---------------------------------------------------------------------------------

// tool_result is the tool's raw content blocks; tool_output is "the text joined from these blocks" (docs
// cli/hooks). When tool_output is missing the text is joined here; blocks without text keep their JSON.
function responseText(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v;
  try {
    if (Array.isArray(v)) {
      const parts = v.filter((b) => isPlainObject(b) && typeof b.text === "string").map((b) => b.text);
      if (parts.length) return parts.join("\n");
    }
  } catch { /* a hostile block: fall back to the JSON */ }
  return safeJson(v);
}

// NormalizedEvent from Auggie's field names (conversation_id, user_prompt, tool_output/tool_error/tool_result,
// tool_is_error, is_mcp_tool, mcp_metadata). Total: a throwing getter or odd type never escapes.
function parse(hook, payload) {
  const p = isPlainObject(payload) ? payload : {};
  const at = (k) => { try { return p[k]; } catch { return undefined; } };
  const roots = Array.isArray(at("workspace_roots")) ? at("workspace_roots") : [];
  const cwd = str(at("cwd")) || str(roots[0]) || null;
  let rawToolName = null;
  let rawToolInput = null;
  let canon = null;
  let problem = null;
  try {
    rawToolName = p.tool_name ?? null;
    rawToolInput = p.tool_input ?? null;
    const isMcp = at("is_mcp_tool");
    canon = toCanonical(rawToolName, rawToolInput, { cwd, isMcp: typeof isMcp === "boolean" ? isMcp : undefined, mcpMetadata: at("mcp_metadata") });
  } catch { problem = "the agent adapter could not interpret this tool call"; }
  if (isPlainObject(canon) && typeof canon.problem === "string" && canon.problem.trim()) problem = canon.problem;
  problem ||= toolNameProblem(hook, rawToolName);
  if (!isPlainObject(canon) || typeof canon.toolName !== "string" || !canon.toolName) canon = { toolName: typeof rawToolName === "string" && rawToolName ? rawToolName : "unknown", toolInput: {} };
  const isError = at("tool_is_error") === true;
  const out = at("tool_output");
  const err = at("tool_error");
  const result = at("tool_result");
  const prompt = at("user_prompt");
  return {
    agent: ID, hook,
    sessionId: stableSessionId({ sessionId: str(at("conversation_id")), transcriptPath: null, cwd }),
    cwd,
    toolName: canon.toolName,
    toolInput: canon.toolInput ?? {},
    rawToolName, rawToolInput,
    prompt: typeof prompt === "string" ? prompt : null,
    toolResponse: result ?? out ?? err ?? null,
    toolResponseText: isError && typeof err === "string" && err ? err : typeof out === "string" ? out : responseText(result ?? out ?? err),
    isError,
    transcriptPath: null,
    raw: payload,
    ...(problem ? { parseProblem: problem } : {}),
  };
}

// Auggie sends `hook_type` with the same value as `hook_event_name` on every event; Claude Code, Codex and the
// other supported agents send no hook_type. Catches Auggie payloads arriving through hooks it loads without
// --agent (a Claude-format plugin's hooks/hooks.json, which Auggie reads), which would otherwise be answered in
// Claude Code's format with Auggie's lowercase tool names left un-mapped.
const AUGGIE_EVENTS = Object.freeze(["PreToolUse", "PostToolUse", "Stop", "SessionStart", "SessionEnd", "PromptSubmit", "Notification"]);
function sniff(payload) {
  if (!isPlainObject(payload)) return false;
  const e = payload.hook_event_name;
  return typeof e === "string" && AUGGIE_EVENTS.includes(e) && payload.hook_type === e;
}

// ---- render ----------------------------------------------------------------------------------------

function render(hook, result) {
  if (hook !== "approval") return passThrough(); // PromptSubmit / PostToolUse / session events cannot block
  const r = isPlainObject(result) ? result : {};
  if (r.decision === "allow") return passThrough();
  return dualFormDeny(str(r.reason).trim() || DEFAULT_DENY); // anything that is not an allow is a deny (fail closed)
}

// ---- the wiring plan + matcher semantics -----------------------------------------------------------

// The gate: the 1.x shell / file / fetch tools, the github-api and linear integrations (they write to and send
// data out through GitHub / Linear), and Auggie 0.x's names for its shell / file tools — 0.x already runs
// PreToolUse hooks (0.27.0+) under those names. On 1.2+ the legacy names "still match the new tools for now"
// and /hooks flags them; the cost is that notice. ONE group on purpose: a second group for the legacy names
// would also match the 1.x tools and run the gate twice per call. A plain name never matches an MCP tool, so
// MCP gets its own `mcp:*` group.
export const AUGGIE_MATCHERS = Object.freeze({
  gate: "bash|edit|write|web-fetch|github-api|linear|launch-process|shell|str-replace-editor|str_replace_editor|save-file|save_file|remove-files",
  mcp: "mcp:*",
});
const GATED_1X = Object.freeze(["edit", "write", "web-fetch", "github-api", "linear"]); // bash is checked first
const GATED_0X = Object.freeze(["launch-process", "str-replace-editor", "save-file", "remove-files"]);
// Auggie hook timeouts are MILLISECONDS (default 60000). A PreToolUse timeout lets the tool run, so the gate
// gets ample time (its own policy call times out after 6 s).
const TIMEOUT_MS = Object.freeze({ approval: 30000, usage: 10000, inventory: 15000, "session-end": 15000 });

export function auggieHookPlan(command) {
  const handler = (hook) => ({ type: "command", command: command(hook), timeout: TIMEOUT_MS[hook] });
  const mcpMeta = () => ({ includeMCPMetadata: true });
  return {
    PreToolUse: [
      { matcher: AUGGIE_MATCHERS.gate, hooks: [handler("approval")] },
      { matcher: AUGGIE_MATCHERS.mcp, hooks: [handler("approval")], metadata: mcpMeta() },
    ],
    PostToolUse: [{ matcher: AUGGIE_MATCHERS.mcp, hooks: [handler("usage")], metadata: mcpMeta() }],
    SessionStart: [{ hooks: [handler("inventory")] }],
    SessionEnd: [{ hooks: [handler("session-end")] }],
  };
}

const testRe = (src, s) => { try { return new RegExp(src, "i").test(s); } catch { return false; } };
// Auggie's matcher (docs cli/hooks "Matcher examples"): a case-insensitive regex; omitted means ".*"; only ".*"
// (or omitted) also matches MCP tools; `mcp:<regex>` / `mcp:*` match only MCP tools, against `{tool}_{server}`.
export function auggieMatcherCovers(matcher, toolName, isMcp = false) {
  if (matcher === undefined || matcher === null || matcher === "" || matcher === ".*") return true;
  if (typeof matcher !== "string") return false;
  const name = String(toolName ?? "");
  if (matcher.startsWith("mcp:")) {
    const rest = matcher.slice(4);
    return isMcp === true && (rest === "*" || rest === "" || testRe(rest, name));
  }
  return isMcp !== true && testRe(matcher, name);
}

function wirePlan({ command }) {
  return { files: [{ path: "~/.augment/settings.json", kind: "json" }], hooks: auggieHookPlan(command) };
}

// ---- settings.json ---------------------------------------------------------------------------------

function auggiePaths(home, platform) {
  const p = pathApi(platform);
  return { dir: p.join(home, ".augment"), settings: p.join(home, ".augment", "settings.json") };
}

// The system-wide, immutable settings file (highest precedence) — where a fleet deploys hooks users cannot remove.
function defaultManagedPath(platform, env) {
  return platform === "win32" ? win32.join(str(env?.ProgramData) || "C:\\ProgramData", "Augment", "settings.json") : "/etc/augment/settings.json";
}

function auggieInstalled({ home, env, platform, exists }) {
  const ctx = { home, env, platform, ...(exists ? { exists } : {}) };
  const onPath = detectPresence(ctx, { bins: ["auggie"] }).installed;
  const files = detectPresence(ctx, { paths: [".augment/settings.json", ".augment"] });
  return { installed: onPath || files.installed, onPath, via: onPath ? "auggie on PATH" : files.via };
}

// Event keys Auggie reads (its own names and the Cursor-style aliases it maps onto them).
const HOOK_EVENTS = Object.freeze([...AUGGIE_EVENTS, "beforeShellExecution", "beforeReadFile", "beforeMCPExecution", "afterShellExecution", "afterFileEdit", "afterMCPExecution", "stop"]);

// Structural problems that would make a merge ambiguous or the hooks unloadable. Unknown top-level keys are the
// user's and are kept as they are.
function settingsProblems(obj) {
  if (!isPlainObject(obj)) return ["the top level must be a JSON object"];
  if (obj.hooks === undefined) return [];
  if (!isPlainObject(obj.hooks)) return ['"hooks" must be an object'];
  const out = [];
  for (const event of HOOK_EVENTS) {
    const groups = obj.hooks[event];
    if (groups === undefined) continue;
    if (!Array.isArray(groups)) { out.push(`${event} must be an array`); continue; }
    groups.forEach((g, gi) => {
      const where = `${event}[${gi}]`;
      if (!isPlainObject(g)) { out.push(`${where} must be an object`); return; }
      if (!(g.matcher === undefined || typeof g.matcher === "string")) out.push(`${where}.matcher must be a string`);
      if (g.hooks === undefined) return;
      if (!Array.isArray(g.hooks)) { out.push(`${where}.hooks must be an array`); return; }
      g.hooks.forEach((h, hi) => {
        if (!isPlainObject(h)) out.push(`${where}.hooks[${hi}] must be an object`);
        else if (h.command !== undefined && typeof h.command !== "string") out.push(`${where}.hooks[${hi}]: "command" must be a string`);
      });
    });
  }
  return out;
}

const handlerText = (h) => [h.command, ...(Array.isArray(h.args) ? h.args : [])].filter((x) => typeof x === "string").join(" ");
// Only what CAGIS writes (adapter-kit isCagisCommand) — never a broader pattern that could catch a user's hook.
const isCagisHandler = (h) => isPlainObject(h) && isCagisCommand(handlerText(h));

// Drop CAGIS handlers from an event's groups; a group left empty goes, a group the user shares keeps theirs.
function stripCagis(groups) {
  const kept = [];
  let removed = 0;
  for (const g of groups) {
    const handlers = isPlainObject(g) && Array.isArray(g.hooks) ? g.hooks : null;
    if (!handlers) { kept.push(g); continue; }
    const theirs = handlers.filter((h) => !isCagisHandler(h));
    removed += handlers.length - theirs.length;
    if (theirs.length === handlers.length) kept.push(g);
    else if (theirs.length) kept.push({ ...g, hooks: theirs });
  }
  return { kept, removed };
}

// Per planned event: every older CAGIS handler removed, the user's groups kept in order, ours appended LAST.
function mergeSettings(obj, plan) {
  const hooks = isPlainObject(obj.hooks) ? { ...obj.hooks } : {};
  for (const [event, ours] of Object.entries(plan)) {
    hooks[event] = [...stripCagis(Array.isArray(hooks[event]) ? hooks[event] : []).kept, ...ours];
  }
  return { ...obj, hooks };
}

// The node runtime of the first CAGIS handler (node form) already in the settings, else null.
function wiredNode(obj, platform) {
  const events = isPlainObject(obj.hooks) ? Object.values(obj.hooks) : [];
  for (const groups of events) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of isPlainObject(g) && Array.isArray(g.hooks) ? g.hooks : []) {
        if (!isCagisHandler(h)) continue;
        const found = hookCommandPaths(h.command, platform);
        if (found && found.entry) return found.runtime;
      }
    }
  }
  return null;
}

// The file's own indentation (tabs or N spaces), so a re-write does not reformat the user's file needlessly.
function indentOf(raw) {
  const m = (typeof raw === "string" ? raw : "").match(/\n([ \t]+)["}\]]/);
  if (!m) return 2;
  if (/^\t+$/.test(m[1])) return "\t";
  return /^ {1,8}$/.test(m[1]) ? m[1].length : 2;
}

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

// Parse + validate an existing settings.json before ANY write. Throws (the file untouched) when it is not a
// JSON object or its hooks are malformed.
function settingsForWrite(raw, path) {
  if (raw === null || raw.trim() === "") return {};
  let obj;
  try { obj = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${path} is not valid JSON — left untouched. Fix it (or move it aside), then ${REWIRE}.`);
  }
  const problems = settingsProblems(obj);
  if (problems.length) {
    const more = problems.length > 1 ? ` and ${problems.length - 1} more` : "";
    throw new Error(`${path}: ${problems[0]}${more} — left untouched. Fix it, then ${REWIRE}.`);
  }
  return obj;
}

// An existing file's mode minus group / world write and setuid / setgid / sticky (a writable hooks config runs code
// as this user; settings.json can hold MCP tokens). Nothing is added: a read-only 0400 / 0444 settings.json stays
// read-only, 0700 stays 0700 (0666 → 0644, 0777 → 0755). A new file is 0600.
const safeMode = (mode) => mode & 0o755;

// Write through a symlink to its target (a dotfiles-managed settings.json stays a link), via a temp file in the
// same directory + rename, so Auggie never reads a half-written file.
function writeAtomic(path, data) {
  let target = path;
  try { target = realpathSync(path); } catch { /* not there yet */ }
  let mode = 0o600;
  try { mode = safeMode(statSync(target).mode); } catch { /* a new file */ }
  const tmp = `${target}.cagis-${process.pid}-${Date.now().toString(36)}.tmp`;
  try {
    writeFileSync(tmp, data, { mode, flag: "wx" });
    chmodSync(tmp, mode); // the umask may have narrowed it; never widened beyond safeMode
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* never created */ }
    throw new Error(`could not write ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

// The original, once: a later run never overwrites the first backup. Owner-only (settings may hold MCP tokens).
function backupOnce(path) {
  const backup = `${path}.pre-cagis.bak`;
  if (existsSync(backup)) return;
  try { copyFileSync(path, backup); } catch (e) {
    throw new Error(`could not back up ${path} to ${backup} (${e?.code || e?.message || e}) — left untouched.`);
  }
  try { chmodSync(backup, 0o600); } catch { /* best-effort: a platform without POSIX modes */ }
}

function notInstalled(paths) {
  const e = new Error(`${LABEL} was not found (no \`auggie\` on PATH, no ${paths.dir}) — skipped. Install it (npm install -g @augmentcode/auggie), then ${REWIRE}.`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

const WIRE_SUMMARY = "gate (deny-only): bash, edit, write, web-fetch, github-api, linear, MCP tools and Auggie 0.x's shell / file tools · MCP usage beacons · session-start sync, session-end cleanup · no prompt / tool-output DLP (Auggie hooks cannot block prompts or rewrite output)";

// Wire CAGIS into ~/.augment/settings.json. Throws, writing nothing, when Auggie is not installed (code
// CAGIS_AGENT_NOT_INSTALLED — its config dir is never created for an absent agent) or the existing file is
// invalid. Node mode never pins a node the next upgrade deletes: stableNodePath keeps the node already wired
// while it still runs, else the package manager's stable PATH link, else the running node.
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists } = {}) {
  const paths = auggiePaths(home, platform);
  const inst = auggieInstalled({ home, env, platform, exists });
  if (!inst.installed) throw notInstalled(paths);
  const raw = readExisting(paths.settings);
  const before = settingsForWrite(raw, paths.settings);
  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing: wiredNode(before, platform) });
  const dir = cliDir || pathApi(platform).join(home, ".cagis", "cli");
  const command = (hook) => hookCommandLine({ hook, agentId: ID, cliDir: dir, binaryPath, nodePath: runtime, platform });
  const data = JSON.stringify(mergeSettings(before, auggieHookPlan(command)), null, indentOf(raw)) + "\n";
  const changed = raw !== data;
  if (changed) {
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    if (raw !== null) backupOnce(paths.settings);
    writeAtomic(paths.settings, data);
  }
  const backup = `${paths.settings}.pre-cagis.bak`;
  const warnings = [];
  if (!inst.onPath) warnings.push("the auggie CLI was not found on PATH — only the Auggie CLI runs these hooks (Augment's VS Code / IntelliJ extensions are not documented to run them).");
  return {
    files: [paths.settings], changed, backup: existsSync(backup) ? backup : null, warnings,
    summary: WIRE_SUMMARY,
    nextSteps: [
      "Start a new Auggie session to apply, then run /hooks in Auggie to check the CAGIS hooks are listed (Auggie 1.3+ may ask you to trust hooks in a new workspace). /hooks notes the legacy 0.x names in the CAGIS matcher — they are there on purpose, so Auggie 0.x's shell and file tools are gated too.",
      "Needs Auggie ≥ 1.2.0. For enforcement users cannot remove, deploy the same hooks in /etc/augment/settings.json (Windows: C:\\ProgramData\\Augment\\settings.json).",
    ],
    settingsPath: paths.settings,
    commands: { approval: command("approval"), usage: command("usage"), inventory: command("inventory"), "session-end": command("session-end") },
  };
}

// Remove every CAGIS handler (any event, any form CAGIS has written) from ~/.augment/settings.json; everything
// else stays. Never creates a file; writes only when something was removed (backing the original up once).
function unwire({ home = homedir(), platform = process.platform } = {}) {
  const paths = auggiePaths(home, platform);
  const none = { changed: false, removed: 0, files: [] };
  const raw = readExisting(paths.settings);
  if (raw === null || raw.trim() === "") return none;
  let obj;
  try { obj = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${paths.settings} is not valid JSON — left untouched. Remove the CAGIS hooks (commands containing \`--agent auggie\`) by hand.`);
  }
  if (!isPlainObject(obj)) throw new Error(`${paths.settings} is not a JSON object — left untouched.`);
  if (!isPlainObject(obj.hooks)) return none;
  const hooks = {};
  let removed = 0;
  for (const [event, groups] of Object.entries(obj.hooks)) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue; }
    const r = stripCagis(groups);
    removed += r.removed;
    if (r.removed && !r.kept.length) continue; // an event CAGIS emptied
    hooks[event] = r.removed ? r.kept : groups;
  }
  if (!removed) return none;
  const next = { ...obj, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  backupOnce(paths.settings);
  writeAtomic(paths.settings, JSON.stringify(next, null, indentOf(raw)) + "\n");
  return { changed: true, removed, files: [paths.settings] };
}

// ---- detect ----------------------------------------------------------------------------------------

const APPROVAL_CMD = /\bhook\s+approval\b|claude-approval-hook-v2\.mjs/;
const AGENT_ARG = /--agent[\s=]+["']?([^\s"']*)/;
const SAMPLE_MCP = "tool_server";
const MIN_TIMEOUT_MS = 1000; // below this the value was written in seconds: the gate always times out (fail open)
const SHORT_TIMEOUT_MS = 10000;

// Why a wired gate's command cannot start (node upgraded away, ~/.cagis/cli deleted, binary moved), else null.
// Only absolute paths are checked: a PATH- or $HOME-relative word is resolved by the shell at run time.
function missingRuntime(handler, platform, exists) {
  const found = hookCommandPaths(handler.command, platform);
  if (!found) return null;
  const abs = pathApi(platform).isAbsolute;
  const gone = (p) => typeof p === "string" && abs(p) && !/[$%]/.test(p) && !(() => { try { return exists(p) === true; } catch { return true; } })();
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  return null;
}

// Why Auggie would not run this CAGIS gate as a working gate, else null.
function unusable(h, platform, exists) {
  if (h.type !== "command") return `is not a command hook (Auggie runs only "type": "command") — ${REWIRE}`;
  if (typeof h.timeout === "number" && h.timeout < MIN_TIMEOUT_MS) return `has timeout ${h.timeout} — Auggie reads hook timeouts in milliseconds, so it times out and Auggie runs the tool; ${REWIRE}`;
  const agent = handlerText(h).match(AGENT_ARG);
  if (agent && agent[1] !== ID) return `is wired for --agent ${agent[1]}, not auggie — ${REWIRE}`;
  const gone = missingRuntime(h, platform, exists);
  return gone ? `is wired, but ${gone} — Auggie cannot start it; ${REWIRE}` : null;
}

// The CAGIS gates in one settings source → { wired, governs, problems }.
function gateIn(hooks, label, platform, exists) {
  const groups = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const gates = [];
  for (const group of groups) {
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
    for (const h of group.hooks) if (isCagisHandler(h) && APPROVAL_CMD.test(handlerText(h))) gates.push({ group, h });
  }
  if (!gates.length) return { wired: false, governs: false, problems: [] };
  const problems = [];
  const usable = [];
  for (const x of gates) {
    const why = unusable(x.h, platform, exists);
    if (why) problems.push(`${label}: the CAGIS gate ${why}`);
    else usable.push(x);
  }
  if (!usable.length) return { wired: true, governs: false, problems };
  const covers = (name, mcp) => usable.some((x) => auggieMatcherCovers(x.group.matcher, name, mcp));
  if (!covers("bash", false)) {
    problems.push(`${label}: the CAGIS gate does not cover bash (matcher ${JSON.stringify(usable[0].group.matcher ?? "")}) — ${REWIRE}`);
    return { wired: true, governs: false, problems };
  }
  const verb = (list) => (list.length > 1 ? "are" : "is");
  const missing = GATED_1X.filter((t) => !covers(t, false));
  if (missing.length) problems.push(`${label}: ${missing.join(", ")} ${verb(missing)} not gated — ${REWIRE}`);
  const legacy = GATED_0X.filter((t) => !covers(t, false));
  if (legacy.length) problems.push(`${label}: Auggie 0.x's ${legacy.join(", ")} ${verb(legacy)} not gated (on Auggie 0.x those tools run unchecked) — ${REWIRE}`);
  if (!covers(SAMPLE_MCP, true)) problems.push(`${label}: MCP tools are not gated — ${REWIRE}`);
  for (const { h } of usable) {
    if (typeof h.timeout === "number" && h.timeout < SHORT_TIMEOUT_MS) problems.push(`${label}: the CAGIS gate's timeout (${h.timeout} ms) is short — when it expires Auggie runs the tool; ${REWIRE}`);
    if (!AGENT_ARG.test(handlerText(h))) problems.push(`${label}: old CAGIS wiring (no --agent auggie) — ${REWIRE} to update it`);
  }
  return { wired: true, governs: true, problems };
}

function readSource(content, path) {
  if (!content.trim()) return { hooks: null, problems: [] };
  const obj = parseJsonSafe(content, undefined);
  if (obj === undefined) return { hooks: null, problems: [`${path} is not valid JSON — Auggie cannot load its settings; fix it, then ${REWIRE}`] };
  if (!isPlainObject(obj)) return { hooks: null, problems: [`${path} is not a JSON object — Auggie cannot load its settings; fix it, then ${REWIRE}`] };
  const problems = settingsProblems(obj).map((p) => `${path}: ${p} — Auggie may not load these hooks`);
  return { hooks: isPlainObject(obj.hooks) ? obj.hooks : null, problems };
}

// userWired: the user's settings.json holds a CAGIS handler on any event, in any form CAGIS has written — read
// leniently, so `cagis install --no-config` (self-update) re-wires a machine that predates config.json `agents`.
function holdsCagisHandler(content) {
  const file = parseJsonSafe(content, null);
  const events = isPlainObject(file) && isPlainObject(file.hooks) ? Object.values(file.hooks) : [];
  return events.some((groups) => Array.isArray(groups) && groups.some((g) => isPlainObject(g) && Array.isArray(g.hooks) && g.hooks.some(isCagisHandler)));
}

// Never throws. `managedPath` (tests / staging) replaces the system settings path.
function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform, managedPath } = {}) {
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  const inst = auggieInstalled({ home, env, platform, exists });
  if (!inst.installed) return { installed: false, governed: false, via: null, problems: [], userWired: false };
  const paths = auggiePaths(home, platform);
  const mpath = typeof managedPath === "string" && managedPath ? managedPath : defaultManagedPath(platform, env);
  const userText = read(paths.settings);
  const sources = [
    { label: `${mpath} (managed)`, ...readSource(read(mpath), mpath) },
    { label: "~/.augment/settings.json", ...readSource(userText, paths.settings) },
  ];
  const problems = [];
  let governing = null;
  let wired = false;
  for (const s of sources) {
    problems.push(...s.problems);
    if (!s.hooks) continue;
    const g = gateIn(s.hooks, s.label, platform, exists);
    problems.push(...g.problems);
    wired = wired || g.wired;
    if (!g.governs) continue;
    // How Auggie treats a malformed settings entry is unverified (it may skip the file's hooks): not governed.
    if (s.problems.length) problems.push(`${s.label}: its CAGIS gate is not counted as governing until the errors above are fixed — fix the file, then ${REWIRE}`);
    else if (!governing) governing = s;
  }
  if (!wired) problems.push(`no CAGIS gate in ${paths.settings} — run \`cagis install --agent auggie\``);
  // Only the Auggie CLI runs hooks: with no CLI to run it, a wired gate governs nothing (an IDE-only install).
  if (!inst.onPath) {
    const why = "only the Auggie CLI runs hooks (Augment's IDE extensions are not documented to run them)";
    problems.push(wired ? `CAGIS is wired, but the auggie CLI was not found on PATH — not governed: ${why}. If Auggie is installed, put it on PATH (npm install -g @augmentcode/auggie)` : `the auggie CLI was not found on PATH — ${why}`);
  }
  const governed = Boolean(governing) && inst.onPath;
  return { installed: true, governed, via: governed ? governing.label : null, problems, userWired: holdsCagisHandler(userText) };
}

export default Object.freeze({
  id: ID,
  label: LABEL,
  status: "beta",
  caps: Object.freeze({
    // channel both: stdout JSON is honoured only on exit 0; exit 2 denies. A timeout fails open.
    approval: Object.freeze({ ask: false, updatedInput: false, channel: "both", timeoutMs: TIMEOUT_MS.approval, readOnly: Object.freeze([...READ]) }), // Auggie implements only "deny"; ask is enforced as deny
    prompt: null, // PromptSubmit runs in the background and cannot block or change the prompt
    output: null, // PostToolUse cannot rewrite or withhold tool output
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
    coverage: "PreToolUse gate (deny-only) on bash, edit, write, web-fetch, github-api, linear, every MCP tool and Auggie 0.x's shell / file tools (launch-process, str-replace-editor, save-file, remove-files); no prompt DLP and no tool-output DLP (Auggie's PromptSubmit and PostToolUse cannot block or rewrite); MCP usage beacons, session-start cache sync and session-end cleanup.",
    limits: Object.freeze([
      "ask is enforced as deny (Auggie hooks honour only \"deny\")",
      "detokenized input is never re-injected (no updatedInput)",
      "fail-open host: if the gate times out (CAGIS wires 30 s) or crashes, or exits with any code but 0 or 2, Auggie runs the tool — only exit 2 or a JSON deny blocks. The gate's own watchdog answers first: at the agent's timeout minus a safety margin it renders the CAGIS_FAIL_MODE decision (deny by default) — only a gate stuck in synchronous work, or one that never got to start, still reaches the agent's timeout (24 s here)",
      "no prompt DLP and no tool-output DLP: PromptSubmit runs in the background and PostToolUse cannot change the tool result",
      "user-level hooks (~/.augment/settings.json) can be edited away by the user; for enforcement deploy the same hooks to the managed /etc/augment/settings.json (Windows: C:\\ProgramData\\Augment\\settings.json), which users cannot override",
      "repo hooks (<workspace>/.augment/settings.json and settings.local.json) also run; their order relative to the user file is unspecified, so a repo hook's updatedInput could rewrite a call after CAGIS checked it (CAGIS is placed last within ~/.augment/settings.json)",
      "not gated: the read-only tools read, grep, find, ls, web-search and codebase-retrieval",
      "github-api and linear have no canonical form: they reach the gate under their raw names, so only rules naming them, the unknown-tool default and DLP on their whole input apply (offline, with no policy.json rule allowing them, they are denied)",
      "Auggie 0.x: its shell / file tool names (launch-process, str-replace-editor, save-file, remove-files) are in the gate matcher, so those calls reach the gate (on 1.2+ /hooks flags them as legacy names); 0.x payloads are untested — the documented version is 1.2.0",
      "MCP servers are identified from mcp_metadata (includeMCPMetadata is wired), never from the tool name, which the MCP server chooses; without metadata an mcp__-prefixed, multi-underscore or 64-character (possibly truncated) {tool}_{server} name, or a server name containing \"__\", is denied",
      "is_mcp_tool decides MCP vs built-in (mcp_metadata can ride along on a built-in call); a payload without it is classified from mcp_metadata, never turning a known Auggie tool into an MCP call",
      "edit / write / read paths are resolved the way Auggie's pi harness resolves them: against the hook's cwd, ~ and ~/ to the hook user's home directory, file:// URLs to their path; ~user and other ~ forms are denied",
      "a web-fetch call without a url string is denied (its whole input is still scanned)",
      "a 0.x remove-files call is gated as the shell command it amounts to — a synthesized Bash `rm -f -- <paths>` (each path resolved as Auggie resolves it), so the org's Bash rm rules apply; one whose paths CAGIS cannot read is denied",
      "Augment's VS Code / IntelliJ extensions are not documented to run hooks — only the Auggie CLI is governed (no auggie on PATH ⇒ not governed)",
      "Auggie 1.3+ asks before running hooks in a new workspace; whether that also holds back user-level hooks is unverified",
      "the toolPermissions script-policy (any non-zero exit denies) is a stronger fail-closed lever that CAGIS does not wire",
    ]),
    minVersion: "1.2.0",
    capture: 'Add to ~/.augment/settings.json, then start a new Auggie session: {"hooks":{"PreToolUse":[{"matcher":".*","hooks":[{"type":"command","command":"cagis hook capture --agent auggie --event PreToolUse","timeout":30000}],"metadata":{"includeMCPMetadata":true}}],"PostToolUse":[{"matcher":".*","hooks":[{"type":"command","command":"cagis hook capture --agent auggie --event PostToolUse","timeout":30000}],"metadata":{"includeMCPMetadata":true}}]}}',
  }),
});
