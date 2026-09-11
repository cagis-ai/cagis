"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { PageNav, type PageNavItem } from "@/components/ui/page-nav";
import { CalendarHeatmap } from "@/components/charts/heatmap";
import { RefreshCw, TrendingUp, Users, Activity, CalendarDays, CalendarRange, Sparkles } from "lucide-react";

type Row = any;
type Data = { rows: Row[]; latest: Row | null };
const nf = (n: any) => Number(n || 0).toLocaleString();
const pct = (n: any) => `${Number(n || 0).toFixed(0)}%`;

export default function AdoptionPage() {
  const [data, setData] = useState<Data>({ rows: [], latest: null });
  const [users, setUsers] = useState<any[]>([]);
  const [breakdowns, setBreakdowns] = useState<any>(null);
  const [firstParty, setFirstParty] = useState<any>(null); // first-party usage (CAGIS hooks), no Enterprise dep
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  function load() {
    setLoading(true); setErr("");
    apiJson<Data>("/connectors/engagement").then((d) => setData({ rows: d.rows || [], latest: d.latest || null })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
    apiJson<{ rows: any[] }>("/connectors/user-activity?pageSize=50").then((d) => setUsers(d.rows || [])).catch(() => {});
    apiJson<any>("/connectors/adoption-breakdowns").then(setBreakdowns).catch(() => {});
    // First-party skill/plugin adoption from CAGIS's own hooks — the reliable base that works on any plan,
    // shown when the Enterprise Analytics connector isn't configured (which supplies the breakdowns above).
    apiJson<any>("/inventory/usage?days=30").then(setFirstParty).catch(() => {});
  }
  useEffect(() => { load(); }, []);

  const l = data.latest;

  const navItems: PageNavItem[] = [
    ...(data.rows.length > 0 ? [{ id: "activity-heatmap", label: "Activity heatmap" }] : []),
    { id: "daily-engagement", label: "Daily engagement" },
    { id: "per-employee", label: "Per-employee" },
    ...(breakdowns?.configured ? [{ id: "breakdowns", label: "Breakdowns" }] : []),
    ...(breakdowns?.configured === false && firstParty ? [{ id: "skill-plugin-adoption", label: "Skill & plugin" }] : []),
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        icon={TrendingUp}
        title="Adoption"
        description="Org-wide Claude engagement & adoption (Enterprise Analytics) — active users, seat adoption, Cowork. Aggregate counts, no per-person data."
        actions={<><Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button></>}
      />

      <PageNav items={navItems} />

      <div className="rounded-lg border bg-secondary/40 px-3 py-2 text-xs text-muted-foreground">
        Configure the Analytics API key (claude.ai → Organization settings → API) under <Link href="/dashboard/connectors" className="underline">Connectors → Claude Enterprise analytics</Link>, then <b>Sync now</b>. Data starts 2026-01-01, finalized with a 3-day lag.
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {l && (
        <section className="space-y-4">
          <div className="text-xs text-muted-foreground">Latest finalized day · {new Date(l.date).toLocaleDateString()}</div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatTile label="Assigned seats" icon={Users} value={nf(l.assignedSeats)} sub={<>{nf(l.pendingInvites)} pending invites</>} />
            <StatTile label="Daily active" icon={Activity} value={nf(l.dau)} track={Number(l.dailyAdoptionRate || 0)} sub={<>{pct(l.dailyAdoptionRate)} of seats</>} />
            <StatTile label="Weekly active" icon={CalendarDays} value={nf(l.wau)} track={Number(l.weeklyAdoptionRate || 0)} sub={<>{pct(l.weeklyAdoptionRate)} of seats</>} />
            <StatTile label="Monthly active" icon={CalendarRange} value={nf(l.mau)} track={Number(l.monthlyAdoptionRate || 0)} sub={<>{pct(l.monthlyAdoptionRate)} of seats</>} />
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <StatTile label="Cowork — daily" icon={Sparkles} value={nf(l.coworkDau)} />
            <StatTile label="Cowork — weekly" icon={Sparkles} value={nf(l.coworkWau)} />
            <StatTile label="Cowork — monthly" icon={Sparkles} value={nf(l.coworkMau)} />
          </div>
        </section>
      )}

      {data.rows.length > 0 && (
        <Card id="activity-heatmap" className="scroll-mt-24">
          <CardHeader>
            <CardTitle className="text-base">Daily active — heatmap</CardTitle>
            <CardDescription>Daily active users per day — darker = more of the org active. Hover a day for the count.</CardDescription>
          </CardHeader>
          <CardContent>
            <CalendarHeatmap
              unit="active users"
              weeks={Math.min(26, Math.max(6, Math.ceil(data.rows.length / 7) + 1))}
              data={data.rows.map((r: any) => ({ date: r.date, value: Number(r.dau) || 0 }))}
            />
          </CardContent>
        </Card>
      )}

      <Card id="daily-engagement" className="scroll-mt-24">
        <CardHeader>
          <CardTitle className="text-base">Daily engagement</CardTitle>
          <CardDescription>Assigned seats and daily / weekly / monthly active users, per finalized day.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-y bg-muted/30"><TH>Date</TH><TH className="text-right">Seats</TH><TH className="text-right">DAU</TH><TH className="text-right">WAU</TH><TH className="text-right">MAU</TH><TH className="text-right">Daily %</TH><TH className="text-right">Weekly %</TH><TH className="text-right">Monthly %</TH></TR></THead>
              <TBody>
                {data.rows.map((r) => (
                  <TR key={r.id} className="transition-colors hover:bg-muted/40">
                    <TD className="whitespace-nowrap text-muted-foreground">{new Date(r.date).toLocaleDateString()}</TD>
                    <TD className="text-right tabular-nums">{nf(r.assignedSeats)}</TD>
                    <TD className="text-right tabular-nums">{nf(r.dau)}</TD>
                    <TD className="text-right tabular-nums">{nf(r.wau)}</TD>
                    <TD className="text-right tabular-nums">{nf(r.mau)}</TD>
                    <TD className="text-right tabular-nums text-muted-foreground">{pct(r.dailyAdoptionRate)}</TD>
                    <TD className="text-right tabular-nums text-muted-foreground">{pct(r.weeklyAdoptionRate)}</TD>
                    <TD className="text-right tabular-nums text-muted-foreground">{pct(r.monthlyAdoptionRate)}</TD>
                  </TR>
                ))}
                {data.rows.length === 0 && <TR><TD colSpan={8} className="py-10 text-center text-sm text-muted-foreground">No engagement data yet. Add the Enterprise analytics connector, then Sync now.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card id="per-employee" className="scroll-mt-24">
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Users className="h-4 w-4 text-muted-foreground" /> Per-employee activity</CardTitle>
          <CardDescription>Last 7 days · only employees with Hosted AI enabled.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <THead><TR className="border-y bg-muted/30"><TH>Date</TH><TH>Employee</TH><TH className="text-right">Chat msgs</TH><TH className="text-right">Convos</TH><TH className="text-right">CC sessions</TH><TH className="text-right">Commits</TH><TH className="text-right">PRs</TH><TH className="text-right">Cowork</TH><TH className="text-right">Cost</TH></TR></THead>
            <TBody>
              {users.map((r) => (
                <TR key={r.id} className="transition-colors hover:bg-muted/40">
                  <TD className="whitespace-nowrap text-muted-foreground">{new Date(r.date).toLocaleDateString()}</TD>
                  <TD className="font-medium">{r.actorEmail || "—"}</TD>
                  <TD className="text-right tabular-nums">{nf(r.chatMessages)}</TD>
                  <TD className="text-right tabular-nums">{nf(r.chatConversations)}</TD>
                  <TD className="text-right tabular-nums">{nf(r.ccSessions)}</TD>
                  <TD className="text-right tabular-nums">{nf(r.ccCommits)}</TD>
                  <TD className="text-right tabular-nums">{nf(r.ccPullRequests)}</TD>
                  <TD className="text-right tabular-nums">{nf(r.coworkActions)}</TD>
                  <TD className="text-right tabular-nums">${Number(r.costUsd || 0).toFixed(2)}</TD>
                </TR>
              ))}
              {users.length === 0 && <TR><TD colSpan={9} className="py-10 text-center text-sm text-muted-foreground">No per-employee activity. Enable Hosted AI for employees + Sync the Enterprise analytics connector.</TD></TR>}
            </TBody>
          </Table>
        </CardContent>
      </Card>

      {breakdowns?.configured && (
        <div id="breakdowns" className="scroll-mt-24 grid gap-4 md:grid-cols-3">
          <BreakdownCard title="Top skills" rows={breakdowns.skills} cols={["Skill", "Users"]} render={(s: any) => [s.name, nf(s.users)]} />
          <BreakdownCard title="Top connectors" rows={breakdowns.connectors} cols={["Connector", "Users"]} render={(s: any) => [s.name, nf(s.users)]} />
          <BreakdownCard title="Top chat projects" rows={breakdowns.projects} cols={["Project", "Msgs"]} render={(s: any) => [s.name, nf(s.messages)]} />
        </div>
      )}

      {/* First-party adoption from CAGIS's own hooks — shown ONLY once the breakdowns call has resolved and
          reports Enterprise Analytics is not configured, so skill/plugin adoption is visible on ANY plan.
          Gating on `configured === false` (not `!configured`) avoids flashing the fallback while breakdowns
          is still loading, and avoids mislabeling an Enterprise tenant if that call errors (breakdowns stays
          null → we simply don't render the "no Enterprise Analytics needed" section). */}
      {breakdowns?.configured === false && firstParty && (
        <Card id="skill-plugin-adoption" className="scroll-mt-24">
          <CardHeader>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <CardTitle className="text-base flex items-center gap-2"><Activity className="h-4 w-4 text-muted-foreground" /> Skill &amp; plugin adoption</CardTitle>
                <CardDescription>First-party, from the CAGIS hooks — no Enterprise Analytics needed.</CardDescription>
              </div>
              <Link href="/dashboard/inventory" className="text-xs text-primary underline">Full usage &amp; gaps →</Link>
            </div>
          </CardHeader>
          <CardContent className="space-y-5">
            {(firstParty.totals?.events ?? 0) === 0 ? (
              <p className="text-sm text-muted-foreground">
                No first-party usage recorded in the last 30 days. It&apos;s captured by the CAGIS plugin (PostToolUse hook) — enable the <b>inventory</b> capability and update the plugin on the machines.
              </p>
            ) : (
              <>
                {/* KPI strip — hairline-separated cells so the five metrics read as one banded unit. */}
                <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-5">
                  {[["Invocations", firstParty.totals.events], ["Skills", firstParty.totals.skills], ["Plugins / MCP", firstParty.totals.mcp], ["Subagents", firstParty.totals.subagents], ["Active users", firstParty.totals.activeUsers]].map(([label, v]) => (
                    <div key={label as string} className="bg-card px-4 py-3">
                      <div className="text-xl font-bold tabular-nums">{nf(v)}</div>
                      <div className="text-xs text-muted-foreground">{label}</div>
                    </div>
                  ))}
                </div>
                <div className="grid gap-6 lg:grid-cols-2">
                  <div className="min-w-0 space-y-2">
                    <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Top skills</div>
                    <Table>
                      <THead><TR className="border-y bg-muted/30"><TH>Skill</TH><TH className="text-right">Runs</TH></TR></THead>
                      <TBody>
                        {(firstParty.byAsset || []).filter((a: any) => a.kind === "skill").slice(0, 10).map((s: any, i: number) => (
                          <TR key={i} className="transition-colors hover:bg-muted/40">
                            <TD className="max-w-[220px] truncate font-medium" title={s.name}>{s.name}</TD>
                            <TD className="text-right tabular-nums text-muted-foreground">{nf(s.invocations)}</TD>
                          </TR>
                        ))}
                        {(firstParty.byAsset || []).filter((a: any) => a.kind === "skill").length === 0 && <TR><TD colSpan={2} className="py-10 text-center text-sm text-muted-foreground">None.</TD></TR>}
                      </TBody>
                    </Table>
                  </div>
                  <div className="min-w-0 space-y-2">
                    <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Top plugins (MCP)</div>
                    <Table>
                      <THead><TR className="border-y bg-muted/30"><TH>Plugin</TH><TH className="text-right">Runs</TH></TR></THead>
                      <TBody>
                        {(firstParty.byAsset || []).filter((a: any) => a.kind === "mcp").slice(0, 10).map((s: any, i: number) => (
                          <TR key={i} className="transition-colors hover:bg-muted/40">
                            <TD className="max-w-[220px] truncate font-medium" title={s.name}>{s.name}</TD>
                            <TD className="text-right tabular-nums text-muted-foreground">{nf(s.invocations)}</TD>
                          </TR>
                        ))}
                        {(firstParty.byAsset || []).filter((a: any) => a.kind === "mcp").length === 0 && <TR><TD colSpan={2} className="py-10 text-center text-sm text-muted-foreground">None.</TD></TR>}
                      </TBody>
                    </Table>
                  </div>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function BreakdownCard({ title, rows, cols, render }: { title: string; rows: any[]; cols: string[]; render: (r: any) => any[] }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent className="p-0">
        <Table>
          <THead><TR className="border-y bg-muted/30"><TH>{cols[0]}</TH><TH className="text-right">{cols[1]}</TH></TR></THead>
          <TBody>
            {(rows || []).slice(0, 10).map((r, i) => { const c = render(r); return (
              <TR key={i} className="transition-colors hover:bg-muted/40">
                <TD className="max-w-[180px] truncate font-medium" title={c[0]}>{c[0]}</TD>
                <TD className="text-right tabular-nums text-muted-foreground">{c[1]}</TD>
              </TR>
            ); })}
            {(!rows || rows.length === 0) && <TR><TD colSpan={2} className="py-10 text-center text-sm text-muted-foreground">None.</TD></TR>}
          </TBody>
        </Table>
      </CardContent>
    </Card>
  );
}
