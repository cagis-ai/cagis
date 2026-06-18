// PII/secret detectors (ported from AIControlPanel). Scaffold = regex match + count; the
// gateway-grade masking/vault tokenization comes with the gateway phase. Luhn/IBAN checksum
// validation is a TODO — current credit-card detector is regex-only (may over-match).
export type Detector = { id: string; name: string; category: "pii" | "secret"; rx: RegExp };

export const DETECTORS: Detector[] = [
  { id: "email", name: "Email address", category: "pii", rx: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g },
  { id: "phone", name: "Phone number", category: "pii", rx: /(?<!\d)\+?\d[\d\s().-]{7,}\d(?!\d)/g },
  { id: "credit_card", name: "Credit card", category: "pii", rx: /\b(?:\d[ -]*?){13,19}\b/g },
  { id: "ssn", name: "US SSN", category: "pii", rx: /\b\d{3}-\d{2}-\d{4}\b/g },
  { id: "aws_key", name: "AWS access key", category: "secret", rx: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: "private_key", name: "Private key block", category: "secret", rx: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----)?/g },
  { id: "jwt", name: "JWT", category: "secret", rx: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { id: "api_key", name: "Generic API key/token", category: "secret", rx: /\b(?:sk|pk|rk|api|key|token|secret)[-_][A-Za-z0-9]{16,}\b/gi },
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
