#!/usr/bin/env node
// Reins reveal — resolve DLP tokens (RNS_xxx) back to their real values from the LOCAL vault.
// The model and the Reins server only ever saw the token; this lets the authorized human (the
// machine owner — the vault is chmod 600) recover the real value on demand. Local only, no
// network. Safe against the agent: if the agent runs this via a tool, its output is re-scanned
// by the PostToolUse hook and re-tokenized before the model sees it.
//
//   node aireins-reveal.mjs RNS_1a5d44a2dc [RNS_…]     resolve one or more tokens
//   echo "…text with RNS_ tokens…" | node aireins-reveal.mjs   detokenize a whole blob (stdin)
//   node aireins-reveal.mjs --list                      list known tokens (no values)

import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const VAULT_DIR = join(homedir(), ".aireins", "vault");

// Merge every session vault on this machine into one { token: value } map.
function loadVault() {
  const map = {};
  let files = [];
  try { files = readdirSync(VAULT_DIR).filter((f) => f.endsWith(".json")); } catch { /* no vault yet */ }
  for (const f of files) {
    try { Object.assign(map, JSON.parse(readFileSync(join(VAULT_DIR, f), "utf8"))); } catch { /* skip */ }
  }
  return map;
}

const args = process.argv.slice(2);
const map = loadVault();

if (args.includes("--list")) {
  const toks = Object.keys(map);
  console.log(`${toks.length} token(s) in the local vault:`);
  for (const t of toks) console.log("  " + t);
  process.exit(0);
}

const tokens = args.filter((a) => a.startsWith("RNS_"));
if (tokens.length) {
  let missing = false;
  for (const t of tokens) {
    if (t in map) console.log(`${t} → ${map[t]}`);
    else { console.error(`${t} → (not in vault — wrong token, or session ended)`); missing = true; }
  }
  process.exit(missing ? 1 : 0);
}

// stdin (piped) → detokenize the whole blob, leaving unknown tokens untouched.
if (!process.stdin.isTTY) {
  let input = "";
  try { input = readFileSync(0, "utf8"); } catch { /* none */ }
  if (input) {
    process.stdout.write(input.replace(/RNS_[a-f0-9]+/g, (m) => (m in map ? map[m] : m)));
    process.exit(0);
  }
}

console.log("Reins reveal — resolve DLP tokens to their real values (local, owner-only vault).\n");
console.log("  node aireins-reveal.mjs RNS_xxxx              resolve one or more tokens");
console.log("  echo '…RNS_xxxx…' | node aireins-reveal.mjs    detokenize a blob from stdin");
console.log("  node aireins-reveal.mjs --list               list known tokens (no values)");
console.log(`\n  ${Object.keys(map).length} token(s) currently in the vault (wiped at session end).`);
process.exit(0);
