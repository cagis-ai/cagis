#!/usr/bin/env node
// Claude Code SessionEnd hook — wipe the session's DLP token vault (plaintext secrets used
// for reversible tokenization). Best-effort; never throws.
import { clearVault } from "./vault.mjs";
import { pathToFileURL } from "node:url";

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let payload = {};
  try { payload = JSON.parse((await readStdin()) || "{}"); } catch { /* ignore */ }
  clearVault(payload.session_id);
  process.exit(0);
}

// Guarded so the multi-call binary can run this as `aireins hook session-end`; direct `node …` unchanged.
const isMain = import.meta.main ?? (!!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isMain) main().catch(() => process.exit(0));
export { main };
