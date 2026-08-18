// chains.mjs — multi-step (cross-tool-call) threat detection. Single-call rules live in threats.mjs;
// this correlates a SESSION's recent actions to catch attacks that span calls — e.g. "read a secret
// (call N), then egress it (call N+k)" — the class a stateless per-call scan can't see (and the one
// technique Numbat's chain rules have that a flat regex catalog lacks).
//
// Endpoint-stateful: a small per-session action TRAIL is persisted next to the vault. Privacy: only
// coarse tags ("secret_access"/"egress"/"defense_evasion"/"lateral") are stored — never the command
// or the secret. Like threats, a chain hit RAISES risk (→ ask); it is not a sandbox. Zero deps (Node
// built-ins + the shared threat catalog).
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { scanThreats } from "./threats.mjs";

const DIR = join(homedir(), ".aireins", "trails");
const safeId = (id) => String(id || "default").replace(/[^A-Za-z0-9_-]/g, "_");
const trailPath = (sid) => join(DIR, `${safeId(sid)}.json`);
const WINDOW = 25; // correlate against the last N tool calls this session (temporal proximity)
const SEV_RANK = { critical: 4, high: 3, medium: 2, low: 1 };

// Two-stage chains: fire when the CURRENT action provides `then` AND some earlier action this session
// provided `first`. Coarse tags keep this robust to obfuscation and privacy-preserving.
export const CHAIN_RULES = [
  { id: "chain.secret_read_then_egress", severity: "critical", first: "secret_access", then: "egress" },
  // Disabled/killed a security control (EDR, SIP, firewall, audit) THEN exfiltrated — the classic
  // "blind the sensor, then take the data" sequence. The evasion step is already flagged on its own;
  // this upgrades the LATER egress (which policy might otherwise allow) because monitoring was cut first.
  { id: "chain.evasion_then_egress", severity: "critical", first: "defense_evasion", then: "egress" },
  // Read a credential/secret THEN moved laterally (sshpass/ssh to another host) — stolen creds used to
  // pivot. Ordered: the secret access must precede the lateral step.
  { id: "chain.secret_read_then_lateral", severity: "critical", first: "secret_access", then: "lateral" },
];

// Coarse tags for one action, from its DLP result + a local threat scan of the subject. Never stores
// the subject. `a` = { subject, toolName, dlpSecret }.
export function tagAction(a) {
  const tags = [];
  const ids = scanThreats(a?.toolName, a?.subject).map((t) => t.id);
  const has = (re) => ids.some((id) => re.test(id));
  if (a?.dlpSecret || has(/^secrets\./)) tags.push("secret_access");
  if (has(/^exfil\./)) tags.push("egress");
  if (has(/^defense_evasion\./)) tags.push("defense_evasion");
  if (has(/^lateral\./)) tags.push("lateral");
  return tags;
}

export function readTrail(sid) {
  try { const t = JSON.parse(readFileSync(trailPath(sid), "utf8")); return (Array.isArray(t.actions) ? t.actions : []).slice(-WINDOW); }
  catch { return []; }
}

// Append this action's tags to the session trail (bounded to WINDOW). Best-effort: chains are
// advisory, so a failed write must never affect the gate.
export function recordAction(sid, tags) {
  try {
    mkdirSync(DIR, { recursive: true });
    const actions = readTrail(sid);
    actions.push(Array.isArray(tags) ? tags : []);
    writeFileSync(trailPath(sid), JSON.stringify({ actions: actions.slice(-WINDOW) }), { mode: 0o600 });
  } catch { /* best-effort */ }
}

export function clearTrail(sid) { try { rmSync(trailPath(sid), { force: true }); } catch { /* ignore */ } }

// Which chains does the CURRENT action COMPLETE? `currentTags` = this action's tags (from tagAction);
// the trail holds the prior actions this session. A chain fires when current has `then` and some
// prior action had `first`. Returns [{ id, category:"chain", severity }].
export function scanChains(sid, currentTags) {
  const cur = new Set(currentTags || []);
  if (!cur.size) return [];
  const prior = readTrail(sid);
  const priorHas = (tag) => prior.some((a) => Array.isArray(a) && a.includes(tag));
  const out = [];
  for (const r of CHAIN_RULES) {
    if (cur.has(r.then) && priorHas(r.first)) out.push({ id: r.id, category: "chain", severity: r.severity });
  }
  return out;
}

export function worstChainSeverity(hits) {
  let best = null, rank = 0;
  for (const h of hits || []) { const s = SEV_RANK[h.severity] || 0; if (s > rank) { rank = s; best = h.severity; } }
  return best;
}
