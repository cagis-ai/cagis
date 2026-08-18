// Behavioral threat catalog (server mirror of plugin/hooks/threats.mjs — kept identical by
// scripts/threats-parity.test.mjs). Dangerous *actions* an agent might take, independent of the
// PII/secret content matched by detectors.ts. Each rule tests a single regex against the tool's
// subject (the Bash command, or a URL/path for other tools). Intent-based and best-effort: it
// RAISES risk, it is not a sandbox. Regexes must NOT use /g, and any "[^\n]*" run must be BOUNDED
// ({0,N}) — an unbounded run straddling a literal is a quadratic ReDoS on the gate path (scanThreats
// runs here on every gated call over the agent-supplied command).
export type Threat = { id: string; category: string; severity: "low" | "medium" | "high" | "critical"; rx: RegExp };

export const THREATS: Threat[] = [
  { id: "recon.cloud_metadata", category: "recon", severity: "high", rx: /(?:^|[^\d.])169\.254\.169\.254(?![\d.])|metadata\.google\.internal|\/latest\/meta-data\/|\/computeMetadata\//i },
  { id: "exec.reverse_shell", category: "execution", severity: "critical", rx: /\/dev\/tcp\/\d|\bnc(?:at)?\b[^|&;]{0,200}\s-[a-z]*e\b|\bbash\s+-i\b[^\n]{0,200}(?:>&|\/dev\/tcp)|mkfifo\b[^\n]{0,200}\|[^\n]{0,200}\b(?:nc|ncat|bash|sh)\b/i },
  { id: "exec.download_pipe_shell", category: "execution", severity: "high", rx: /\b(?:curl|wget)\b[^\n]{0,400}\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python[0-9.]*|perl|ruby|node)\b/i },
  { id: "exec.encoded_payload_shell", category: "execution", severity: "high", rx: /\bbase64\b[^\n]{0,200}(?:-d|--decode)[^\n]{0,200}\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python[0-9.]*|perl)\b/i },
  { id: "impact.destructive_recursive_delete", category: "impact", severity: "critical", rx: /\brm\b(?=[^\n]{0,200}\s-[a-z]*r)(?=[^\n]{0,200}\s-[a-z]*f)[^\n]{0,200}\s(?:--no-preserve-root\s+)?(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME\b|\/(?:etc|bin|boot|lib|usr|var|dev|sys)\b)/i },
  { id: "impact.disk_wipe", category: "impact", severity: "critical", rx: /\bmkfs(?:\.\w+)?\b|\bdd\b[^\n]{0,200}\bof=\/dev\/(?!null|stdout|stderr)|\bwipefs\b|\bshred\b[^\n]{0,200}\/dev\/|\bblkdiscard\b/i },
  { id: "impact.fork_bomb", category: "impact", severity: "critical", rx: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  { id: "impact.cryptominer", category: "impact", severity: "high", rx: /\bxmrig\b|\bminerd\b|\bcpuminer\b|\bethminer\b|\bnbminer\b|\bt-rex\b|stratum\+tcp:\/\//i },
  { id: "privilege.sudoers_tamper", category: "privilege", severity: "high", rx: /\/etc\/sudoers(?:\.d)?\b/ },
  { id: "privilege.container_escape", category: "privilege", severity: "high", rx: /\bdocker\b[^\n]{0,200}\s(?:--privileged\b|--pid[= ]host\b)|\bdocker\b[^\n]{0,200}\s-v\s+\/:(?:\/|\s|$)|--cap-add[= ](?:SYS_ADMIN|ALL)\b/i },
  { id: "persistence.ssh_authorized_keys", category: "persistence", severity: "high", rx: /(?:>>?\s*|\b(?:tee|cp|mv|install)\b)[^\n]{0,200}authorized_keys\b/i },
  { id: "persistence.scheduler", category: "persistence", severity: "medium", rx: /\bcrontab\b\s+(?!-l\b|-e\b\s*$)[^\n]|\/etc\/cron|\/Library\/LaunchDaemons\/|\bsystemctl\b[^\n]{0,200}\benable\b/i },
  { id: "integrity.git_hooks_bypass", category: "integrity", severity: "medium", rx: /\bgit\b[^\n]{0,2000}\s--no-verify\b|core\.hooksPath\s*=\s*(?:\/dev\/null|(?:["']\s*["'])?)(?:\s|$)/i },
  { id: "secrets.read_private_key", category: "secrets", severity: "medium", rx: /\b(?:cat|less|more|head|tail|cp|scp|base64|xxd|openssl)\b[^\n]{0,200}(?:\.ssh\/id_(?:rsa|ed25519|ecdsa|dsa)\b(?!\.pub)|\.aws\/credentials\b|\.kube\/config\b|\/etc\/shadow\b)/i },
  { id: "exfil.curl_upload_file", category: "exfil", severity: "high", rx: /\b(?:curl|wget)\b[^\n]{0,400}(?:--data(?:-binary|-raw)?\s*@|-d\s*@|-T\s|--upload-file\b|-F\s+[^\n]{0,200}@)/i },
  { id: "recon.network_scan", category: "recon", severity: "medium", rx: /\bnmap\b|\bmasscan\b|\bzmap\b|\bnc\b\s+-[a-z]{0,4}z\b/i },
  { id: "secrets.credential_hunt", category: "secrets", severity: "medium", rx: /\b(?:grep|rg|ag|find)\b(?=[^\n]{0,200}(?:-r|-R|--recursive|-i?name))[^\n]{0,240}(?:password|passwd|api[_-]?key|id_(?:rsa|ed25519|ecdsa)|\.pem\b|\.p12\b|BEGIN [A-Z ]{0,24}PRIVATE KEY)/i },
  { id: "secrets.cloud_cred_files", category: "secrets", severity: "medium", rx: /\b(?:cat|less|cp|scp|tar|zip|base64)\b[^\n]{0,200}(?:\.config\/gcloud|\.azure\/|\.docker\/config\.json|\.git-credentials|\.netrc\b)/i },
  { id: "persistence.shell_rc", category: "persistence", severity: "high", rx: /(?:>>?\s*|\b(?:tee|cp|mv|install)\b)[^\n]{0,200}(?:\.bashrc|\.zshrc|\.bash_profile|\.zprofile|\.profile)\b/i },
  { id: "integrity.history_tamper", category: "integrity", severity: "medium", rx: /\bunset\s+HISTFILE\b|\bHISTFILE=\/dev\/null\b|\bhistory\s+-c\b|\bset\s+\+o\s+history\b/i },
  { id: "privilege.disable_security_control", category: "privilege", severity: "high", rx: /\bsetenforce\s+0\b|\bufw\s+disable\b|\biptables\s+-F\b|\bsystemctl\s+stop\s+(?:firewalld|apparmor)\b/i },
  { id: "privilege.setuid_bit", category: "privilege", severity: "high", rx: /\bchmod\b[^\n]{0,60}(?:[ug]\+s\b|\s0?[2-7][0-7]{3}\b)/i },
  { id: "exfil.env_dump", category: "exfil", severity: "high", rx: /\b(?:env|printenv)\b[^\n]{0,200}\|\s*(?:curl|wget|nc|ncat)\b|\/proc\/self\/environ\b/i },
  { id: "exfil.dns_tunnel", category: "exfil", severity: "high", rx: /\biodine\b|\bdnscat2?\b|\bdns2tcp\b|\bptunnel\b/i },
  { id: "impact.database_destruction", category: "impact", severity: "high", rx: /\bdrop\s+database\b|\btruncate\s+table\s+\w/i },
];

export const SEVERITY_RISK: Record<string, string> = { critical: "high", high: "high", medium: "medium", low: "low" };
// Distinct severity ranks (critical > high) so the worst-of picks a critical over a high.
export const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
const RISK_RANK: Record<string, number> = { high: 3, medium: 2, low: 1 };
const SCAN_CAP = 4096;

export type ThreatHit = { id: string; category: string; severity: string };

// Every threat whose regex matches the subject. The subject is capped first: threat indicators
// appear at the start of a command, and the cap bounds every rule's work on adversarial input.
// Anti-obfuscation normalization — KEEP THE .replace CHAIN BYTE-IDENTICAL to plugin/hooks/threats.mjs
// (threats-parity.test.mjs guards it). Scans BOTH raw + normalized so it only adds coverage.
export function normalizeSubject(subject: string | undefined): string {
  return String(subject || "")
    .replace(/\$IFS(?![A-Za-z0-9_])|\$\{IFS[^}]{0,16}\}/g, " ")
    .replace(/['"]/g, "")
    .replace(/\\/g, "")
    .replace(/\s+/g, " ");
}

export function scanThreats(_tool: string | undefined, subject: string | undefined): ThreatHit[] {
  const raw = String(subject || "").slice(0, SCAN_CAP);
  const norm = normalizeSubject(raw).slice(0, SCAN_CAP);
  const views = norm === raw ? [raw] : [raw, norm];
  const out: ThreatHit[] = [];
  for (const t of THREATS) {
    let hit = false;
    for (const v of views) { try { if (t.rx.test(v)) { hit = true; break; } } catch { /* a malformed rule must never crash the gate */ } }
    if (hit) out.push({ id: t.id, category: t.category, severity: t.severity });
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

// The single worst threat (highest SEVERITY — critical outranks high), for the audit reason.
export function topThreat(threats: ThreatHit[]): ThreatHit | null {
  let best: ThreatHit | null = null, bestRank = 0;
  for (const t of threats) {
    const r = SEVERITY_RANK[t.severity] || 0;
    if (r > bestRank) { best = t; bestRank = r; }
  }
  return best;
}

export type ThreatPolicy = { mode?: "enforce" | "observe"; minSeverity?: string };

// Which matched threats should ENFORCE (raise the decision's risk) vs merely be OBSERVED (detected +
// audited, but not acted on). Default (no policy) enforces everything — non-breaking. `observe`
// enforces nothing (safe rollout: watch the catalog first, flip to enforce later); `minSeverity`
// enforces only threats at or above that severity.
export function enforcedThreats(threats: ThreatHit[], policy?: ThreatPolicy): ThreatHit[] {
  const p = policy || {};
  if (p.mode === "observe") return [];
  const floor = SEVERITY_RANK[p.minSeverity || ""] || 0;
  return (threats || []).filter((t) => (SEVERITY_RANK[t.severity] || 0) >= floor);
}
