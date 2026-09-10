"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { PageHeader } from "@/components/ui/page-header";
import { RefreshCw, TrendingUp } from "lucide-react";

type Row = any;
type Data = { rows: Row[]; latest: Row | null };
const nf = (n: any) => Number(n || 0).toLocaleString();
const pct = (n: any) => `${Number(n || 0).toFixed(0)}%`;

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card><CardContent className="py-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-2xl font-bold tracking-tight">{value}</div>
      {sub && <div className="text-xs text-muted-foreground mt-0.5">{sub}</div>}
    </CardContent></Card>
  );
}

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

  return (
    <div className="space-y-6">
      <PageHeader
        icon={TrendingUp}
        title="Adoption"
        description="Org-wide Claude engagement & adoption (Enterprise Analytics) — active users, seat adoption, Cowork. Aggregate counts, no per-person data."
        actions={<><Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button></>}
      />

      <div className="rounded-md border bg-secondary/40 text-xs text-muted-foreground px-3 py-2">
        Configure the Analytics API key (claude.ai → Organization settings → API) under <Link href="/dashboard/connectors" className="underline">Connectors → Claude Enterprise analytics</Link>, then <b>Sync now</b>. Data starts 2026-01-01, finalized with a 3-day lag.
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {l && (
        <>
          <div className="text-xs text-muted-foreground">Latest finalized day · {new Date(l.date).toLocaleDateString()}</div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Tile label="Assigned seats" value={nf(l.assignedSeats)} sub={`${nf(l.pendingInvites)} pending invites`} />
            <Tile label="Daily active" value={nf(l.dau)} sub={`${pct(l.dailyAdoptionRate)} of seats`} />
            <Tile label="Weekly active" value={nf(l.wau)} sub={`${pct(l.weeklyAdoptionRate)} of seats`} />
            <Tile label="Monthly active" value={nf(l.mau)} sub={`${pct(l.monthlyAdoptionRate)} of seats`} />
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Tile label="Cowork — daily" value={nf(l.coworkDau)} />
            <Tile label="Cowork — weekly" value={nf(l.coworkWau)} />
            <Tile label="Cowork — monthly" value={nf(l.coworkMau)} />
          </div>
        </>
      )}

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>Date</TH><TH>Seats</TH><TH>DAU</TH><TH>WAU</TH><TH>MAU</TH><TH>Daily %</TH><TH>Weekly %</TH><TH>Monthly %</TH></TR></THead>
              <TBody>
                {data.rows.map((r) => (
                  <TR key={r.id}>
                    <TD className="text-muted-foreground whitespace-nowrap">{new Date(r.date).toLocaleDateString()}</TD>
                    <TD className="tabular-nums">{nf(r.assignedSeats)}</TD>
                    <TD className="tabular-nums">{nf(r.dau)}</TD>
                    <TD className="tabular-nums">{nf(r.wau)}</TD>
                    <TD className="tabular-nums">{nf(r.mau)}</TD>
                    <TD className="tabular-nums">{pct(r.dailyAdoptionRate)}</TD>
                    <TD className="tabular-nums">{pct(r.weeklyAdoptionRate)}</TD>
                    <TD className="tabular-nums">{pct(r.monthlyAdoptionRate)}</TD>
                  </TR>
                ))}
                {data.rows.length === 0 && <TR><TD colSpan={8} className="text-center text-muted-foreground py-8">No engagement data yet. Add the Enterprise analytics connector, then Sync now.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <div>
        <div className="text-sm font-medium mb-2">Per-employee activity <span className="text-xs font-normal text-muted-foreground">(last 7 days · only employees with Hosted AI enabled)</span></div>
        <Card><CardContent className="p-0">
          <Table>
            <THead><TR className="border-b"><TH>Date</TH><TH>Employee</TH><TH>Chat msgs</TH><TH>Convos</TH><TH>CC sessions</TH><TH>Commits</TH><TH>PRs</TH><TH>Cowork</TH><TH>Cost</TH></TR></THead>
            <TBody>
              {users.map((r) => (
                <TR key={r.id}>
                  <TD className="text-muted-foreground whitespace-nowrap">{new Date(r.date).toLocaleDateString()}</TD>
                  <TD>{r.actorEmail || "—"}</TD>
                  <TD className="tabular-nums">{nf(r.chatMessages)}</TD>
                  <TD className="tabular-nums">{nf(r.chatConversations)}</TD>
                  <TD className="tabular-nums">{nf(r.ccSessions)}</TD>
                  <TD className="tabular-nums">{nf(r.ccCommits)}</TD>
                  <TD className="tabular-nums">{nf(r.ccPullRequests)}</TD>
                  <TD className="tabular-nums">{nf(r.coworkActions)}</TD>
                  <TD className="tabular-nums">${Number(r.costUsd || 0).toFixed(2)}</TD>
                </TR>
              ))}
              {users.length === 0 && <TR><TD colSpan={9} className="text-center text-muted-foreground py-8">No per-employee activity. Enable Hosted AI for employees + Sync the Enterprise analytics connector.</TD></TR>}
            </TBody>
          </Table>
        </CardContent></Card>
      </div>

      {breakdowns?.configured && (
        <div className="grid md:grid-cols-3 gap-4">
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
        <div className="space-y-3">
          <div className="flex items-baseline justify-between">
            <div className="text-sm font-semibold">Skill &amp; plugin adoption <span className="font-normal text-muted-foreground">· first-party, from the CAGIS hooks — no Enterprise Analytics needed</span></div>
            <Link href="/dashboard/inventory" className="text-xs text-primary underline">Full usage & gaps →</Link>
          </div>
          {(firstParty.totals?.events ?? 0) === 0 ? (
            <Card><CardContent className="py-6 text-sm text-muted-foreground text-center">
              No first-party usage recorded in the last 30 days. It's captured by the CAGIS plugin (PostToolUse hook) — enable the <b>inventory</b> capability and update the plugin on the machines.
            </CardContent></Card>
          ) : (
            <>
              <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                {[["Invocations", firstParty.totals.events], ["Skills", firstParty.totals.skills], ["Plugins / MCP", firstParty.totals.mcp], ["Subagents", firstParty.totals.subagents], ["Active users", firstParty.totals.activeUsers]].map(([label, v]) => (
                  <Card key={label as string}><CardContent className="py-3"><div className="text-2xl font-bold tabular-nums">{nf(v)}</div><div className="text-xs text-muted-foreground">{label}</div></CardContent></Card>
                ))}
              </div>
              <div className="grid md:grid-cols-2 gap-4">
                <BreakdownCard title="Top skills" rows={(firstParty.byAsset || []).filter((a: any) => a.kind === "skill")} cols={["Skill", "Runs"]} render={(s: any) => [s.name, nf(s.invocations)]} />
                <BreakdownCard title="Top plugins (MCP)" rows={(firstParty.byAsset || []).filter((a: any) => a.kind === "mcp")} cols={["Plugin", "Runs"]} render={(s: any) => [s.name, nf(s.invocations)]} />
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function BreakdownCard({ title, rows, cols, render }: { title: string; rows: any[]; cols: string[]; render: (r: any) => any[] }) {
  return (
    <div>
      <div className="text-sm font-medium mb-2">{title}</div>
      <Card><CardContent className="p-0">
        <Table>
          <THead><TR className="border-b"><TH>{cols[0]}</TH><TH>{cols[1]}</TH></TR></THead>
          <TBody>
            {(rows || []).slice(0, 10).map((r, i) => { const c = render(r); return <TR key={i}><TD className="font-medium truncate max-w-[180px]" title={c[0]}>{c[0]}</TD><TD className="tabular-nums">{c[1]}</TD></TR>; })}
            {(!rows || rows.length === 0) && <TR><TD colSpan={2} className="text-center text-muted-foreground py-6 text-sm">None.</TD></TR>}
          </TBody>
        </Table>
      </CardContent></Card>
    </div>
  );
}
