// Cached emergency-stop (kill switch) state, so the PreToolUse gate honors an ARMED emergency stop
// even when the control plane is UNREACHABLE. Without this, a network/egress cut silently lifts the
// stop: the offline path falls back to local policy.json (which can auto-allow tools), so an org that
// hit "emergency stop" would keep executing agent actions the moment connectivity dropped.
//
// The server returns { armed, ttlSec } on every /v1/policy/evaluate; we cache {armed, exp} with a
// LOCALLY-computed expiry (client clock for both write and read → immune to server clock skew) and the
// offline branch reads it: armed + fresh ⇒ deny. A short TTL bounds how long a stale "not armed" is
// trusted (so a stop armed DURING an outage takes effect within TTL, as the cached state expires and
// the gate fails closed for higher-risk actions).
//
// No signature by design: the cache is written from a TLS-authenticated server response and read by
// the SAME hook on the SAME machine. An attacker who can rewrite this file already controls the hook
// itself (a hostile endpoint is a separate, acknowledged limitation), so an HMAC the hook couldn't
// verify without a server secret it must never hold would add no protection here. Signing would only
// matter if this assertion were ever relayed through an untrusted path (e.g. via the MCP/LLM gateway).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DIR = join(homedir(), ".cagis");
const KS_FILE = join(DIR, "killswitch.json");

// Persist the latest server-reported kill-switch state. Best-effort: a cache write must never break
// the gate. `base` scopes the cache to the server it came from (so switching apiBase can't honor a
// stale cache from a different tenant/server).
export function writeKillSwitch(ks, base) {
  try {
    if (!ks || typeof ks.armed !== "boolean") return;
    const ttlSec = Number(ks.ttlSec) > 0 ? Math.min(Number(ks.ttlSec), 3600) : 300;
    mkdirSync(DIR, { recursive: true });
    writeFileSync(KS_FILE, JSON.stringify({ armed: ks.armed, exp: Date.now() + ttlSec * 1000, base: base || "" }), "utf8");
  } catch { /* best-effort */ }
}

// The FRESH cached state for this server, or null when unknown (absent / expired / different server).
// Returns { armed } — a null return means "can't confirm", which the caller treats as fail-closed for
// higher-risk actions.
export function readKillSwitch(base) {
  try {
    const ks = JSON.parse(readFileSync(KS_FILE, "utf8"));
    if (!ks || typeof ks.armed !== "boolean" || typeof ks.exp !== "number") return null;
    if (base && ks.base && ks.base !== base) return null; // cache belongs to a different server
    if (Date.now() >= ks.exp) return null;                // stale → unknown
    return { armed: ks.armed };
  } catch { return null; }
}
