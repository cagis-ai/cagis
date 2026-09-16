// Session-scoped token vault for reversible DLP tokenization. Maps opaque tokens (CGS_xxx)
// to the real secret values so a secret can be hidden from the model (PostToolUse output)
// and re-injected at execution (PreToolUse input). Plaintext but LOCAL ONLY — never sent to
// the server, chmod 600, wiped on SessionEnd.
import { readFileSync, writeFileSync, mkdirSync, rmSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DIR = join(homedir(), ".cagis", "vault");
const safeId = (id) => String(id || "default").replace(/[^A-Za-z0-9_-]/g, "_");
export const vaultPath = (sessionId) => join(DIR, `${safeId(sessionId)}.json`);

export function readVault(sessionId) {
  try { return JSON.parse(readFileSync(vaultPath(sessionId), "utf8")) || {}; } catch { return {}; }
}

export function mergeVault(sessionId, entries) {
  if (!entries || !Object.keys(entries).length) return;
  try {
    mkdirSync(DIR, { recursive: true, mode: 0o700 });
    const p = vaultPath(sessionId);
    writeFileSync(p, JSON.stringify({ ...readVault(sessionId), ...entries }), { mode: 0o600 });
    chmodSync(p, 0o600);
  } catch { /* best-effort: tokenization degrades to no put-back, never crashes the hook */ }
}

export function clearVault(sessionId) {
  try { rmSync(vaultPath(sessionId), { force: true }); } catch { /* ignore */ }
}

// Per-detector DLP action overrides, cached locally by the SessionStart hook and read by the
// prompt/output hooks. Org-wide (not per-session). Missing → {} (hooks fall back to baseline).
const POLICY_FILE = join(homedir(), ".cagis", "dlp-policy.json");
export function readDlpPolicy() {
  try { return JSON.parse(readFileSync(POLICY_FILE, "utf8")) || {}; } catch { return {}; }
}
export function writeDlpPolicy(overrides) {
  try { mkdirSync(DIR, { recursive: true, mode: 0o700 }); writeFileSync(POLICY_FILE, JSON.stringify(overrides || {})); } catch { /* best-effort */ }
}

// Per-user capability toggles, cached by SessionStart and read by the hooks to self-disable.
// Missing/true = enabled; only an explicit false disables.
const CAPS_FILE = join(homedir(), ".cagis", "capabilities.json");
export function readCapabilities() {
  try { return JSON.parse(readFileSync(CAPS_FILE, "utf8")) || {}; } catch { return {}; }
}
export function writeCapabilities(caps) {
  try { mkdirSync(DIR, { recursive: true, mode: 0o700 }); writeFileSync(CAPS_FILE, JSON.stringify(caps || {})); } catch { /* best-effort */ }
}
export const capEnabled = (caps, name) => caps?.[name] !== false;

// Admin-defined custom detectors, cached by SessionStart and loaded by the scanning hooks.
const DETECTORS_FILE = join(homedir(), ".cagis", "custom-detectors.json");
export function readCustomDetectors() {
  try { return JSON.parse(readFileSync(DETECTORS_FILE, "utf8")) || []; } catch { return []; }
}
export function writeCustomDetectors(list) {
  try { mkdirSync(DIR, { recursive: true, mode: 0o700 }); writeFileSync(DETECTORS_FILE, JSON.stringify(Array.isArray(list) ? list : [])); } catch { /* best-effort */ }
}

// Email allowlist { domains: [], addresses: [] } — the org's internal/own emails that must NOT be flagged
// as PII. Cached by SessionStart from the DLP policy and loaded by the scanning hooks (setEmailAllowlist).
const ALLOWLIST_FILE = join(homedir(), ".cagis", "dlp-allowlist.json");
export function readEmailAllowlist() {
  try {
    const a = JSON.parse(readFileSync(ALLOWLIST_FILE, "utf8")) || {};
    return { domains: Array.isArray(a.domains) ? a.domains : [], addresses: Array.isArray(a.addresses) ? a.addresses : [] };
  } catch { return { domains: [], addresses: [] }; }
}
export function writeEmailAllowlist(list) {
  const a = list && typeof list === "object" ? list : {};
  const clean = { domains: Array.isArray(a.domains) ? a.domains : [], addresses: Array.isArray(a.addresses) ? a.addresses : [] };
  try { mkdirSync(DIR, { recursive: true, mode: 0o700 }); writeFileSync(ALLOWLIST_FILE, JSON.stringify(clean)); } catch { /* best-effort */ }
}
