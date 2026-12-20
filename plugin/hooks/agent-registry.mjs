// agent-registry.mjs — every agent CAGIS knows (DESIGN §0/§2.1), which one a hook invocation is for, and how
// CAGIS writes and recognises its own hook commands.
//
//   ADAPTERS / AGENT_IDS                 id → adapter (frozen; planned stubs included so the set is complete)
//   getAdapter(id)                       adapter or null (unknown / prototype keys → null)
//   resolveAgent({args, env, payload})   → { adapter, id, via }  (adapter null ⇒ the gate must DENY)
//   isCagisCommand(cmd)                  true for any hook command CAGIS has ever written
//   buildCommand({hook, agentId, …})     the absolute-runtime `… hook <hook> --agent <id>` command line
//
// Adapters are imported STATICALLY (Bun --compile embeds only statically reached modules) and must be
// side-effect free: cagis-bin.mjs loads this graph for every hook, so a load-time error here would break
// the gate for every agent.

import { win32, posix } from "node:path";
import { parseArgs, shellQuote } from "./hook-io.mjs";
import { isPlainObject } from "./adapter-kit.mjs";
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
//   2. CAGIS_SOURCE env (the existing `CAGIS_SOURCE=codex …` Codex wiring). An unrecognised OR planned value
//      is ignored: before adapters it simply meant the Claude Code behaviour (plugin/adapters/codex/README.md
//      told users to wire other harnesses as `CAGIS_SOURCE=<harness> CAGIS_DENY_ONLY=1`), which the default
//      reproduces. Only an explicit `--agent <planned>` fails closed.
//   3. sniff — the first adapter whose sniff(payload) is true (payloads arriving through hooks another agent
//      imported from ~/.claude/settings.json). A throwing sniff counts as false.
//   4. claude-code.
// `args` may be the raw argv after `hook <name>` or parseArgs() output. `adapters` is injectable for tests.
export function resolveAgent({ args, env = process.env, payload, adapters = ADAPTERS } = {}) {
  const parsed = Array.isArray(args) ? parseArgs(args) : isPlainObject(args) ? args : {};
  const get = (id) => (has(adapters, id) ? adapters[id] : null);

  if (parsed.agent !== undefined && parsed.agent !== null) {
    const id = boundId(parsed.agent);
    return { adapter: get(id), id, via: "arg" };
  }
  const envId = normId(env?.CAGIS_SOURCE);
  const envAdapter = envId ? get(envId) : null;
  if (envAdapter && envAdapter.status !== "planned") return { adapter: envAdapter, id: envId, via: "env" };
  if (isPlainObject(payload)) {
    for (const [id, a] of Object.entries(adapters)) {
      if (typeof a?.sniff !== "function") continue;
      let hit = false;
      try { hit = a.sniff(payload) === true; } catch { hit = false; } // a buggy sniff must not break resolution
      if (hit) return { adapter: a, id, via: "sniff" };
    }
  }
  return { adapter: get(DEFAULT_AGENT), id: DEFAULT_AGENT, via: "default" };
}

// A CAGIS-authored hook entry (so wiring can replace ours and leave the user's own hooks alone). Covers the
// staged node entry, the pre-cagis-bin gate script, the old `CAGIS_SOURCE=` Codex prefix, the `cagis` binary
// (bare, quoted either way, or .exe), and any `hook <verb> --agent <id>` command (renamed binary).
const CAGIS_CMD_RE = /cagis-bin\.mjs|claude-approval-hook-v2\.mjs|CAGIS_SOURCE=|(^|[\s"'/\\])cagis(\.exe)?["']?\s+hook\s|\shook\s+[a-z][a-z0-9-]*\s+--agent[\s=]/;
export function isCagisCommand(cmd) {
  return typeof cmd === "string" && CAGIS_CMD_RE.test(cmd);
}

// The command line an adapter writes into its agent's hook config. Absolute runtime (desktop apps launched
// from the Dock have no `node` on PATH) and `--agent <id>` rather than an env prefix (`CAGIS_SOURCE=x cmd`
// does not run in cmd.exe / PowerShell). Paths are shell-quoted for the target platform. Refuses an unknown
// agent, a malformed hook name, or a missing entry point rather than writing a gate that cannot run.
export function buildCommand({ hook, agentId, cliDir, binaryPath = null, nodePath = process.execPath, platform = process.platform } = {}) {
  if (typeof hook !== "string" || !/^[a-z][a-z0-9-]*$/.test(hook)) throw new TypeError(`buildCommand: invalid hook name ${JSON.stringify(hook)}`);
  if (!getAdapter(agentId)) throw new TypeError(`buildCommand: unknown agent id ${JSON.stringify(agentId)} (known: ${AGENT_IDS.join(", ")})`);
  const tail = `hook ${hook} --agent ${agentId}`;
  if (binaryPath) return `${shellQuote(binaryPath, platform)} ${tail}`;
  if (!cliDir) throw new TypeError("buildCommand: cliDir is required in node mode (or pass binaryPath)");
  const pj = platform === "win32" ? win32.join : posix.join;
  return `${shellQuote(nodePath, platform)} ${shellQuote(pj(cliDir, "cagis-bin.mjs"), platform)} ${tail}`;
}
