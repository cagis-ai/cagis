// agent-codex.mjs — the OpenAI Codex adapter (DESIGN §3). Behaviour checked against the openai/codex source
// at rust-v0.179.0; the config-file rules (feature flag, hooks.json shape, matcher semantics, trust state)
// live in codex-wire.mjs.
//
//   toCanonical  shell tools (Codex reports them to hooks as `Bash`; exec_command/shell kept defensively) →
//                Bash {command}; apply_patch → MultiEdit, one edit per file section with the raw section text
//                in new_string (so DLP scans the patch) and every affected path (moves included) on its own
//                line of file_path, resolved against cwd — headers read the way Codex's own parser reads
//                them, and a patch it cannot fully read carries a `problem` (the gate fails closed on it);
//                mcp__* passes through (JSON-string args parsed); anything else keeps its raw name and input
//                (the gate then scans the whole input).
//   render       approval: allow → empty stdout (a bare JSON allow marks Codex's hook run Failed); deny → exit 2
//                with the reason on stderr (Codex ignores stdout on exit 2, so shell-profile noise cannot turn a
//                deny into "no decision"), the JSON deny kept on stdout for other readers. prompt: block →
//                {"decision":"block","reason"}. output: redaction → {"decision":"block","reason":<redacted
//                text>} — Codex hands the model the reason INSTEAD of the tool result.
//   wire         ~/.codex/hooks.json only (never config.toml): PreToolUse gate, UserPromptSubmit, PostToolUse.
//   unwire       removes only the CAGIS entries from hooks.json (the user's hooks stay).
//   detect       installed = codex on PATH or its config/auth file; governed = a CAGIS PreToolUse gate covering
//                Bash that Codex will actually run (hooks on, valid file, trusted — or managed).
// Pure module: nothing runs at import time; never imports agent-registry.mjs (it imports this).

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32, posix } from "node:path";
import { claudeShapedEvent, dualFormDeny, passThrough, parseJsonSafe, readTextSafe, isPlainObject } from "./adapter-kit.mjs";
import { parseToml } from "./toml-lite.mjs";
import { hookCommandPaths } from "./hook-io.mjs";
import {
  codexPaths, codexInstalled, codexHooksFeature, codexHookPlan, codexMatcherCovers, codexHooksFileProblems,
  isCagisHandler, codexHookStates, findHookState, readStaleTrust, wireCodex, unwireCodex, CODEX_EVENTS, CODEX_TIMEOUT_SEC,
} from "./codex-wire.mjs";

const ID = "codex";
const DEFAULT_DENY = "CAGIS: blocked by policy.";
const DEFAULT_PROMPT_BLOCK = "CAGIS blocked this prompt.";
const WITHHELD = "[CAGIS DLP: tool output withheld]";

const str = (v) => (typeof v === "string" ? v : "");
const safeJson = (v) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };

// ---- canonical tools -------------------------------------------------------------------------------

const SHELL_TOOLS = new Set(["Bash", "exec_command", "shell", "shell_command", "local_shell", "unified_exec"]);

function shellCommand(input) {
  if (typeof input === "string") return input;
  if (input === undefined || input === null) return "";
  if (!isPlainObject(input)) return safeJson(input);
  const c = input.command ?? input.cmd;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map(String).join(" ");
  return safeJson(input); // no recognisable command: keep every byte visible to the rules and DLP
}

function patchText(input) {
  if (typeof input === "string") return input;
  if (isPlainObject(input)) for (const k of ["command", "patch", "input"]) if (typeof input[k] === "string") return input[k];
  return input === undefined || input === null ? "" : safeJson(input);
}

// apply_patch's freeform grammar: *** Begin Patch / *** Add File: p / *** Update File: p [*** Move to: q] /
// *** Delete File: p / *** End Patch. One section per file header; a Move belongs to its Update.
//
// Read EXACTLY as Codex reads it (apply-patch/src/streaming_parser.rs @ rust-v0.179.0): lines split on "\n"
// with one trailing "\r" dropped; outside an Update hunk a header is matched on line.trim() (Unicode
// whitespace), inside one on line.trim_end() — so " *** Add File: x" after an Add File body IS a new file to
// Codex, and must be one to CAGIS. Where CAGIS's reading could differ from some Codex version it takes the
// SUPERSET (an indented header-looking context line inside an Update hunk still adds its path): an extra path
// can only make the gate stricter. What it cannot read with confidence it flags as `problem` (no file section
// in a non-empty patch, a header-like line no Codex parser takes, a control character inside a path) and the
// gate fails closed on it.
const WS = "\\s\\u0085"; // JS \s ∪ Rust char::is_whitespace (U+0085 NEL is Rust whitespace, not JS)
const TRIM_START = new RegExp(`^[${WS}]+`);
const TRIM_END = new RegExp(`[${WS}]+$`);
const trimEnd = (s) => s.replace(TRIM_END, "");
const trimAll = (s) => trimEnd(s).replace(TRIM_START, "");
const HEADERS = Object.freeze([["add", "*** Add File: "], ["delete", "*** Delete File: "], ["update", "*** Update File: "]]);
const MOVE_TO = "*** Move to: ";
const HEADERISH = /^\*{2,}\s*(?:(?:add|delete|update)\s*file|move\s*to)\s*:/i; // what a header looks like, any spelling
const PATH_CONTROL = /[\x00-\x08\x0a-\x1f\x7f\u0085\u2028\u2029]/;

function headerIn(s) {
  for (const [kind, marker] of HEADERS) if (s.startsWith(marker)) return { kind, path: s.slice(marker.length) };
  return null;
}

function splitPatch(text) {
  const sections = [];
  const problems = [];
  let cur = null;
  let inUpdate = false;
  const addPath = (path) => {
    if (PATH_CONTROL.test(path)) problems.push("a file path contains a control character");
    else if (!trimAll(path)) problems.push("a file header names no path");
    cur.paths.push(path);
  };
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const full = trimAll(line);
    const probe = inUpdate ? trimEnd(line) : full; // Codex: trim_end inside an Update hunk, trim elsewhere
    const header = headerIn(probe);
    if (header) {
      cur = { paths: [], lines: [line] };
      sections.push(cur);
      addPath(header.path);
      inUpdate = header.kind === "update";
      continue;
    }
    if (probe === "*** End Patch") { cur = null; inUpdate = false; continue; }
    if (probe === "*** Begin Patch") continue;
    // Superset: a Move (any indentation) and, inside an Update hunk, an indented header-looking context line.
    const loose = full.startsWith(MOVE_TO) ? { path: full.slice(MOVE_TO.length) } : inUpdate ? headerIn(full) : null;
    if (loose && cur) addPath(loose.path);
    else if (loose || HEADERISH.test(full)) problems.push(`a header-like line Codex would not read as a file header (${JSON.stringify(full.slice(0, 40))})`);
    if (cur) cur.lines.push(line);
  }
  for (const s of sections) while (s.lines.length > 1 && s.lines[s.lines.length - 1] === "") s.lines.pop();
  if (!sections.length && trimAll(text)) problems.push("no file section (*** Add/Update/Delete File: <path>) in the patch text");
  return { sections, problem: problems.length ? problems[0] : null };
}

function resolvePath(p, cwd) {
  if (!cwd) return p;
  const api = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? win32 : posix;
  return api.resolve(cwd, p);
}

// → { input: canonical MultiEdit input, problem: string|null }. file_path lists every path on its own line;
// the gate evaluates each one as its own subject.
function patchToMultiEdit(rawInput, cwd) {
  const text = patchText(rawInput);
  const { sections, problem } = splitPatch(text);
  if (!sections.length) return { input: { file_path: "", edits: [{ old_string: "", new_string: text }] }, problem };
  const paths = [...new Set(sections.flatMap((s) => s.paths.map((p) => resolvePath(p, cwd))))];
  return { input: { file_path: paths.join("\n"), edits: sections.map((s) => ({ old_string: "", new_string: s.lines.join("\n") })) }, problem };
}

function mcpInput(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "string") return input;
  const v = parseJsonSafe(input, undefined);
  return isPlainObject(v) ? v : { input };
}

// `cwd` (optional) anchors apply_patch's relative paths, so path rules see /repo/.env, not .env.
function toCanonical(rawName, rawInput, cwd = null) {
  const name = typeof rawName === "string" && rawName ? rawName : rawName === undefined || rawName === null || rawName === "" ? "unknown" : String(rawName);
  if (SHELL_TOOLS.has(name)) return { toolName: "Bash", toolInput: { command: shellCommand(rawInput) } };
  if (name === "apply_patch") {
    const { input, problem } = patchToMultiEdit(rawInput, cwd);
    return problem ? { toolName: "MultiEdit", toolInput: input, problem: `could not fully read this apply_patch: ${problem}` } : { toolName: "MultiEdit", toolInput: input };
  }
  if (name.startsWith("mcp__")) return { toolName: name, toolInput: mcpInput(rawInput) };
  return { toolName: name, toolInput: rawInput ?? {} };
}

// A Codex turn event: `turn_id` and `model` are Codex-only stdin fields (Claude Code sends neither turn_id nor
// both), plus a hook_event_name Codex emits. Catches a CAGIS Claude hook imported into Codex (`/import`), which
// carries no --agent: without this the gate would answer in Claude's format, which Codex runs as Failed (open).
const CODEX_EVENT_NAMES = new Set(CODEX_EVENTS);
function sniff(payload) {
  return isPlainObject(payload) && typeof payload.turn_id === "string" && payload.turn_id !== ""
    && typeof payload.model === "string" && CODEX_EVENT_NAMES.has(payload.hook_event_name);
}

// `reviewOnly` (present only when true): Codex's review_only:true — a recorded review where nothing executes and
// no PostToolUse follows. The gate still decides it and audits it (tagged reviewOnly), but does not record it in
// the session's chain trail as an action that ran.
function parse(hook, payload) {
  const p = isPlainObject(payload) ? payload : {};
  const roots = Array.isArray(p.workspace_roots) ? p.workspace_roots : [];
  const cwd = str(p.cwd) || str(roots[0]) || null;
  const ev = claudeShapedEvent(ID, hook, payload, (n, i) => toCanonical(n, i, cwd));
  return p.review_only === true ? { ...ev, reviewOnly: true } : ev;
}

// ---- render ----------------------------------------------------------------------------------------

const json = (o) => ({ stdout: JSON.stringify(o), stderr: "", exitCode: 0 });

function render(hook, result) {
  const r = isPlainObject(result) ? result : {};
  if (hook === "approval") {
    if (r.decision === "allow") return passThrough();
    return dualFormDeny(str(r.reason).trim() || DEFAULT_DENY); // anything that is not an allow is a deny (fail closed)
  }
  if (hook === "prompt") {
    return r.block === true ? json({ decision: "block", reason: str(r.reason).trim() || DEFAULT_PROMPT_BLOCK }) : passThrough();
  }
  if (hook === "output") {
    const notice = str(r.notice).trim();
    const context = notice ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: notice } } : {};
    if (typeof r.redactedText === "string") return json({ decision: "block", reason: r.redactedText.trim() ? r.redactedText : WITHHELD, ...context });
    return notice ? json(context) : passThrough();
  }
  return passThrough();
}

// ---- wiring ----------------------------------------------------------------------------------------

function wirePlan({ command }) {
  return { files: [{ path: "~/.codex/hooks.json", kind: "json" }], hooks: codexHookPlan(command) };
}

const WIRE_SUMMARY = "gate (deny-only): shell commands, apply_patch edits, MCP tools · prompt DLP · tool-output DLP (shell + MCP)";

// wireCodex's result plus what `cagis install` tells the user: a one-line summary and the next steps.
function wire({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists } = {}) {
  const r = wireCodex({ home, env, platform, cliDir: cliDir || join(home, ".cagis", "cli"), binaryPath, nodePath, ...(exists ? { exists } : {}) });
  const nextSteps = [];
  if (r.needsTrust) nextSteps.push("Next: open Codex and run /hooks to review and trust the CAGIS hooks — Codex does not run new or changed user hooks until you do.");
  nextSteps.push("Restart Codex to apply. Needs Codex ≥ 0.124 (hooks on by default); with 0.173+ a failing gate also blocks the tool.");
  return { ...r, summary: WIRE_SUMMARY, nextSteps };
}

function unwire({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  return unwireCodex({ home, env, platform });
}

// ---- detect ----------------------------------------------------------------------------------------

const APPROVAL_CMD = /\bhook\s+approval\b|claude-approval-hook-v2\.mjs/;
const isGate = (h) => isCagisHandler(h) && APPROVAL_CMD.test(`${str(h.command)} ${str(h.commandWindows)}`);
const SAMPLE_MCP = "mcp__server__tool";

// Codex's managed (MDM) policy folder. CAGIS_CODEX_MANAGED_DIR (an absolute path) points detect elsewhere — test
// isolation and checking a staged policy — so a machine's real /etc/codex never decides a test's result.
function defaultManagedDir(platform, env) {
  const p = platform === "win32" ? win32 : posix;
  const override = str(env?.CAGIS_CODEX_MANAGED_DIR).trim();
  if (override && p.isAbsolute(override)) return override;
  return platform === "win32" ? win32.join(str(env?.ProgramData) || "C:\\ProgramData", "OpenAI", "Codex") : "/etc/codex";
}

// Why a wired gate's command cannot start (a node upgrade removed the wired node, ~/.cagis/cli was deleted,
// the cagis binary moved), else null. Only absolute paths are checked: a PATH- or $HOME-relative word
// (the legacy `CAGIS_SOURCE=codex node "$HOME/…"` form, a bare `cagis`) is resolved by the shell at run time.
function missingRuntime(handler, platform, exists) {
  const cmd = platform === "win32" && str(handler.commandWindows) ? handler.commandWindows : handler.command;
  const found = hookCommandPaths(cmd, platform);
  if (!found) return null;
  const abs = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  const gone = (p) => typeof p === "string" && abs(p) && !/[$%]/.test(p) && !(() => { try { return exists(p) === true; } catch { return true; } })();
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  return null;
}

// The CAGIS approval gates in one source's PreToolUse groups → { gate (the one that governs Bash) | null, problems }.
function gateIn(events, label) {
  const groups = isPlainObject(events) && Array.isArray(events.PreToolUse) ? events.PreToolUse : [];
  const gates = [];
  groups.forEach((group, g) => {
    const handlers = isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks : [];
    handlers.forEach((handler, h) => { if (isGate(handler)) gates.push({ group, handler, g, h }); });
  });
  const sync = gates.filter((x) => x.handler.async !== true);
  const gate = sync.find((x) => codexMatcherCovers(x.group.matcher, "Bash")) || null;
  const problems = [];
  if (!gate) {
    if (gates.length && !sync.length) problems.push(`${label}: the CAGIS gate is async — Codex cannot block with it; re-run \`cagis install --codex\``);
    else if (gates.length) problems.push(`${label}: the CAGIS gate does not cover Bash (matcher ${JSON.stringify(sync[0].group.matcher ?? "")}); re-run \`cagis install --codex\``);
    return { gate, problems };
  }
  const covers = (name) => sync.some((x) => codexMatcherCovers(x.group.matcher, name));
  if (!covers("apply_patch")) problems.push(`${label}: apply_patch (file edits) is not gated — re-run \`cagis install --codex\``);
  if (!covers(SAMPLE_MCP)) problems.push(`${label}: MCP tools are not gated — re-run \`cagis install --codex\``);
  const command = `${str(gate.handler.command)} ${str(gate.handler.commandWindows)}`;
  if (/CAGIS_SOURCE=|claude-approval-hook-v2\.mjs/.test(command) || !/--agent[\s=]codex\b/.test(command)) {
    problems.push(`${label}: old CAGIS wiring (CAGIS_SOURCE=codex) — re-run \`cagis install --codex\` to update it`);
  }
  return { gate, problems };
}

// A hooks.json Codex would ignore (invalid JSON, a stray top-level key, a handler it cannot deserialize)
// contributes nothing — however CAGIS-looking its contents are.
function jsonSource(text, path) {
  if (!text.trim()) return { events: null, problems: [] };
  const obj = parseJsonSafe(text, undefined);
  if (obj === undefined) return { events: null, problems: [`${path} is not valid JSON — Codex ignores it; fix it, then re-run \`cagis install --codex\``] };
  const { fatal, unknownKeys } = codexHooksFileProblems(obj);
  if (fatal.length) return { events: null, problems: [`${path} would be rejected by Codex (${fatal[0]}) — fix it, then re-run \`cagis install --codex\``] };
  if (unknownKeys.length) return { events: null, problems: [`${path} has top-level key(s) ${unknownKeys.join(", ")} — Codex ignores the whole file; re-run \`cagis install --codex\``] };
  return { events: obj.hooks, problems: [] };
}

function detect({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform, managedDir } = {}) {
  const read = (p) => { try { const t = readText(p); return typeof t === "string" ? t : ""; } catch { return ""; } };
  if (!codexInstalled({ home, env, platform, exists }).installed) return { installed: false, governed: false, via: null, needsTrust: false, problems: [], userWired: false };
  const paths = codexPaths({ home, env, platform });
  const pj = platform === "win32" ? win32.join : posix.join;
  const mdir = managedDir ?? defaultManagedDir(platform, env);
  const problems = [];

  // Managed policy (requirements.toml) can force hooks off or ignore every non-managed hook.
  const reqPath = pj(mdir, "requirements.toml");
  const req = parseToml(read(reqPath)).value;
  const reqFeatures = isPlainObject(req.features) ? req.features : {};
  const offByReq = ["hooks", "codex_hooks"].filter((k) => reqFeatures[k] === false).map((k) => `[features] ${k} = false`);
  const managedOnly = req.allow_managed_hooks_only === true;
  const configText = read(paths.config);
  const feature = codexHooksFeature(configText);
  const config = parseToml(configText).value;
  const states = codexHookStates(configText);
  const stale = readStaleTrust(home, read);

  const managedJson = pj(mdir, "hooks.json");
  const sources = [
    { label: `managed hooks.json (${managedJson})`, managed: true, ...jsonSource(read(managedJson), managedJson) },
    { label: `requirements.toml [hooks] (${reqPath})`, managed: true, events: isPlainObject(req.hooks) ? req.hooks : null, problems: [] },
    { label: "hooks.json", managed: false, keySource: paths.hooks, ...jsonSource(read(paths.hooks), paths.hooks) },
    { label: "config.toml [hooks]", managed: false, keySource: paths.config, events: isPlainObject(config.hooks) ? config.hooks : null, problems: [] },
  ];

  let governing = null;
  let wired = null;
  let needsTrust = false;
  for (const s of sources) {
    problems.push(...s.problems);
    if (!s.events) continue;
    const { gate, problems: notes } = gateIn(s.events, s.label);
    if (!gate) { problems.push(...notes); continue; }
    wired = wired || s;
    const gone = missingRuntime(gate.handler, platform, exists);
    if (gone) { problems.push(`${s.label}: wired, but ${gone} — Codex cannot start the CAGIS gate; re-run \`cagis install --codex\``, ...notes); continue; }
    if (s.managed) { if (!governing) governing = s; problems.push(...notes); continue; }
    if (managedOnly) { problems.push(`${s.label}: ${reqPath} sets allow_managed_hooks_only = true — Codex ignores user hooks; deploy the CAGIS hooks in ${managedJson}`); continue; }
    const { key, state } = findHookState(states, s.keySource, "PreToolUse", gate.g, gate.h);
    const hash = state && typeof state.trusted_hash === "string" ? state.trusted_hash : null;
    if (state && state.enabled === false) problems.push(`${s.label}: the CAGIS gate is disabled in Codex (/hooks) — enable it there`);
    else if (!hash) { needsTrust = true; problems.push(`${s.label}: wired — needs trust in Codex (/hooks): open Codex, run /hooks and trust the CAGIS hooks`); }
    else if (stale[key] === hash) { needsTrust = true; problems.push(`${s.label}: wired — needs re-trust in Codex (/hooks): CAGIS updated its hook after you trusted it`); }
    else if (!governing) governing = s;
    problems.push(...notes);
  }
  if (!wired && !problems.length) problems.push(`no CAGIS gate in ${paths.hooks} — run \`cagis install --codex\``);
  if (offByReq.length) problems.push(`Codex hooks are turned off by ${reqPath} (${offByReq.join(", ")})`);
  if (!feature.enabled) problems.push(`Codex hooks are turned off in ${paths.config} (${feature.disabledBy.join(", ")}) — CAGIS leaves that setting to you`);
  const enabled = feature.enabled && !offByReq.length;
  const governed = Boolean(enabled && governing);
  return { installed: true, governed, via: (governing || wired)?.label ?? null, needsTrust: !governed && needsTrust, problems, userWired: holdsCagisHandler(read(paths.hooks)) };
}

// userWired: the user's hooks.json holds a CAGIS handler on any event, in any form CAGIS has written (main's
// `CAGIS_SOURCE=codex` gate included) — read leniently (a file Codex would ignore for a stray key still counts),
// so `cagis install --no-config` (self-update) re-wires a machine that predates config.json `agents`.
function holdsCagisHandler(text) {
  const file = parseJsonSafe(text, null);
  const events = isPlainObject(file) && isPlainObject(file.hooks) ? Object.values(file.hooks) : [];
  return events.some((groups) => Array.isArray(groups) && groups.some((g) => isPlainObject(g) && Array.isArray(g.hooks) && g.hooks.some((h) => isCagisHandler(h))));
}

export default Object.freeze({
  id: ID,
  label: "Codex",
  status: "stable",
  caps: Object.freeze({
    // channel both: exit 2 + stderr blocks (stdout ignored); an exit-0 JSON deny is honoured.
    approval: Object.freeze({ ask: false, updatedInput: false, channel: "both", timeoutMs: CODEX_TIMEOUT_SEC.approval * 1000 }), // Codex hooks cannot prompt; ask is enforced as deny
    prompt: Object.freeze({ block: true }),
    output: Object.freeze({ rewrite: true, via: "block" }), // the model gets the redacted text instead of the result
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
    coverage: "PreToolUse gate on shell commands (Bash / exec_command), apply_patch file edits and MCP tools (deny-only); prompt DLP (UserPromptSubmit); tool-output DLP on shell and MCP results (PostToolUse — the model receives the redacted text instead of the result).",
    limits: Object.freeze([
      "ask is enforced as deny (Codex hooks cannot prompt for approval)",
      "detokenized input is never re-injected (no updatedInput)",
      "user hooks run only after a one-time trust review in Codex (/hooks), and again after CAGIS changes them; managed hooks (/etc/codex) need none",
      "not gated: write_stdin to a running exec session, view_image, hosted web search, and other non-shell built-ins",
      "a multi-file apply_patch is ONE MultiEdit (one audit row) whose file_path lists every path on its own line; local path rules, the threat scan and chain tags are applied to EACH path (the strictest result wins), and a patch CAGIS cannot fully read is denied",
      "onFailure:block (a crashed or timed-out gate blocks the tool) needs Codex 0.173+; older Codex runs the tool",
      "SessionStart is not wired: capability / DLP-policy caches refresh only when Claude Code starts a session or on `cagis sync`",
      "SessionEnd is not wired: a Codex session's local token vault and chain trail are not wiped when it ends",
    ]),
    minVersion: "0.124",
    capture: 'Add to ~/.codex/hooks.json, then trust it in /hooks: {"hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"cagis hook capture --agent codex --event PreToolUse"}]}]}}',
  }),
});
