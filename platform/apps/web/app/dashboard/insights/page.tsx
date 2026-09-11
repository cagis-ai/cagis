"use client";
import { useCallback, useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { PageNav, type PageNavItem } from "@/components/ui/page-nav";
import { StatTile } from "@/components/ui/stat-tile";
import { CalendarHeatmap } from "@/components/charts/heatmap";
import { Donut } from "@/components/charts/donut";
import { StackedTrend } from "@/components/charts/stacked-trend";
import { TrendChart } from "@/components/charts/trend-chart";
import { Sparkles, RefreshCw, Loader2, ScrollText, Ban, ShieldAlert, KeyRound, AlertTriangle, DollarSign, ShieldCheck } from "lucide-react";

// Executive Insights — a viz-only, one-screen leadership summary of security posture + cost. Everything is
// read from data already served by the Overview / Usage pages (/security/analytics, /security/coverage,
// /usage/summary, /usage/timeseries) — no new API. Designed to be GLANCED at: hero numbers, a heatmap,
// donuts, trends and top-N bars — no filters, no raw-row tables.

const RANGES = [7, 30, 90];
const fmt = (n: number) => (n || 0).toLocaleString();
const pct = (n: number) => `${(n || 0).toFixed(n < 10 ? 1 : 0)}%`;
const usd = (n: number) => `$${(n || 0).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
const C = { success: "hsl(var(--success))", warning: "hsl(var(--warning))", destructive: "hsl(var(--destructive))", critical: "hsl(var(--critical))", muted: "hsl(var(--muted-foreground))" };

type Posture = {
  window: { days: number };
  posture: {
    decisions: { total: number; allowed: number; blocked: number; review: number; blockRatePct: number };
    risk: { low: number; medium: number; high: number };
    dlp: { total: number; secrets: number; pii: number };
    threats: { total: number; injection: number; mcp: number; bySeverity: Record<string, number> };
  };
  decisionsByDay: { day: string; allow: number; deny: number; ask: number }[];
  dlpByDay: { day: string; secret: number; pii: number }[];
  topBlockedTools: { tool: string; count: number }[];
  topRiskyUsers: { user: string; denies: number; high: number; total: number }[];
  topDetectors: { detector: string; category: string; count: number }[];
};
type Gate = { coveragePct: number; users: { active: number; governed: number; ungoverned: number } } | null;
type Usage = { summary: { costUsd: number }; timeseries: { day: string; costUsd: number }[] } | null;

// Compact horizontal bar list — magnitude ranking, single hue (primary), value direct-labelled.
function BarList({ rows, empty }: { rows: { label: string; value: number; hint?: string }[]; empty: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (!rows.length) return <div className="py-6 text-center text-sm text-muted-foreground">{empty}</div>;
  return (
    <ul className="space-y-2.5">
      {rows.map((r, i) => (
        <li key={i} className="flex items-center gap-3 text-sm">
          <span className="w-28 shrink-0 truncate font-medium" title={r.label}>{r.label}</span>
          <span className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
            <span className="block h-full rounded-full bg-primary" style={{ width: `${(r.value / max) * 100}%` }} />
          </span>
          <span className="w-12 shrink-0 text-right tabular-nums text-muted-foreground">{fmt(r.value)}</span>
        </li>
      ))}
    </ul>
  );
}

export default function InsightsPage() {
  const [days, setDays] = useState(30);
  const [d, setD] = useState<Posture | null>(null);
  const [gate, setGate] = useState<Gate>(null);
  const [usage, setUsage] = useState<Usage>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    setLoading(true); setErr("");
    try {
      const [p, g, us, ts] = await Promise.all([
        apiJson<Posture>(`/security/analytics?days=${days}`),
        apiJson<Gate>(`/security/coverage?days=${days}`).catch(() => null),
        apiJson<{ costUsd: number }>(`/usage/summary?days=${days}`).catch(() => null),
        apiJson<{ day: string; costUsd: number }[]>(`/usage/timeseries?days=${days}`).catch(() => null),
      ]);
      setD(p); setGate(g);
      setUsage(us ? { summary: us, timeseries: Array.isArray(ts) ? ts : [] } : null);
    } catch (e: any) { setErr(e.message || "Failed to load"); }
    finally { setLoading(false); }
  }, [days]);
  useEffect(() => { load(); }, [load]);

  if (loading && !d) return <div className="flex items-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading insights…</div>;
  if (err && !d) return <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>;
  if (!d) return null;

  const p = d.posture;
  const sev = p.threats.bySeverity || {};
  const riskTotal = p.risk.low + p.risk.medium + p.risk.high;
  const spendTrend = (usage?.timeseries || []).map((t) => ({ label: new Date(t.day).toLocaleDateString(undefined, { month: "numeric", day: "numeric" }), value: t.costUsd || 0 }));
  const navItems: PageNavItem[] = [
    { id: "activity-heatmap", label: "Activity heatmap" },
    { id: "breakdowns", label: "Breakdowns" },
    { id: "trends", label: "Trends" },
    { id: "rankings", label: "Rankings" },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <PageHeader icon={Sparkles} title="Insights" description="The one-screen executive picture — security posture and cost at a glance, over your chosen window." />
        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border border-border p-0.5">
            {RANGES.map((r) => (
              <button key={r} onClick={() => setDays(r)} className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${days === r ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>{r}d</button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={load} disabled={loading}><RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} /> Refresh</Button>
        </div>
      </div>

      <PageNav items={navItems} />

      {/* Hero numbers */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatTile label="Governed actions" icon={ScrollText} value={fmt(p.decisions.total)} sub={`over ${d.window.days} days`} />
        <StatTile label="Blocked or held" icon={Ban} tone={p.decisions.blockRatePct >= 15 ? "warn" : "default"} value={pct(p.decisions.blockRatePct)} sub={`${fmt(p.decisions.blocked)} denied`} />
        <StatTile label="Threats & injections" icon={ShieldAlert} tone={p.threats.total > 0 ? "warn" : "good"} value={fmt(p.threats.total)} sub={`${fmt(p.threats.injection)} inj · ${fmt(p.threats.mcp)} MCP`} />
        <StatTile label="Secrets caught" icon={KeyRound} tone={p.dlp.secrets > 0 ? "warn" : "good"} value={fmt(p.dlp.secrets)} sub={`${fmt(p.dlp.pii)} PII`} />
        {gate ? (
          <StatTile label="Gate coverage" icon={ShieldCheck} tone={gate.coveragePct >= 90 ? "good" : gate.coveragePct >= 60 ? "warn" : "warn"} value={pct(gate.coveragePct)} track={gate.coveragePct} sub={`${fmt(gate.users.ungoverned)} ungoverned`} />
        ) : (
          <StatTile label="High-risk actions" icon={AlertTriangle} tone={p.risk.high > 0 ? "warn" : "good"} value={fmt(p.risk.high)} sub={`${fmt(p.risk.medium)} medium`} />
        )}
        <StatTile label="Est. spend" icon={DollarSign} value={usage ? usd(usage.summary.costUsd) : "—"} sub={usage ? `over ${d.window.days} days` : "no cost data"} />
      </div>

      {/* Activity heatmap */}
      <Card id="activity-heatmap" className="scroll-mt-24">
        <CardHeader>
          <CardTitle className="text-base">Activity heatmap</CardTitle>
          <CardDescription>Governed agent actions per day — darker = busier. Hover a day for the count.</CardDescription>
        </CardHeader>
        <CardContent>
          <CalendarHeatmap unit="actions" weeks={Math.min(26, Math.max(5, Math.ceil((d.window.days || 30) / 7) + 1))}
            data={d.decisionsByDay.map((x) => ({ date: x.day, value: (x.allow || 0) + (x.deny || 0) + (x.ask || 0) }))} />
        </CardContent>
      </Card>

      {/* Donuts */}
      <div id="breakdowns" className="grid gap-4 md:grid-cols-3 scroll-mt-24">
        <Card>
          <CardHeader><CardTitle className="text-base">Decision mix</CardTitle><CardDescription>How gated actions resolved.</CardDescription></CardHeader>
          <CardContent><Donut size={104} centerValue={fmt(p.decisions.total)} centerLabel="actions" segments={[
            { label: "Allowed", value: p.decisions.allowed, color: C.success },
            { label: "Held", value: p.decisions.review, color: C.warning },
            { label: "Blocked", value: p.decisions.blocked, color: C.destructive },
          ]} /></CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Risk mix</CardTitle><CardDescription>Policy risk across gated actions.</CardDescription></CardHeader>
          <CardContent><Donut size={104} centerValue={fmt(riskTotal)} centerLabel="scored" segments={[
            { label: "Low", value: p.risk.low, color: C.muted },
            { label: "Medium", value: p.risk.medium, color: C.warning },
            { label: "High", value: p.risk.high, color: C.destructive },
          ]} /></CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Threat severity</CardTitle><CardDescription>Injection + MCP findings by severity.</CardDescription></CardHeader>
          <CardContent><Donut size={104} centerValue={fmt(p.threats.total)} centerLabel="findings" segments={[
            { label: "Critical", value: sev.critical || 0, color: C.critical },
            { label: "High", value: sev.high || 0, color: C.destructive },
            { label: "Medium", value: sev.medium || 0, color: C.warning },
            { label: "Low", value: sev.low || 0, color: C.muted },
          ]} /></CardContent>
        </Card>
      </div>

      {/* Trends */}
      <div id="trends" className="grid gap-4 lg:grid-cols-2 scroll-mt-24">
        <Card>
          <CardHeader><CardTitle className="text-base">Decisions over time</CardTitle><CardDescription>Allowed · held for review · blocked, per day.</CardDescription></CardHeader>
          <CardContent><StackedTrend data={d.decisionsByDay} format={fmt}
            series={[{ key: "allow", label: "Allowed", color: C.success }, { key: "ask", label: "Held", color: C.warning }, { key: "deny", label: "Blocked", color: C.destructive }]} /></CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">{usage ? "Spend over time" : "Data-loss detections"}</CardTitle>
            <CardDescription>{usage ? "Estimated token cost per day." : "Secrets & PII caught per day (metadata only)."}</CardDescription></CardHeader>
          <CardContent>
            {usage ? (
              <TrendChart data={spendTrend} format={(n) => `$${(n || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}`} />
            ) : (
              <StackedTrend data={d.dlpByDay} format={fmt} series={[{ key: "secret", label: "Secrets", color: C.destructive }, { key: "pii", label: "PII", color: C.warning }]} />
            )}
          </CardContent>
        </Card>
      </div>

      {/* Top-N rankings */}
      <div id="rankings" className="grid gap-4 md:grid-cols-3 scroll-mt-24">
        <Card>
          <CardHeader><CardTitle className="text-base">Most-blocked tools</CardTitle><CardDescription>Where denials concentrate.</CardDescription></CardHeader>
          <CardContent><BarList empty="No blocked actions this period." rows={(d.topBlockedTools || []).slice(0, 6).map((t) => ({ label: t.tool, value: t.count }))} /></CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Top detectors</CardTitle><CardDescription>Most-fired secret / PII detectors.</CardDescription></CardHeader>
          <CardContent><BarList empty="No detections this period." rows={(d.topDetectors || []).slice(0, 6).map((t) => ({ label: t.detector, value: t.count }))} /></CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Highest-risk users</CardTitle><CardDescription>Most blocked / high-risk actions.</CardDescription></CardHeader>
          <CardContent><BarList empty="No blocked or high-risk actions." rows={(d.topRiskyUsers || []).slice(0, 6).map((u) => ({ label: u.user, value: u.denies + u.high }))} /></CardContent>
        </Card>
      </div>
    </div>
  );
}
