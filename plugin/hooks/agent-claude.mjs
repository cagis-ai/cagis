// agent-claude.mjs — the Claude Code adapter (CLI + desktop). Claude Code's tool names ARE the canonical
// CAGIS tool contract (DESIGN §1), so parsing is the identity and the approval render is the gate's
// historical PreToolUse JSON, byte-for-byte.
//
//   CLAUDE_HOOK_PLAN / claudeHookCommand  what `cagis install` writes into ~/.claude/settings.json (the single
//                                         source: cagis.mjs buildHooksConfig is built from it)
//   mergeClaudeHooks / stripClaudeHooks   merge CAGIS hooks into the user's hooks object / remove them again —
//                                         the user's own hooks are never deleted (was: `s.hooks = ours`)
//   wire / unwire                         the settings.json write (backup once, 0600) and its inverse
//   detect                                governed = a CAGIS PreToolUse gate covering Bash that Claude Code runs
//                                         (and that can start: its entry point / binary still exists)
//
// Pure module: nothing runs at import time; imports only Node built-ins, adapter-kit and hook-io (never
// cagis.mjs or agent-registry.mjs, which import this).

import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, chmodSync, statSync, accessSync, realpathSync, constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, posix, win32 } from "node:path";
import { claudeShapedEvent, claudeStyleApproval, passThrough, parseJsonSafe, readTextSafe, isPlainObject, isCagisCommand } from "./adapter-kit.mjs";
import { hookCommandPaths, shellQuote } from "./hook-io.mjs";

const ID = "claude-code";
// The gate's hook timeout (seconds) — wired into settings.json and the watchdog's budget (caps.approval.timeoutMs).
const GATE_TIMEOUT_SEC = 30;

// The hooks CAGIS wires into ~/.claude/settings.json: event → (matcher) → hook verb + timeout. cagis.mjs
// buildHooksConfig() is generated from this table; plugin.json must match it (cagis-main-cov parity test).
export const CLAUDE_HOOK_PLAN = Object.freeze([
  Object.freeze({ event: "UserPromptSubmit", hook: "prompt", timeout: 15 }),
  Object.freeze({ event: "PreToolUse", matcher: "Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|Task|mcp__.*", hook: "approval", timeout: GATE_TIMEOUT_SEC }),
  Object.freeze({ event: "PostToolUse", matcher: "Bash|Read|WebFetch|Grep|Glob|NotebookRead|Task|mcp__.*", hook: "output", timeout: 30 }),
  Object.freeze({ event: "PostToolUse", matcher: "Task|Skill|mcp__.*", hook: "usage", timeout: 10 }),
  Object.freeze({ event: "SessionStart", hook: "inventory", timeout: 15 }),
  Object.freeze({ event: "SessionEnd", hook: "session-end", timeout: 10 }),
  Object.freeze({ event: "Stop", hook: "forensic", timeout: 10 }),
]);

// The command Claude Code runs for a hook: `node "<cli>/cagis-bin.mjs" hook <name>` (node mode) or
// `"<binary>" hook <name>` (zero-dependency binary). Unchanged from the pre-adapter installer, so an
// existing install re-wires byte-identically. Claude Code runs it through a shell (Git Bash on Windows), which
// still expands $ and `…` inside double quotes, and reads a JSON escape (\t) literally: a path with any of those
// is single-quoted instead (shellQuote, POSIX), so the shell runs the real file — else the gate would not start
// and every tool would run unchecked. A NUL / CR / LF in the path is refused (shellQuote throws).
const DQ_UNSAFE = /[$`\u0000-\u001f\u007f]/;
const quotePath = (p) => (DQ_UNSAFE.test(p) ? shellQuote(p, "linux") : JSON.stringify(p));
export function claudeHookCommand(hook, { cliDir, binaryPath = null } = {}) {
  return binaryPath ? `${quotePath(binaryPath)} hook ${hook}` : `node ${quotePath(join(cliDir, "cagis-bin.mjs"))} hook ${hook}`;
}

function toCanonical(rawName, rawInput) {
  return { toolName: rawName ? String(rawName) : "unknown", toolInput: rawInput || {} };
}

const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";

function render(hook, result) {
  if (hook === "approval") return claudeStyleApproval(result || {});
  if (hook === "prompt") {
    // UserPromptSubmit: top-level {"decision":"block","reason"} (key order and bytes as the hook always printed).
    if (result?.block !== true) return passThrough();
    const reason = typeof result.reason === "string" && result.reason.trim() ? result.reason : DEFAULT_PROMPT_BLOCK;
    return { stdout: JSON.stringify({ decision: "block", reason }), stderr: "", exitCode: 0 };
  }
  // output: cagis-output-hook renders Claude Code itself — the shape-preserving rewrite needs the tool's raw
  // response, which {redactedText, notice} does not carry. usage / session-end / forensic / inventory print
  // nothing here.
  return passThrough();
}

function wirePlan({ command }) {
  const hooks = {};
  for (const h of CLAUDE_HOOK_PLAN) {
    const entry = h.matcher ? { matcher: h.matcher } : {};
    entry.hooks = [{ type: "command", command: command(h.hook), timeout: h.timeout }];
    (hooks[h.event] ||= []).push(entry);
  }
  return { files: [{ path: "~/.claude/settings.json", kind: "json" }], hooks };
}

// ---- recognising and merging CAGIS hooks -------------------------------------------------------------

// Every form CAGIS has written into settings.json: the cagis-bin dispatcher (node or binary, plugin-root or
// staged), the pre-dispatcher per-hook scripts (cagis-*.mjs / claude-approval-hook-v2.mjs) and anything run
// from the staged ~/.cagis/cli. A foreign hook that merely mentions "cagis" is NOT ours.
const LEGACY_CMD_RE = /[\\/]\.cagis[\\/]cli[\\/]|(^|[\s"'/\\])cagis-[a-z0-9-]+\.mjs\b/;
export function isCagisClaudeHandler(h) {
  if (!isPlainObject(h) || typeof h.command !== "string") return false;
  return isCagisCommand(h.command) || LEGACY_CMD_RE.test(h.command);
}

const handlersOf = (group) => (isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks : []);

// Remove CAGIS handlers from one event's groups. Groups left with no handler are dropped; a group the user
// shares with CAGIS keeps the user's handlers. Returns { groups, removed, firstOurs } (index in `groups` where
// the first all-CAGIS group stood, so a merge can put ours back in the same place).
function stripGroups(groups) {
  const out = [];
  let removed = 0;
  let firstOurs = -1;
  for (const g of groups) {
    const handlers = handlersOf(g);
    const theirs = handlers.filter((h) => !isCagisClaudeHandler(h));
    const n = handlers.length - theirs.length;
    if (n === 0) { out.push(g); continue; }
    removed += n;
    if (theirs.length) { out.push({ ...g, hooks: theirs }); continue; }
    if (firstOurs === -1) firstOurs = out.length;
  }
  return { groups: out, removed, firstOurs };
}

// The user's hooks object without any CAGIS handler. Events CAGIS emptied are deleted; anything that is not
// an array of groups (or that held no CAGIS handler) is returned as it was. Never mutates its input.
export function stripClaudeHooks(hooks) {
  const src = isPlainObject(hooks) ? hooks : {};
  const out = {};
  let removed = 0;
  for (const [event, groups] of Object.entries(src)) {
    if (!Array.isArray(groups)) { out[event] = groups; continue; }
    const r = stripGroups(groups);
    removed += r.removed;
    if (r.removed && !r.groups.length) continue;
    out[event] = r.removed ? r.groups : groups;
  }
  return { hooks: out, removed };
}

// Merge the CAGIS plan into the user's hooks: every stale CAGIS handler (any event) is removed, ours go where
// the first all-CAGIS group of that event stood (else at the end), and the user's own hooks are kept as they
// are. Deterministic, so a re-run is byte-identical.
export function mergeClaudeHooks(hooks, planHooks) {
  const src = isPlainObject(hooks) ? hooks : {};
  const out = {};
  for (const [event, groups] of Object.entries(src)) {
    const ourGroups = planHooks[event];
    if (!Array.isArray(groups)) { out[event] = ourGroups ? [...ourGroups] : groups; continue; }
    const r = stripGroups(groups);
    if (!ourGroups) {
      if (r.removed && !r.groups.length) continue;
      out[event] = r.removed ? r.groups : groups;
      continue;
    }
    const at = r.firstOurs === -1 ? r.groups.length : r.firstOurs;
    out[event] = [...r.groups.slice(0, at), ...ourGroups, ...r.groups.slice(at)];
  }
  for (const [event, ourGroups] of Object.entries(planHooks)) if (!(event in out)) out[event] = [...ourGroups];
  return out;
}

// Claude Code matcher semantics (documented: "Simple strings match exactly … supports regex … * matches all"):
// empty / "*" = every tool; a plain [A-Za-z0-9_|] pattern = an exact |-separated list; otherwise a regex.
export function claudeMatcherCovers(matcher, toolName) {
  if (matcher === undefined || matcher === null || matcher === "" || matcher === "*") return true;
  if (typeof matcher !== "string") return false;
  if (/^[A-Za-z0-9_|]+$/.test(matcher)) return matcher.split("|").includes(toolName);
  try { return new RegExp(matcher).test(toolName); } catch { return false; }
}

// ---- settings.json -----------------------------------------------------------------------------------

const settingsFile = (home) => join(home, ".claude", "settings.json");

// The settings object, null when there is no file. A file that exists but is not a JSON object is REFUSED
// (thrown, file untouched): overwriting it would destroy whatever the user had there.
function readSettings(path) {
  let raw;
  try { raw = readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
  if (!raw.trim()) return {};
  let s;
  try { s = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${path} is not valid JSON — left untouched. Fix it (or move it aside), then re-run \`cagis install\`.`);
  }
  if (!isPlainObject(s)) throw new Error(`${path} is not a JSON object — left untouched. Fix it, then re-run \`cagis install\`.`);
  return s;
}

// Write settings.json (0600) only when the text changed. The first time CAGIS touches an existing file it
// keeps the original as settings.json.pre-cagis.bak (taken even when this run changes nothing, so the pristine
// copy exists after any install).
function writeSettings(path, s, existed) {
  try { if (existed && !existsSync(path + ".pre-cagis.bak")) copyFileSync(path, path + ".pre-cagis.bak"); } catch { /* best-effort */ }
  const text = JSON.stringify(s, null, 2) + "\n";
  let before = null;
  try { before = readFileSync(path, "utf8"); } catch { /* new file */ }
  if (before === text) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best-effort */ }
  return true;
}

// Register CAGIS' hooks in ~/.claude/settings.json (what governs BOTH the CLI and the desktop Code tab —
// plugin-provided hooks don't run in the desktop app). Turns the plugin's own hooks off so there is a single
// hook source, and drops the MCP server old versions wired. Merge, never replace: the user's hooks survive.
function wire({ home = homedir(), cliDir, binaryPath = null } = {}) {
  const path = settingsFile(home);
  const existing = readSettings(path);
  const s = existing ? { ...existing } : {};
  const command = (hook) => claudeHookCommand(hook, { cliDir: cliDir || join(home, ".cagis", "cli"), binaryPath });
  s.hooks = mergeClaudeHooks(s.hooks, wirePlan({ command }).hooks);
  if (isPlainObject(s.mcpServers) && s.mcpServers.cagis) {
    const { cagis: _old, ...rest } = s.mcpServers;
    if (Object.keys(rest).length) s.mcpServers = rest; else delete s.mcpServers;
  }
  s.enabledPlugins = { ...(isPlainObject(s.enabledPlugins) ? s.enabledPlugins : {}), "cagis@cagis": false };
  if (typeof s.disableAllHooks === "undefined") s.disableAllHooks = false;
  const changed = writeSettings(path, s, existing !== null);
  return { files: [path], changed, settingsPath: path };
}

// Remove every CAGIS hook from settings.json, leaving the user's hooks and every other key as they are. The
// plugin stays disabled (re-enabling it would silently re-govern through a second hook source).
function unwire({ home = homedir() } = {}) {
  const path = settingsFile(home);
  const existing = readSettings(path);
  if (!existing || !isPlainObject(existing.hooks)) return { changed: false, files: [], removed: 0 };
  const { hooks, removed } = stripClaudeHooks(existing.hooks);
  if (!removed) return { changed: false, files: [], removed: 0 };
  writeSettings(path, { ...existing, hooks }, true);
  return { changed: true, files: [path], removed };
}

// ---- detect ------------------------------------------------------------------------------------------

const APPROVAL_CMD = /\bhook\s+approval\b|claude-approval-hook-v2\.mjs/;
const isGate = (h) => isCagisClaudeHandler(h) && APPROVAL_CMD.test(h.command);

// Why a wired gate's command cannot start (~/.cagis/cli was deleted or half-updated, the cagis binary moved),
// else null. Claude Code runs a hook through a shell (Git Bash on Windows), so the command is split the POSIX
// way; only absolute paths are checked — a PATH- or $HOME-relative word (bare `node`, `$HOME/…`, the
// plugin's ${CLAUDE_PLUGIN_ROOT}) is resolved at run time. An exists() that throws is not proof of absence.
// Without an exists() (the pure classifyClaude path) nothing is checked. With a stat() (detect on the real
// filesystem) existence is not enough: the entry point (or binary) must be a non-empty file — node exits 1 on a
// directory and 0, an ALLOW, on an empty (truncated) file — that this user can read (an executable binary), and so
// must every module the entry loads (missingModule, which follows them from their real paths, as node does).
function brokenGate(h, exists, platform, stat, readText, realpath) {
  if (typeof exists !== "function") return null;
  const found = hookCommandPaths(h.command, "linux");
  if (!found) return null;
  const abs = platform === "win32" ? (p) => win32.isAbsolute(p) : (p) => posix.isAbsolute(p);
  const checked = (p) => typeof p === "string" && abs(p) && !/[$%]/.test(p);
  const gone = (p) => checked(p) && !(() => { try { return exists(p) === true; } catch { return true; } })();
  const notFile = (p) => (checked(p) ? fileProblem(p, stat) : null);
  if (found.entry === null) {
    if (gone(found.runtime)) return `the cagis binary ${found.runtime} no longer exists`;
    const bad = checked(found.runtime) ? fileProblem(found.runtime, stat, "executable") : null;
    return bad ? `the cagis binary ${found.runtime} ${bad}` : null;
  }
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  const bad = notFile(found.entry);
  if (bad) return `its entry point ${found.entry} ${bad}`;
  return checked(found.entry) ? missingModule(found.entry, stat, readText, platform, realpath) : null;
}

// "is not a file" / "is empty" / "cannot be read" / "is not executable" / "no longer exists" for a path a hook needs
// (`need`: "readable", a file node loads, or "executable", the binary the shell starts), else null. No stat() (an
// injected fs), or one that throws, proves nothing; a stat() that does not say (readable / executable undefined)
// is taken at its word.
function fileProblem(p, stat, need = "readable") {
  if (typeof stat !== "function") return null;
  let st;
  try { st = stat(p); } catch { return null; }
  if (!st) return "no longer exists";
  if (st.isFile !== true) return "is not a file";
  if (st.size === 0) return "is empty";
  if (st[need] === false) return need === "readable" ? "cannot be read" : "is not executable";
  return null;
}

// The entry's relative static imports, followed to the end: the first that is missing, not a file or empty →
// the reason (node fails to load the gate: exit 1, the tool runs unchecked), else null. Only `import … from`,
// `export … from` and `import "…"` statements that start a line are followed (not comments, strings or dynamic
// import(), which the gate guards itself). Bounded; the walk needs a stat() and readText().
const IMPORT_RE = /^[ \t]*(?:(?:import|export)\b[^;"'`()]*?\bfrom\s*|import\s*)(["'])(\.\.?\/[^"'\n]+)\1/gm;
const MAX_MODULES = 500;
// node resolves an ES module's imports from its REAL path (a symlinked entry's modules are looked for beside its
// target), so each module is walked from realpath() when one is given; one that throws keeps the path as written.
function missingModule(entry, stat, readText, platform, realpath) {
  if (typeof stat !== "function" || typeof readText !== "function") return null;
  const path = platform === "win32" ? win32 : posix;
  const real = (p) => { try { const r = typeof realpath === "function" ? realpath(p) : p; return typeof r === "string" && r ? r : p; } catch { return p; } };
  const start = real(entry);
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length && seen.size <= MAX_MODULES) {
    const file = queue.shift();
    let text = "";
    try { text = String(readText(file) ?? ""); } catch { text = ""; }
    for (const m of text.matchAll(IMPORT_RE)) {
      const dep = path.resolve(path.dirname(file), m[2]);
      if (seen.has(dep)) continue;
      seen.add(dep);
      const bad = fileProblem(dep, stat);
      if (bad) return `${dep}, a module it loads, ${bad}`;
      const target = real(dep);
      if (target !== dep) { if (seen.has(target)) continue; seen.add(target); }
      queue.push(target);
    }
  }
  return null;
}
// detect's stat() on the real filesystem: follows symlinks (as node does); null when the path cannot be reached —
// as existsSync, which detect already uses: what this user cannot stat, node cannot load for them either. readable /
// executable: this user's access (node must read every module; the shell must execute the cagis binary).
function statFile(p) {
  const can = (mode) => { try { accessSync(p, mode); return true; } catch { return false; } };
  try {
    const st = statSync(p);
    return { isFile: st.isFile(), size: st.size, readable: can(fsConstants.R_OK), executable: can(fsConstants.X_OK) };
  } catch { return null; }
}

// The CAGIS approval gate in settings.json → null when one Claude Code will run on Bash, else the reason there
// is none. A gate that cannot start exits 1 — a NON-blocking hook error in Claude Code — so it does not count.
function gateProblem(hooks, { exists, platform, stat, readText, realpath } = {}) {
  const groups = isPlainObject(hooks) && Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const gates = [];
  for (const g of groups) for (const h of handlersOf(g)) if (isGate(h)) gates.push({ g, h });
  const sync = gates.filter((x) => x.h.async !== true);
  const covering = sync.filter((x) => claudeMatcherCovers(x.g.matcher, "Bash"));
  const broken = covering.map((x) => brokenGate(x.h, exists, platform, stat, readText, realpath));
  if (broken.some((why) => why === null)) return null;
  if (broken.length) return `the CAGIS approval gate cannot run — ${broken[0]} (Claude Code runs every tool unchecked when the gate fails to start); run \`cagis install\``;
  if (gates.length && !sync.length) return "the CAGIS approval gate is async in settings.json — Claude Code cannot block with it; run `cagis install`";
  if (gates.length) return `the CAGIS approval gate does not cover Bash (matcher ${JSON.stringify(sync[0].g.matcher ?? "")}); run \`cagis install\``;
  return "the CAGIS approval gate is not wired in ~/.claude/settings.json — run `cagis install`";
}

// Pure: classify Claude Code from its (already parsed) settings. governed = Claude Code will run a CAGIS
// PreToolUse gate on Bash: wired in settings.json (sync, matcher covering Bash) or via the enabled cagis
// plugin (its hooks include that gate) — and hooks not disabled. `invalid` = settings.json did not parse.
// `exists` / `platform` (optional): check that each wired gate's entry point is still there; with `stat` /
// `readText` too, that it is a non-empty, readable file and so is every module it loads (followed from `realpath`).
export function classifyClaude({ installed = false, settings, pluginEnabled = false, invalid = false, exists, platform = process.platform, stat, readText, realpath } = {}) {
  if (installed !== true) return { installed: false, governed: false, via: null, problems: [] };
  const problems = [];
  if (invalid) problems.push("~/.claude/settings.json is not valid JSON — Claude Code cannot load its hooks; fix it, then run `cagis install`");
  const s = isPlainObject(settings) ? settings : {};
  if (s.disableAllHooks === true) {
    problems.push("all hooks are turned off (disableAllHooks: true in ~/.claude/settings.json) — CAGIS cannot gate anything");
    return { installed: true, governed: false, via: null, problems };
  }
  const hooksProblem = gateProblem(s.hooks, { exists, platform, stat, readText, realpath });
  const viaHooks = hooksProblem === null;
  const governed = viaHooks || pluginEnabled === true;
  if (!governed) problems.push(hooksProblem);
  return { installed: true, governed, via: governed ? (viaHooks ? "settings.json hooks" : "plugin") : null, problems };
}

// An injected fs (exists / readText stubs) is checked for existence only, unless it brings its own stat() (and
// realpath()).
function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, platform = process.platform, stat = exists === existsSync ? statFile : undefined, realpath = exists === existsSync ? realpathSync : undefined } = {}) {
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  let installed = false;
  try { installed = Boolean(exists(join(home, ".claude"))); } catch { installed = false; }
  if (!installed) return classifyClaude({ installed: false });
  const text = read(settingsFile(home));
  const settings = parseJsonSafe(text, undefined);
  const s = isPlainObject(settings) ? settings : {};
  const plugins = parseJsonSafe(read(join(home, ".claude", "plugins", "installed_plugins.json")), {});
  const pluginPresent = Object.keys(isPlainObject(plugins?.plugins) ? plugins.plugins : {}).some((k) => /cagis/i.test(k));
  const pluginEnabled = pluginPresent && (isPlainObject(s.enabledPlugins) ? s.enabledPlugins : {})["cagis@cagis"] !== false;
  return classifyClaude({ installed: true, settings: s, pluginEnabled, invalid: Boolean(text.trim()) && !isPlainObject(settings), exists, platform, stat, readText, realpath });
}

export default Object.freeze({
  id: ID,
  label: "Claude Code",
  status: "stable",
  caps: Object.freeze({
    // channel both: exit 2 → stderr (stdout ignored); exit 0 → the hookSpecificOutput JSON. A timeout is a non-blocking error.
    approval: Object.freeze({ ask: true, updatedInput: true, channel: "both", timeoutMs: GATE_TIMEOUT_SEC * 1000 }), // native permission prompt + input rewrite
    prompt: Object.freeze({ block: true }),
    output: Object.freeze({ rewrite: true }),
  }),
  toCanonical,
  parse: (hook, payload) => claudeShapedEvent(ID, hook, payload, toCanonical),
  render,
  wirePlan,
  wire,
  unwire,
  detect,
  docs: Object.freeze({
    coverage: "PreToolUse gate (Bash, Write, Edit, MultiEdit, NotebookEdit, WebFetch, Task, MCP) with ask + input rewrite; prompt and output DLP; inventory; forensic capture.",
    limits: Object.freeze(["plugin-provided hooks do not run in the desktop app — `cagis install` wires ~/.claude/settings.json instead"]),
    minVersion: "2.1.121 (tool-output rewrite)",
    capture: 'Add to ~/.claude/settings.json: {"hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"cagis hook capture --agent claude-code --event PreToolUse"}]}]}}',
  }),
});
