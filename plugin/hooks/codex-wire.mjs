// codex-wire.mjs — read and wire the OpenAI Codex hook configuration (used by agent-codex.mjs and
// `cagis install --codex`). Every rule below was checked against the openai/codex source at rust-v0.179.0
// (config/src/hook_config.rs, protocol/src/hooks.rs, hooks/src/engine/{discovery,matcher}.rs, hooks/src/lib.rs):
//
//   • Hooks are ON by default (feature `hooks`, stable since 0.124; `codex_hooks` is a legacy alias). CAGIS
//     never writes config.toml: an explicit `hooks = false` / `codex_hooks = false` is the user's choice and
//     is only reported.
//   • hooks.json (HooksFile, deny_unknown_fields) may hold only `description` and `hooks` at the top level;
//     any other key makes Codex ignore the WHOLE file. A handler that does not deserialize (no/unknown
//     `type`, a non-string `command`, a bad timeout…) also drops the whole file. So we refuse to write into a
//     file Codex would reject, and we remove stray top-level keys (the original is backed up).
//   • User hooks need a one-time trust review in Codex (/hooks) since 0.129: trust is stored in config.toml
//     under [hooks.state."<hooks.json path>:<event_label>:<group>:<handler>"] with a trusted_hash over the
//     declaration (event + matcher + handler). A changed declaration shows as "modified" and does not run
//     until re-trusted. CAGIS never writes that state (it cannot, and must not, forge trust); it only reads it.
//   • Handlers run through `$SHELL -lc` (Unix) / `%COMSPEC% /C` (Windows), so the command is the absolute
//     runtime + `--agent codex` with shell-quoted paths — no `CAGIS_SOURCE=` env prefix (cmd.exe cannot run it).
//
// Exports the pure pieces (paths, feature flag, plan, matcher semantics, validation, merge, trust keys) and
// one filesystem entry point, wireCodex(). Imports only Node built-ins and leaf CAGIS modules (never
// agent-registry.mjs, which imports the adapter that imports this). Nothing runs at import time.

import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { win32, posix, join, dirname } from "node:path";
import { parseToml } from "./toml-lite.mjs";
import { hookCommandLine, hookCommandPaths, stableNodePath } from "./hook-io.mjs";
import { isPlainObject, isCagisCommand, detectPresence, readTextSafe } from "./adapter-kit.mjs";

// Event names Codex deserializes (HookEventsToml). Unknown names are ignored by Codex, so we leave them alone.
export const CODEX_EVENTS = Object.freeze(["PreModelRequest", "PostModelRequest", "PreToolUse", "PermissionRequest", "PostToolUse",
  "PreCompact", "PostCompact", "SessionStart", "SessionEnd", "UserPromptSubmit", "SubagentStart", "SubagentStop", "Stop", "Interrupt"]);
// hook_event_key_label() — the event part of a trust-state key.
const EVENT_LABEL = Object.freeze({ PreToolUse: "pre_tool_use", PostToolUse: "post_tool_use", UserPromptSubmit: "user_prompt_submit", SessionStart: "session_start" });
const TOP_LEVEL_KEYS = ["description", "hooks"];
const HANDLER_TYPES = ["command", "mcp_tool", "prompt", "agent"];

// What CAGIS gates on Codex. Shell tools are reported to hooks as `Bash` (shell, exec_command, local_shell…),
// file edits as `apply_patch`, MCP tools as `mcp__<server>__<tool>` — Claude Code's mutating set.
export const CODEX_MATCHERS = Object.freeze({ approval: "^(Bash|apply_patch|mcp__.*)$", output: "^(Bash|mcp__.*)$" });
export const CODEX_TIMEOUT_SEC = Object.freeze({ approval: 30, prompt: 15, output: 30 });
const TIMEOUT_SEC = CODEX_TIMEOUT_SEC;

const pathApi = (platform) => (platform === "win32" ? win32 : posix);
const ownStr = (v) => (typeof v === "string" ? v : "");

// ---- paths -----------------------------------------------------------------------------------------

// CODEX_HOME when set (non-blank), else ~/.codex — the folder holding config.toml, hooks.json, auth.json.
export function codexHome({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const p = pathApi(platform);
  const override = ownStr(env?.CODEX_HOME).trim();
  return override ? p.resolve(override) : p.join(home, ".codex");
}

export function codexPaths(ctx = {}) {
  const dir = codexHome(ctx);
  const p = pathApi(ctx.platform ?? process.platform);
  return { dir, config: p.join(dir, "config.toml"), hooks: p.join(dir, "hooks.json"), auth: p.join(dir, "auth.json") };
}

// Installed = the `codex` binary on PATH, or Codex's own config/auth file exists. An empty ~/.codex
// directory does NOT count (an old CAGIS installer created it for absent Codex installs).
export function codexInstalled({ home = homedir(), env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const paths = codexPaths({ home, env, platform });
  const has = (p) => { try { return Boolean(exists(p)); } catch { return false; } };
  if (has(paths.config)) return { installed: true, via: paths.config };
  if (has(paths.auth)) return { installed: true, via: paths.auth };
  const onPath = detectPresence({ home, exists, env, platform }, { bins: ["codex"] });
  return onPath.installed ? onPath : { installed: false, via: null };
}

// ---- the hooks feature flag (read-only) ------------------------------------------------------------

// Absent ⇒ enabled. Any explicit false of `hooks` or its legacy alias `codex_hooks` under [features] ⇒
// disabled (which key wins when both are set is not verified, so either false is reported).
export function codexHooksFeature(tomlText) {
  const { value } = parseToml(tomlText);
  const features = isPlainObject(value.features) ? value.features : {};
  const disabledBy = ["hooks", "codex_hooks"].filter((k) => features[k] === false).map((k) => `[features] ${k} = false`);
  return { enabled: disabledBy.length === 0, disabledBy };
}

export function codexHooksEnabledInToml(tomlText) {
  return codexHooksFeature(tomlText).enabled;
}

// ---- commands + the wiring plan --------------------------------------------------------------------

export function codexCommand(hook, { cliDir, binaryPath = null, nodePath = process.execPath, platform = process.platform } = {}) {
  return hookCommandLine({ hook, agentId: "codex", cliDir, binaryPath, nodePath, platform });
}

// The approval-gate command (kept for callers of the pre-adapter API).
export function codexHookCommand(cliDir, binaryPath = null, opts = {}) {
  return codexCommand("approval", { cliDir, binaryPath, ...opts });
}

// The hooks CAGIS adds. onFailure:"block" (Codex ≥ 0.173; older hosts ignore unknown handler keys — verified at
// 0.129 and 0.172) makes a crashed / timed-out / unparseable gate run BLOCK the tool instead of letting it
// through. Only the gate gets it: the prompt and output hooks are best-effort and must never block a session.
export function codexHookPlan(command) {
  return {
    PreToolUse: [{ matcher: CODEX_MATCHERS.approval, hooks: [{ type: "command", command: command("approval"), timeout: TIMEOUT_SEC.approval, onFailure: "block" }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: command("prompt"), timeout: TIMEOUT_SEC.prompt }] }],
    PostToolUse: [{ matcher: CODEX_MATCHERS.output, hooks: [{ type: "command", command: command("output"), timeout: TIMEOUT_SEC.output }] }],
  };
}

// Codex matcher semantics (hooks/src/engine/matcher.rs): empty or "*" matches every tool; a pattern made only
// of [A-Za-z0-9_|] is an exact match on its |-separated names; anything else is an UNANCHORED regex. It is
// tried against the tool name and its aliases (apply_patch is also "Write" / "Edit").
const ALIASES = Object.freeze({ apply_patch: ["Write", "Edit"] });
export function codexMatcherCovers(matcher, toolName) {
  if (matcher === undefined || matcher === null || matcher === "" || matcher === "*") return true;
  if (typeof matcher !== "string") return false;
  const names = [toolName, ...(ALIASES[toolName] || [])];
  if (/^[A-Za-z0-9_|]+$/.test(matcher)) {
    const allowed = matcher.split("|");
    return names.some((n) => allowed.includes(n));
  }
  let re;
  try { re = new RegExp(matcher); } catch { return false; }
  return names.some((n) => re.test(n));
}

// ---- hooks.json validation (mirrors what Codex's serde would reject) -------------------------------

const optStr = (v) => v === undefined || v === null || typeof v === "string";
const optUint = (v) => v === undefined || v === null || (Number.isInteger(v) && v >= 0);
const optBool = (v) => v === undefined || typeof v === "boolean";

function handlerProblems(h, where) {
  if (!isPlainObject(h)) return [`${where} must be an object`];
  if (!HANDLER_TYPES.includes(h.type)) return [`${where}: "type" must be one of ${HANDLER_TYPES.join(", ")}`];
  const out = [];
  if (h.type === "command") {
    if (typeof h.command !== "string") out.push(`${where}: "command" must be a string`);
    if (!optStr(h.commandWindows) || !optStr(h.command_windows)) out.push(`${where}: "commandWindows" must be a string`);
    if (!optBool(h.async)) out.push(`${where}: "async" must be true or false`);
    if (!optBool(h.includeWorkspaceRoots)) out.push(`${where}: "includeWorkspaceRoots" must be true or false`);
    if (!optUint(h.additionalContextLimit)) out.push(`${where}: "additionalContextLimit" must be a whole number`);
  }
  if (h.type === "mcp_tool") {
    for (const k of ["server", "tool"]) if (typeof h[k] !== "string") out.push(`${where}: "${k}" must be a string`);
  }
  if (h.type === "command" || h.type === "mcp_tool") {
    if (!optUint(h.timeout)) out.push(`${where}: "timeout" must be a whole number of seconds`);
    if (!optStr(h.statusMessage)) out.push(`${where}: "statusMessage" must be a string`);
    if (!(h.onFailure === undefined || h.onFailure === null || h.onFailure === "continue" || h.onFailure === "block")) out.push(`${where}: "onFailure" must be "continue" or "block"`);
  }
  return out;
}

// fatal: reasons Codex would refuse to load the file at all (so a hook added to it would silently never run).
// unknownKeys: top-level keys other than description/hooks — Codex ignores the whole file while they exist.
export function codexHooksFileProblems(obj) {
  if (!isPlainObject(obj)) return { fatal: ["the top level must be a JSON object"], unknownKeys: [] };
  const fatal = [];
  const unknownKeys = Object.keys(obj).filter((k) => !TOP_LEVEL_KEYS.includes(k));
  if (!optStr(obj.description)) fatal.push('"description" must be a string');
  if (obj.hooks === undefined) return { fatal, unknownKeys };
  if (!isPlainObject(obj.hooks)) return { fatal: [...fatal, '"hooks" must be an object'], unknownKeys };
  for (const event of CODEX_EVENTS) {
    const groups = obj.hooks[event];
    if (groups === undefined) continue;
    if (!Array.isArray(groups)) { fatal.push(`${event} must be an array`); continue; }
    groups.forEach((g, gi) => {
      const where = `${event}[${gi}]`;
      if (!isPlainObject(g)) { fatal.push(`${where} must be an object`); return; }
      if (!optStr(g.matcher)) fatal.push(`${where}.matcher must be a string`);
      if (g.hooks === undefined) return;
      if (!Array.isArray(g.hooks)) { fatal.push(`${where}.hooks must be an array`); return; }
      g.hooks.forEach((h, hi) => fatal.push(...handlerProblems(h, `${where}.hooks[${hi}]`)));
    });
  }
  return { fatal, unknownKeys };
}

// ---- merge -----------------------------------------------------------------------------------------

export function isCagisHandler(h) {
  return isPlainObject(h) && h.type === "command" && (isCagisCommand(h.command) || isCagisCommand(h.commandWindows) || isCagisCommand(h.command_windows));
}

// A group the user shares with exactly one CAGIS handler that is already what the plan would write (same matcher,
// same handler value): splitting it would only move both handlers to new trust keys, so it is kept as it is.
const sharesCurrentHandler = (g, ours, ourGroups) => ourGroups.length === 1 && ours.length === 1
  && (g.matcher ?? null) === (ourGroups[0].matcher ?? null) && canonical(ours[0]) === canonical(ourGroups[0].hooks[0]);

// Merge the plan into a (validated) hooks.json object without mutating it. Per planned event: the FIRST group
// made only of CAGIS handlers is replaced in place (its index — part of Codex's trust key — survives), later
// pure-CAGIS groups are dropped, CAGIS handlers are removed from groups the user shares with them — unless the
// group's one CAGIS handler is already current (sharesCurrentHandler: kept where it is, so no trust key moves) —
// and ours is appended when there was none. Every other group, event and the description are kept as they are.
export function mergeCodexHooks(obj, plan) {
  const src = isPlainObject(obj) ? obj : {};
  const droppedKeys = Object.keys(src).filter((k) => !TOP_LEVEL_KEYS.includes(k));
  const hooks = isPlainObject(src.hooks) ? { ...src.hooks } : {};
  for (const [event, ourGroups] of Object.entries(plan)) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
    const out = [];
    let placed = false;
    for (const g of groups) {
      const handlers = isPlainObject(g) && Array.isArray(g.hooks) ? g.hooks : [];
      const ours = handlers.filter(isCagisHandler);
      if (ours.length === 0) { out.push(g); continue; }
      const theirs = handlers.filter((h) => !isCagisHandler(h));
      if (theirs.length && !placed && sharesCurrentHandler(g, ours, ourGroups)) { out.push(g); placed = true; continue; }
      if (theirs.length) { out.push({ ...g, hooks: theirs }); continue; }
      if (!placed) { out.push(...ourGroups); placed = true; }
    }
    if (!placed) out.push(...ourGroups);
    hooks[event] = out;
  }
  const file = {};
  if (src.description !== undefined) file.description = src.description;
  file.hooks = hooks;
  return { file, droppedKeys };
}

// ---- trust state (read-only) -----------------------------------------------------------------------

export function codexHookKey(hooksPath, event, groupIndex, handlerIndex) {
  return `${hooksPath}:${EVENT_LABEL[event] || String(event).replace(/[A-Z]/g, (c, i) => (i ? "_" : "") + c.toLowerCase())}:${groupIndex}:${handlerIndex}`;
}

// [hooks.state] of a config.toml → { key: {enabled?, trusted_hash?, …} }.
export function codexHookStates(tomlText) {
  const { value } = parseToml(tomlText);
  const state = isPlainObject(value.hooks) && isPlainObject(value.hooks.state) ? value.hooks.state : {};
  return Object.fromEntries(Object.entries(state).filter(([, v]) => isPlainObject(v)));
}

// Codex keys trust by the path it loaded hooks.json from (CODEX_HOME is canonicalized), so look a key up
// under both the path we computed and its real path.
function keyVariants(hooksPath) {
  const out = [hooksPath];
  try { const real = realpathSync(hooksPath); if (real !== hooksPath) out.push(real); } catch { /* not there yet */ }
  return out;
}
export function findHookState(states, hooksPath, event, g, h) {
  for (const p of keyVariants(hooksPath)) {
    const key = codexHookKey(p, event, g, h);
    if (isPlainObject(states[key])) return { key, state: states[key] };
  }
  return { key: codexHookKey(hooksPath, event, g, h), state: null };
}

// ~/.cagis/codex-trust.json: { key: trusted_hash } for CAGIS hooks whose declaration CAGIS changed after the
// user trusted it. While Codex still holds that hash the hook shows as "modified" in /hooks and does not run.
const staleTrustPath = (home) => join(home, ".cagis", "codex-trust.json");
export function readStaleTrust(home = homedir(), readText = (p) => readFileSync(p, "utf8")) {
  let v;
  try { v = JSON.parse(readText(staleTrustPath(home))); } catch { return {}; }
  return isPlainObject(v) ? Object.fromEntries(Object.entries(v).filter(([, h]) => typeof h === "string")) : {};
}

const canonical = (v) => JSON.stringify(v, (k, x) => (isPlainObject(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
// What Codex hashes for the trust key <event>:<g>:<h> of a hooks.json object (matcher + handler), else null.
function declarationAt(file, event, g, h) {
  const groups = isPlainObject(file) && isPlainObject(file.hooks) && Array.isArray(file.hooks[event]) ? file.hooks[event] : [];
  const group = groups[g];
  return isPlainObject(group) && Array.isArray(group.hooks) && h < group.hooks.length
    ? canonical({ matcher: group.matcher ?? null, handler: group.hooks[h] }) : null;
}
// Where the merge put the plan's handler for one event: the plan group itself (<g>:0), or a shared group kept in
// place because its CAGIS handler was already current (<g>:<h>). The merge leaves exactly one such handler.
function planSlot(groups, planGroup) {
  const want = canonical(planGroup.hooks[0]);
  const at = (grp) => (isPlainObject(grp) && Array.isArray(grp.hooks) ? grp.hooks.findIndex((x) => isCagisHandler(x) && canonical(x) === want) : -1);
  const g = groups.findIndex((grp) => at(grp) >= 0);
  return { g, h: at(groups[g]) };
}

// ---- filesystem ------------------------------------------------------------------------------------

function notInstalled(paths) {
  const e = new Error(`Codex was not found (no \`codex\` on PATH, no ${paths.config} or ${paths.auth}) — skipped. Install Codex, then re-run \`cagis install --codex\`.`);
  e.code = "CAGIS_AGENT_NOT_INSTALLED";
  return e;
}

// The node runtime of the CAGIS hooks already in a hooks.json (node form, first one found), else null.
function wiredNode(file, platform) {
  const events = isPlainObject(file) && isPlainObject(file.hooks) ? file.hooks : {};
  for (const groups of Object.values(events)) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const h of isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks : []) {
        if (!isCagisHandler(h)) continue;
        const paths = hookCommandPaths(h.command, platform);
        if (paths && paths.entry) return paths.runtime;
      }
    }
  }
  return null;
}

function readExisting(path) {
  try { return readFileSync(path, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${e?.code || e?.message || e}) — left untouched.`);
  }
}

// Wire CAGIS into Codex's user hooks.json. Throws (writing nothing) when Codex is not installed
// (code CAGIS_AGENT_NOT_INSTALLED), or when hooks.json is not valid JSON / would be rejected by Codex.
// Writes only when the merged text differs; backs the original up ONCE to hooks.json.pre-cagis.bak.
//
// Node mode never pins a node the next upgrade deletes (see stableNodePath): it keeps the node CAGIS already
// wired while that still runs — so a self-update re-wire under another node leaves the declaration, and the
// user's Codex trust, untouched — else the package manager's stable PATH link, else the running node.
// `dryRun`: compute everything (the merged file, `changed`, `needsTrust`, `invalidatesTrust`) and write NOTHING —
// what `cagis install` asks before a silent re-wire (rewireNeedsTrust in agent-codex.mjs).
// `invalidatesTrust`: this re-wire changes the declaration of a CAGIS hook the user had trusted, so Codex stops
// running it until the user re-trusts it in /hooks.
export function wireCodex({ home = homedir(), env = process.env, platform = process.platform, cliDir, binaryPath = null, nodePath = process.execPath, exists = existsSync, dryRun = false } = {}) {
  const paths = codexPaths({ home, env, platform });
  if (!codexInstalled({ home, env, platform, exists }).installed) throw notInstalled(paths);

  const raw = readExisting(paths.hooks);
  let before = {};
  if (raw !== null && raw.trim() !== "") {
    try { before = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
      throw new Error(`${paths.hooks} is not valid JSON — left untouched. Fix it (or move it aside), then re-run \`cagis install --codex\`.`);
    }
    const { fatal } = codexHooksFileProblems(before);
    if (fatal.length) {
      const more = fatal.length > 1 ? ` and ${fatal.length - 1} more` : "";
      throw new Error(`${paths.hooks} would be rejected by Codex (${fatal[0]}${more}) — left untouched. Fix it, then re-run \`cagis install --codex\`.`);
    }
  }
  const runtime = binaryPath ? nodePath : stableNodePath({ execPath: nodePath, env, platform, existing: wiredNode(before, platform) });
  const command = (hook) => codexCommand(hook, { cliDir, binaryPath, nodePath: runtime, platform });
  const plan = codexHookPlan(command);
  const { file, droppedKeys } = mergeCodexHooks(before, plan);
  const text = JSON.stringify(file, null, 2) + "\n";
  const changed = raw !== text;
  const backup = paths.hooks + ".pre-cagis.bak";
  if (changed && !dryRun) {
    mkdirSync(paths.dir, { recursive: true });
    if (raw !== null && !existsSync(backup)) copyFileSync(paths.hooks, backup);
    writeFileSync(paths.hooks, text);
  }

  const warnings = [];
  if (droppedKeys.length) warnings.push(`removed top-level key(s) ${droppedKeys.join(", ")} from ${paths.hooks} — Codex ignores the whole file while any key other than "description"/"hooks" is present (the original is kept in ${backup}).`);
  const configText = readTextSafe(paths.config);
  const feature = codexHooksFeature(configText);
  if (!feature.enabled) warnings.push(`Codex hooks are turned off in ${paths.config} (${feature.disabledBy.join(", ")}) — CAGIS left that setting alone; remove it (or set it to true) so the CAGIS gate runs.`);

  // Trust: every CAGIS handler needs a trusted_hash for ITS current declaration. Record a hash we just made
  // stale (declaration changed at a key the user had trusted) so detect() can say "re-trust" later.
  const states = codexHookStates(configText);
  const stale = readStaleTrust(home);
  const keep = Object.fromEntries(Object.entries(stale).filter(([k, h]) => states[k]?.trusted_hash === h)); // drop re-trusted / gone keys
  const trustedAt = (event, g, h) => {
    const { key, state } = findHookState(states, paths.hooks, event, g, h);
    return { key, hash: state && typeof state.trusted_hash === "string" ? state.trusted_hash : null };
  };
  let needsTrust = false;
  let invalidatesTrust = false;
  for (const event of Object.keys(plan)) {
    const { g, h } = planSlot(file.hooks[event], plan[event][0]);
    const { key, hash } = trustedAt(event, g, h);
    if (!hash) { needsTrust = true; continue; }
    if (declarationAt(before, event, g, h) !== declarationAt(file, event, g, h)) { keep[key] = hash; invalidatesTrust = true; }
    if (keep[key] === hash) needsTrust = true;
  }
  // Any OTHER trusted key whose declaration this re-wire changes — a shared group split, a duplicate dropped, so a
  // handler (CAGIS's or the user's) moves and another lands on its trusted slot — is a hook Codex stops running.
  for (const event of Object.keys(plan)) {
    const groups = isPlainObject(before.hooks) && Array.isArray(before.hooks[event]) ? before.hooks[event] : [];
    groups.forEach((grp, g) => (isPlainObject(grp) && Array.isArray(grp.hooks) ? grp.hooks : []).forEach((_, h) => {
      if (trustedAt(event, g, h).hash && declarationAt(before, event, g, h) !== declarationAt(file, event, g, h)) invalidatesTrust = true;
    }));
  }
  if (!dryRun && canonical(keep) !== canonical(stale)) {
    const p = staleTrustPath(home);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(keep, null, 2) + "\n", { mode: 0o600 });
  }

  return {
    codexHome: paths.dir, hooksPath: paths.hooks, configPath: paths.config, files: [paths.hooks],
    changed, command: command("approval"), commands: { approval: command("approval"), prompt: command("prompt"), output: command("output") },
    warnings, backup: existsSync(backup) ? backup : null, needsTrust, invalidatesTrust, hooksDisabled: !feature.enabled,
  };
}

// Remove every CAGIS handler (any event, any form CAGIS has written) from Codex's user hooks.json and leave
// everything else — the user's hooks, the description, even keys Codex would reject — exactly as it was.
// Works whether or not Codex is still installed; never creates a file. Writes only when something was removed
// (backing the original up once). Throws, writing nothing, when the file is not a JSON object.
export function unwireCodex({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const paths = codexPaths({ home, env, platform });
  const none = { changed: false, files: [], removed: 0, hooksPath: paths.hooks };
  const raw = readExisting(paths.hooks);
  if (raw === null || raw.trim() === "") return none;
  let obj;
  try { obj = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {
    throw new Error(`${paths.hooks} is not valid JSON — left untouched. Remove the CAGIS entries (commands containing \`--agent codex\`) by hand.`);
  }
  if (!isPlainObject(obj)) throw new Error(`${paths.hooks} is not a JSON object — left untouched.`);
  if (!isPlainObject(obj.hooks)) return none;
  const hooks = {};
  let removed = 0;
  for (const [event, groups] of Object.entries(obj.hooks)) {
    if (!Array.isArray(groups)) { hooks[event] = groups; continue; }
    const kept = [];
    let n = 0;
    for (const g of groups) {
      const handlers = isPlainObject(g) && Array.isArray(g.hooks) ? g.hooks : [];
      const theirs = handlers.filter((h) => !isCagisHandler(h));
      if (theirs.length === handlers.length) { kept.push(g); continue; }
      n += handlers.length - theirs.length;
      if (theirs.length) kept.push({ ...g, hooks: theirs });
    }
    removed += n;
    if (n && !kept.length) continue; // an event CAGIS emptied
    hooks[event] = n ? kept : groups;
  }
  if (!removed) return none;
  const backup = paths.hooks + ".pre-cagis.bak";
  if (!existsSync(backup)) copyFileSync(paths.hooks, backup);
  writeFileSync(paths.hooks, JSON.stringify({ ...obj, hooks }, null, 2) + "\n");
  return { changed: true, files: [paths.hooks], removed, hooksPath: paths.hooks };
}

// Export only — never self-executes (cagis-bin.mjs is the sole entrypoint).
