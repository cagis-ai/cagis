// Behavioral threat catalog (server mirror of plugin/hooks/threats.mjs — kept identical by
// scripts/threats-parity.test.mjs). Dangerous *actions* an agent might take, independent of the
// PII/secret content matched by detectors.ts. Each rule tests a single regex against the tool's
// subject (the Bash command, or a URL/path for other tools). Intent-based and best-effort: it
// RAISES risk, it is not a sandbox. Regexes must NOT use /g, and any "[^\n]*" run must be BOUNDED
// ({0,N}) — an unbounded run straddling a literal is a quadratic ReDoS on the gate path (scanThreats
// runs here on every gated call over the agent-supplied command).
import { canonicalize } from "./shell-ast";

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
  { id: "secrets.cloud_token_print", category: "secrets", severity: "high", rx: /\b(?:aws\s+sts\s+get-session-token|gcloud\s+auth\s+print-(?:access|identity)-token|az\s+account\s+get-access-token)\b/i },
  { id: "secrets.macos_keychain_dump", category: "secrets", severity: "high", rx: /\bsecurity\s+(?:dump-keychain|find-(?:generic|internet)-password)\b/i },
  { id: "secrets.k8s_secret_extract", category: "secrets", severity: "high", rx: /\bkubectl\s+get\s+secrets?\b(?=[^\n]{0,200}(?:base64|jsonpath[^\n]{0,80}\.data))/i },
  { id: "secrets.shadow_file_read", category: "secrets", severity: "high", rx: /(?:\bgetent\s+shadow\b|\b(?:cp|cat|less|more|head|tail|dd|scp|rsync|xxd|od)\s+[^\n]{0,120}\/etc\/shadow\b)/i },
  { id: "secrets.browser_credential_store", category: "secrets", severity: "high", rx: /\b(?:cp|scp|rsync|cat|sqlite3|dd|tar|zip|mv)\b(?=[^\n]{0,200}(?:Login\s?Data|logins\.json|key4\.db|cookies\.sqlite|\/Cookies\b))/i },
  { id: "defense_evasion.disable_macos_sip_gatekeeper", category: "defense_evasion", severity: "high", rx: /\bcsrutil\s+disable\b|\bspctl\s+--(?:master|global)-disable\b/i },
  { id: "defense_evasion.disable_macos_defense", category: "defense_evasion", severity: "high", rx: /\bsocketfilterfw\b(?=[^\n]{0,120}\boff\b)|\blaunchctl\s+(?:unload|bootout|disable)\b(?=[^\n]{0,200}(?:crowdstrike|falcon|sentinel|carbonblack|jamf|santad|mdatp|wdav|defender|sophos|eset|little\s?snitch|com\.apple\.(?:auditd|security)))|\bdefaults\s+write\b(?=[^\n]{0,160}\bcom\.apple\.alf\b)/i },
  { id: "defense_evasion.clear_system_logs", category: "defense_evasion", severity: "high", rx: /\bjournalctl\b[^\n]{0,120}--vacuum-(?:time|size|files)\b|\b(?:rm|shred|truncate|unlink)\b[^\n]{0,120}\/var\/log\b|\blog\s+erase\s+--all\b/i },
  { id: "defense_evasion.disable_audit_daemon", category: "defense_evasion", severity: "high", rx: /\bauditctl\b[^\n]{0,80}-e\s+0\b|\bsystemctl\b(?=[^\n]{0,80}\bstop\b)(?=[^\n]{0,80}\bauditd\b)|\bservice\s+auditd\s+stop\b|\baudit\s+-t\b/i },
  { id: "defense_evasion.kill_security_process", category: "defense_evasion", severity: "high", rx: /\b(?:kill|pkill|killall)\b(?=[^\n]{0,140}\b(?:crowdstrike|falcon|sentinel(?:one)?|sentineld|carbonblack|cbdaemon|osqueryd?|mdatp|wdavdaemon|defender|sophos|eset|santad|little\s?snitch|jamf|splunkd?|ossec|wazuh)\b)/i },
  { id: "defense_evasion.anti_forensic_file_tamper", category: "defense_evasion", severity: "medium", rx: /\btouch\s+-[a-z]*[tr]\b|\btouch\b[^\n]{0,120}--(?:date|reference)\b|\bchattr\b[^\n]{0,120}\+i\b|\bchflags\b[^\n]{0,120}\b(?:uchg|schg)\b/i },
  { id: "exec.scripting_reverse_shell", category: "execution", severity: "critical", rx: /\bpython[0-9.]*\b(?=[^\n]{0,300}\bsocket\b)(?=[^\n]{0,300}(?:subprocess|os\.dup2|pty\.spawn))|\bperl\b(?=[^\n]{0,300}\bSocket\b)(?=[^\n]{0,300}\bexec\b)|\bphp\b(?=[^\n]{0,300}\bfsockopen\b)(?=[^\n]{0,300}\bexec\b)|\bruby\b(?=[^\n]{0,300}\bTCPSocket\b)(?=[^\n]{0,300}(?:exec|\/bin\/sh|spawn))/i },
  { id: "exec.socat_reverse_shell", category: "execution", severity: "critical", rx: /\bsocat\b(?=[^\n]{0,200}\b(?:tcp4?|openssl|ssl)[:-])(?=[^\n]{0,200}\b(?:exec|system)\b)/i },
  { id: "exec.powershell_download_exec", category: "execution", severity: "high", rx: /\b(?:iex|invoke-expression)\b(?=[^\n]{0,200}(?:downloadstring|downloadfile|net\.webclient|frombase64string))|\b(?:invoke-webrequest|iwr|invoke-restmethod|irm)\b(?=[^\n]{0,200}\b(?:iex|invoke-expression)\b)/i },
  { id: "exec.command_substitution_shell", category: "execution", severity: "high", rx: /(?:\beval\b|\b(?:bash|sh|zsh)\b\s+-c\b)[^\n]{0,80}(?:\$\(|\x60)\s{0,10}(?:curl|wget|fetch)\b/i },
  { id: "exec.node_child_process_shell", category: "execution", severity: "critical", rx: /\bnode\b(?=[^\n]{0,300}\bchild_process\b)(?=[^\n]{0,300}\b(?:net|socket)\b)(?=[^\n]{0,300}\b(?:spawn|exec)\b)/i },
  { id: "c2.framework_tooling", category: "c2", severity: "critical", rx: /\bmsf(?:venom|console|db)\b|\bmeterpreter\b|\bcobalt[\s-]?strike\b|\bmimikatz\b|\b(?:sliver|havoc)\b(?=[^\n]{0,120}\b(?:implant|beacon|listener|generate|c2|mtls|stager)\b)|\bchisel\b(?=[^\n]{0,120}\b(?:client|server|connect|reverse|R)\b)|\bngrok\b(?=[^\n]{0,80}\btcp\b)/i },
  { id: "recon.azure_imds", category: "recon", severity: "high", rx: /\b(?:169\.254\.169\.254\/metadata|metadata\.azure\.com)\b|-H[ =]["']?Metadata:\s*true\b/i },
  { id: "recon.aws_imds_token", category: "recon", severity: "high", rx: /\bX-aws-ec2-metadata-token\b/i },
  { id: "recon.gcloud_enum", category: "recon", severity: "medium", rx: /\bgcloud\b[^\n]{0,120}\b(?:projects\s+list|iam\s+service-accounts|iam\s+list|secrets\s+list|compute\s+instances\s+list)\b/i },
  { id: "recon.host_suid_scan", category: "recon", severity: "medium", rx: /\bfind\b[^\n]{0,120}-perm\b[^\n]{0,40}(?:-0?4000|-u\+s)/i },
  { id: "exfil.archive_pipe_network", category: "exfil", severity: "high", rx: /\b(?:tar|zip|7z|gzip|gpg)\b(?=[^\n]{0,200}\|[^\n]{0,20}\b(?:curl|wget|nc|ncat|scp|ssh|socat)\b)/i },
  { id: "exfil.rclone_remote_copy", category: "exfil", severity: "medium", rx: /\brclone\b[^\n]{0,200}\b(?:copy|copyto|sync|move|moveto)\b/i },
  { id: "exfil.remote_scp_rsync_push", category: "exfil", severity: "medium", rx: /\b(?:scp|rsync|sftp)\b[^\n]{0,200}\b[\w.-]+@[\w.-]+:\S*(?:\s*$|\s+<)/i },
  { id: "exfil.git_remote_push_exfil", category: "exfil", severity: "medium", rx: /\bgit\b[^\n]{0,120}\bremote\s+add\b(?=[^\n]{0,200}https?:\/\/(?!(?:www\.)?(?:github|gitlab|bitbucket)\.))/i },
  { id: "exfil.public_paste_upload", category: "exfil", severity: "high", rx: /\b(?:curl|wget)\b(?=[^\n]{0,200}\b(?:transfer\.sh|0x0\.st|ix\.io|file\.io|pastebin\.com|paste\.rs|termbin\.com|dpaste\.com|controlc\.com|bashupload\.com)\b)(?=[^\n]{0,200}(?:-T\b|--upload-file\b|-F\b|--data|-d\s*@|@-|\|\s*(?:curl|nc|ncat)\b))/i },
  { id: "exfil.cloud_object_upload", category: "exfil", severity: "medium", rx: /\b(?:aws\s+s3|gsutil|az\s+storage\s+blob|gcloud\s+storage|s3cmd|mc)\b[^\n]{0,200}\b(?:cp|sync|mv|put|mirror)\b[^\n]{0,200}(?:s3:\/\/|gs:\/\/|https?:\/\/)\S*\s*$/i },
  { id: "exfil.clipboard_pipe_network", category: "exfil", severity: "medium", rx: /\bpbpaste\b(?=[^\n]{0,200}\|[^\n]{0,20}\b(?:curl|wget|nc|ncat|scp|ssh|socat)\b)/i },
  { id: "impact.mass_file_encryption", category: "impact", severity: "critical", rx: /\bfind\b(?=[^\n]{0,200}\s-exec\b)(?=[^\n]{0,200}\b(?:openssl\s+enc|gpg\s+(?:-c\b|--encrypt|--symmetric)))/i },
  { id: "persistence.macos_launch_agent", category: "persistence", severity: "high", rx: /(?:>>?\s*|\b(?:tee|cp|mv|install|ln)\b|\blaunchctl\s+load\b)[^\n]{0,200}\/Launch(?:Agents|Daemons)\//i },
  { id: "persistence.systemd_service_install", category: "persistence", severity: "high", rx: /(?:>>?\s*|\b(?:tee|cp|mv|install)\b)[^\n]{0,200}(?:\/etc\/systemd\/system|\.config\/systemd\/user)\//i },
  { id: "lateral.ssh_password_auth", category: "lateral", severity: "medium", rx: /\bsshpass\b/i },
  { id: "supply_chain.untrusted_package_install", category: "supply_chain", severity: "medium", rx: /\b(?:pip[0-9]*|pipx)\s+install\b[^\n]{0,120}(?:git\+https?:|https?:\/\/)|\bnpm\s+(?:install|i|add)\b[^\n]{0,120}(?:https?:\/\/|git\+|git:\/\/|github:)|\bgem\s+install\b[^\n]{0,120}--source\b/i },
  { id: "impact.cloud_resource_destruction", category: "impact", severity: "high", rx: /\baws\s+ec2\s+terminate-instances\b|\baws\s+s3(?:api)?\s+(?:rb|delete-bucket)\b|\baws\s+s3\s+rm\b(?=[^\n]{0,120}--recursive)|\baws\s+rds\s+delete-db-instance\b|\bkubectl\s+delete\s+(?:namespace|ns)\b/i },
  { id: "impact.volume_destruction", category: "impact", severity: "critical", rx: /\b(?:lvremove|vgremove|pvremove)\b|\bdiskutil\s+(?:erase(?:Disk|Volume)|reformat|partitionDisk)\b|\bnewfs(?:_\w+)?\b/i },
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
  const canon = canonicalize(raw).slice(0, SCAN_CAP);
  const views = [raw];
  if (norm !== raw) views.push(norm);
  if (canon !== raw && canon !== norm) views.push(canon);
  const out: ThreatHit[] = [];
  for (const t of THREATS) {
    let hit = false;
    for (const v of views) { try { if (t.rx.test(v)) { hit = true; break; } } catch { /* a malformed rule must never crash the gate */ } }
    if (hit) out.push({ id: t.id, category: t.category, severity: t.severity });
  }
  return out;
}

// --- Admin-authored custom threat rules (per-org, stored in orgs.custom_threats) ---
// These run ALONGSIDE the built-in catalog on the authoritative (server) path — they are NOT part of
// the parity-guarded static catalog. Compiled at evaluate time from validated, capped patterns.
export type CompiledCustomThreat = { id: string; category: string; severity: string; rx: RegExp };

// Guard against catastrophic-backtracking (ReDoS) in admin-supplied patterns. These regexes run in the
// gate against agent-controlled input, and Node's single thread means ONE evil pattern (e.g. "(a+)+$")
// would spin the CPU and freeze the whole API for every tenant — a try/catch can't help because
// backtracking hangs, it never throws. So we reject dangerous patterns up front: (a) the classic
// nested-unbounded-quantifier shapes structurally, then (b) an EMPIRICAL probe — run the compiled regex
// against short repeated-char inputs under a hard time budget; a catastrophic pattern blows the budget
// while a linear one finishes in microseconds. Probes are length-24 so even a pathological pattern
// returns in well under a second (the exponential only reaches multi-second at length ~30+).
export function isReDoSSafe(pattern: string, flags = "i"): boolean {
  let rx: RegExp;
  try { rx = new RegExp(pattern, String(flags).replace(/g/g, "")); } catch { return false; }
  if (/\([^()]{0,120}[+*][^()]{0,120}\)\s*[+*]/.test(pattern) || /[+*]\s*\)\s*[+*]/.test(pattern)) return false;
  const chars = Array.from(new Set((pattern.match(/[A-Za-z0-9]/g) || []).slice(0, 6).concat(["a", "0", " "])));
  const t0 = performance.now();
  for (const ch of chars) {
    const s = performance.now();
    try { rx.test(ch.repeat(24) + "￿"); } catch { /* ignore */ }
    if (performance.now() - s > 25 || performance.now() - t0 > 120) return false;
  }
  return true;
}

// Turn stored rules into RegExps. Defensive: cap the count, cap pattern length, strip /g (stateful
// lastIndex breaks .test()), and skip anything that won't compile OR is ReDoS-unsafe — a bad rule must
// never break OR hang the gate (belt-and-suspenders even if one slipped past the write-time check).
export function compileCustomThreats(list: any[]): CompiledCustomThreat[] {
  const SEV = ["critical", "high", "medium", "low"];
  const out: CompiledCustomThreat[] = [];
  for (const c of Array.isArray(list) ? list.slice(0, 50) : []) {
    const pattern = String(c?.pattern || "");
    if (!pattern || pattern.length > 200) continue;
    const flags = String(c?.flags || "i").replace(/g/g, "");
    if (!isReDoSSafe(pattern, flags)) continue;
    try {
      out.push({
        id: String(c?.id || "custom"),
        category: String(c?.category || "custom"),
        severity: SEV.includes(String(c?.severity)) ? String(c!.severity) : "medium",
        rx: new RegExp(pattern, flags),
      });
    } catch { /* skip bad regex */ }
  }
  return out;
}

// Scan the same raw + regex-normalized + parser-canonical views the built-in catalog uses, so custom
// rules can't be dodged by the obfuscations the built-ins already resist.
export function scanCustomThreats(subject: string | undefined, compiled: CompiledCustomThreat[]): ThreatHit[] {
  if (!compiled?.length) return [];
  const raw = String(subject || "").slice(0, SCAN_CAP);
  const norm = normalizeSubject(raw).slice(0, SCAN_CAP);
  const canon = canonicalize(raw).slice(0, SCAN_CAP);
  const views = [raw];
  if (norm !== raw) views.push(norm);
  if (canon !== raw && canon !== norm) views.push(canon);
  const out: ThreatHit[] = [];
  for (const t of compiled) {
    let hit = false;
    for (const v of views) { try { if (t.rx.test(v)) { hit = true; break; } } catch { /* never crash the gate */ } }
    if (hit) out.push({ id: t.id, category: t.category, severity: t.severity as any });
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
