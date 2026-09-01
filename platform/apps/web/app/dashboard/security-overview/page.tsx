"use client";
import { useCallback, useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { StackedTrend } from "@/components/charts/stacked-trend";
import {
  ShieldCheck, RefreshCw, Ban, Eye, KeyRound, ScrollText, Fingerprint,
  AlertTriangle, CheckCircle2, ShieldAlert, Loader2, FileCheck2,
} from "lucide-react";

const RANGES = [7, 30, 90];
const fmt = (n: number) => (n || 0).toLocaleString();
const pct = (n: number) => `${(n || 0).toFixed(n < 10 ? 1 : 0)}%`;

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

      {/* Emergency stop banner */}
      {p.killSwitch.armed && (
        <div className="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-destructive">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0" />
          <div className="text-sm">
            <span className="font-semibold">Emergency stop is ARMED</span> — every agent action is being denied org-wide.
            {p.killSwitch.reason ? <span className="opacity-80"> Reason: {p.killSwitch.reason}.</span> : null}
            {p.killSwitch.at ? <span className="opacity-70"> Since {new Date(p.killSwitch.at).toLocaleString()}.</span> : null}
          </div>
        </div>
      )}

      {/* Headline KPIs */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatTile label="Governed actions" value={fmt(p.decisions.total)} icon={ScrollText} sub={`over ${d.window.days} days`} />
        <StatTile label="Blocked or held" value={pct(p.decisions.blockRatePct)} icon={Ban}
          tone={p.decisions.blockRatePct >= 15 ? "warn" : "default"}
          sub={`${fmt(p.decisions.blocked)} denied · ${fmt(p.decisions.review)} held for review`} />
        <StatTile label="Threats & injections" value={fmt(p.threats.total)} icon={ShieldAlert}
          tone={p.threats.total > 0 ? "warn" : "good"}
          sub={`${fmt(p.threats.injection)} injection · ${fmt(p.threats.mcp)} MCP`} />
        <StatTile label="Secrets caught" value={fmt(p.dlp.secrets)} icon={KeyRound}
          tone={p.dlp.secrets > 0 ? "warn" : "good"} sub="credentials / keys / tokens" />
        <StatTile label="PII detected" value={fmt(p.dlp.pii)} icon={Eye} sub="emails, cards, phone, SSN…" />
        <StatTile label="High-risk actions" value={fmt(p.risk.high)} icon={AlertTriangle}
          tone={p.risk.high > 0 ? "warn" : "good"} sub={`${fmt(p.risk.medium)} medium · ${fmt(p.risk.low)} low`} />
      </div>

      {/* Integrity + assurance */}
      <Card>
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
        <Card>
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
                    <div key={i} className="flex items-center justify-between px-3 py-2 text-sm">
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

      <div className="grid gap-4 lg:grid-cols-2">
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
      <div className="grid gap-4 lg:grid-cols-2">
        <RankTable title="Most-blocked tools" empty="No blocked actions this period."
          rows={d.topBlockedTools.map((t) => ({ label: t.tool, value: t.count }))} valueLabel="Blocked" />
        <Card>
          <CardHeader><CardTitle className="text-base">Highest-risk users</CardTitle>
            <CardDescription>Your own team members with the most blocked or high-risk actions.</CardDescription></CardHeader>
          <CardContent className="px-0 pb-0">
            {d.topRiskyUsers.length ? (
              <Table>
                <THead><TR><TH>User</TH><TH className="text-right">Blocked</TH><TH className="text-right">High-risk</TH><TH className="text-right">Actions</TH></TR></THead>
                <TBody>{d.topRiskyUsers.map((u, i) => (
                  <TR key={i}><TD className="font-medium">{u.user}</TD>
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
        <Card>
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

function RankTable({ title, rows, valueLabel, empty }: { title: string; rows: { label: string; value: number }[]; valueLabel: string; empty: string }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    <Card>
      <CardHeader><CardTitle className="text-base">{title}</CardTitle></CardHeader>
      <CardContent>
        {rows.length ? (
          <div className="space-y-2.5">
            {rows.map((r, i) => (
              <div key={i} className="flex items-center gap-3">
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
