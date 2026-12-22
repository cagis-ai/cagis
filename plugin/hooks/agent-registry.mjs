// agent-registry.mjs — every agent CAGIS knows (DESIGN §0/§2.1), which one a hook invocation is for, and how
// CAGIS writes and recognises its own hook commands.
//
//   ADAPTERS / AGENT_IDS                 id → adapter (frozen; planned stubs included so the set is complete)
//   getAdapter(id)                       adapter or null (unknown / prototype keys → null)
//   resolveAgent({args, env, payload})   → { adapter, id, via }  (adapter null ⇒ the gate must DENY)
//   resolveHookEvent({hook, cap, …})     → { adapter, id, via, ev } | null for the best-effort hooks (null ⇒ exit 0)
//   isCagisCommand(cmd)                  true for any hook command CAGIS has ever written
//   buildCommand({hook, agentId, …})     the absolute-runtime `… hook <hook> --agent <id>` command line
//
// Adapters are imported STATICALLY (Bun --compile embeds only statically reached modules) and must be
// side-effect free: cagis-bin.mjs loads this graph for every hook, so a load-time error here would break
// the gate for every agent.

import { parseArgs, hookCommandLine } from "./hook-io.mjs";
import { isPlainObject, isCagisCommand } from "./adapter-kit.mjs";
import claude from "./agent-claude.mjs";
import codex from "./agent-codex.mjs";
import cursor from "./agent-cursor.mjs";
import copilot from "./agent-copilot.mjs";
import geminiCli from "./agent-gemini-cli.mjs";
import antigravity from "./agent-antigravity.mjs";
import devin from "./agent-devin.mjs";
import windsurf from "./agent-windsurf.mjs";
import droid from "./agent-droid.mjs";
import junie from "./agent-junie.mjs";
import auggie from "./agent-auggie.mjs";
import kiro from "./agent-kiro.mjs";
import cline from "./agent-cline.mjs";

const ORDERED = [claude, codex, cursor, copilot, geminiCli, antigravity, devin, windsurf, droid, junie, auggie, kiro, cline];

export const ADAPTERS = Object.freeze(Object.fromEntries(ORDERED.map((a) => [a.id, a])));
export const AGENT_IDS = Object.freeze(ORDERED.map((a) => a.id));
export const DEFAULT_AGENT = "claude-code";

const has = (obj, id) => typeof id === "string" && Object.prototype.hasOwnProperty.call(obj, id);

export function getAdapter(id) {
  return has(ADAPTERS, id) ? ADAPTERS[id] : null;
}

const normId = (v) => String(v ?? "").trim().toLowerCase();
// An explicit id that matches no adapter ends up in a deny reason and the local log: keep it printable/short.
const boundId = (v) => normId(v).replace(/[^\x20-\x7e]/g, "").slice(0, 64);

// Which adapter handles this invocation (DESIGN §2.1):
//   1. `--agent <id>` (our own wiring) — an UNKNOWN or empty explicit id returns adapter null: the gate must
//      deny (fail closed) and best-effort hooks exit 0. It never falls back to another agent's format.
//   2. CAGIS_SOURCE env — only when `useEnv` (the approval gate; every other caller passes false). It selects
//      a SUPPORTED adapter only for main's `CAGIS_SOURCE=codex …` Codex wiring (Codex's payload is
//      Claude-shaped), or when that adapter's sniff claims the payload as its own (CAGIS_SOURCE=cursor + a
//      Cursor payload → Cursor's JSON and deny semantics). Otherwise — any other value, a planned or unknown one, or a supported one whose
//      adapter does not recognise the payload — it selects nothing: that is main's DIY wiring
//      (`CAGIS_SOURCE=<harness> CAGIS_DENY_ONLY=1`), a shim that maps its event to Claude Code's shape and reads
//      Claude's decision, which the steps below serve. It stays the audit label (`source`), as main sent it.
//      Only an explicit `--agent <planned>` fails closed.
//   3. sniff — the first adapter whose sniff(payload) is true (payloads arriving through hooks another agent
//      imported from ~/.claude/settings.json). A throwing sniff counts as false.
//   4. claude-code.
// → { adapter, id, via, source }: `source` is the attribution label for the server and the log (the adapter
// id, or the bounded CAGIS_SOURCE value it fell back from) — attribution only, never authorization.
// `args` may be the raw argv after `hook <name>` or parseArgs() output. `adapters` is injectable for tests.
// The one env value main's installer wrote (its Codex wiring) — selected without a sniff.
const LEGACY_ENV_AGENT = "codex";
// Does adapter `a` recognise `payload` as its own? A missing or throwing sniff is "no": a buggy sniff must not
// break resolution.
function claims(a, payload) {
  if (!isPlainObject(payload) || typeof a?.sniff !== "function") return false;
  try { return a.sniff(payload) === true; } catch { return false; }
}

export function resolveAgent({ args, env = process.env, payload, adapters = ADAPTERS, useEnv = true } = {}) {
  const parsed = Array.isArray(args) ? parseArgs(args) : isPlainObject(args) ? args : {};
  const get = (id) => (has(adapters, id) ? adapters[id] : null);

  if (parsed.agent !== undefined && parsed.agent !== null) {
    const id = boundId(parsed.agent);
    return { adapter: get(id), id, via: "arg", source: id };
  }
  const envId = useEnv ? boundId(env?.CAGIS_SOURCE) : "";
  const envAdapter = envId ? get(envId) : null;
  if (envAdapter && envAdapter.status !== "planned" && (envId === LEGACY_ENV_AGENT || claims(envAdapter, payload))) {
    return { adapter: envAdapter, id: envId, via: "env", source: envId };
  }
  if (isPlainObject(payload)) {
    for (const [id, a] of Object.entries(adapters)) {
      if (claims(a, payload)) return { adapter: a, id, via: "sniff", source: id };
    }
  }
  return { adapter: get(DEFAULT_AGENT), id: DEFAULT_AGENT, via: "default", source: envId || DEFAULT_AGENT };
}

// The best-effort hooks (prompt / output / usage / session-end / forensic): the adapter that speaks for this
// invocation and its parsed NormalizedEvent → { adapter, id, via, ev }, or null when CAGIS cannot speak for
// the caller — an unknown or empty --agent, a planned stub (it has no hooks), an adapter without the
// capability `cap` the hook needs (caps.prompt / caps.output), or a resolver / sniff / parse that throws or
// yields no event. Such a hook exits 0 with no output and sends nothing: a caller CAGIS cannot identify never
// gets Claude Code's format, and a best-effort hook never blocks a session. Never throws. (The approval gate
// does NOT use this: it must render a deny instead of staying silent.)
// CAGIS_SOURCE is NOT consulted here: Claude Code's own hook commands carry no --agent, so an env value leaked
// into Claude Code's environment would otherwise switch Claude's output hook to another agent's protocol (on
// Claude Code, Codex's decision:block does not hide the output). Codex is identified by --agent or its payload.
export function resolveHookEvent({ hook, cap, args, env = process.env, payload, adapters = ADAPTERS } = {}) {
  try {
    const agent = resolveAgent({ args, env, payload, adapters, useEnv: false });
    const a = agent.adapter;
    if (!a || a.status === "planned") return null;
    if (cap && !isPlainObject(a.caps?.[cap])) return null;
    const ev = a.parse(hook, payload);
    return isPlainObject(ev) ? { ...agent, ev } : null;
  } catch {
    return null; // deliberate: best-effort hooks treat "cannot resolve" exactly like "not ours"
  }
}

// isCagisCommand lives in adapter-kit.mjs (adapters need it and cannot import this module); re-exported
// here so callers keep one import site for the registry API.
export { isCagisCommand };

// The command line an adapter writes into its agent's hook config. Absolute runtime (desktop apps launched
// from the Dock have no `node` on PATH) and `--agent <id>` rather than an env prefix (`CAGIS_SOURCE=x cmd`
// does not run in cmd.exe / PowerShell). Paths are shell-quoted for the target platform. Refuses an unknown
// agent, a malformed hook name, or a missing entry point rather than writing a gate that cannot run.
export function buildCommand({ hook, agentId, cliDir, binaryPath = null, nodePath = process.execPath, platform = process.platform } = {}) {
  if (typeof hook !== "string" || !/^[a-z][a-z0-9-]*$/.test(hook)) throw new TypeError(`buildCommand: invalid hook name ${JSON.stringify(hook)}`);
  if (!getAdapter(agentId)) throw new TypeError(`buildCommand: unknown agent id ${JSON.stringify(agentId)} (known: ${AGENT_IDS.join(", ")})`);
  if (!binaryPath && !cliDir) throw new TypeError("buildCommand: cliDir is required in node mode (or pass binaryPath)");
  return hookCommandLine({ hook, agentId, cliDir, binaryPath, nodePath, platform });
}
