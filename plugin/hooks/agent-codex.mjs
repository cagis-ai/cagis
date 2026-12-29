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
import { hookCommandPaths, splitCommandLine } from "./hook-io.mjs";
import { readApplyPatch, resolveAgainst, APPLY_PATCH_PROBLEM } from "./apply-patch.mjs";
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

// apply_patch → MultiEdit through the shared reader (apply-patch.mjs: Codex-exact, read as a superset — DESIGN §1):
// one edit per file section, file_path lists every path (resolved against cwd) on its own line, and the gate
// evaluates each one as its own subject. What it cannot read with confidence is a problem; the gate fails closed.
function patchToMultiEdit(rawInput, cwd) {
  const { paths, edits, problems } = readApplyPatch(patchText(rawInput), { resolve: resolveAgainst(cwd), agent: "Codex" });
  return { input: { file_path: paths.join("\n"), edits }, problem: problems[0] ?? null };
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
    return problem ? { toolName: "MultiEdit", toolInput: input, problem: APPLY_PATCH_PROBLEM + problem } : { toolName: "MultiEdit", toolInput: input };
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
  // SessionStart: a notice for the user (a CAGIS install left Codex ungoverned) is a systemMessage — a warning Codex
  // shows the user; plain stdout would become model context. No notice: nothing.
  if (hook === "inventory") {
    const notice = str(r.notice).trim();
    return notice ? json({ systemMessage: notice }) : passThrough();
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
// (a bare `node` or `cagis`, the legacy `"$HOME/…"` entry) is resolved by the shell at run time. Leading
// NAME=value assignments (main's `CAGIS_SOURCE=codex …` gate) are skipped first: the shell runs the word after them.
const ENV_PREFIX = /^\s*[A-Za-z_][A-Za-z0-9_]*=[^\s'"\\]*\s+/;
function withoutEnvPrefix(cmd) {
  let rest = str(cmd);
  for (let m; (m = ENV_PREFIX.exec(rest));) rest = rest.slice(m[0].length);
  return rest;
}
function missingRuntime(handler, platform, exists) {
  const cmd = platform === "win32" && str(handler.commandWindows) ? handler.commandWindows : handler.command;
  const found = hookCommandPaths(platform === "win32" ? cmd : withoutEnvPrefix(cmd), platform);
  if (!found) return null;
  const abs = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  const gone = (p) => typeof p === "string" && abs(p) && !/[$%]/.test(p) && !(() => { try { return exists(p) === true; } catch { return true; } })();
  if (found.entry === null) return gone(found.runtime) ? `the cagis binary ${found.runtime} no longer exists` : null;
  if (gone(found.runtime)) return `its node runtime ${found.runtime} no longer exists`;
  if (gone(found.entry)) return `its entry point ${found.entry} no longer exists`;
  return null;
}

// The CAGIS approval gates in one source's PreToolUse groups → { gate (the one that governs Bash) | null, problems }.
// `whyDead(handler)`: why that gate cannot start, else null. Codex runs every gate that covers Bash, so the first one
// that CAN start governs (a dead one next to it is reported, not a reason to skip the source); when none can, the
// first one is returned and the caller reports why it is dead. apply_patch / MCP coverage counts only gates that can
// start, so a dead gate that is the only one on them is reported as that gap, not as removable clutter.
function gateIn(events, label, whyDead) {
  const groups = isPlainObject(events) && Array.isArray(events.PreToolUse) ? events.PreToolUse : [];
  const gates = [];
  groups.forEach((group, g) => {
    const handlers = isPlainObject(group) && Array.isArray(group.hooks) ? group.hooks : [];
    handlers.forEach((handler, h) => { if (isGate(handler)) gates.push({ group, handler, g, h }); });
  });
  const sync = gates.filter((x) => x.handler.async !== true);
  const bash = sync.filter((x) => codexMatcherCovers(x.group.matcher, "Bash"));
  const gate = bash.find((x) => whyDead(x.handler) === null) || bash[0] || null;
  const problems = [];
  if (!gate) {
    if (gates.length && !sync.length) problems.push(`${label}: the CAGIS gate is async — Codex cannot block with it; re-run \`cagis install --codex\``);
    else if (gates.length) problems.push(`${label}: the CAGIS gate does not cover Bash (matcher ${JSON.stringify(sync[0].group.matcher ?? "")}); re-run \`cagis install --codex\``);
    return { gate, problems };
  }
  // Coverage counts only the gates that can start: a dead gate's matcher gates nothing (Codex counts it as a failed
  // hook run; before 0.173 the tool then runs). When even the gate on Bash cannot start, the caller reports that and
  // the notes below judge the wiring as written.
  const gateLive = whyDead(gate.handler) === null;
  const counted = gateLive ? sync.filter((x) => whyDead(x.handler) === null) : sync;
  const covers = (name) => counted.some((x) => codexMatcherCovers(x.group.matcher, name));
  const deadOn = (name) => (gateLive ? sync.find((x) => whyDead(x.handler) !== null && codexMatcherCovers(x.group.matcher, name)) : undefined);
  if (gateLive) {
    // A dead extra gate whose every tool a working gate also covers is clutter: name it for removal. One that is the
    // only gate on apply_patch or MCP is reported below as that gap instead.
    const TOOLS = [["Bash", "Bash"], ["apply_patch", "apply_patch"], [SAMPLE_MCP, "MCP tools"]];
    for (const x of sync) {
      const why = x === gate ? null : whyDead(x.handler);
      if (!why) continue;
      const on = TOOLS.filter(([name]) => codexMatcherCovers(x.group.matcher, name));
      if (on.some(([name]) => !covers(name))) continue;
      const what = on.length ? `on ${on.map(([, l]) => l).join(", ").replace(/, ([^,]*)$/, " and $1")}` : `(matcher ${JSON.stringify(x.group.matcher ?? "")})`;
      problems.push(`${label}: another CAGIS gate ${what} cannot start (${why}) — Codex counts it as a failed hook run on every call; re-run \`cagis install --codex\` to remove it`);
    }
  }
  for (const [name, gap, pronoun] of [["apply_patch", "apply_patch (file edits) is", "it"], [SAMPLE_MCP, "MCP tools are", "them"]]) {
    if (covers(name)) continue;
    const dead = deadOn(name);
    problems.push(dead
      ? `${label}: ${gap} not gated — the only CAGIS gate on ${pronoun} cannot start (${whyDead(dead.handler)}), so Codex counts it as a failed hook run (before 0.173 the tool runs ungated); re-run \`cagis install --codex\``
      : `${label}: ${gap} not gated — re-run \`cagis install --codex\``);
  }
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
    const { gate, problems: notes } = gateIn(s.events, s.label, (h) => missingRuntime(h, platform, exists));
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

// ---- the silent re-wire (`install --no-config`, what signed self-update runs; its output is discarded) ----------

// A gate a PRE-ADAPTER CAGIS installer wrote: `CAGIS_SOURCE=codex` + the CAGIS-staged entry point (node
// "<…>/.cagis/cli/cagis-bin.mjs" hook approval, or the older claude-approval-hook-v2.mjs) or the cagis binary
// ("<…>/cagis" hook approval). Such a machine predates config.json `agents`, so install discovers it here. A
// hand-made entry (a shim of the user's own, any other agent's CAGIS_SOURCE) is the user's — never adopted.
const LEGACY_PREFIX = /^\s*CAGIS_SOURCE=codex\s+/;
const STAGED_ENTRY = /[\\/]\.cagis[\\/]cli[\\/](cagis-bin|claude-approval-hook-v2)\.mjs$/;
function isLegacyGate(cmd) {
  if (typeof cmd !== "string" || !LEGACY_PREFIX.test(cmd)) return false;
  const w = splitCommandLine(cmd.replace(LEGACY_PREFIX, ""), "linux");
  if (w.length >= 2 && STAGED_ENTRY.test(w[1])) return w[1].endsWith("claude-approval-hook-v2.mjs") ? w.length === 2 : w.length === 4 && w[2] === "hook" && w[3] === "approval";
  return w.length === 3 && /(^|[\\/])cagis(\.exe)?$/.test(w[0]) && w[1] === "hook" && w[2] === "approval";
}
function legacyWiring({ home = homedir(), readText = readTextSafe, exists = existsSync, env = process.env, platform = process.platform } = {}) {
  try {
    if (!codexInstalled({ home, env, platform, exists }).installed) return false;
    const file = parseJsonSafe(readText(codexPaths({ home, env, platform }).hooks), null);
    const groups = isPlainObject(file) && isPlainObject(file.hooks) && Array.isArray(file.hooks.PreToolUse) ? file.hooks.PreToolUse : [];
    return groups.some((g) => isPlainObject(g) && Array.isArray(g.hooks) && g.hooks.some((h) => isPlainObject(h) && isLegacyGate(h.command)));
  } catch { return false; }
}

// Would re-wiring now CHANGE a CAGIS hook declaration the user trusted in Codex? Codex then stops running that
// hook until the user re-trusts it in /hooks — so a silent re-wire must leave a governed Codex alone. A dry run:
// writes nothing. Anything it cannot read is "no": the real wire reports it.
function rewireNeedsTrust({ home = homedir(), cliDir, binaryPath = null, env = process.env, platform = process.platform, nodePath = process.execPath, exists } = {}) {
  try {
    return wireCodex({ home, env, platform, cliDir: cliDir || join(home, ".cagis", "cli"), binaryPath, nodePath, ...(exists ? { exists } : {}), dryRun: true }).invalidatesTrust === true;
  } catch { return false; }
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
  legacyWiring,
  rewireNeedsTrust,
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
