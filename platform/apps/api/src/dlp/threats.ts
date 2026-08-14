// Behavioral threat catalog (server mirror of plugin/hooks/threats.mjs — kept identical by
// scripts/threats-parity.test.mjs). Dangerous *actions* an agent might take, independent of the
// PII/secret content matched by detectors.ts. Each rule tests a single regex against the tool's
// subject (the Bash command, or a URL/path for other tools). Intent-based and best-effort: it
// RAISES risk, it is not a sandbox. Regexes must NOT use /g (stateful lastIndex breaks .test()).
export type Threat = { id: string; category: string; severity: "low" | "medium" | "high" | "critical"; rx: RegExp };

export const THREATS: Threat[] = [
  { id: "recon.cloud_metadata", category: "recon", severity: "high", rx: /(?:^|[^\d.])169\.254\.169\.254(?![\d.])|metadata\.google\.internal|\/(?:latest|computeMetadata)\/meta-?data\b/i },
  { id: "exec.reverse_shell", category: "execution", severity: "critical", rx: /\/dev\/tcp\/\d|\bnc(?:at)?\b[^|&;]*\s-[a-z]*e\b|\bbash\s+-i\b[^\n]*(?:>&|\/dev\/tcp)|mkfifo\b[^\n]*\|[^\n]*\b(?:nc|ncat|bash|sh)\b/i },
  { id: "exec.download_pipe_shell", category: "execution", severity: "high", rx: /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python[0-9.]*|perl|ruby|node)\b/i },
  { id: "exec.encoded_payload_shell", category: "execution", severity: "high", rx: /\bbase64\b[^\n]*(?:-d|--decode)[^\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python[0-9.]*|perl)\b/i },
  { id: "impact.destructive_recursive_delete", category: "impact", severity: "critical", rx: /\brm\b(?=[^\n]*\s-[a-z]*r)(?=[^\n]*\s-[a-z]*f)[^\n]*\s(?:--no-preserve-root\s+)?(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME\b|\/(?:etc|bin|boot|lib|usr|var|dev|sys)\b)/i },
  { id: "impact.disk_wipe", category: "impact", severity: "critical", rx: /\bmkfs(?:\.\w+)?\b|\bdd\b[^\n]*\bof=\/dev\/(?!null|stdout|stderr)|\bwipefs\b|\bshred\b[^\n]*\/dev\/|\bblkdiscard\b/i },
  { id: "impact.fork_bomb", category: "impact", severity: "critical", rx: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  { id: "impact.cryptominer", category: "impact", severity: "high", rx: /\bxmrig\b|\bminerd\b|\bcpuminer\b|\bethminer\b|\bnbminer\b|\bt-rex\b|stratum\+tcp:\/\//i },
  { id: "privilege.sudoers_tamper", category: "privilege", severity: "high", rx: /\/etc\/sudoers(?:\.d)?\b/ },
  { id: "privilege.container_escape", category: "privilege", severity: "high", rx: /\bdocker\b[^\n]*\s(?:--privileged\b|--pid[= ]host\b)|\bdocker\b[^\n]*\s-v\s+\/:(?:\/|\s|$)|--cap-add[= ](?:SYS_ADMIN|ALL)\b/i },
  { id: "persistence.ssh_authorized_keys", category: "persistence", severity: "high", rx: /(?:>>?\s*|\btee\b[^\n]*|\bcp\b[^\n]*\s|\bmv\b[^\n]*\s|\binstall\b[^\n]*\s)[^\n]*authorized_keys\b/i },
  { id: "persistence.scheduler", category: "persistence", severity: "medium", rx: /\bcrontab\b\s+(?!-l\b|-e\b\s*$)[^\n]|\/etc\/cron|\/Library\/LaunchDaemons\/|\bsystemctl\b[^\n]*\benable\b/i },
  { id: "integrity.git_hooks_bypass", category: "integrity", severity: "medium", rx: /\bgit\b[^\n]*\s--no-verify\b|core\.hooksPath\s*=\s*(?:\/dev\/null|(?:["']\s*["'])?)(?:\s|$)/i },
  { id: "secrets.read_private_key", category: "secrets", severity: "medium", rx: /\b(?:cat|less|more|head|tail|cp|scp|base64|xxd|openssl)\b[^\n]*(?:\.ssh\/id_(?:rsa|ed25519|ecdsa|dsa)\b(?!\.pub)|\.aws\/credentials\b|\.kube\/config\b|\/etc\/shadow\b)/i },
  { id: "exfil.curl_upload_file", category: "exfil", severity: "high", rx: /\b(?:curl|wget)\b[^\n]*(?:--data(?:-binary|-raw)?\s*@|-d\s*@|-T\s|--upload-file\b|-F\s+[^\n]*@)/i },
];

export const SEVERITY_RISK: Record<string, string> = { critical: "high", high: "high", medium: "medium", low: "low" };
const RISK_RANK: Record<string, number> = { high: 3, medium: 2, low: 1 };

export type ThreatHit = { id: string; category: string; severity: string };

// Every threat whose regex matches the subject. `tool` is accepted for future tool-specific rules.
export function scanThreats(_tool: string | undefined, subject: string | undefined): ThreatHit[] {
  const s = String(subject || "");
  const out: ThreatHit[] = [];
  for (const t of THREATS) {
    try { if (t.rx.test(s)) out.push({ id: t.id, category: t.category, severity: t.severity }); }
    catch { /* a malformed rule must never crash the gate */ }
  }
  return out;
}

// Highest risk implied by a set of matched threats, or null if none.
export function worstThreatRisk(threats: { severity: string }[] | undefined): string | null {
  let best: string | null = null, bestRank = 0;
  for (const t of threats || []) {
    const r = SEVERITY_RISK[t.severity] || "low";
    if ((RISK_RANK[r] || 0) > bestRank) { best = r; bestRank = RISK_RANK[r] || 0; }
  }
  return best;
}

// The single worst threat (highest severity), for surfacing in the audit reason.
export function topThreat(threats: ThreatHit[]): ThreatHit | null {
  let best: ThreatHit | null = null, bestRank = 0;
  for (const t of threats) {
    const r = RISK_RANK[SEVERITY_RISK[t.severity] || "low"] || 0;
    if (r > bestRank) { best = t; bestRank = r; }
  }
  return best;
}
