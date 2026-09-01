#!/usr/bin/env node
// Claude Code SessionEnd hook — wipe the session's DLP token vault (plaintext secrets used
// for reversible tokenization) and its multi-step-chain action trail. Best-effort; never throws.
// Also sends a final gate-coverage beacon (#3) marking the session ended, so a session that ran but
// never produced a gate decision surfaces as a coverage gap (SIEM alert) server-side.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clearVault } from "./vault.mjs";
import { clearTrail } from "./chains.mjs";

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function endBeacon(sessionId, cwd) {
  if (!sessionId) return;
  let cfg = {};
  try { cfg = JSON.parse(readFileSync(join(homedir(), ".cagis", "config.json"), "utf8")) || {}; } catch { /* none */ }
  const base = String(process.env.CAGIS_API_BASE || cfg.apiBase || "").replace(/\/+$/, "");
  const token = process.env.CAGIS_TOKEN || cfg.token || "";
  if (!token) return;
  const url = process.env.CAGIS_BEACON_URL || (base && `${base}/v1/session/beacon`) || "http://127.0.0.1:8091/v1/session/beacon";
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 4000);
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ sessionId, cwd, ended: true }), signal: ctrl.signal }).catch(() => {}).finally(() => clearTimeout(t));
}

async function main() {
  let payload = {};
  try { payload = JSON.parse((await readStdin()) || "{}"); } catch { /* ignore */ }
  clearVault(payload.session_id);
  clearTrail(payload.session_id);
  try { await endBeacon(payload.session_id, payload.cwd); } catch { /* best-effort */ }
  process.exit(0);
}

// Export only — never self-executes. cagis-bin.mjs is the sole entrypoint and runs this as
// `cagis hook session-end`.
export { main };
