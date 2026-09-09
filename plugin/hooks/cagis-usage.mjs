#!/usr/bin/env node
// CAGIS PostToolUse hook — first-party skill / plugin(MCP) / subagent USAGE telemetry. Observation
// ONLY: it never gates or blocks (PostToolUse runs after the tool already ran) and never touches the
// DLP/gate path. On a skill / MCP-tool / subagent invocation it fire-and-forgets a tiny beacon to the
// CAGIS server (agent token → org + user) so per-user & org skill/plugin usage works on ANY plan — no
// dependency on the claude.ai Enterprise Analytics connector. Names are METADATA only (skill name / MCP
// server / subagent type) — tool args and content NEVER leave the machine.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function beacon(asset, payload) {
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
    body: JSON.stringify({ kind: asset.kind, name: asset.name, toolName: payload.tool_name, sessionId: payload.session_id, cwd: payload.cwd }),
    signal: ctrl.signal,
  }).catch(() => {}).finally(() => clearTimeout(timer));
}

async function main() {
  let payload = {};
  try { payload = JSON.parse((await readStdin()) || "{}"); } catch { /* ignore */ }
  try {
    const asset = assetOf(payload.tool_name, payload.tool_input || {});
    if (asset) await beacon(asset, payload);
  } catch { /* best-effort — usage telemetry must never affect the session */ }
  process.exit(0);
}

// Export only — cagis-bin.mjs is the sole entrypoint (runs this as `cagis hook usage`).
// beacon is exported for tests (assert the fire-and-forget POST shape + the no-token no-op).
export { main, beacon };
