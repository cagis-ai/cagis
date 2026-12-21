#!/usr/bin/env node
// SessionEnd hook — wipe the session's DLP token vault (plaintext secrets used
// for reversible tokenization) and its multi-step-chain action trail. Best-effort; never throws.
// Also sends a final gate-coverage beacon (#3) marking the session ended, so a session that ran but
// never produced a gate decision surfaces as a coverage gap (SIEM alert) server-side.
//
// Agents: `hook session-end [--agent <id>]`. The session key comes from the agent's adapter — the same key
// the gate and the output hook derive (the agent's own session id, else a stable hash), so this clears
// exactly what they wrote. The beacon names the agent in `source` and is sent only for a session id the
// agent sent itself. An agent CAGIS cannot speak for (unknown or planned) wrote nothing: exit 0, no-op. Once the
// agent is known, the hook ends with that agent's no-op answer, adapter.render("session-end", {}) (empty for
// Claude Code; one JSON object for agents whose hooks read one on every call).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clearVault } from "./vault.mjs";
import { clearTrail } from "./chains.mjs";
import { readStdin, exitNoOp } from "./hook-io.mjs";
import { isAnonSessionId } from "./adapter-kit.mjs";
import { resolveHookEvent } from "./agent-registry.mjs";

function endBeacon(sessionId, cwd, source) {
  if (!sessionId || isAnonSessionId(sessionId)) return;
  let cfg = {};
  try { cfg = JSON.parse(readFileSync(join(homedir(), ".cagis", "config.json"), "utf8")) || {}; } catch { /* none */ }
  const base = String(process.env.CAGIS_API_BASE || cfg.apiBase || "").replace(/\/+$/, "");
  const token = process.env.CAGIS_TOKEN || cfg.token || "";
  if (!token) return;
  const url = process.env.CAGIS_BEACON_URL || (base && `${base}/v1/session/beacon`) || "http://127.0.0.1:8091/v1/session/beacon";
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 4000);
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ sessionId, cwd, ended: true, source }), signal: ctrl.signal }).catch(() => {}).finally(() => clearTimeout(t));
}

// `args` = what follows `hook session-end` (cagis-bin passes them). The second parameter is a test seam only.
async function main(args = [], { stdin = process.stdin, io, adapters } = {}) {
  let payload = {};
  try { payload = JSON.parse((await readStdin(stdin)) || "{}"); } catch { /* unreadable: clear the fallback session's files */ }
  const h = resolveHookEvent({ hook: "session-end", args, payload, adapters });
  if (!h) return process.exit(0); // not an agent CAGIS speaks for: none of its files are ours to clear
  clearVault(h.ev.sessionId);
  clearTrail(h.ev.sessionId);
  try { await endBeacon(h.ev.sessionId, h.ev.cwd ?? undefined, h.id); } catch { /* best-effort */ }
  return exitNoOp(h.adapter, "session-end", h.ev, io);
}

// Export only — never self-executes. cagis-bin.mjs is the sole entrypoint and runs this as
// `cagis hook session-end [--agent <id>]`.
export { main };
