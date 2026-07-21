import { createHash } from "node:crypto";

// PII/secret detectors (ported from AIControlPanel). Scaffold = regex match + count; the
// gateway-grade masking/vault tokenization comes with the gateway phase. Luhn/IBAN checksum
// validation is a TODO — current credit-card detector is regex-only (may over-match).
export type Detector = { id: string; name: string; category: "pii" | "secret"; rx: RegExp };

export const DETECTORS: Detector[] = [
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

export function scanWith(text: string, detectors: { id: string; category: string; rx: RegExp }[]): { detector: string; category: string; count: number }[] {
  const s = String(text || "");
  const out: { detector: string; category: string; count: number }[] = [];
  for (const d of detectors) {
    try {
      const m = s.match(d.rx);
      if (m && m.length) out.push({ detector: d.id, category: d.category, count: m.length });
    } catch { /* skip a bad custom regex */ }
  }
  return out;
}

export function scanText(text: string) {
  return scanWith(text, DETECTORS);
}

// Stable token for a secret value — MUST match the plugin's tokenFor (RNS_ + sha256[:10]) so a
// redacted stored body's tokens line up with the employee's local vault (`aireins reveal`).
export function tokenFor(value: string): string {
  return "RNS_" + createHash("sha256").update(String(value)).digest("hex").slice(0, 10);
}

function maskValue(s: string): string {
  s = String(s);
  return s.length <= 6 ? "***" : s.slice(0, 4) + "***" + s.slice(-2);
}

// Redact a body for at-rest storage (forensic tier): secrets → stable RNS_ token, PII → masked.
// The result is reviewable but carries no live secrets.
export function redactForStorage(text: string, detectors: { id: string; category: string; rx: RegExp }[]): string {
  let s = String(text || "");
  for (const d of detectors) {
    try { s = s.replace(d.rx, (m) => (d.category === "secret" ? tokenFor(m) : maskValue(m))); } catch { /* skip bad regex */ }
  }
  return s;
}
