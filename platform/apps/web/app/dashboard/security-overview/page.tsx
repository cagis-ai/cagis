"use client";
import { useCallback, useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { PageNav, type PageNavItem } from "@/components/ui/page-nav";
import { StatTile } from "@/components/ui/stat-tile";
import { DrillDown, type DrillColumn } from "@/components/ui/drill-down";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { StackedTrend } from "@/components/charts/stacked-trend";
import { CalendarHeatmap } from "@/components/charts/heatmap";
import { Donut } from "@/components/charts/donut";
import {
  ShieldCheck, RefreshCw, Ban, Eye, KeyRound, ScrollText, Fingerprint,
  AlertTriangle, CheckCircle2, ShieldAlert, Loader2, FileCheck2, ChevronRight,
} from "lucide-react";

const RANGES = [7, 30, 90];
const fmt = (n: number) => (n || 0).toLocaleString();
const pct = (n: number) => `${(n || 0).toFixed(n < 10 ? 1 : 0)}%`;

// Column specs for the tile drill-downs (the underlying rows behind each headline stat).
const shortDate = (s: any) => (s ? new Date(s).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "—");
const APPROVAL_COLS: DrillColumn[] = [
  { header: "When", cell: (r) => <span className="whitespace-nowrap text-muted-foreground">{shortDate(r.createdAt)}</span> },
  { header: "User", cell: (r) => r.userName || r.userEmail || "—" },
  { header: "Tool", cell: (r) => <span className="font-mono text-xs">{r.toolName || "—"}</span> },
  { header: "Action", cell: (r) => <Badge variant={r.status === "deny" ? "destructive" : r.status === "ask" ? "warning" : "muted"}>{r.status === "deny" ? "blocked" : r.status === "ask" ? "held" : r.status}</Badge> },
  { header: "Risk", cell: (r) => <Badge variant={r.risk === "high" ? "destructive" : r.risk === "medium" ? "warning" : "muted"}>{r.risk || "low"}</Badge> },
  { header: "Subject", cell: (r) => <span className="block max-w-[200px] truncate text-muted-foreground" title={r.subject || r.summary || ""}>{r.subject || r.summary || "—"}</span> },
];
const FINDING_COLS: DrillColumn[] = [
  { header: "When", cell: (r) => <span className="whitespace-nowrap text-muted-foreground">{shortDate(r.ts)}</span> },
  { header: "Severity", cell: (r) => <Badge variant={r.severity === "critical" || r.severity === "high" ? "destructive" : r.severity === "medium" ? "warning" : "muted"}>{r.severity || "—"}</Badge> },
  { header: "Surface", cell: (r) => <span className="text-muted-foreground">{r.surface || "—"}</span> },
  { header: "Rule", cell: (r) => <span className="font-mono text-xs">{r.ruleId || r.kind || "—"}</span> },
];
const DETECTION_COLS: DrillColumn[] = [
  { header: "When", cell: (r) => <span className="whitespace-nowrap text-muted-foreground">{shortDate(r.ts)}</span> },
  { header: "Detector", cell: (r) => <span className="font-mono text-xs">{r.detector || "—"}</span> },
  { header: "Count", cell: (r) => fmt(r.count ?? 1), align: "right" as const },
  { header: "User", cell: (r) => <span className="text-muted-foreground">{r.userEmail || "—"}</span> },
  { header: "Source", cell: (r) => <span className="text-muted-foreground">{r.source || "—"}</span> },
];

type Posture = {
  window: { days: number };
  posture: {
    decisions: { total: number; allowed: number; blocked: number; review: number; blockRatePct: number };
    risk: { low: number; medium: number; high: number };
    dlp: { total: number; secrets: number; pii: number };
    threats: { total: number; injection: number; mcp: number; bySeverity: Record<string, number> };
    killSwitch: { armed: boolean; at: string | null; reason: string | null };
  };
  decisionsByDay: { day: string; allow: number; deny: number; ask: number }[];
  dlpByDay: { day: string; secret: number; pii: number }[];
  threatsByDay: { day: string; value: number }[];
  topBlockedTools: { tool: string; count: number }[];
  topRiskyUsers: { user: string; denies: number; high: number; total: number }[];
  topDetectors: { detector: string; category: string; count: number }[];
};
type Coverage = { frameworks: { id: string; name: string; full: string; mappedClauses: number; clausesWithEvidence: number }[] };
type Verify = { ok: boolean; chained?: number; dropped?: number; reason?: string } | null;
type GateCoverage = {
  coveragePct: number;
  sessions: { enrolled: number; gated: number; active: number; ended: number; silent: number };
  users: { active: number; governed: number; ungoverned: number };
  gaps: { kind: string; user: string; llmCalls?: number; sessionId?: string; lastActivity?: string; startedAt?: string }[];
} | null;

const C = { success: "hsl(var(--success))", warning: "hsl(var(--warning))", destructive: "hsl(var(--destructive))", muted: "hsl(var(--muted-foreground))" };

export default function SecurityOverviewPage() {
  const [days, setDays] = useState(30);
  const [d, setD] = useState<Posture | null>(null);
  const [cov, setCov] = useState<Coverage | null>(null);
  const [gate, setGate] = useState<GateCoverage>(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [decChain, setDecChain] = useState<Verify>(null);
  const [cfgChain, setCfgChain] = useState<Verify>(null);
  const [verifying, setVerifying] = useState(false);
  const [drill, setDrill] = useState<any>(null); // active tile drill-down config, or null

  const load = useCallback(async () => {
    setLoading(true); setErr("");
    try {
      const [p, c, g] = await Promise.all([
        apiJson<Posture>(`/security/analytics?days=${days}`),
        apiJson<Coverage>(`/compliance/coverage`).catch(() => null),
        apiJson<GateCoverage>(`/security/coverage?days=${days}`).catch(() => null),
      ]);
      setD(p); setCov(c); setGate(g);
    } catch (e: any) { setErr(e.message || "Failed to load"); }
    finally { setLoading(false); }
  }, [days]);
  useEffect(() => { load(); }, [load]);

  async function verifyChains() {
    setVerifying(true);
    try {
      const [dec, cfg] = await Promise.all([
        apiJson<Verify>(`/approvals/verify`).catch((e) => ({ ok: false, reason: e.message })),
        apiJson<Verify>(`/audit-log/verify`).catch((e) => ({ ok: false, reason: e.message })),
      ]);
      setDecChain(dec); setCfgChain(cfg);
    } finally { setVerifying(false); }
  }

  if (loading && !d) return <div className="flex items-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading posture…</div>;
  if (err && !d) return <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>;
  if (!d) return null;

  const p = d.posture;
  const sev = p.threats.bySeverity || {};
  const riskTotal = p.risk.low + p.risk.medium + p.risk.high || 1;
  const fromISO = new Date(Date.now() - (d.window.days || 30) * 86400000).toISOString();
  const win = `in the last ${d.window.days} days`;

  // "Needs attention" — every active problem across the posture, folded into ONE intuitive, prioritized
  // list (critical first). Built entirely from data already loaded; each item links to its underlying rows.
  const DRILL = {
    threats: { title: "Threats & injections", description: `Prompt-injection + MCP findings ${win}`, path: `/security/findings?from=${fromISO}&pageSize=50`, columns: FINDING_COLS, viewAllHref: "/dashboard/threats", viewAllLabel: "Open Threats" },
    secrets: { title: "Secrets caught", description: "Secret detections (metadata only — values never leave the endpoint)", path: `/detections?category=secret&pageSize=50`, columns: DETECTION_COLS, viewAllHref: "/dashboard/dlp/detections", viewAllLabel: "Open Detections" },
    highRisk: { title: "High-risk actions", description: `Actions the policy scored high-risk ${win}`, path: `/approvals?risk=high&from=${fromISO}&pageSize=50`, columns: APPROVAL_COLS, viewAllHref: "/dashboard/audit", viewAllLabel: "Open decision log" },
  };
  const critThreats = (sev.critical || 0) + (sev.high || 0);
  const alerts: { sev: "critical" | "warning"; icon: any; title: string; detail: string; onClick?: () => void }[] = [];
  if (p.killSwitch.armed) alerts.push({ sev: "critical", icon: ShieldAlert, title: "Emergency stop is armed", detail: `Every agent action is denied org-wide.${p.killSwitch.reason ? ` Reason: ${p.killSwitch.reason}.` : ""}${p.killSwitch.at ? ` Since ${new Date(p.killSwitch.at).toLocaleString()}.` : ""}` });
  if (decChain && decChain.ok === false) alerts.push({ sev: "critical", icon: Fingerprint, title: "Decision-log tamper detected", detail: decChain.reason || "The agent decision chain failed verification." });
  if (cfgChain && cfgChain.ok === false) alerts.push({ sev: "critical", icon: Fingerprint, title: "Config-audit tamper detected", detail: cfgChain.reason || "The config-change chain failed verification." });
  if (gate && gate.users.ungoverned > 0) alerts.push({ sev: "critical", icon: AlertTriangle, title: `${fmt(gate.users.ungoverned)} ungoverned ${gate.users.ungoverned === 1 ? "user" : "users"}`, detail: "Agents running outside the gate — a possible bypass. See Gate coverage below." });
  if (p.threats.total > 0) alerts.push({ sev: critThreats > 0 ? "critical" : "warning", icon: ShieldAlert, title: `${fmt(p.threats.total)} threat${p.threats.total === 1 ? "" : "s"} & injection${p.threats.total === 1 ? "" : "s"}`, detail: `${fmt(p.threats.injection)} prompt-injection · ${fmt(p.threats.mcp)} MCP${critThreats > 0 ? ` · ${fmt(critThreats)} high/critical` : ""} ${win}.`, onClick: () => setDrill(DRILL.threats) });
  if (p.dlp.secrets > 0) alerts.push({ sev: "warning", icon: KeyRound, title: `${fmt(p.dlp.secrets)} secret${p.dlp.secrets === 1 ? "" : "s"} caught`, detail: `Credentials / keys / tokens detected in agent traffic ${win}.`, onClick: () => setDrill(DRILL.secrets) });
  if (p.risk.high > 0) alerts.push({ sev: "warning", icon: AlertTriangle, title: `${fmt(p.risk.high)} high-risk action${p.risk.high === 1 ? "" : "s"}`, detail: `Actions the policy scored high-risk ${win}.`, onClick: () => setDrill(DRILL.highRisk) });
  if (gate && gate.coveragePct < 60) alerts.push({ sev: "warning", icon: ShieldAlert, title: `Gate coverage is ${gate.coveragePct}%`, detail: "Some active agents may not be running through CAGIS." });
  alerts.sort((a, b) => (a.sev === b.sev ? 0 : a.sev === "critical" ? -1 : 1));

  const navItems: PageNavItem[] = [
    { id: "needs-attention", label: "Needs attention" },
    { id: "activity-heatmap", label: "Activity heatmap" },
    { id: "decision-risk-mix", label: "Decision & risk mix" },
    { id: "evidence-integrity", label: "Evidence integrity" },
    ...(gate ? [{ id: "gate-coverage", label: "Gate coverage" }] : []),
    { id: "detections-threats", label: "Detections & threats" },
    { id: "top-risk", label: "Top-risk" },
    ...(cov?.frameworks?.length ? [{ id: "compliance", label: "Compliance" }] : []),
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <PageHeader icon={ShieldCheck} title="Security & compliance" description="Live governance posture across every agent action — built for security, risk & compliance teams." />
        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border border-border p-0.5">
            {RANGES.map((r) => (
              <button key={r} onClick={() => setDays(r)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${days === r ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>
                {r}d
              </button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={load} disabled={loading}>
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} /> Refresh
          </Button>
        </div>
      </div>

      <PageNav items={navItems} />

      {/* Needs attention — the single, prioritized "what's wrong right now" panel. */}
      <Card id="needs-attention" className="scroll-mt-24">
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle className="flex items-center gap-2 text-base"><AlertTriangle className="h-4 w-4" /> Needs attention</CardTitle>
            <CardDescription>{alerts.length ? `${alerts.length} active alert${alerts.length === 1 ? "" : "s"} — most urgent first. Click one to see the underlying activity.` : `Your governance posture ${win}.`}</CardDescription>
          </div>
          {alerts.length > 0 && <Badge variant={alerts.some((a) => a.sev === "critical") ? "destructive" : "warning"}>{alerts.length}</Badge>}
        </CardHeader>
        <CardContent className={alerts.length ? "space-y-2" : ""}>
          {alerts.length === 0 ? (
            <div className="flex items-center gap-2 rounded-lg border border-success/25 bg-success/5 px-3 py-2.5 text-sm text-success">
              <CheckCircle2 className="h-4 w-4 shrink-0" /> All clear — every active agent is governed, and no threats, secrets, high-risk actions or tamper were detected {win}.
            </div>
          ) : alerts.map((a, i) => {
            const Icon = a.icon;
            const crit = a.sev === "critical";
            return (
              <button
                key={i}
                type="button"
                onClick={a.onClick}
                disabled={!a.onClick}
                className={cn(
                  "flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left",
                  crit ? "border-destructive/25 bg-destructive/5" : "border-warning/30 bg-warning/10",
                  a.onClick ? cn("cursor-pointer transition-colors", crit ? "hover:bg-destructive/10" : "hover:bg-warning/15") : "cursor-default",
                )}
              >
                <span className={cn("grid h-8 w-8 shrink-0 place-items-center rounded-lg", crit ? "bg-destructive/10 text-destructive" : "bg-warning/15 text-amber-700")}><Icon className="h-4 w-4" /></span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold">{a.title}</span>
                  <span className="block text-xs text-muted-foreground">{a.detail}</span>
                </span>
                {a.onClick && <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />}
              </button>
            );
          })}
        </CardContent>
      </Card>

      {/* Headline KPIs */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatTile label="Governed actions" value={fmt(p.decisions.total)} icon={ScrollText} sub={`over ${d.window.days} days`}
          onClick={() => setDrill({ title: "Governed actions", description: `Gated agent actions ${win}`, path: `/approvals?from=${fromISO}&pageSize=50`, columns: APPROVAL_COLS, viewAllHref: "/dashboard/audit", viewAllLabel: "Open decision log" })} />
        <StatTile label="Blocked or held" value={pct(p.decisions.blockRatePct)} icon={Ban}
          tone={p.decisions.blockRatePct >= 15 ? "warn" : "default"}
          sub={`${fmt(p.decisions.blocked)} denied · ${fmt(p.decisions.review)} held for review`}
          onClick={() => setDrill({ title: "Blocked actions", description: `Denied agent actions ${win} — held-for-review are in the decision log`, path: `/approvals?status=deny&from=${fromISO}&pageSize=50`, columns: APPROVAL_COLS, viewAllHref: "/dashboard/audit", viewAllLabel: "Open decision log" })} />
        <StatTile label="Threats & injections" value={fmt(p.threats.total)} icon={ShieldAlert}
          tone={p.threats.total > 0 ? "warn" : "good"}
          sub={`${fmt(p.threats.injection)} injection · ${fmt(p.threats.mcp)} MCP`}
          onClick={() => setDrill({ title: "Threats & injections", description: `Prompt-injection + MCP findings ${win}`, path: `/security/findings?from=${fromISO}&pageSize=50`, columns: FINDING_COLS, viewAllHref: "/dashboard/threats", viewAllLabel: "Open Threats" })} />
        <StatTile label="Secrets caught" value={fmt(p.dlp.secrets)} icon={KeyRound}
          tone={p.dlp.secrets > 0 ? "warn" : "good"} sub="credentials / keys / tokens"
          onClick={() => setDrill({ title: "Secrets caught", description: "Secret detections (metadata only — values never leave the endpoint)", path: `/detections?category=secret&pageSize=50`, columns: DETECTION_COLS, viewAllHref: "/dashboard/dlp/detections", viewAllLabel: "Open Detections" })} />
        <StatTile label="PII detected" value={fmt(p.dlp.pii)} icon={Eye} sub="emails, cards, phone, SSN…"
          onClick={() => setDrill({ title: "PII detected", description: "PII detections (metadata only)", path: `/detections?category=pii&pageSize=50`, columns: DETECTION_COLS, viewAllHref: "/dashboard/dlp/detections", viewAllLabel: "Open Detections" })} />
        <StatTile label="High-risk actions" value={fmt(p.risk.high)} icon={AlertTriangle}
          tone={p.risk.high > 0 ? "warn" : "good"} sub={`${fmt(p.risk.medium)} medium · ${fmt(p.risk.low)} low`}
          onClick={() => setDrill({ title: "High-risk actions", description: `Actions the policy scored high-risk ${win}`, path: `/approvals?risk=high&from=${fromISO}&pageSize=50`, columns: APPROVAL_COLS, viewAllHref: "/dashboard/audit", viewAllLabel: "Open decision log" })} />
      </div>

      {/* At a glance — visual composition of the window: when agents were busy, and how actions + risk resolved. */}
      <Card id="activity-heatmap" className="scroll-mt-24">
        <CardHeader>
          <CardTitle className="text-base">Activity heatmap</CardTitle>
          <CardDescription>Governed agent actions per day over the window — darker = busier. Hover a day for the count.</CardDescription>
        </CardHeader>
        <CardContent>
          <CalendarHeatmap
            unit="actions"
            weeks={Math.min(26, Math.max(5, Math.ceil((d.window.days || 30) / 7) + 1))}
            data={d.decisionsByDay.map((x) => ({ date: x.day, value: (x.allow || 0) + (x.deny || 0) + (x.ask || 0) }))}
          />
        </CardContent>
      </Card>

      <div id="decision-risk-mix" className="grid gap-4 md:grid-cols-2 scroll-mt-24">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Decision mix</CardTitle>
            <CardDescription>How every gated action resolved {win}.</CardDescription>
          </CardHeader>
          <CardContent>
            <Donut
              centerValue={fmt(p.decisions.total)}
              centerLabel="actions"
              segments={[
                { label: "Allowed", value: p.decisions.allowed, color: "hsl(var(--success))" },
                { label: "Held for review", value: p.decisions.review, color: "hsl(var(--warning))" },
                { label: "Blocked", value: p.decisions.blocked, color: "hsl(var(--destructive))" },
              ]}
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Risk mix</CardTitle>
            <CardDescription>Policy risk score across gated actions {win}.</CardDescription>
          </CardHeader>
          <CardContent>
            <Donut
              centerValue={fmt(p.risk.low + p.risk.medium + p.risk.high)}
              centerLabel="scored"
              segments={[
                { label: "Low", value: p.risk.low, color: "hsl(var(--muted-foreground))" },
                { label: "Medium", value: p.risk.medium, color: "hsl(var(--warning))" },
                { label: "High", value: p.risk.high, color: "hsl(var(--destructive))" },
              ]}
            />
          </CardContent>
        </Card>
      </div>

      {/* Integrity + assurance */}
      <Card id="evidence-integrity" className="scroll-mt-24">
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle className="flex items-center gap-2 text-base"><Fingerprint className="h-4 w-4" /> Evidence integrity</CardTitle>
            <CardDescription>Tamper-evidence over the decision log and the config-change trail — verifiable on demand.</CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={verifyChains} disabled={verifying}>
            {verifying ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />} Verify chains
          </Button>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          <ChainStatus label="Agent decision chain" v={decChain} />
          <ChainStatus label="Config-change audit chain" v={cfgChain} />
        </CardContent>
      </Card>

      {/* Gate coverage (#3 — bypass detection) */}
      {gate ? (
        <Card id="gate-coverage" className="scroll-mt-24">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base"><ShieldAlert className="h-4 w-4" /> Gate coverage</CardTitle>
            <CardDescription>Are agents actually running through CAGIS? A user active on the LLM gateway (or a session that ran) with no gate decisions is a possible bypass.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <MiniStat label="Coverage" value={`${gate.coveragePct}%`} tone={gate.coveragePct >= 90 ? "good" : gate.coveragePct >= 60 ? "warn" : "bad"} />
              <MiniStat label="Active users" value={fmt(gate.users.active)} sub={`${fmt(gate.users.governed)} governed`} />
              <MiniStat label="Ungoverned users" value={fmt(gate.users.ungoverned)} tone={gate.users.ungoverned > 0 ? "bad" : "good"} />
              <MiniStat label="Sessions" value={fmt(gate.sessions.enrolled)} sub={`${fmt(gate.sessions.gated)} gated · ${fmt(gate.sessions.active)} active`} />
            </div>
            {gate.gaps.length ? (
              <div className="rounded-lg border border-destructive/25 bg-destructive/5">
                <div className="border-b border-destructive/15 px-3 py-2 text-xs font-semibold uppercase tracking-wide text-destructive">Coverage gaps</div>
                <div className="divide-y divide-border">
                  {gate.gaps.slice(0, 8).map((g, i) => (
                    <div key={i}
                      onClick={() => setDrill({ title: `Coverage gap — ${g.user}`, description: g.kind === "ungoverned_user" ? "LLM-gateway usage with no gate decisions. Recent governed actions for this user (if any):" : "A session enrolled but recorded no gate decisions.", path: `/approvals?employee=${encodeURIComponent(g.user)}&pageSize=50`, columns: APPROVAL_COLS, viewAllHref: "/dashboard/audit", viewAllLabel: "Open decision log", emptyText: "No governed actions — this user's agent activity isn't reaching the gate." })}
                      className="flex cursor-pointer items-center justify-between px-3 py-2 text-sm transition-colors hover:bg-destructive/10">
                      <span className="flex items-center gap-2">
                        <AlertTriangle className="h-3.5 w-3.5 text-destructive" />
                        <span className="font-medium">{g.user}</span>
                        <span className="text-muted-foreground">
                          {g.kind === "ungoverned_user" ? `${fmt(g.llmCalls || 0)} LLM calls, no gate decisions` : "session ran but gated nothing"}
                        </span>
                      </span>
                      <Badge variant={g.kind === "ungoverned_user" ? "destructive" : "warning"}>{g.kind === "ungoverned_user" ? "ungoverned" : "silent session"}</Badge>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2 rounded-lg border border-success/25 bg-success/5 px-3 py-2 text-sm text-success">
                <CheckCircle2 className="h-4 w-4" /> No coverage gaps — every active agent is running through the gate.
              </div>
            )}
          </CardContent>
        </Card>
      ) : null}

      {/* Trends */}
      <Card>
        <CardHeader><CardTitle className="text-base">Decisions over time</CardTitle>
          <CardDescription>Every gated agent action — allowed, held for approval, or blocked.</CardDescription></CardHeader>
        <CardContent>
          <StackedTrend data={d.decisionsByDay}
            series={[{ key: "allow", label: "Allowed", color: C.success }, { key: "ask", label: "Held for review", color: C.warning }, { key: "deny", label: "Blocked", color: C.destructive }]}
            format={fmt} />
        </CardContent>
      </Card>

      <div id="detections-threats" className="grid gap-4 lg:grid-cols-2 scroll-mt-24">
        <Card>
          <CardHeader><CardTitle className="text-base">Data-loss detections</CardTitle>
            <CardDescription>Secrets & PII caught in agent inputs/outputs (metadata only — values never leave the endpoint).</CardDescription></CardHeader>
          <CardContent>
            <StackedTrend data={d.dlpByDay}
              series={[{ key: "secret", label: "Secrets", color: C.destructive }, { key: "pii", label: "PII", color: C.warning }]}
              format={fmt} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Threats & injections</CardTitle>
            <CardDescription>Prompt-injection / jailbreak attempts and MCP supply-chain findings.</CardDescription></CardHeader>
          <CardContent>
            <StackedTrend data={d.threatsByDay.map((x) => ({ day: x.day, threats: x.value }))}
              series={[{ key: "threats", label: "Findings", color: C.destructive }]} format={fmt} />
            <div className="mt-3 flex flex-wrap gap-2">
              {(["critical", "high", "medium", "low"] as const).map((s) => (sev[s] ? (
                <Badge key={s} variant={s === "critical" || s === "high" ? "destructive" : s === "medium" ? "warning" : "default"}>{s}: {fmt(sev[s])}</Badge>
              ) : null))}
              {!p.threats.total && <span className="text-sm text-muted-foreground">No threats detected this period.</span>}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Top-risk tables */}
      <div id="top-risk" className="grid gap-4 lg:grid-cols-2 scroll-mt-24">
        <RankTable title="Most-blocked tools" empty="No blocked actions this period."
          rows={d.topBlockedTools.map((t) => ({ label: t.tool, value: t.count }))} valueLabel="Blocked"
          onRowClick={(label) => setDrill({ title: `Blocked: ${label}`, description: `Denied actions using ${label} ${win}`, path: `/approvals?status=deny&tool=${encodeURIComponent(label)}&pageSize=50`, columns: APPROVAL_COLS, viewAllHref: "/dashboard/audit", viewAllLabel: "Open decision log" })} />
        <Card>
          <CardHeader><CardTitle className="text-base">Highest-risk users</CardTitle>
            <CardDescription>Your own team members with the most blocked or high-risk actions.</CardDescription></CardHeader>
          <CardContent className="px-0 pb-0">
            {d.topRiskyUsers.length ? (
              <Table>
                <THead><TR><TH>User</TH><TH className="text-right">Blocked</TH><TH className="text-right">High-risk</TH><TH className="text-right">Actions</TH></TR></THead>
                <TBody>{d.topRiskyUsers.map((u, i) => (
                  <TR key={i} onClick={() => setDrill({ title: `Actions by ${u.user}`, description: `This user's gated actions ${win}`, path: `/approvals?employee=${encodeURIComponent(u.user)}&pageSize=50`, columns: APPROVAL_COLS, viewAllHref: "/dashboard/audit", viewAllLabel: "Open decision log" })} className="cursor-pointer hover:bg-secondary/50"><TD className="font-medium">{u.user}</TD>
                    <TD className="text-right tabular-nums">{u.denies ? <span className="text-destructive">{fmt(u.denies)}</span> : "—"}</TD>
                    <TD className="text-right tabular-nums">{u.high ? <span className="text-warning">{fmt(u.high)}</span> : "—"}</TD>
                    <TD className="text-right tabular-nums text-muted-foreground">{fmt(u.total)}</TD></TR>
                ))}</TBody>
              </Table>
            ) : <div className="px-6 pb-6 text-sm text-muted-foreground">No blocked or high-risk actions this period.</div>}
          </CardContent>
        </Card>
      </div>

      {/* Compliance coverage */}
      {cov?.frameworks?.length ? (
        <Card id="compliance" className="scroll-mt-24">
          <CardHeader><CardTitle className="flex items-center gap-2 text-base"><FileCheck2 className="h-4 w-4" /> Compliance coverage</CardTitle>
            <CardDescription>Clauses each framework maps to that are backed by live CAGIS evidence. A control crosswalk, not a certification.</CardDescription></CardHeader>
          <CardContent className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
            {cov.frameworks.map((f) => {
              const p2 = f.mappedClauses ? Math.round((100 * f.clausesWithEvidence) / f.mappedClauses) : 0;
              return (
                <div key={f.id}>
                  <div className="flex items-baseline justify-between">
                    <span className="text-sm font-medium" title={f.full}>{f.name}</span>
                    <span className="text-xs tabular-nums text-muted-foreground">{f.clausesWithEvidence}/{f.mappedClauses} clauses · {p2}%</span>
                  </div>
                  <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-muted">
                    <div className={`h-full rounded-full ${p2 >= 80 ? "bg-success" : p2 >= 40 ? "bg-warning" : "bg-destructive"}`} style={{ width: `${p2}%` }} />
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      ) : null}

      <DrillDown open={!!drill} onClose={() => setDrill(null)} title={drill?.title || ""} description={drill?.description} path={drill?.path} rows={drill?.rows} columns={drill?.columns || []} viewAllHref={drill?.viewAllHref} viewAllLabel={drill?.viewAllLabel} />
    </div>
  );
}

function MiniStat({ label, value, sub, tone = "default" }: { label: string; value: React.ReactNode; sub?: string; tone?: "default" | "good" | "warn" | "bad" }) {
  const vc = tone === "good" ? "text-success" : tone === "warn" ? "text-warning" : tone === "bad" ? "text-destructive" : "";
  return (
    <div className="rounded-lg border border-border px-3 py-2.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`mt-0.5 text-xl font-bold tabular-nums ${vc}`}>{value}</div>
      {sub && <div className="text-[11px] text-muted-foreground">{sub}</div>}
    </div>
  );
}

function ChainStatus({ label, v }: { label: string; v: Verify }) {
  return (
    <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
      <span className="text-sm font-medium">{label}</span>
      {v == null ? (
        <span className="text-xs text-muted-foreground">Not verified yet</span>
      ) : v.ok ? (
        <Badge variant="success"><CheckCircle2 className="h-3.5 w-3.5" /> Verified{typeof v.chained === "number" ? ` · ${fmt(v.chained)} rows` : ""}</Badge>
      ) : (
        <Badge variant="destructive" title={v.reason}><ShieldAlert className="h-3.5 w-3.5" /> Tamper detected</Badge>
      )}
    </div>
  );
}

function RankTable({ title, rows, valueLabel, empty, onRowClick }: { title: string; rows: { label: string; value: number }[]; valueLabel: string; empty: string; onRowClick?: (label: string) => void }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">{title}</CardTitle></CardHeader>
      <CardContent>
        {rows.length ? (
          <div className="space-y-2.5">
            {rows.map((r, i) => (
              <div key={i}
                {...(onRowClick ? { role: "button" as const, tabIndex: 0, onClick: () => onRowClick(r.label), onKeyDown: (e: any) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onRowClick(r.label); } } } : {})}
                className={cn("flex items-center gap-3 rounded-md", onRowClick && "-mx-1.5 cursor-pointer px-1.5 py-0.5 hover:bg-secondary/60")}>
                <span className="w-40 shrink-0 truncate font-mono text-xs" title={r.label}>{r.label}</span>
                <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                  <div className="h-full rounded-full bg-destructive/70" style={{ width: `${(r.value / max) * 100}%` }} />
                </div>
                <span className="w-10 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{fmt(r.value)}</span>
              </div>
            ))}
            <div className="pt-1 text-[10px] uppercase tracking-wide text-muted-foreground">{valueLabel}</div>
          </div>
        ) : <div className="py-6 text-center text-sm text-muted-foreground">{empty}</div>}
      </CardContent>
    </Card>
  );
}
