#!/usr/bin/env node
// CAGIS PostToolUse hook — first-party skill / plugin(MCP) / subagent USAGE telemetry. Observation
// ONLY: it never gates or blocks (PostToolUse runs after the tool already ran) and never touches the
// DLP/gate path. On a skill / MCP-tool / subagent invocation it fire-and-forgets a tiny beacon to the
// CAGIS server (agent token → org + user) so per-user & org skill/plugin usage works on ANY plan — no
// dependency on the claude.ai Enterprise Analytics connector. Names are METADATA only (skill name / MCP
// server / subagent type) — tool args and content NEVER leave the machine.
//
// Agents: `hook usage [--agent <id>]`. The agent's adapter parses the payload, so the classifier sees the
// CANONICAL tool name (mcp__<server>__<tool>, Skill, Task); the beacon names the agent in `source`. An agent
// CAGIS cannot speak for (unknown or planned) is ignored: exit 0, nothing sent. Once the agent is known, the hook
// always ends with that agent's no-op answer, adapter.render("usage", {}): empty for Claude Code, "{}" for
// Antigravity, {"cancel":false} for Cline (their hooks read one JSON answer on every call).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readStdin, exitNoOp } from "./hook-io.mjs";
import { resolveHookEvent } from "./agent-registry.mjs";
import { serverSessionId } from "./adapter-kit.mjs";

// Pure classifier (exported for tests): map a tool call to a usage signal, or null for ordinary tools.
//   Skill            → { kind:"skill",    name:<skill> }        (Claude Code Skill tool: input.skill)
//   Task             → { kind:"subagent", name:<subagent_type> }
//   mcp__<srv>__<t>  → { kind:"mcp",      name:<srv> }          (server = the plugin/MCP server)
export function assetOf(toolName, input = {}) {
  const t = String(toolName || "");
  if (t === "Skill") { const n = String(input.skill || input.name || "").trim(); return n ? { kind: "skill", name: n.slice(0, 200) } : null; }
  if (t === "Task") { const n = String(input.subagent_type || "").trim(); return n ? { kind: "subagent", name: n.slice(0, 200) } : null; }
  const m = /^mcp__(.+?)__/.exec(t); // mcp__<server>__<tool> — server has no "__"
  if (m) return { kind: "mcp", name: String(m[1]).slice(0, 200) };
  return null;
}

// `payload` uses Claude-style names (tool_name, session_id, cwd); `source` is the agent id (omitted → the
// server attributes the beacon to claude-code, as for plugins that predate agent ids).
function beacon(asset, payload, source) {
  let cfg = {};
  try { cfg = JSON.parse(readFileSync(join(homedir(), ".cagis", "config.json"), "utf8")) || {}; } catch { /* none */ }
  const base = String(process.env.CAGIS_API_BASE || cfg.apiBase || "").replace(/\/+$/, "");
  const token = process.env.CAGIS_TOKEN || cfg.token || "";
  if (!token) return;
  const url = process.env.CAGIS_USAGE_URL || (base && `${base}/v1/asset-usage`) || "http://127.0.0.1:8091/v1/asset-usage";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ kind: asset.kind, name: asset.name, toolName: payload.tool_name, sessionId: payload.session_id, cwd: payload.cwd, source }),
    signal: ctrl.signal,
  }).catch(() => {}).finally(() => clearTimeout(timer));
}

// `args` = what follows `hook usage` (cagis-bin passes them). The second parameter is a test seam only.
async function main(args = [], { stdin = process.stdin, io, adapters } = {}) {
  let payload, unreadable = false;
  try { payload = JSON.parse((await readStdin(stdin)) || "{}"); } catch { payload = {}; unreadable = true; } // nothing to record
  const h = resolveHookEvent({ hook: "usage", args, payload, adapters }); // never throws
  if (!h) return process.exit(0); // an agent CAGIS cannot speak for: print nothing, send nothing
  try {
    const asset = !unreadable && assetOf(h.ev.toolName, h.ev.toolInput || {});
    if (asset) await beacon(asset, { tool_name: h.ev.toolName, session_id: serverSessionId(h.ev.sessionId), cwd: h.ev.cwd ?? undefined }, h.id);
  } catch { /* best-effort — usage telemetry must never affect the session */ }
  return exitNoOp(h.adapter, "usage", h.ev, io);
}

// Export only — cagis-bin.mjs is the sole entrypoint (runs this as `cagis hook usage [--agent <id>]`).
// beacon is exported for tests (assert the fire-and-forget POST shape + the no-token no-op).
export { main, beacon };
