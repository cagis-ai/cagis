#!/usr/bin/env node
// Claude Code SessionEnd hook — wipe the session's DLP token vault (plaintext secrets used
// for reversible tokenization) and its multi-step-chain action trail. Best-effort; never throws.
import { clearVault } from "./vault.mjs";
import { clearTrail } from "./chains.mjs";

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let payload = {};
  try { payload = JSON.parse((await readStdin()) || "{}"); } catch { /* ignore */ }
  clearVault(payload.session_id);
  clearTrail(payload.session_id);
  process.exit(0);
}

// Export only — never self-executes. aireins-bin.mjs is the sole entrypoint and runs this as
// `aireins hook session-end`.
export { main };
