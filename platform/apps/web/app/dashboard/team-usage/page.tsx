"use client";
import { useEffect, useMemo, useState } from "react";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Select } from "@/components/ui/select";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { TrendChart } from "@/components/charts/trend-chart";
import { DowHourHeatmap } from "@/components/charts/dow-hour-heatmap";
import { Activity, Users, Zap, AlertTriangle, CalendarClock } from "lucide-react";

type Member = { email: string; user: string; invocations: number; activeDays: number; lastUsed: string | null; daily: { date: string; value: number }[] };
type TeamUsage = {
  window: { days: number; members: number };
  totals: { events: number; activeUsers: number; members: number };
  daily: { date: string; value: number }[];
  heatmap: { dow: number; hour: number; value: number }[];
  byKind: { skill: number; mcp: number; subagent: number };
  byAsset: { kind: string; name: string; invocations: number; users: number }[];
  members: Member[];
};
type LedTeam = { id: string; name: string };

const nf = (n: any) => Number(n || 0).toLocaleString();
const dt = (s: string | null) => (s ? new Date(s).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "—");
const KIND_LABEL: Record<string, string> = { skill: "Skill", mcp: "Plugin/MCP", subagent: "Subagent" };

// Tiny inline bar sparkline for a member's daily activity over the window (zero-dependency SVG).
function Sparkline({ data }: { data: { date: string; value: number }[] }) {
  const vals = (data || []).map((d) => Number(d.value) || 0);
  if (!vals.length || vals.every((v) => v === 0)) return <span className="text-xs text-muted-foreground">—</span>;
  const max = Math.max(...vals, 1);
  const W = 88, H = 22, n = vals.length, bw = Math.max(1, (W - (n - 1)) / n);
  return (
    <svg width={W} height={H} role="img" aria-label="Daily activity" className="align-middle">
      {vals.map((v, i) => {
        const h = v > 0 ? Math.max(1.5, (v / max) * (H - 2)) : 0;
        return <rect key={i} x={i * (bw + 1)} y={H - h} width={bw} height={h} rx={1} fill="hsl(var(--primary))" opacity={v > 0 ? 0.85 : 0} />;
      })}
    </svg>
  );
}

export default function TeamUsagePage() {
  const [teams, setTeams] = useState<LedTeam[]>([]);
  const [team, setTeam] = useState<string>("all"); // "all" = every team the user leads
  const [days, setDays] = useState(30);
  const [data, setData] = useState<TeamUsage | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  useEffect(() => {
    apiJson<{ leadsTeamIds?: LedTeam[] }>("/auth/me")
      .then((me) => setTeams(me.leadsTeamIds || []))
      .catch((e) => setErr(e.message));
  }, []);

  useEffect(() => {
    setLoading(true); setErr("");
    apiJson<TeamUsage>(`/inventory/team-usage?team=${encodeURIComponent(team)}&days=${days}`)
      .then(setData)
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }, [team, days]);

  // Idle / light classifier — mirrors the org-wide engagement convention: a member is "light" if active on
  // ≤ ~10% of the window's days (capped at a week), "idle" if they ran nothing at all.
  const lightMax = useMemo(() => Math.min(Math.max(1, Math.round(days * 0.1)), 7), [days]);
  const classify = (m: Member) => (m.invocations === 0 ? "idle" : m.activeDays <= lightMax ? "light" : "active");
  const lowUsers = useMemo(() => (data?.members || []).filter((m) => classify(m) !== "active"), [data, lightMax]);
  const trend = useMemo(() => (data?.daily || []).map((d) => ({ label: d.date, value: d.value })), [data]);

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Activity}
        title="Team usage"
        description="How your team is using AI agents — when they're active, who's engaged, and who's barely started. Trends over the selected window; read-only."
        actions={
          <div className="flex items-center gap-2">
            {teams.length > 1 && (
              <Select value={team} onChange={(e) => setTeam(e.target.value)} className="h-9 w-52" aria-label="Team">
                <option value="all">All my teams</option>
                {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </Select>
            )}
            <Select value={String(days)} onChange={(e) => setDays(Number(e.target.value))} className="h-9 w-[130px]" aria-label="Window">
              {[7, 30, 90].map((d) => <option key={d} value={d}>Last {d} days</option>)}
            </Select>
          </div>
        }
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {loading ? (
        <div className="text-sm text-muted-foreground">Loading…</div>
      ) : teams.length === 0 ? (
        <Card><CardContent className="py-10 text-center text-sm text-muted-foreground">You don&apos;t lead any team yet. When an admin makes you a team lead, your team&apos;s usage shows up here.</CardContent></Card>
      ) : !data ? null : (
        <>
          {/* KPIs — the numbers a lead checks first. */}
          <div className="grid gap-4 sm:grid-cols-4">
            <StatTile label="Members" icon={Users} value={data.totals.members} sub={`${data.totals.activeUsers} active in ${days}d`} />
            <StatTile label="Active users" icon={Zap} value={data.totals.activeUsers} tone={data.totals.activeUsers < data.totals.members ? "warn" : "good"} sub={`of ${data.totals.members} members`} />
            <StatTile label="Invocations" icon={Activity} value={nf(data.totals.events)} sub={`${nf(data.byKind.skill)} skills · ${nf(data.byKind.mcp)} MCP · ${nf(data.byKind.subagent)} subagents`} />
            <StatTile label="Need a nudge" icon={AlertTriangle} value={lowUsers.length} tone={lowUsers.length > 0 ? "warn" : "good"} sub={lowUsers.length > 0 ? "idle or light users" : "everyone engaged"} />
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            {/* Daily trend */}
            <Card>
              <CardHeader><CardTitle className="text-base">Daily activity</CardTitle><CardDescription>Total invocations per day across {team === "all" ? "all your teams" : "the team"}.</CardDescription></CardHeader>
              <CardContent><TrendChart data={trend} format={(n) => nf(n)} /></CardContent>
            </Card>
            {/* Day × hour heatmap */}
            <Card>
              <CardHeader><CardTitle className="text-base flex items-center gap-2"><CalendarClock className="h-4 w-4 text-muted-foreground" /> When the team works</CardTitle><CardDescription>Activity by day of week and hour of day.</CardDescription></CardHeader>
              <CardContent><DowHourHeatmap data={data.heatmap} /></CardContent>
            </Card>
          </div>

          {/* Per-member — the heart of it. Idle/light rows are tinted + badged so a lead spots them instantly. */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Members</CardTitle>
              <CardDescription>Each member&apos;s activity over the last {days} days. <span className="text-amber-700">Idle</span> = ran nothing; <span className="text-amber-700">light</span> = active on ≤ {lightMax} day{lightMax === 1 ? "" : "s"}. Sorted by usage.</CardDescription>
            </CardHeader>
            <CardContent className="px-0">
              <Table>
                <THead><TR className="border-y bg-muted/30"><TH>Member</TH><TH className="text-right">Invocations</TH><TH className="text-right">Active days</TH><TH>Last active</TH><TH>Trend</TH><TH>Status</TH></TR></THead>
                <TBody>
                  {data.members.map((m) => {
                    const c = classify(m);
                    return (
                      <TR key={m.email} className={cn("transition-colors hover:bg-muted/40", c === "idle" && "bg-destructive/5", c === "light" && "bg-warning/5")}>
                        <TD className="font-medium">{m.user}{m.user !== m.email && <div className="text-xs font-normal text-muted-foreground">{m.email}</div>}</TD>
                        <TD className="text-right tabular-nums font-medium">{nf(m.invocations)}</TD>
                        <TD className="text-right tabular-nums">{m.activeDays}</TD>
                        <TD className="text-sm text-muted-foreground">{dt(m.lastUsed)}</TD>
                        <TD><Sparkline data={m.daily} /></TD>
                        <TD>
                          {c === "active" ? <Badge variant="success">active</Badge>
                            : c === "light" ? <Badge variant="warning">light</Badge>
                            : <Badge variant="destructive">idle</Badge>}
                        </TD>
                      </TR>
                    );
                  })}
                  {data.members.length === 0 && (
                    <TR><TD colSpan={6} className="py-10 text-center text-sm text-muted-foreground">No members in this team yet.</TD></TR>
                  )}
                </TBody>
              </Table>
            </CardContent>
          </Card>

          {/* Top assets */}
          {data.byAsset.length > 0 && (
            <Card>
              <CardHeader><CardTitle className="text-base">Top skills, plugins &amp; subagents</CardTitle><CardDescription>What the team runs most, this window.</CardDescription></CardHeader>
              <CardContent className="px-0">
                <Table>
                  <THead><TR className="border-y bg-muted/30"><TH>Kind</TH><TH>Name</TH><TH className="text-right">Runs</TH><TH className="text-right">Users</TH></TR></THead>
                  <TBody>
                    {data.byAsset.slice(0, 15).map((a, i) => (
                      <TR key={i} className="transition-colors hover:bg-muted/40">
                        <TD><Badge variant="muted">{KIND_LABEL[a.kind] || a.kind}</Badge></TD>
                        <TD className="max-w-[240px] truncate font-medium" title={a.name}>{a.name}</TD>
                        <TD className="text-right tabular-nums">{nf(a.invocations)}</TD>
                        <TD className="text-right tabular-nums">{nf(a.users)}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
