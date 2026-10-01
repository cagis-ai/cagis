import { createHash } from "node:crypto";
import { compileSafe } from "./threats";

// PII/secret detectors (ported from AIControlPanel). Scaffold = regex match + count; the
// gateway-grade masking/vault tokenization comes with the gateway phase. Luhn/IBAN checksum
// validation is a TODO — current credit-card detector is regex-only (may over-match).
export type Detector = { id: string; name: string; category: "pii" | "secret"; rx: RegExp };

// A detector as consumed by scanWith/redactForStorage: EITHER a native `rx` (built-ins — audited,
// non-catastrophic) OR a linear-time `re2` matcher (admin-authored custom patterns, so a catastrophic
// regex can't ReDoS the governance path — see dlp.service.compile()).
export type CompiledDetector = { id: string; category: string; rx?: RegExp; re2?: any };

export const DETECTORS: Detector[] = [
  // Credentials embedded in a URL (scheme://user:PASSWORD@host) — a whole class regex-only detectors
  // otherwise miss, so they'd survive into a "redacted" stored body. MUST run BEFORE `email`: for a
  // dotted-domain host the email regex would otherwise match `PASSWORD@host.tld` first (consuming the
  // `@`) and only partially mask it, leaving the username + password prefix in cleartext. Redact the
  // whole userinfo here first.
  { id: "url_credentials", name: "URL-embedded credentials", category: "secret", rx: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/gi },
  // Authorization header values (Bearer/Basic <token>). Case-sensitive scheme + a min-length token so
  // prose ("bearer of bad news") isn't flagged. Before `email` for the same ordering reason.
  { id: "auth_header", name: "Authorization header token", category: "secret", rx: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}={0,2}/g },
  { id: "email", name: "Email address", category: "pii", rx: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g },
  // credit_card & ssn run BEFORE phone (order matters — detectors replace sequentially). The phone
  // matcher must not swallow card/SSN/IP shapes; keeping the specific ones first also lets them
  // consume their own matches first when PII is tokenized.
  { id: "credit_card", name: "Credit card", category: "pii", rx: /\b\d(?:[ -]?\d){12,18}\b/g },
  { id: "ssn", name: "US SSN", category: "pii", rx: /\b\d{3}-\d{2}-\d{4}\b/g },
  // Phone: require a formatted 3-3-4 grouping (optional country code) OR an E.164 +number — NOT a
  // bare digit run. This stops it mislabelling SSNs, credit cards, IPs, dates, and IDs as "phone".
  { id: "phone", name: "Phone number", category: "pii", rx: /(?<!\d)(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?!\d)|(?<!\d)\+\d{7,15}(?!\d)/g },
  { id: "aws_key", name: "AWS access key", category: "secret", rx: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: "private_key", name: "Private key block", category: "secret", rx: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----)?/g },
  { id: "jwt", name: "JWT", category: "secret", rx: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  // Provider keys allow internal hyphens (sk-proj-…, sk-ant-…, sk-test-…) so the whole key is
  // captured; generic keyword keys stay strict-alnum so hyphenated English ("token-based-…") isn't
  // flagged as a secret.
  { id: "api_key", name: "Generic API key/token", category: "secret", rx: /\b(?:sk|pk|rk)-[A-Za-z0-9-]{16,}\b|\b(?:api|key|token|secret)[-_][A-Za-z0-9]{16,}\b/gi },
  { id: "slack_token", name: "Slack token", category: "secret", rx: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: "github_token", name: "GitHub token", category: "secret", rx: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { id: "google_api_key", name: "Google API key", category: "secret", rx: /\bAIza[0-9A-Za-z_-]{35}/g },
  // Assignment-style secrets (DB_PASSWORD=…, aws_secret_access_key: …). Lookbehind so only the
  // VALUE is matched/tokenized, not the variable name. No leading \b — the keyword is often
  // preceded by an underscore (DB_PASSWORD). Min 6 chars to skip "secret: true" noise.
  { id: "secret_assignment", name: "Assigned secret/password", category: "secret", rx: /(?<=(?:secret_access_key|password|passwd|pwd|client_secret|api_secret|api[_-]?key|apikey|secret|access_token|auth_token|private_token)["']?\s*[:=]\s*["']?)[^\s"']{6,}/gi },
];

// Zero-width / BiDi control characters used to split a secret so a naive detector misses it
// (e.g. sk-<U+200B>ABC…). Stripping them makes an obfuscated secret contiguous so it is BOTH detected
// and redacted — mirrors the anti-evasion normalization in injection.ts / threats.ts. Only invisible
// controls are removed, so newlines/formatting of a stored body are preserved.
const INVISIBLE = /[​‌‍⁠⁡⁢⁣⁤﻿‪‫‬‭‮]/g;
export function stripInvisible(s: string): string {
  return String(s || "").replace(INVISIBLE, "");
}

// Post-match validation for detectors whose regex is deliberately permissive because a regex alone can't
// express the rule (a credit card needs a Luhn checksum). A regex match is only a real hit when the
// validator passes — this stops long IDs / order numbers being flagged as cards. Keep IDENTICAL to the
// endpoint side (plugin/hooks/detectors.mjs).
function luhnValid(value: string): boolean {
  const d = String(value).replace(/\D/g, "");
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0, dbl = false;
  for (let i = d.length - 1; i >= 0; i--) { let n = d.charCodeAt(i) - 48; if (dbl) { n *= 2; if (n > 9) n -= 9; } sum += n; dbl = !dbl; }
  return sum % 10 === 0;
}
const VALIDATORS: Record<string, (m: string) => boolean> = { credit_card: luhnValid };

// Email allowlist (org DLP policy): internal domains / specific addresses that an org whitelists so a
// user's own / internal email isn't flagged as PII — while EXTERNAL addresses still are. Unlike the
// single-tenant endpoint (which sets it once per session, plugin/hooks/detectors.mjs::setEmailAllowlist),
// the server scans many orgs concurrently, so the allowlist is threaded PER SCAN as an argument — never
// module state, which would leak one org's allowlist into another org's concurrent scan.
export type EmailAllow = { domains: Set<string>; addrs: Set<string> } | null;
export function compileEmailAllowlist(list: { domains?: string[]; addresses?: string[] } | null | undefined): EmailAllow {
  const domains = new Set((list?.domains || []).map((d) => String(d).trim().toLowerCase().replace(/^@/, "")).filter(Boolean));
  const addrs = new Set((list?.addresses || []).map((a) => String(a).trim().toLowerCase()).filter(Boolean));
  return domains.size || addrs.size ? { domains, addrs } : null;
}
function emailAllowed(m: string, allow: EmailAllow): boolean {
  if (!allow) return false;
  const e = String(m).trim().toLowerCase();
  if (allow.addrs.has(e)) return true;
  const at = e.lastIndexOf("@");
  if (at < 0) return false;
  const dom = e.slice(at + 1);
  for (const d of allow.domains) if (dom === d || dom.endsWith("." + d)) return true; // domain + subdomains
  return false;
}
const passes = (id: string, m: string, allow: EmailAllow = null): boolean => {
  if (VALIDATORS[id] && !VALIDATORS[id](m)) return false;        // e.g. credit_card needs a valid Luhn checksum
  if (id === "email" && emailAllowed(m, allow)) return false;    // allowlisted internal email → not flagged
  return true;
};

// Count matches of one detector in one view (native rx or linear-time RE2). Never throws.
function detectorCount(d: CompiledDetector, s: string, allow: EmailAllow = null): number {
  try {
    if (d.rx) { const m = s.match(d.rx); return m ? m.filter((x) => passes(d.id, x, allow)).length : 0; }
    if (d.re2) { const m = d.re2.matcher(s); let n = 0; while (m.find()) { if (++n > 10000) break; } return n; }
  } catch { /* a bad custom rule must never crash the scan */ }
  return 0;
}

export function scanWith(text: string, detectors: CompiledDetector[], allow: EmailAllow = null): { detector: string; category: string; count: number }[] {
  const raw = String(text || "");
  const stripped = stripInvisible(raw);
  const views = stripped !== raw ? [raw, stripped] : [raw]; // scan both so zero-width splits can't hide
  const out: { detector: string; category: string; count: number }[] = [];
  for (const d of detectors) {
    let count = 0;
    for (const v of views) count = Math.max(count, detectorCount(d, v, allow));
    if (count) out.push({ detector: d.id, category: d.category, count });
  }
  return out;
}

export function scanText(text: string) {
  return scanWith(text, DETECTORS);
}

// Stable token for a secret value — MUST match the plugin's tokenFor (CGS_ + sha256[:10]) so a
// redacted stored body's tokens line up with the employee's local vault (`cagis reveal`).
export function tokenFor(value: string): string {
  return "CGS_" + createHash("sha256").update(String(value)).digest("hex").slice(0, 10);
}

function maskValue(s: string): string {
  s = String(s);
  return s.length <= 6 ? "***" : s.slice(0, 4) + "***" + s.slice(-2);
}

// Replace every linear-time RE2 match, transforming each matched value (spans from find()/start()/end()).
function re2ReplaceAll(re: any, s: string, repl: (match: string) => string): string {
  try {
    const m = re.matcher(s);
    let out = "";
    let last = 0;
    let guard = 0;
    while (m.find()) {
      const st = m.start();
      const en = m.end();
      if (en <= last) { if (++guard > 100000) break; continue; } // skip overlapping/zero-width matches
      out += s.slice(last, st) + repl(m.group());
      last = en;
      if (++guard > 100000) break;
    }
    return out + s.slice(last);
  } catch { return s; }
}

// Redact a body for at-rest storage (forensic tier): secrets → stable CGS_ token, PII → masked.
// Strips invisible controls first so a zero-width-split secret is redacted, not left live. The result
// is reviewable and carries no live secrets FOR THE CONFIGURED DETECTOR SET — coverage is detector-
// bound, not a guarantee against every possible secret shape.
export function redactForStorage(text: string, detectors: CompiledDetector[], allow: EmailAllow = null): string {
  let s = stripInvisible(String(text || ""));
  for (const d of detectors) {
    try {
      if (d.rx) s = s.replace(d.rx, (m) => (!passes(d.id, m, allow) ? m : d.category === "secret" ? tokenFor(m) : maskValue(m)));
      else if (d.re2) s = re2ReplaceAll(d.re2, s, (m) => (d.category === "secret" ? tokenFor(m) : maskValue(m)));
    } catch { /* skip a bad rule */ }
  }
  return s;
}

// Redact a body that will LEAVE the box — an LLM judge (TypeSafe/Jev) or any third-party egress. Unlike
// redactForStorage (which masks PII to first-4/last-2 so an operator can confirm the value), this tokenizes
// BOTH secrets AND PII to a stable CGS_ token, so NO value — not even a fragment — can egress. Same detector
// set + validation gate; only the PII branch differs. Stable tokens also let the model reason about a
// repeated entity without ever seeing it. Coverage is detector-bound (same caveat as redactForStorage).
// NOTE: no email-allowlist arg BY DESIGN. This is the egress/at-rest body (stored forensic body → read by
// the Jev/TypeSafe judge). The allowlist governs DETECTION and operator-facing views only; it must NEVER
// widen what leaves the box to a third party. So EVERY detected value — including an allowlisted internal
// email — is fully tokenized here. (Operator samples use redactForStorage, which does honor the allowlist.)
export function redactForLLM(text: string, detectors: CompiledDetector[]): string {
  let s = stripInvisible(String(text || ""));
  for (const d of detectors) {
    try {
      if (d.rx) s = s.replace(d.rx, (m) => (!passes(d.id, m) ? m : tokenFor(m)));
      else if (d.re2) s = re2ReplaceAll(d.re2, s, (m) => tokenFor(m));
    } catch { /* skip a bad rule */ }
  }
  return s;
}

// #3 — a short, SAFE snippet to store on a detection row so an operator can confirm on row-click that a
// REAL secret/PII was caught (redaction is working; it isn't a false positive) WITHOUT ever seeing the raw
// value. Derived ONLY from redactForStorage output (secrets → CGS_ tokens, PII → masked), then collapsed
// to a single line and length-bounded. Because it is built from the already-redacted string, no raw match
// can survive into it — the scan-and-discard guarantee holds end to end.
export function redactedSample(text: string, detectors: CompiledDetector[], allow: EmailAllow = null, maxLen = 240): string {
  const oneLine = redactForStorage(text, detectors, allow).replace(/\s+/g, " ").trim();
  if (!oneLine) return "";
  return oneLine.length > maxLen ? oneLine.slice(0, maxLen) + "…" : oneLine;
}
