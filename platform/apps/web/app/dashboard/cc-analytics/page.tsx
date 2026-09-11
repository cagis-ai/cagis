"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { BarChart3, RefreshCw, ChevronLeft, ChevronRight, Users, Activity, Code, GitPullRequest, DollarSign } from "lucide-react";

type Totals = { sessions: number; linesAdded: number; linesRemoved: number; commits: number; pullRequests: number; costUsd: number; developers: number };
type Data = { rows: any[]; total: number; page: number; pageSize: number; totals: Totals; facets: { employees: string[] } };
const Z: Totals = { sessions: 0, linesAdded: 0, linesRemoved: 0, commits: 0, pullRequests: 0, costUsd: 0, developers: 0 };
const EMPTY: Data = { rows: [], total: 0, page: 1, pageSize: 25, totals: Z, facets: { employees: [] } };
const EMPTY_F = { from: "", to: "", employee: "" };
const nf = (n: number) => (n || 0).toLocaleString();
const rate = (a: number, r: number) => (a + r > 0 ? Math.round((a / (a + r)) * 100) + "%" : "—");

export default function CcAnalyticsPage() {
  const [data, setData] = useState<Data>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [f, setF] = useState(EMPTY_F);
  const [page, setPage] = useState(1);

  function load() {
    setLoading(true); setErr("");
    const qs = new URLSearchParams({ page: String(page), pageSize: "25" });
    if (f.from) qs.set("from", new Date(f.from + "T00:00:00").toISOString());
    if (f.to) qs.set("to", new Date(f.to + "T23:59:59.999").toISOString());
    if (f.employee) qs.set("employee", f.employee);
    apiJson<Data>(`/connectors/cc-analytics?${qs.toString()}`).then((d) => setData({ ...EMPTY, ...d })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [page, f]);

  function set(k: string, v: string) { setPage(1); setF((p) => ({ ...p, [k]: v })); }
  const hasFilters = Object.values(f).some(Boolean);
  const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));
  const t = data.totals;

  return (
    <div className="space-y-6">
      <PageHeader
        icon={BarChart3}
        title="Claude Code analytics"
        description="Daily developer productivity from Claude Code — sessions, code changes, commits, tool acceptance & estimated cost."
        actions={<Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>}
      />

      <div className="rounded-lg border bg-muted/30 px-4 py-3 text-xs text-muted-foreground">
        Only employees with <b>Hosted AI</b> enabled are stored. Configure the Admin API key under <Link href="/dashboard/connectors" className="text-primary underline">Connectors → Claude Code analytics</Link>, then <b>Sync now</b>.
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {/* KPIs — the totals for the filtered range a productivity owner scans first. */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <StatTile label="Developers" icon={Users} value={nf(t.developers)} />
        <StatTile label="Sessions" icon={Activity} value={nf(t.sessions)} />
        <StatTile label="Lines of code" icon={Code} value={`+${nf(t.linesAdded)}`} sub={`−${nf(t.linesRemoved)} removed`} />
        <StatTile label="Commits / PRs" icon={GitPullRequest} value={`${nf(t.commits)} / ${nf(t.pullRequests)}`} />
        <StatTile label="Estimated cost" icon={DollarSign} value={`$${t.costUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`} sub="for the filtered range" />
      </div>

      {/* Daily activity — filter toolbar lives INSIDE the card header, directly above the table it scopes. */}
      <Card>
        <CardHeader className="gap-4">
          <div>
            <CardTitle className="text-base">Daily activity</CardTitle>
            <CardDescription>One row per developer per day — sessions, code changes, commits, tool acceptance and estimated cost.</CardDescription>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">From
              <Input type="date" value={f.from} onChange={(e) => set("from", e.target.value)} className="h-9 w-[150px]" />
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">To
              <Input type="date" value={f.to} onChange={(e) => set("to", e.target.value)} className="h-9 w-[150px]" />
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Employee
              <Select value={f.employee} onChange={(e) => set("employee", e.target.value)} className="h-9 w-[180px]"><option value="">All</option>{data.facets.employees.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
            </label>
            {hasFilters && <Button variant="ghost" size="sm" onClick={() => { setPage(1); setF(EMPTY_F); }} className="h-9">Clear</Button>}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-y bg-muted/30"><TH>Date</TH><TH>Employee</TH><TH className="text-right">Sessions</TH><TH className="text-right">Lines (+/−)</TH><TH className="text-right">Commits</TH><TH className="text-right">PRs</TH><TH className="text-right">Tool accept</TH><TH className="text-right">Cost</TH></TR></THead>
              <TBody>
                {data.rows.map((r) => (
                  <TR key={r.id} className="transition-colors hover:bg-muted/40">
                    <TD className="whitespace-nowrap text-muted-foreground">{new Date(r.date).toLocaleDateString()}</TD>
                    <TD>{r.actorEmail || "—"}</TD>
                    <TD className="text-right tabular-nums">{nf(r.numSessions)}</TD>
                    <TD className="text-right tabular-nums"><span className="text-success">+{nf(r.linesAdded)}</span> / <span className="text-destructive">−{nf(r.linesRemoved)}</span></TD>
                    <TD className="text-right tabular-nums">{nf(r.commits)}</TD>
                    <TD className="text-right tabular-nums">{nf(r.pullRequests)}</TD>
                    <TD className="text-right tabular-nums">{rate(r.toolAccepted, r.toolRejected)}</TD>
                    <TD className="text-right tabular-nums">${Number(r.costUsd || 0).toFixed(2)}</TD>
                  </TR>
                ))}
                {data.rows.length === 0 && <TR><TD colSpan={8} className="py-10 text-center text-sm text-muted-foreground">No Claude Code analytics yet. Add the connector, enable Hosted AI for employees, then Sync now.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>{data.total} row{data.total === 1 ? "" : "s"}</span>
        <span className="flex items-center gap-3">
          <Button variant="outline" size="sm" disabled={data.page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}><ChevronLeft className="h-4 w-4" /> Prev</Button>
          Page {data.page} / {totalPages}
          <Button variant="outline" size="sm" disabled={data.page >= totalPages || loading} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight className="h-4 w-4" /></Button>
        </span>
      </div>
    </div>
  );
}
