"use client";
import { useState, useEffect } from "react";
import { cn } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select } from "@/components/ui/select";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { TrendChart } from "@/components/charts/trend-chart";
import { RefreshCw, DollarSign, Users, ArrowDownToLine, ArrowUpFromLine, Info, TrendingDown } from "lucide-react";

export type UsageData = {
  summary: { events: number; inputTokens: number; outputTokens: number; costUsd: number; savedUsd: number; byModel: Record<string, number> };
  timeseries: { day: string; costUsd: number; inputTokens: number; outputTokens: number; events: number }[];
  leaderboard: { userEmail: string | null; costUsd: number; events: number; inputTokens: number; outputTokens: number }[];
  budget: { enabled?: boolean; over?: boolean; orgSpendUsd?: number; orgLimitUsd?: number | null } | null;
  seats: {
    assigned: number; active: number; idle: number; light: number; utilizationPct: number;
    activeDays: number; lightMaxDays: number; idleDevelopers: string[];
    underutilized: { email: string; tier: "idle" | "light"; activeDays: number; events: number; costUsd: number; lastSeen: string | null }[];
  } | null;
  value: { hasData: boolean; acceptanceRate: number | null; costPerPr: number | null; costPerCommit: number | null; tokensPerSession: number | null; commits: number; pullRequests: number; developers: number } | null;
  roi: {
    suppressed?: boolean; developers?: number; kMin?: number;
    beforeAfter?: { adoptionDate: string; windowDays: number; before: RoiRatios; after: RoiRatios } | null;
    cohort?: { heavy: CohortSide; light: CohortSide } | null;
  } | null;
  engagement: {
    window: { days: number; lightMaxDays: number }; provisioned: number; suppressed?: boolean;
    counts: { idle: number; light: number; moderate: number; heavy: number };
    totals: { inputTokens: number; outputTokens: number; costUsd: number };
    users: { user: string; tier: "idle" | "light" | "moderate" | "heavy"; activeDays: number; events: number; inputTokens: number; outputTokens: number; cacheTokens: number; costUsd: number; lastActive: string | null }[];
  } | null;
};
type RoiRatios = { pullRequests: number; commits: number; acceptanceRate: number | null; costPerPr: number | null; costUsd: number; developers: number };
type CohortSide = { developers: number; prPerDev: number; commitPerDev: number; sessionsPerDev: number };

export const EMPTY_USAGE: UsageData = {
  summary: { events: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, savedUsd: 0, byModel: {} },
  timeseries: [], leaderboard: [], budget: null, seats: null, value: null, roi: null, engagement: null,
};

const TIER = {
  heavy: { label: "Heavy", variant: "success" as const },
  moderate: { label: "Moderate", variant: "muted" as const },
  light: { label: "Light", variant: "warning" as const },
  idle: { label: "Idle", variant: "destructive" as const },
};
const compactTok = (n: number) => { const v = n || 0; return v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(v); };
const ago = (s: string | null) => { if (!s) return "never"; const days = Math.floor((Date.now() - new Date(s).getTime()) / 86400000); return days <= 0 ? "today" : days === 1 ? "1d ago" : `${days}d ago`; };

const RANGES = [7, 30, 90];
const fmt = (n: number) => (n || 0).toLocaleString();
const usd = (n: number) => `$${(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dayLabel = (s: string) => { const d = new Date(s); return isNaN(+d) ? s : `${d.getUTCMonth() + 1}/${d.getUTCDate()}`; };

export function UsageDashboard({
  data, days, onDays, onRefresh, loading, err, adoptionDate, onAdoptionDate, teams, teamId, onTeam,
}: {
  data: UsageData; days: number; onDays: (d: number) => void; onRefresh: () => void; loading: boolean; err?: string;
  adoptionDate?: string; onAdoptionDate?: (d: string) => void;
  teams?: { id: string; name: string }[]; teamId?: string; onTeam?: (id: string) => void;
}) {
  const { summary, timeseries, leaderboard, budget, seats, value, roi, engagement } = data;
  // License $/seat/mo for the reclaim-savings estimate. Client-only (no schema): each org types its own
  // per-seat price; persisted in localStorage so it survives reloads.
  const [seatPrice, setSeatPrice] = useState<string>("");
  useEffect(() => { try { const v = localStorage.getItem("cagis.seatPrice"); if (v != null) setSeatPrice(v); } catch { /* SSR / privacy mode */ } }, []);
  useEffect(() => { try { localStorage.setItem("cagis.seatPrice", seatPrice); } catch { /* ignore */ } }, [seatPrice]);
  // Number.isFinite guards both NaN ("abc") and ±Infinity ("1e999", which a type=number input accepts
  // in exponential form) — otherwise the savings line would render "$∞/mo".
  const priceRaw = Number(seatPrice);
  const price = Number.isFinite(priceRaw) && priceRaw > 0 ? priceRaw : 0;
  const models = Object.entries(summary.byModel || {}).sort((a, b) => b[1] - a[1]);
  const maxTok = models.length ? Math.max(...models.map((m) => m[1])) : 0;
  const maxSpend = leaderboard.length ? Math.max(...leaderboard.map((l) => l.costUsd)) : 0;
  // On a team drill-down, the API returns an empty leaderboard when the team has <3 developers
  // (k-anonymity) — distinguish that from genuinely-no-usage so we don't say "route through gateway".
  const devSuppressed = !!teamId && leaderboard.length === 0 && summary.costUsd > 0;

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
      <PageHeader icon={DollarSign} title="Usage & cost" description="Token spend, trend, and per-developer breakdown across your org's AI agents." actions={
        <>
          {teams && teams.length > 0 && (
            <Select value={teamId || ""} onChange={(e) => onTeam?.(e.target.value)} className="w-40">
              <option value="">All teams</option>
              {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </Select>
          )}
          <div className="flex w-fit gap-1 rounded-lg border p-1">
            {RANGES.map((r) => (
              <button key={r} onClick={() => onDays(r)} className={cn("rounded-md px-3 py-1 text-sm font-medium transition-colors", days === r ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary")}>{r}d</button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={onRefresh}><RefreshCw className="h-4 w-4" /> Refresh</Button>
        </>
      } />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-5">
        <StatTile label="Est. spend" icon={DollarSign} value={loading ? "…" : usd(windowSpend)}
          track={burnPct}
          tone={over ? "warn" : "default"}
          sub={limit != null ? `${Math.round(burnPct || 0)}% of ${usd(limit)} budget · month-to-date` : "no budget set"} />
        <StatTile label="Spend saved" icon={TrendingDown} value={loading ? "…" : usd(summary.savedUsd || 0)}
          tone={(summary.savedUsd || 0) > 0 ? "good" : "default"}
          sub="via cost-optimization routing" />
        <StatTile label="Active developers" icon={Users} value={loading ? "…" : devSuppressed ? "—" : fmt(leaderboard.filter((l) => l.userEmail).length)} sub={devSuppressed ? "hidden — small team" : "with recorded usage"} />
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

      <Card>
        <CardContent className="py-5">
          <div className="mb-1 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="text-sm font-semibold">ROI <span className="font-normal text-muted-foreground">· before/after adoption + adopter cohort · directional</span></div>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              Adoption date
              <input type="date" value={adoptionDate || ""} onChange={(e) => onAdoptionDate?.(e.target.value)}
                className="rounded-md border bg-background px-2 py-1 text-sm text-foreground" />
            </label>
          </div>

          {roi?.suppressed ? (
            <div className="mt-3 flex items-start gap-3 text-sm text-muted-foreground"><Info className="h-4 w-4 mt-0.5 shrink-0" /> Hidden for privacy — fewer than {roi.kMin ?? 3} developers in scope.</div>
          ) : !roi || (!roi.beforeAfter && !roi.cohort) ? (
            <div className="mt-3 flex items-start gap-3 text-sm text-muted-foreground"><Info className="h-4 w-4 mt-0.5 shrink-0" /> {adoptionDate ? "No Claude Code analytics in this period." : "Pick an adoption date to compare before vs. after. The heavy-vs-light cohort appears once there's activity."}</div>
          ) : (
            <div className="mt-4 space-y-5">
              {roi.beforeAfter && (
                <div>
                  <div className="mb-2 text-xs font-medium text-muted-foreground">Before vs. after {roi.beforeAfter.adoptionDate} ({roi.beforeAfter.windowDays}d each side)</div>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[420px] text-sm">
                      <thead><tr className="border-b text-xs text-muted-foreground"><th className="py-1.5 text-left font-medium">Metric</th><th className="py-1.5 text-right font-medium">Before</th><th className="py-1.5 text-right font-medium">After</th><th className="py-1.5 text-right font-medium">Change</th></tr></thead>
                      <tbody>
                        {([
                          ["Merged PRs", roi.beforeAfter.before.pullRequests, roi.beforeAfter.after.pullRequests, "count"],
                          ["Commits", roi.beforeAfter.before.commits, roi.beforeAfter.after.commits, "count"],
                          ["Acceptance", roi.beforeAfter.before.acceptanceRate, roi.beforeAfter.after.acceptanceRate, "pct"],
                          ["Cost / PR", roi.beforeAfter.before.costPerPr, roi.beforeAfter.after.costPerPr, "usd"],
                        ] as [string, number | null, number | null, string][]).map(([label, b, a, kind]) => {
                          const delta = a != null && b != null && b !== 0 ? Math.round(((a - b) / Math.abs(b)) * 100) : null;
                          const good = kind === "usd" ? (delta ?? 0) < 0 : (delta ?? 0) > 0; // lower cost = good; more output/acceptance = good
                          const show = (v: number | null) => v == null ? "—" : kind === "usd" ? usd(v) : kind === "pct" ? `${v}%` : fmt(v);
                          return (
                            <tr key={label} className="border-b last:border-0">
                              <td className="py-1.5">{label}</td>
                              <td className="py-1.5 text-right tabular-nums text-muted-foreground">{show(b)}</td>
                              <td className="py-1.5 text-right tabular-nums">{show(a)}</td>
                              <td className={cn("py-1.5 text-right tabular-nums", delta == null ? "text-muted-foreground" : good ? "text-success" : "text-destructive")}>{delta == null ? "—" : `${delta > 0 ? "+" : ""}${delta}%`}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
              {roi.cohort && (
                <div>
                  <div className="mb-2 text-xs font-medium text-muted-foreground">Heavy vs. light adopters (split at median usage)</div>
                  <div className="grid grid-cols-2 gap-4">
                    {([["Heavy", roi.cohort.heavy], ["Light", roi.cohort.light]] as [string, CohortSide][]).map(([label, c]) => (
                      <div key={label} className="rounded-lg border p-3">
                        <div className="text-xs font-medium">{label} <span className="text-muted-foreground">· {fmt(c.developers)} devs</span></div>
                        <div className="mt-2 flex gap-4 text-sm">
                          <div><div className="font-bold tabular-nums">{c.prPerDev}</div><div className="text-xs text-muted-foreground">PRs/dev</div></div>
                          <div><div className="font-bold tabular-nums">{c.commitPerDev}</div><div className="text-xs text-muted-foreground">commits/dev</div></div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <p className="text-xs text-muted-foreground">All ROI figures are directional (from Claude Code analytics), not a causal proof. Before/after is time-confounded; the cohort compares heavy vs. light adopters, not users vs. non-users.</p>
            </div>
          )}
        </CardContent>
      </Card>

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
            {devSuppressed ? (
              <div className="flex items-start gap-3 text-sm text-muted-foreground">
                <Info className="h-4 w-4 mt-0.5 shrink-0" /> Per-developer breakdown hidden for privacy — this team has fewer than 3 developers.
              </div>
            ) : leaderboard.length === 0 ? (
              <div className="flex items-start gap-3 text-sm text-muted-foreground">
                <Info className="h-4 w-4 mt-0.5 shrink-0" /> No per-developer usage yet. Route agent traffic through the CAGIS gateway to attribute cost.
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
            <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-sm font-semibold">Seat right-sizing <span className="font-normal text-muted-foreground">· provisioned agents by activity in last {seats.activeDays}d</span></div>
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                License&nbsp;$/seat/mo
                <input type="number" min={0} step={1} inputMode="decimal" value={seatPrice} placeholder="e.g. 30"
                  onChange={(e) => setSeatPrice(e.target.value)}
                  className="w-24 rounded-md border bg-background px-2 py-1 text-right text-sm text-foreground tabular-nums" />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              <div><div className="text-2xl font-bold tabular-nums">{fmt(seats.assigned)}</div><div className="text-xs text-muted-foreground">Provisioned</div></div>
              <div><div className="text-2xl font-bold tabular-nums text-success">{fmt(seats.active)}</div><div className="text-xs text-muted-foreground">Active</div></div>
              <div><div className="text-2xl font-bold tabular-nums text-amber-600">{fmt(seats.light)}</div><div className="text-xs text-muted-foreground">Light · ≤{seats.lightMaxDays}d</div></div>
              <div><div className="text-2xl font-bold tabular-nums text-destructive">{fmt(seats.idle)}</div><div className="text-xs text-muted-foreground">Idle</div></div>
            </div>

            <div className="mt-4">
              <div className="mb-1 text-xs text-muted-foreground">{seats.utilizationPct}% utilization</div>
              <div className="h-2 rounded-full bg-secondary"><div className="h-2 rounded-full bg-primary" style={{ width: `${seats.utilizationPct}%` }} /></div>
            </div>

            {(seats.idle > 0 || seats.light > 0) && (
              <div className="mt-4 rounded-lg border bg-secondary/40 p-3">
                <div className="flex items-start gap-2 text-sm">
                  <TrendingDown className="mt-0.5 h-4 w-4 shrink-0 text-success" />
                  <div>
                    {price > 0 ? (
                      <>
                        <span className="font-semibold text-foreground">{usd(seats.idle * price)}/mo reclaimable now</span>
                        <span className="text-muted-foreground"> — {seats.idle} idle seat{seats.idle === 1 ? "" : "s"} with zero usage in {seats.activeDays}d.</span>
                        {seats.light > 0 && <span className="text-muted-foreground"> Up to <span className="font-medium text-foreground">{usd((seats.idle + seats.light) * price)}/mo</span> if you also cut {seats.light} light seat{seats.light === 1 ? "" : "s"}.</span>}
                      </>
                    ) : (
                      <span className="text-muted-foreground">{seats.idle + seats.light} seat{seats.idle + seats.light === 1 ? "" : "s"} ({seats.idle} idle, {seats.light} light) barely using their agent — enter your license $/seat above to estimate monthly savings.</span>
                    )}
                  </div>
                </div>
              </div>
            )}

            {(seats.underutilized ?? []).length > 0 && (
              <div className="mt-4 overflow-x-auto">
                <Table>
                  <THead><TR className="border-b"><TH>Developer</TH><TH>Status</TH><TH className="text-right">Active days</TH><TH className="text-right">Spend</TH><TH>Last seen</TH><TH>Recommendation</TH></TR></THead>
                  <TBody>
                    {(seats.underutilized ?? []).slice(0, 12).map((r) => (
                      <TR key={r.email}>
                        <TD className="max-w-[200px] truncate font-medium" title={r.email}>{r.email}</TD>
                        <TD><Badge variant={r.tier === "idle" ? "destructive" : "warning"}>{r.tier === "idle" ? "Idle" : "Light"}</Badge></TD>
                        <TD className="text-right tabular-nums">{fmt(r.activeDays)}</TD>
                        <TD className="text-right tabular-nums">{usd(r.costUsd)}</TD>
                        <TD className="whitespace-nowrap text-xs text-muted-foreground">{r.lastSeen ? new Date(r.lastSeen).toLocaleDateString() : "—"}</TD>
                        <TD className="text-xs text-muted-foreground">{r.tier === "idle" ? "Reclaim seat" : "Review · downgrade or reclaim"}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
                {(seats.underutilized ?? []).length > 12 && <p className="mt-2 text-xs text-muted-foreground">+{(seats.underutilized ?? []).length - 12} more underutilized seat{(seats.underutilized ?? []).length - 12 === 1 ? "" : "s"}.</p>}
              </div>
            )}

            <p className="mt-3 text-xs text-muted-foreground">
              &ldquo;Not using much&rdquo; = active on ≤{seats.lightMaxDays} day{seats.lightMaxDays === 1 ? "" : "s"} of the last {seats.activeDays} (light) or zero (idle). Reclaiming a seat stops its license cost; the estimate assumes your per-seat price. Review light seats before cutting — a quiet month can be PTO or ramp-up.
            </p>
          </CardContent>
        </Card>
      )}

      {/* User engagement — idle / light / moderate / heavy classification with per-user token + cost
          metrics. First-party (usage_events from OTLP + gateway), so it works on any plan. */}
      {engagement && engagement.provisioned > 0 && (
        <Card>
          <CardContent className="py-5 space-y-4">
            <div className="text-sm font-semibold">User engagement <span className="font-normal text-muted-foreground">· how much each person uses their agent, last {engagement.window.days}d</span></div>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <div><div className="text-2xl font-bold tabular-nums text-success">{fmt(engagement.counts.heavy)}</div><div className="text-xs text-muted-foreground">Heavy</div></div>
              <div><div className="text-2xl font-bold tabular-nums">{fmt(engagement.counts.moderate)}</div><div className="text-xs text-muted-foreground">Moderate</div></div>
              <div><div className="text-2xl font-bold tabular-nums text-amber-600">{fmt(engagement.counts.light)}</div><div className="text-xs text-muted-foreground">Light · ≤{engagement.window.lightMaxDays}d</div></div>
              <div><div className="text-2xl font-bold tabular-nums text-destructive">{fmt(engagement.counts.idle)}</div><div className="text-xs text-muted-foreground">Idle</div></div>
            </div>
            {engagement.suppressed ? (
              <p className="text-sm text-muted-foreground">Per-person breakdown is hidden for this team (below the k-anonymity minimum). Tier counts above still apply.</p>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <THead><TR className="border-b"><TH>User</TH><TH>Tier</TH><TH className="text-right">Active days</TH><TH className="text-right">In tokens</TH><TH className="text-right">Out tokens</TH><TH className="text-right">Cost</TH><TH>Last active</TH></TR></THead>
                  <TBody>
                    {engagement.users.slice(0, 20).map((u, i) => (
                      <TR key={i}>
                        <TD className="max-w-[200px] truncate font-medium" title={u.user}>{u.user}</TD>
                        <TD><Badge variant={TIER[u.tier].variant}>{TIER[u.tier].label}</Badge></TD>
                        <TD className="text-right tabular-nums">{fmt(u.activeDays)}</TD>
                        <TD className="text-right tabular-nums">{compactTok(u.inputTokens)}</TD>
                        <TD className="text-right tabular-nums">{compactTok(u.outputTokens)}</TD>
                        <TD className="text-right tabular-nums">{usd(u.costUsd)}</TD>
                        <TD className="whitespace-nowrap text-xs text-muted-foreground">{ago(u.lastActive)}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
                {engagement.users.length > 20 && <p className="mt-2 text-xs text-muted-foreground">+{engagement.users.length - 20} more.</p>}
              </div>
            )}
            <p className="text-xs text-muted-foreground">Heavy = top quartile of active users by token volume. Per-user tokens come from first-party telemetry (any plan); cost from priced gateway + CLI calls. For enablement, not performance ranking.</p>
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
