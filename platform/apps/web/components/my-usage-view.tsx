"use client";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { TrendChart } from "@/components/charts/trend-chart";
import { RefreshCw, DollarSign, ArrowDownToLine, ArrowUpFromLine, Activity, ShieldCheck, Info } from "lucide-react";

export type Me = {
  summary: { events: number; inputTokens: number; outputTokens: number; costUsd: number; byModel: Record<string, number> };
  timeseries: { day: string; costUsd: number; inputTokens: number; outputTokens: number; events: number }[];
};
export const EMPTY_ME: Me = { summary: { events: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, byModel: {} }, timeseries: [] };
const RANGES = [7, 30, 90];
const fmt = (n: number) => (n || 0).toLocaleString();
const usd = (n: number) => `$${(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dayLabel = (s: string) => { const d = new Date(s); return isNaN(+d) ? s : `${d.getUTCMonth() + 1}/${d.getUTCDate()}`; };

// A developer's own usage — self-view (transparency). Presentational; the page fetches /usage/me.
export function MyUsageView({ data, days, onDays, onRefresh, loading, err }: { data: Me; days: number; onDays: (d: number) => void; onRefresh: () => void; loading: boolean; err?: string }) {
  const models = Object.entries(data.summary.byModel || {}).sort((a, b) => b[1] - a[1]);
  const maxTok = models.length ? Math.max(...models.map((m) => m[1])) : 0;
  const byDay = new Map(data.timeseries.map((t) => [new Date(t.day).toISOString().slice(0, 10), t.costUsd]));
  const trend = data.timeseries.length
    ? Array.from({ length: days }, (_, i) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - (days - 1 - i)); const k = d.toISOString().slice(0, 10); return { label: dayLabel(k), value: byDay.get(k) || 0 }; })
    : [];

  return (
    <div className="space-y-6">
      <PageHeader icon={Activity} title="My usage" description="Your own AI-agent token usage and estimated cost." actions={
        <>
          <div className="flex w-fit gap-1 rounded-lg border p-1">
            {RANGES.map((r) => (
              <button key={r} onClick={() => onDays(r)} className={cn("rounded-md px-3 py-1 text-sm font-medium transition-colors", days === r ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary")}>{r}d</button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={onRefresh}><RefreshCw className="h-4 w-4" /> Refresh</Button>
        </>
      } />

      <div className="flex items-start gap-3 rounded-md border bg-secondary/40 px-4 py-3 text-sm text-muted-foreground">
        <ShieldCheck className="h-4 w-4 mt-0.5 shrink-0 text-primary" />
        <div>Your organization's admins (and your team lead) can see your individual usage for cost management and enablement — <span className="text-foreground font-medium">not for performance ranking</span>. This page shows you exactly what they see about you.</div>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <StatTile label="My est. spend" icon={DollarSign} value={loading ? "…" : usd(data.summary.costUsd)} />
        <StatTile label="Events" icon={Activity} value={loading ? "…" : fmt(data.summary.events)} />
        <StatTile label="Input tokens" icon={ArrowDownToLine} value={loading ? "…" : fmt(data.summary.inputTokens)} />
        <StatTile label="Output tokens" icon={ArrowUpFromLine} value={loading ? "…" : fmt(data.summary.outputTokens)} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">My daily spend</CardTitle>
          <CardDescription>Estimated cost over the last {days} days.</CardDescription>
        </CardHeader>
        <CardContent>
          <TrendChart data={trend} format={usd} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">My tokens by model</CardTitle>
          <CardDescription>Which models your agent used this period, by token volume.</CardDescription>
        </CardHeader>
        <CardContent>
          {models.length === 0 ? (
            <div className="flex items-start gap-3 text-sm text-muted-foreground"><Info className="h-4 w-4 mt-0.5 shrink-0" /> No usage recorded for this period.</div>
          ) : (
            <div className="space-y-3">
              {models.map(([model, tok]) => (
                <div key={model} className="flex items-center gap-3 text-sm">
                  <span className="w-40 shrink-0 truncate font-medium" title={model}>{model}</span>
                  <div className="h-2 flex-1 rounded-full bg-muted"><div className="h-2 rounded-full bg-primary" style={{ width: `${maxTok ? (tok / maxTok) * 100 : 0}%` }} /></div>
                  <span className="w-20 shrink-0 text-right tabular-nums text-muted-foreground">{fmt(tok)}</span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
