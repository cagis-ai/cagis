"use client";
import { cn } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { StatTile } from "@/components/ui/stat-tile";
import { TrendChart } from "@/components/charts/trend-chart";
import { RefreshCw, DollarSign, Users, ArrowDownToLine, ArrowUpFromLine, Info } from "lucide-react";

export type UsageData = {
  summary: { events: number; inputTokens: number; outputTokens: number; costUsd: number; byModel: Record<string, number> };
  timeseries: { day: string; costUsd: number; inputTokens: number; outputTokens: number; events: number }[];
  leaderboard: { userEmail: string | null; costUsd: number; events: number; inputTokens: number; outputTokens: number }[];
  budget: { enabled?: boolean; over?: boolean; orgSpendUsd?: number; orgLimitUsd?: number | null } | null;
  seats: { assigned: number; active: number; idle: number; utilizationPct: number; activeDays: number; idleDevelopers: string[] } | null;
  value: { hasData: boolean; acceptanceRate: number | null; costPerPr: number | null; costPerCommit: number | null; tokensPerSession: number | null; commits: number; pullRequests: number; developers: number } | null;
};

export const EMPTY_USAGE: UsageData = {
  summary: { events: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, byModel: {} },
  timeseries: [], leaderboard: [], budget: null, seats: null, value: null,
};

const RANGES = [7, 30, 90];
const fmt = (n: number) => (n || 0).toLocaleString();
const usd = (n: number) => `$${(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dayLabel = (s: string) => { const d = new Date(s); return isNaN(+d) ? s : `${d.getUTCMonth() + 1}/${d.getUTCDate()}`; };

export function UsageDashboard({
  data, days, onDays, onRefresh, loading, err,
}: {
  data: UsageData; days: number; onDays: (d: number) => void; onRefresh: () => void; loading: boolean; err?: string;
}) {
  const { summary, timeseries, leaderboard, budget, seats, value } = data;
  const models = Object.entries(summary.byModel || {}).sort((a, b) => b[1] - a[1]);
  const maxTok = models.length ? Math.max(...models.map((m) => m[1])) : 0;
  const maxSpend = leaderboard.length ? Math.max(...leaderboard.map((l) => l.costUsd)) : 0;

  const limit = budget?.orgLimitUsd ?? null;
  const windowSpend = summary.costUsd;            // spend over the selected 7/30/90d window (tile value)
  const monthSpend = budget?.orgSpendUsd ?? null; // calendar month-to-date — the correct budget-burn numerator
  const over = budget?.over === true;             // authoritative over-budget flag from the API
  const burnPct = limit != null && monthSpend != null ? (monthSpend / limit) * 100 : undefined;

  // Zero-fill the daily series across the window so missing days render as gaps, not collapsed adjacent bars.
  const byDayCost = new Map(timeseries.map((t) => [new Date(t.day).toISOString().slice(0, 10), t.costUsd]));
  const trendData = timeseries.length
    ? Array.from({ length: days }, (_, i) => {
        const d = new Date();
        d.setUTCDate(d.getUTCDate() - (days - 1 - i));
        const key = d.toISOString().slice(0, 10);
        return { label: dayLabel(key), value: byDayCost.get(key) || 0 };
      })
    : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Usage &amp; cost</h1>
          <p className="text-muted-foreground">Token spend, trend, and per-developer breakdown across your org's AI agents.</p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex w-fit gap-1 rounded-lg border p-1">
            {RANGES.map((r) => (
              <button key={r} onClick={() => onDays(r)} className={cn("rounded-md px-3 py-1 text-sm font-medium transition-colors", days === r ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary")}>{r}d</button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={onRefresh}><RefreshCw className="h-4 w-4" /> Refresh</Button>
        </div>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <StatTile label="Est. spend" icon={DollarSign} value={loading ? "…" : usd(windowSpend)}
          track={burnPct}
          tone={over ? "warn" : "default"}
          sub={limit != null ? `${Math.round(burnPct || 0)}% of ${usd(limit)} budget · month-to-date` : "no budget set"} />
        <StatTile label="Active developers" icon={Users} value={loading ? "…" : fmt(leaderboard.filter((l) => l.userEmail).length)} sub="with recorded usage" />
        <StatTile label="Input tokens" icon={ArrowDownToLine} value={loading ? "…" : fmt(summary.inputTokens)} />
        <StatTile label="Output tokens" icon={ArrowUpFromLine} value={loading ? "…" : fmt(summary.outputTokens)} />
      </div>

      <Card>
        <CardContent className="py-5">
          <div className="mb-4 text-sm font-semibold">Daily spend <span className="font-normal text-muted-foreground">· last {days} days</span></div>
          <TrendChart data={trendData} format={usd} />
        </CardContent>
      </Card>

      {value && value.hasData && (
        <Card>
          <CardContent className="py-5">
            <div className="mb-4 text-sm font-semibold">Value indicators <span className="font-normal text-muted-foreground">· directional, from Claude Code analytics</span></div>
            <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
              <div><div className="text-2xl font-bold tabular-nums">{value.acceptanceRate != null ? `${value.acceptanceRate}%` : "—"}</div><div className="text-xs text-muted-foreground">Suggestion acceptance</div></div>
              <div><div className="text-2xl font-bold tabular-nums">{value.costPerPr != null ? usd(value.costPerPr) : "—"}</div><div className="text-xs text-muted-foreground">Cost / merged PR</div></div>
              <div><div className="text-2xl font-bold tabular-nums">{value.costPerCommit != null ? usd(value.costPerCommit) : "—"}</div><div className="text-xs text-muted-foreground">Cost / commit</div></div>
              <div><div className="text-2xl font-bold tabular-nums">{value.tokensPerSession != null ? fmt(value.tokensPerSession) : "—"}</div><div className="text-xs text-muted-foreground">Tokens / session</div></div>
            </div>
            <p className="mt-4 text-xs text-muted-foreground">Directional signals, not a performance score — {fmt(value.pullRequests)} PRs / {fmt(value.commits)} commits from {fmt(value.developers)} developers this period. Gaming any single ratio is easy; read them together.</p>
          </CardContent>
        </Card>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card>
          <CardContent className="py-5">
            <div className="mb-4 text-sm font-semibold">Tokens by model</div>
            {models.length === 0 ? (
              <div className="flex items-start gap-3 text-sm text-muted-foreground">
                <Info className="h-4 w-4 mt-0.5 shrink-0" /> No usage recorded for this period.
              </div>
            ) : (
              <div className="space-y-3">
                {models.map(([model, tok]) => (
                  <div key={model} className="flex items-center gap-3 text-sm">
                    <span className="w-40 shrink-0 truncate font-medium" title={model}>{model}</span>
                    <div className="h-2 flex-1 rounded-full bg-secondary"><div className="h-2 rounded-full bg-primary" style={{ width: `${maxTok ? (tok / maxTok) * 100 : 0}%` }} /></div>
                    <span className="w-20 shrink-0 text-right tabular-nums text-muted-foreground">{fmt(tok)}</span>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardContent className="py-5">
            <div className="mb-4 text-sm font-semibold">Spend by developer</div>
            {leaderboard.length === 0 ? (
              <div className="flex items-start gap-3 text-sm text-muted-foreground">
                <Info className="h-4 w-4 mt-0.5 shrink-0" /> No per-developer usage yet. Route agent traffic through the Reins gateway to attribute cost.
              </div>
            ) : (
              <Table>
                <THead><TR className="border-b"><TH>Developer</TH><TH className="text-right">Cost</TH><TH className="w-1/3"></TH></TR></THead>
                <TBody>
                  {leaderboard.slice(0, 10).map((l) => (
                    <TR key={l.userEmail || "unknown"}>
                      <TD className="font-medium truncate max-w-[180px]" title={l.userEmail || "unattributed"}>{l.userEmail || <span className="text-muted-foreground italic">unattributed</span>}</TD>
                      <TD className="text-right tabular-nums">{usd(l.costUsd)}</TD>
                      <TD><div className="h-2 rounded-full bg-secondary"><div className="h-2 rounded-full bg-primary" style={{ width: `${maxSpend ? (l.costUsd / maxSpend) * 100 : 0}%` }} /></div></TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>

      {seats && seats.assigned > 0 && (
        <Card>
          <CardContent className="py-5">
            <div className="mb-4 text-sm font-semibold">Seat utilization <span className="font-normal text-muted-foreground">· provisioned agents active in last {seats.activeDays}d</span></div>
            <div className="grid grid-cols-3 gap-4">
              <div><div className="text-2xl font-bold tabular-nums">{fmt(seats.assigned)}</div><div className="text-xs text-muted-foreground">Provisioned</div></div>
              <div><div className="text-2xl font-bold tabular-nums text-emerald-600">{fmt(seats.active)}</div><div className="text-xs text-muted-foreground">Active</div></div>
              <div><div className="text-2xl font-bold tabular-nums text-destructive">{fmt(seats.idle)}</div><div className="text-xs text-muted-foreground">Idle</div></div>
            </div>
            <div className="mt-4">
              <div className="mb-1 text-xs text-muted-foreground">{seats.utilizationPct}% utilization</div>
              <div className="h-2 rounded-full bg-secondary"><div className="h-2 rounded-full bg-primary" style={{ width: `${seats.utilizationPct}%` }} /></div>
            </div>
            {seats.idle > 0 && (
              <p className="mt-3 text-xs text-muted-foreground">
                {seats.idle} provisioned agent{seats.idle === 1 ? "" : "s"} with no usage in {seats.activeDays}d — candidates to reclaim.
                {seats.idleDevelopers.length > 0 && <span className="text-foreground"> {seats.idleDevelopers.slice(0, 8).join(", ")}{seats.idle > 8 ? ` +${seats.idle - 8} more` : ""}.</span>}
              </p>
            )}
          </CardContent>
        </Card>
      )}

      <p className="text-xs text-muted-foreground">
        Per-developer figures are for cost attribution and enablement, not performance ranking. Cost is estimated from token
        counts at list prices (gateway calls priced authoritatively; CLI telemetry priced from the same table).
      </p>
    </div>
  );
}
