"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { RefreshCw, ChevronLeft, ChevronRight } from "lucide-react";

type Totals = { sessions: number; linesAdded: number; linesRemoved: number; commits: number; pullRequests: number; costUsd: number; developers: number };
type Data = { rows: any[]; total: number; page: number; pageSize: number; totals: Totals; facets: { employees: string[] } };
const Z: Totals = { sessions: 0, linesAdded: 0, linesRemoved: 0, commits: 0, pullRequests: 0, costUsd: 0, developers: 0 };
const EMPTY: Data = { rows: [], total: 0, page: 1, pageSize: 25, totals: Z, facets: { employees: [] } };
const EMPTY_F = { from: "", to: "", employee: "" };
const nf = (n: number) => (n || 0).toLocaleString();
const rate = (a: number, r: number) => (a + r > 0 ? Math.round((a / (a + r)) * 100) + "%" : "—");

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card><CardContent className="py-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-2xl font-bold tracking-tight">{value}</div>
      {sub && <div className="text-xs text-muted-foreground mt-0.5">{sub}</div>}
    </CardContent></Card>
  );
}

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
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Claude Code analytics</h1>
          <p className="text-muted-foreground">Daily developer productivity from Claude Code — sessions, code changes, commits, tool acceptance &amp; estimated cost.</p>
        </div>
        <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
      </div>

      <div className="rounded-md border bg-secondary/40 text-xs text-muted-foreground px-3 py-2">
        Only employees with <b>Hosted AI</b> enabled are stored. Configure the Admin API key under <Link href="/dashboard/connectors" className="underline">Connectors → Claude Code analytics</Link>, then <b>Sync now</b>.
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Tile label="Developers" value={nf(t.developers)} />
        <Tile label="Sessions" value={nf(t.sessions)} />
        <Tile label="Lines of code" value={`+${nf(t.linesAdded)}`} sub={`−${nf(t.linesRemoved)} removed`} />
        <Tile label="Commits / PRs" value={`${nf(t.commits)} / ${nf(t.pullRequests)}`} />
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Tile label="Estimated cost" value={`$${t.costUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`} sub="for the filtered range" />
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">From
          <Input type="date" value={f.from} onChange={(e) => set("from", e.target.value)} className="h-9 w-[150px]" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">To
          <Input type="date" value={f.to} onChange={(e) => set("to", e.target.value)} className="h-9 w-[150px]" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Employee
          <Select value={f.employee} onChange={(e) => set("employee", e.target.value)} className="h-9 w-[180px]"><option value="">All</option>{data.facets.employees.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
        </label>
        {hasFilters && <Button variant="ghost" size="sm" onClick={() => { setPage(1); setF(EMPTY_F); }}>Clear</Button>}
      </div>

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>Date</TH><TH>Employee</TH><TH>Sessions</TH><TH>Lines (+/−)</TH><TH>Commits</TH><TH>PRs</TH><TH>Tool accept</TH><TH>Cost</TH></TR></THead>
              <TBody>
                {data.rows.map((r) => (
                  <TR key={r.id}>
                    <TD className="text-muted-foreground whitespace-nowrap">{new Date(r.date).toLocaleDateString()}</TD>
                    <TD>{r.actorEmail || "—"}</TD>
                    <TD className="tabular-nums">{nf(r.numSessions)}</TD>
                    <TD className="tabular-nums"><span className="text-emerald-600">+{nf(r.linesAdded)}</span> / <span className="text-destructive">−{nf(r.linesRemoved)}</span></TD>
                    <TD className="tabular-nums">{nf(r.commits)}</TD>
                    <TD className="tabular-nums">{nf(r.pullRequests)}</TD>
                    <TD className="tabular-nums">{rate(r.toolAccepted, r.toolRejected)}</TD>
                    <TD className="tabular-nums">${Number(r.costUsd || 0).toFixed(2)}</TD>
                  </TR>
                ))}
                {data.rows.length === 0 && <TR><TD colSpan={8} className="text-center text-muted-foreground py-8">No Claude Code analytics yet. Add the connector, enable Hosted AI for employees, then Sync now.</TD></TR>}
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
