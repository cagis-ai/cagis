// adapter-kit.mjs — shared, PURE helpers for the agent adapters (agent-<id>.mjs) and the gate core.
//
//   degradeApproval(result, caps)   turn a decision into one the agent can ENFORCE (ask→deny, drop updatedInput)
//   claudeStyleApproval(result)     the PreToolUse JSON the gate has always printed (Claude Code, Codex today)
//   dualFormDeny(reason)            a deny for JSON-reading AND exit-2 agents (only when no adapter is usable)
//   passThrough()                   the "no objection" result
//   stableSessionId(fields, cwd?)   the agent's session id, else a stable hash — never the shared "default"
//   isAnonSessionId(id)             true when stableSessionId had to synthesize the id (the agent sent none)
//   serverSessionId(id)             the id to SEND to the server: the agent's own, never a synthesized one
//   claudeShapedEvent(agent, hook, payload, toCanonical)  NormalizedEvent from Claude-style field names
//   toolNameProblem(hook, rawName)  an approval that names no tool → a parseProblem (never auto-allowed)
//   plannedAdapter(spec)            a complete, inert adapter for an agent CAGIS does not support yet
//   detectPresence(ctx, {paths, bins})  "is it installed?" from a config path under home or a binary on PATH
//   isCagisCommand(cmd)             true for any hook command CAGIS has ever written (re-exported by the registry)
//   shWord(word)                    POSIX single-quoting, only when the word needs it
//   deleteAsBash(paths)             a file delete as the shell command it amounts to: Bash {command: "rm -f -- …"}
//
// Imports only Node built-ins, runs nothing at import time (a load-time error here would break the gate for
// every agent — cagis-bin.mjs statically imports the whole adapter graph). Never imports agent-registry.mjs
// (the registry imports the adapters, which import this).

import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { win32, posix } from "node:path";

export const APPROVAL_DECISIONS = Object.freeze(["allow", "deny", "ask"]);
// Appended when an ask is turned into a deny for an agent that cannot prompt (today's exact wording).
export const DENY_ONLY_SUFFIX = " (blocked — this agent cannot prompt for approval)";
const DEFAULT_REASON = {
  allow: "CAGIS: allowed by policy.",
  deny: "CAGIS: blocked by policy.",
  ask: "CAGIS: explicit approval required.",
};
// Caps of an agent we know nothing about: the most restrictive set.
const NO_CAPS = Object.freeze({ ask: false, updatedInput: false });

export const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function parseJsonSafe(text, dflt) {
  try {
    const v = JSON.parse(String(text ?? "").replace(/^\uFEFF/, ""));
    return v === null || v === undefined ? dflt : v;
  } catch {
    return dflt;
  }
}

export function readTextSafe(p) {
  try { return readFileSync(p, "utf8"); } catch { return ""; }
}

const str = (v) => (typeof v === "string" ? v : v === null || v === undefined ? "" : typeof v === "object" ? "" : String(v));

// Degrade a gate decision to the agent's capabilities. FAIL CLOSED: an invalid decision becomes deny; an ask
// the agent cannot show becomes deny (never allow); updatedInput survives only on an allow the agent can apply.
// A reason is never empty after trim (Codex/Devin treat an empty deny reason as a failed — i.e. open — run).
export function degradeApproval(result, caps) {
  const c = isPlainObject(caps) ? caps : NO_CAPS;
  const r = isPlainObject(result) ? result : {};
  let decision = r.decision;
  let reason = str(r.reason);
  if (!APPROVAL_DECISIONS.includes(decision)) {
    reason = `${reason.trim() || "CAGIS: no decision"} (blocked — invalid decision ${JSON.stringify(String(decision))}, failing closed)`;
    decision = "deny";
  } else if (decision === "ask" && c.ask !== true) {
    reason = (reason.trim() ? reason : DEFAULT_REASON.ask) + DENY_ONLY_SUFFIX;
    decision = "deny";
  }
  if (!reason.trim()) reason = DEFAULT_REASON[decision];
  const out = { decision, reason };
  if (decision === "allow" && c.updatedInput === true && isPlainObject(r.updatedInput)) out.updatedInput = r.updatedInput;
  return out;
}

// The gate's historical output: one line of PreToolUse JSON on stdout, exit 0. Key order is part of the
// contract (byte-for-byte with the pre-adapter gate).
export function claudeStyleApproval({ decision, reason, updatedInput } = {}) {
  const out = { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason };
  if (updatedInput) out.updatedInput = updatedInput;
  return { stdout: JSON.stringify({ hookSpecificOutput: out }), stderr: "", exitCode: 0 };
}

// When no adapter could be resolved we don't know the caller's protocol, so deny in a form as many agents as
// possible enforce: exit 2 with the reason on stderr (every exit-code agent blocks on it whatever stdout says —
// Claude Code, Codex, Cursor, Copilot, Devin, Droid, Junie, Auggie, Kiro, Windsurf) AND, on stdout, Claude's
// hookSpecificOutput deny plus a top-level decision:"block" + reason. The top-level pair is what JSON-first agents
// read (Gemini CLI takes the JSON over the exit code and blocks only on a top-level deny/block); Claude Code reads
// it as its deprecated PreToolUse deny ("block" → deny), and ignores stdout on exit 2 anyway. No form fits every
// agent: Antigravity treats any non-zero exit as a failed (fail-open) hook, and Cline reads only {cancel} — the
// gate therefore renders through the resolved adapter whenever it has one, and uses this only when it has none.
export function dualFormDeny(reason) {
  const r = str(reason).trim() || "CAGIS: blocked (fail closed) — the calling agent could not be identified.";
  const json = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: r }, decision: "block", reason: r });
  return { stdout: json, stderr: r + "\n", exitCode: 2 };
}

export const passThrough = () => ({ stdout: "", stderr: "", exitCode: 0 });

// POSIX single-quoting, only when a word needs it: a plain path stays bare, so a rule written for
// `rm -f -- /repo/.env` still matches; anything a shell could split or expand is quoted.
const SH_PLAIN = /^[A-Za-z0-9_/.,:@%+=-]+$/;
export const shWord = (w) => { const s = String(w); return SH_PLAIN.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`; };

// A file delete is gated as the shell command it amounts to (DESIGN §1), so an org's Bash rm rules, the rm risk
// heuristic and the shell threat scans apply to every agent's delete tool alike: Bash {command: "rm -f -- <p…>"},
// one quoted operand per path (`--` keeps a path that starts with "-" an operand). The adapter documents it in its
// docs.limits and flags (problem) a delete whose paths it could not read.
export function deleteAsBash(paths) {
  const list = Array.isArray(paths) ? paths : [paths];
  const operands = list.length ? list.map(shWord).join(" ") : shWord("");
  return { toolName: "Bash", toolInput: { command: `rm -f -- ${operands}` } };
}

// A CAGIS-authored hook entry (so wiring can replace ours and leave the user's own hooks alone). Covers the
// staged node entry, the pre-cagis-bin gate script, the old `CAGIS_SOURCE=` Codex prefix, anything run from
// the staged ~/.cagis/cli directory, and the `cagis` binary followed by `hook` — bare, quoted either way,
// .exe, or still at its release download name (`cagis-<os>-<arch>`, which install.sh may leave in place).
// Deliberately NOT a generic `<tool> hook <verb> --agent <id>` shape: a foreign hook that happens to look
// like that is the user's, and wiring / self-update / unwire would otherwise delete it.
const CAGIS_CMD_RE = /cagis-bin\.mjs|claude-approval-hook-v2\.mjs|CAGIS_SOURCE=|[\\/]\.cagis[\\/]cli[\\/]|(^|[\s"'/\\])cagis(?:-[A-Za-z0-9_.-]+)?(?:\.exe)?["']?\s+hook\s/;
export function isCagisCommand(cmd) {
  return typeof cmd === "string" && CAGIS_CMD_RE.test(cmd);
}

// The agent's own session id; otherwise a stable hash of the transcript path, the cwd, or (last resort) the
// hook process's cwd. Never the literal "default", which would merge chain trails / vaults across sessions.
// The process cwd is read only when needed, and a deleted one (process.cwd() throws ENOENT) counts as none:
// deriving a session key never throws.
const processCwd = () => { try { return process.cwd(); } catch { return ""; } };
export function stableSessionId(fields, fallbackCwd) {
  const f = isPlainObject(fields) ? fields : {};
  // Verbatim, not trimmed: vault/trail files are keyed on it, and every hook must derive the same key.
  const own = str(f.sessionId);
  if (own.trim()) return own;
  const key = str(f.transcriptPath) || str(f.cwd) || str(fallbackCwd === undefined ? processCwd() : fallbackCwd);
  return "anon-" + createHash("sha256").update(key).digest("hex").slice(0, 24);
}

// The synthesized fallback above (and nothing else). The session beacons only attest sessions the agent
// itself named — as before adapters, when a payload without session_id sent no beacon.
const ANON_SESSION_RE = /^anon-[0-9a-f]{24}$/;
export const isAnonSessionId = (id) => typeof id === "string" && ANON_SESSION_RE.test(id);
// The synthesized anon id keys LOCAL state only (vault, chain trail, log). A server POST gets the agent's own id
// or none (as main sent): an anon id would invent a server session that never enrolled.
export const serverSessionId = (id) => (typeof id === "string" && id !== "" && !isAnonSessionId(id) ? id : undefined);

function responseText(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}

// An approval whose payload names no tool (schema drift — a renamed or camel-cased field —, an empty payload, a
// non-string name) cannot be matched by any Bash / Write / MCP rule: evaluated as the generic "unknown" tool, a
// permissive org policy would auto-allow it. So it is a parseProblem (ask, or deny on a deny-only agent). Only the
// approval hook: the best-effort hooks keep their "unknown" fallback. → the problem, or null.
export const NO_TOOL_NAME = "the tool call has no tool name";
export function toolNameProblem(hook, rawToolName) {
  if (hook !== "approval") return null;
  return typeof rawToolName === "string" && rawToolName.trim() ? null : NO_TOOL_NAME;
}

// NormalizedEvent from a payload that uses Claude Code's field names (Claude Code, Codex, and the generic
// best-effort parse of planned stubs). Total: odd input yields toolName "unknown", never a throw.
// `parseProblem` (present only when set): the adapter could not fully interpret the tool call — its canonical
// result carried a `problem`, toCanonical threw, or (approval only) the payload names no tool. The approval gate
// never auto-allows such a call.
export function claudeShapedEvent(agent, hook, payload, toCanonical) {
  const p = isPlainObject(payload) ? payload : {};
  const rawToolName = p.tool_name ?? null;
  const rawToolInput = p.tool_input ?? null;
  let canon;
  let problem = null;
  try { canon = toCanonical(rawToolName, rawToolInput); } catch { canon = null; problem = "the agent adapter could not interpret this tool call"; }
  if (isPlainObject(canon) && typeof canon.problem === "string" && canon.problem.trim()) problem = canon.problem;
  problem ||= toolNameProblem(hook, rawToolName);
  if (!isPlainObject(canon) || typeof canon.toolName !== "string" || !canon.toolName) {
    canon = { toolName: rawToolName ? String(rawToolName) : "unknown", toolInput: rawToolInput || {} };
  }
  const roots = Array.isArray(p.workspace_roots) ? p.workspace_roots : [];
  const cwd = str(p.cwd) || str(roots[0]) || null;
  const transcriptPath = str(p.transcript_path) || null;
  return {
    agent, hook,
    sessionId: stableSessionId({ sessionId: p.session_id, transcriptPath, cwd }),
    cwd,
    toolName: canon.toolName,
    toolInput: canon.toolInput ?? {},
    rawToolName, rawToolInput,
    prompt: typeof p.prompt === "string" ? p.prompt : null,
    // The structured result as the agent sent it (the output hook rewrites its string leaves in place, so
    // the agent accepts the rewrite as that tool's own output shape); toolResponseText is its text form.
    toolResponse: p.tool_response ?? p.tool_output ?? null,
    toolResponseText: responseText(p.tool_response ?? p.tool_output),
    isError: p.is_error === true,
    transcriptPath,
    raw: payload,
    ...(problem ? { parseProblem: problem } : {}),
  };
}

// Installed = a config path (relative to home) exists, or one of `bins` is on PATH. Best-effort: a throwing
// exists() counts as absent. Returns { installed, via } with a human-readable `via`.
export function detectPresence({ home, exists = existsSync, env = process.env, platform = process.platform } = {}, { paths = [], bins = [] } = {}) {
  const has = (p) => { try { return Boolean(exists(p)); } catch { return false; } };
  const pj = platform === "win32" ? win32.join : posix.join;
  for (const rel of paths) if (home && has(pj(home, rel))) return { installed: true, via: `~/${rel}` };
  const dirs = String(env?.PATH || "").split(platform === "win32" ? ";" : ":").filter(Boolean);
  const exts = platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const b of bins) for (const d of dirs) for (const e of exts) if (has(pj(d, b + e))) return { installed: true, via: `${b} on PATH` };
  return { installed: false, via: null };
}

// A complete, inert adapter for an agent CAGIS lists but does not support yet. It claims no hook
// capabilities, so the gate denies (fail closed) if anything routes an approval to it; it never renders an
// approval as allow; it refuses to wire; detect only reports installation.
export function plannedAdapter({ id, label, paths = [], bins = [] } = {}) {
  if (!id) throw new TypeError("plannedAdapter: id is required");
  if (!label) throw new TypeError("plannedAdapter: label is required");
  const toCanonical = (rawName, rawInput) => ({ toolName: rawName ? String(rawName) : "unknown", toolInput: rawInput || {} });
  const notice = `CAGIS does not support ${label} yet (adapter planned) — not governed`;
  return Object.freeze({
    id, label, status: "planned",
    caps: Object.freeze({ approval: null, prompt: null, output: null }),
    toCanonical,
    parse: (hook, payload) => claudeShapedEvent(id, hook, payload, toCanonical),
    render: (hook, result) => (hook === "approval"
      ? dualFormDeny(`CAGIS: ${label} is not supported by this CAGIS version yet — blocked (fail closed). ${str(result?.reason)}`.trim())
      : passThrough()),
    wirePlan: () => ({ files: [], hooks: {} }),
    wire: () => { throw new Error(`cagis: wiring ${label} (${id}) is not yet supported — its adapter is planned.`); },
    unwire: () => ({ changed: false }),
    detect: (ctx = {}) => {
      const { installed, via } = detectPresence({ home: ctx.home ?? homedir(), exists: ctx.exists, env: ctx.env, platform: ctx.platform }, { paths, bins });
      return { installed, governed: false, via, problems: installed ? [notice] : [] };
    },
    docs: Object.freeze({ coverage: `Planned — ${label} is detected but not governed yet.`, limits: Object.freeze(["no CAGIS hooks are wired for this agent"]), minVersion: null, capture: "" }),
  });
}
