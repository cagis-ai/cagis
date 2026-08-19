"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { RefreshCw, ChevronLeft, ChevronRight, ShieldAlert, Syringe, Plug } from "lucide-react";

type Facets = { kinds: string[]; severities: string[]; surfaces: string[]; employees: string[] };
type Summary = { injection: number; mcp: number; high: number };
type Data = { rows: any[]; total: number; page: number; pageSize: number; summary7d: Summary; facets: Facets };
const EMPTY: Data = { rows: [], total: 0, page: 1, pageSize: 25, summary7d: { injection: 0, mcp: 0, high: 0 }, facets: { kinds: [], severities: [], surfaces: [], employees: [] } };
const EMPTY_F = { from: "", to: "", employee: "", kind: "", severity: "", surface: "" };

const sevVariant = (s: string) => (s === "critical" || s === "high" ? "destructive" : s === "medium" ? "warning" : "muted");
const KIND_LABEL: Record<string, string> = { injection: "Prompt injection", mcp: "MCP threat", integrity: "Integrity drift" };

// A short, human detail line derived from the (metadata-only) finding meta.
function detailOf(r: any): string {
  const m = r.meta || {};
  if (r.ruleId === "mcp.typosquat" || r.ruleId === "mcp.typosquat_host") return `looks like “${m.suspected}”`;
  if (r.ruleId === "mcp.definition_drift") return "launch definition changed since last seen";
  if (r.ruleId === "mcp.hidden_instruction") return Array.isArray(m.rules) ? m.rules.join(", ") : "hidden instructions in config";
  if (r.ruleId === "mcp.suspicious_command") return "launch command pipes to a shell";
  if (r.ruleId === "mcp.insecure_transport") return "non-HTTPS transport";
  if (r.ruleId === "asset.content_drift") return `${m.type || "asset"} content changed since last seen`;
  return r.subject || "";
}

export default function ThreatsPage() {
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
    if (f.kind) qs.set("kind", f.kind);
    if (f.severity) qs.set("severity", f.severity);
    if (f.surface) qs.set("surface", f.surface);
    apiJson<Data>(`/security/findings?${qs.toString()}`).then((d) => setData({ ...EMPTY, ...d })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [page, f]);

  function set(k: string, v: string) { setPage(1); setF((p) => ({ ...p, [k]: v })); }
  const hasFilters = Object.values(f).some(Boolean);
  const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));
  const s = data.summary7d;

  return (
    <div className="space-y-6">
      <PageHeader
        icon={ShieldAlert}
        title="Threats"
        description="Prompt-injection / jailbreak detections and MCP server threats (typosquat, definition drift, poisoned config) — metadata only, never the matched content."
        actions={<Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>}
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <div className="grid gap-3 sm:grid-cols-3">
        <Card><CardContent className="flex items-center gap-3 p-4">
          <div className="grid h-9 w-9 place-items-center rounded-lg bg-primary/10 text-primary"><Syringe className="h-5 w-5" /></div>
          <div><div className="text-2xl font-bold tabular-nums">{s.injection}</div><div className="text-xs text-muted-foreground">Injection detections · 7d</div></div>
        </CardContent></Card>
        <Card><CardContent className="flex items-center gap-3 p-4">
          <div className="grid h-9 w-9 place-items-center rounded-lg bg-primary/10 text-primary"><Plug className="h-5 w-5" /></div>
          <div><div className="text-2xl font-bold tabular-nums">{s.mcp}</div><div className="text-xs text-muted-foreground">MCP threats · 7d</div></div>
        </CardContent></Card>
        <Card><CardContent className="flex items-center gap-3 p-4">
          <div className="grid h-9 w-9 place-items-center rounded-lg bg-destructive/10 text-destructive"><ShieldAlert className="h-5 w-5" /></div>
          <div><div className="text-2xl font-bold tabular-nums">{s.high}</div><div className="text-xs text-muted-foreground">High / critical · 7d</div></div>
        </CardContent></Card>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">From
          <Input type="date" value={f.from} onChange={(e) => set("from", e.target.value)} className="h-9 w-[150px]" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">To
          <Input type="date" value={f.to} onChange={(e) => set("to", e.target.value)} className="h-9 w-[150px]" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Kind
          <Select value={f.kind} onChange={(e) => set("kind", e.target.value)} className="h-9 w-[150px]"><option value="">All</option><option value="injection">Prompt injection</option><option value="mcp">MCP threat</option><option value="integrity">Integrity drift</option></Select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Severity
          <Select value={f.severity} onChange={(e) => set("severity", e.target.value)} className="h-9 w-[130px]"><option value="">All</option><option value="critical">Critical</option><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option></Select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Employee
          <Select value={f.employee} onChange={(e) => set("employee", e.target.value)} className="h-9 w-[160px]"><option value="">All</option>{data.facets.employees.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Surface
          <Select value={f.surface} onChange={(e) => set("surface", e.target.value)} className="h-9 w-[170px]"><option value="">All</option>{data.facets.surfaces.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
        </label>
        {hasFilters && <Button variant="ghost" size="sm" onClick={() => { setPage(1); setF(EMPTY_F); }}>Clear</Button>}
      </div>

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>When</TH><TH>Employee</TH><TH>Kind</TH><TH>Surface</TH><TH>Rule</TH><TH>Severity</TH><TH>Detail</TH></TR></THead>
              <TBody>
                {data.rows.map((r) => (
                  <TR key={r.id}>
                    <TD className="text-muted-foreground whitespace-nowrap">{new Date(r.ts).toLocaleString()}</TD>
                    <TD>{r.userEmail || "—"}</TD>
                    <TD><Badge variant={r.kind === "injection" ? "primary" : "warning"}>{KIND_LABEL[r.kind] || r.kind}</Badge></TD>
                    <TD className="text-muted-foreground font-mono text-xs">{r.surface || "—"}</TD>
                    <TD className="font-medium">{r.ruleId}</TD>
                    <TD><Badge variant={sevVariant(r.severity)}>{r.severity}</Badge></TD>
                    <TD className="text-muted-foreground max-w-[280px] truncate" title={detailOf(r)}>{detailOf(r) || "—"}</TD>
                  </TR>
                ))}
                {data.rows.length === 0 && <TR><TD colSpan={7} className="text-center text-muted-foreground py-8">No threats match these filters.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>{data.total} finding{data.total === 1 ? "" : "s"}</span>
        <span className="flex items-center gap-3">
          <Button variant="outline" size="sm" disabled={data.page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}><ChevronLeft className="h-4 w-4" /> Prev</Button>
          Page {data.page} / {totalPages}
          <Button variant="outline" size="sm" disabled={data.page >= totalPages || loading} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight className="h-4 w-4" /></Button>
        </span>
      </div>
    </div>
  );
}
