// PII / secret detectors — KEEP IN SYNC with platform/apps/api/src/dlp/detectors.ts.
// Used by the PreToolUse hook to scan tool inputs LOCALLY. Only {detector, category, count}
// metadata is ever sent to the server — the matched value never leaves the machine.
export const DETECTORS = [
  { id: "email", category: "pii", rx: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g },
  { id: "phone", category: "pii", rx: /(?<!\d)\+?\d[\d\s().-]{7,}\d(?!\d)/g },
  { id: "credit_card", category: "pii", rx: /\b(?:\d[ -]*?){13,19}\b/g },
  { id: "ssn", category: "pii", rx: /\b\d{3}-\d{2}-\d{4}\b/g },
  { id: "aws_key", category: "secret", rx: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: "private_key", category: "secret", rx: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
  { id: "jwt", category: "secret", rx: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { id: "api_key", category: "secret", rx: /\b(?:sk|pk|rk|api|key|token|secret)[-_][A-Za-z0-9]{16,}\b/gi },
];

export function scanText(text) {
  const s = String(text || "");
  const out = [];
  for (const d of DETECTORS) {
    const m = s.match(d.rx);
    if (m && m.length) out.push({ detector: d.id, category: d.category, count: m.length });
  }
  return out;
}
