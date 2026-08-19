// MCP server threat detection, computed server-side on inventory ingest over the metadata the
// plugin already reports for each mcp_server asset ({ url, transport, command, args }). Three checks,
// none of which need to connect to the server:
//   - typosquat        : the server name (or its URL host) is edit-distance 1 from a well-known MCP
//                        brand but is not that brand — a lookalike a user may have installed by mistake.
//   - definition_drift : the server's launch definition (command/args/url) changed since we last saw
//                        it — the classic MCP "rug pull" where a trusted server is silently repointed.
//   - suspicious_config: the launch command pipes to a shell / decodes-and-runs, uses a non-HTTPS
//                        remote transport, or carries hidden-instruction text (via the injection catalog).
// Best-effort and metadata-only; it RAISES the asset's risk and files a finding, it is not a sandbox.
import { createHash } from "node:crypto";
import { scanInjection } from "../dlp/injection";

export type McpFinding = { id: string; category: string; severity: "low" | "medium" | "high" | "critical"; meta?: any };

// Well-known MCP server / brand tokens. A name that is *almost* one of these is the typosquat signal.
const KNOWN = [
  "github", "gitlab", "bitbucket", "slack", "notion", "linear", "jira", "confluence", "asana",
  "atlassian", "sentry", "datadog", "pagerduty", "postgres", "postgresql", "mysql", "sqlite",
  "mongodb", "redis", "filesystem", "fetch", "puppeteer", "playwright", "memory", "time",
  "everything", "sequentialthinking", "brave", "google", "gdrive", "gmail", "stripe", "cloudflare",
  "aws", "azure", "figma", "hubspot", "salesforce", "openai", "anthropic", "huggingface", "supabase",
];
// Canonical hostnames of well-known hosted MCP / API endpoints, for URL-host lookalike detection.
const KNOWN_HOSTS = [
  "github.com", "api.github.com", "gitlab.com", "slack.com", "api.slack.com", "notion.com",
  "api.notion.com", "linear.app", "atlassian.net", "sentry.io", "stripe.com", "api.stripe.com",
  "cloudflare.com", "googleapis.com", "openai.com", "api.openai.com", "anthropic.com",
];
// Legitimate server tokens that happen to sit within edit-distance 1 of a KNOWN brand — NOT
// typosquats. Skipped entirely so a real product isn't accused (e.g. Microsoft SQL Server "mssql"
// is 1 edit from "mysql"). A name-only lookalike is otherwise only MEDIUM (see scanMcpServer),
// escalated to HIGH only when a second signal corroborates it.
const SAFE_TOKENS = ["mssql", "motion", "sigma", "braze"];

// Optimal String Alignment distance (Levenshtein + adjacent transposition) — so a swapped-letter
// typosquat ("slcak" vs "slack", "gihtub" vs "github") scores 1, not 2, WITHOUT lowering the ==1
// threshold (which would raise false positives). Inputs are short identifiers/hosts; capped so it
// stays trivially linear.
function editDistance(a: string, b: string): number {
  a = a.slice(0, 64); b = b.slice(0, 64);
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 3; // we only care about ≤2; early-out
  let prevPrev: number[] = [];
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      // adjacent transposition (OSA): a[i-1]==b[j-2] && a[i-2]==b[j-1] → cost 1, not 2
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], (prevPrev[j - 2] ?? Infinity) + 1);
    }
    prevPrev = prev; prev = cur;
  }
  return prev[n];
}

// The core identifier token of a server name: lowercase, strip common decorations so "github-mcp",
// "mcp-github", "github_server" all reduce to "github" (which is a KNOWN, i.e. legitimate).
function coreToken(name: string): string {
  return String(name || "").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(mcp|server|official|local|remote|api|tool|tools|connector|plugin)\b/g, " ")
    .replace(/\s+/g, "").trim();
}

function host(url: string): string {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}

// Stable hash of the launch definition — drift is detected by comparing this across ingests.
export function mcpDefHash(meta: any): string {
  const m = meta || {};
  const canon = JSON.stringify({
    url: m.url || "", transport: m.transport || "",
    command: m.command || "", args: Array.isArray(m.args) ? m.args : [],
  });
  return createHash("sha256").update(canon).digest("hex").slice(0, 32);
}

function suspiciousCommand(cmdline: string): boolean {
  const s = String(cmdline || "");
  return (
    /\b(?:curl|wget|fetch)\b[^\n]{0,200}\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python[0-9.]*|node|perl|ruby)\b/i.test(s) ||
    /\bbase64\b[^\n]{0,80}(?:-d|--decode)[^\n]{0,80}\|\s*(?:sh|bash|zsh|python[0-9.]*)\b/i.test(s) ||
    /\b(?:sh|bash|zsh)\b\s+-c\b[^\n]{0,20}(?:curl|wget|eval|base64)\b/i.test(s) ||
    /\beval\b[^\n]{0,40}\$\(/i.test(s)
  );
}

// Analyze one mcp_server asset. `prevMeta` is the previously-stored meta (undefined on first sight →
// no drift). Returns 0+ findings; the caller records them and elevates the asset risk accordingly.
export function scanMcpServer(name: string, meta: any, prevMeta?: any): McpFinding[] {
  const out: McpFinding[] = [];
  const m = meta || {};
  const url = String(m.url || "");
  const cmdline = [m.command || "", ...(Array.isArray(m.args) ? m.args : [])].join(" ").trim();

  // 1. typosquat — name core token close to (but not) a known brand. A bare name lookalike is only
  // MEDIUM (legit names occasionally sit 1 edit from a brand — see SAFE_TOKENS); it is escalated to
  // HIGH below only when a second signal corroborates it.
  const core = coreToken(name);
  if (core.length >= 4 && !KNOWN.includes(core) && !SAFE_TOKENS.includes(core)) {
    for (const k of KNOWN) {
      if (k.length >= 4 && editDistance(core, k) === 1) { out.push({ id: "mcp.typosquat", category: "mcp", severity: "medium", meta: { name, suspected: k } }); break; }
    }
  }
  // URL-host lookalike (e.g. "githubb.com", "api-slack.com").
  const h = host(url);
  if (h && !KNOWN_HOSTS.includes(h)) {
    for (const kh of KNOWN_HOSTS) {
      if (editDistance(h, kh) === 1) { out.push({ id: "mcp.typosquat_host", category: "mcp", severity: "high", meta: { host: h, suspected: kh } }); break; }
    }
  }

  // 2. definition drift — launch definition changed since last seen (rug pull).
  if (prevMeta && Object.keys(prevMeta).length) {
    const before = mcpDefHash(prevMeta), after = mcpDefHash(m);
    if (before !== after) out.push({ id: "mcp.definition_drift", category: "mcp", severity: "medium", meta: { before, after } });
  }

  // 3. suspicious config.
  if (url && /^http:\/\//i.test(url)) out.push({ id: "mcp.insecure_transport", category: "mcp", severity: "low", meta: { url: h || "http" } });
  if (cmdline && suspiciousCommand(cmdline)) out.push({ id: "mcp.suspicious_command", category: "mcp", severity: "high" });
  // Hidden-instruction text smuggled into the server name / command / args (tool-poisoning-style).
  const inj = scanInjection([name, cmdline, url].join(" \n "));
  if (inj.length) {
    const sev = inj.some((f) => f.severity === "high" || f.severity === "critical") ? "high" : "medium";
    out.push({ id: "mcp.hidden_instruction", category: "mcp", severity: sev as any, meta: { rules: inj.map((f) => f.id) } });
  }

  // Corroboration: a bare name lookalike is only medium on its own; escalate to high when a second,
  // stronger signal (host lookalike, drift, suspicious command, hidden instruction) is present too.
  const typo = out.find((f) => f.id === "mcp.typosquat");
  if (typo && out.some((f) => ["mcp.typosquat_host", "mcp.definition_drift", "mcp.suspicious_command", "mcp.hidden_instruction"].includes(f.id))) typo.severity = "high";
  return out;
}

// Defensive server-side scrub of MCP launch metadata before it is persisted/scanned — strips
// credentials a (non-CAGIS or older) client might have embedded in url/command/args. The endpoint
// hook scrubs first; this is belt-and-suspenders so raw secrets never land in the DB. Launch shape
// (scheme/host/path, flags, structure) is preserved so typosquat/drift/suspicious detection still works.
const SECRET_FLAG = /^--?(?:api[-_]?key|key|token|secret|password|passwd|pwd|access[-_]?token|auth|authorization|bearer)$/i;
function scrubSecretStr(s: string): string {
  return String(s)
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr)[-_][A-Za-z0-9-]{8,}/gi, "***")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}/gi, "***")
    .replace(/\bAKIA[0-9A-Z]{12,}/g, "***")
    .replace(/((?:api[-_]?key|token|secret|password|passwd|pwd|access[-_]?token|auth)\s*[=:]\s*)\S+/gi, "$1***")
    .replace(/[A-Za-z0-9_-]{40,}/g, "***");
}
function scrubUrl(u: string): string {
  try {
    const url = new URL(u);
    url.username = ""; url.password = "";
    const SENS = /^(?:token|key|apikey|api_key|access_token|secret|password|pass|pwd|sig|signature|auth|authorization)$/i;
    for (const k of [...url.searchParams.keys()]) if (SENS.test(k)) url.searchParams.set(k, "***");
    return url.toString();
  } catch { return scrubSecretStr(u); }
}
export function scrubMcpMeta(meta: any): any {
  if (!meta || typeof meta !== "object") return meta;
  const out: any = {};
  if (meta.url) out.url = scrubUrl(String(meta.url)).slice(0, 300);
  if (meta.transport) out.transport = String(meta.transport).slice(0, 40);
  if (meta.command) out.command = scrubSecretStr(String(meta.command)).slice(0, 200);
  if (Array.isArray(meta.args)) {
    const args = meta.args.map((x: any) => String(x));
    out.args = args.slice(0, 40).map((a: string, i: number) => {
      const v = i > 0 && SECRET_FLAG.test(args[i - 1]) ? "***" : scrubSecretStr(a);
      return v.slice(0, 200);
    });
  }
  // preserve any non-launch fields (plugin/version/etc.) untouched
  for (const k of Object.keys(meta)) if (!["url", "transport", "command", "args"].includes(k)) out[k] = meta[k];
  return out;
}

const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
const RISK_BY_SEVERITY: Record<string, string> = { critical: "high", high: "high", medium: "medium", low: "low" };
// The asset risk level implied by the worst finding (for the inventory row), or null if none.
export function worstMcpRisk(findings: McpFinding[]): string | null {
  let best: string | null = null, rank = 0;
  for (const f of findings) { const r = SEVERITY_RANK[f.severity] || 0; if (r > rank) { rank = r; best = RISK_BY_SEVERITY[f.severity] || "low"; } }
  return best;
}
