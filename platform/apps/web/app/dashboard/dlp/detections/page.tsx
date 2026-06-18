"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { RefreshCw, ChevronLeft, ChevronRight, ArrowLeft } from "lucide-react";

type Facets = { employees: string[]; detectors: string[]; sources: string[]; actions: string[] };
type Data = { rows: any[]; total: number; page: number; pageSize: number; facets: Facets };
const EMPTY: Data = { rows: [], total: 0, page: 1, pageSize: 25, facets: { employees: [], detectors: [], sources: [], actions: [] } };
// Stored actions are present-tense (tokenize/mask/redact/block/log) from the output hook, plus
// escalated/logged from the policy + OTEL paths — accept both tenses.
const actionVariant = (a: string) => {
  switch (a) {
    case "block": case "blocked": return "destructive";
    case "escalated": return "warning";
    case "tokenize": case "tokenized": case "redact": case "redacted": case "mask": case "masked": return "primary";
    default: return "muted"; // log / logged / allow
  }
};
const EMPTY_F = { from: "", to: "", employee: "", detector: "", source: "", action: "", category: "" };

export default function DetectionsPage() {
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
    if (f.detector) qs.set("detector", f.detector);
    if (f.source) qs.set("source", f.source);
    if (f.action) qs.set("action", f.action);
    if (f.category) qs.set("category", f.category);
    apiJson<Data>(`/detections?${qs.toString()}`).then((d) => setData({ ...EMPTY, ...d })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [page, f]);

  function set(k: string, v: string) { setPage(1); setF((p) => ({ ...p, [k]: v })); }
  const hasFilters = Object.values(f).some(Boolean);
  const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <Link href="/dashboard/dlp" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft className="h-3.5 w-3.5" /> PII / DLP</Link>
          <h1 className="text-2xl font-bold tracking-tight">Detections</h1>
          <p className="text-muted-foreground">Every PII/secret detection across your agents — metadata only, never the matched value.</p>
        </div>
        <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">From
          <Input type="date" value={f.from} onChange={(e) => set("from", e.target.value)} className="h-9 w-[150px]" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">To
          <Input type="date" value={f.to} onChange={(e) => set("to", e.target.value)} className="h-9 w-[150px]" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Employee
          <Select value={f.employee} onChange={(e) => set("employee", e.target.value)} className="h-9 w-[160px]"><option value="">All</option>{data.facets.employees.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Type
          <Select value={f.category} onChange={(e) => set("category", e.target.value)} className="h-9 w-[120px]"><option value="">All</option><option value="secret">Secret</option><option value="pii">PII</option></Select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Detector
          <Select value={f.detector} onChange={(e) => set("detector", e.target.value)} className="h-9 w-[150px]"><option value="">All</option>{data.facets.detectors.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Action
          <Select value={f.action} onChange={(e) => set("action", e.target.value)} className="h-9 w-[140px]"><option value="">All</option>{data.facets.actions.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Source
          <Select value={f.source} onChange={(e) => set("source", e.target.value)} className="h-9 w-[150px]"><option value="">All</option>{data.facets.sources.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
        </label>
        {hasFilters && <Button variant="ghost" size="sm" onClick={() => { setPage(1); setF(EMPTY_F); }}>Clear</Button>}
      </div>

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>When</TH><TH>Employee</TH><TH>Source</TH><TH>Type</TH><TH>Detector</TH><TH>Count</TH><TH>Action</TH></TR></THead>
              <TBody>
                {data.rows.map((d) => (
                  <TR key={d.id}>
                    <TD className="text-muted-foreground whitespace-nowrap">{new Date(d.ts).toLocaleString()}</TD>
                    <TD>{d.userEmail || "—"}</TD>
                    <TD className="text-muted-foreground">{d.source || "—"}</TD>
                    <TD>{d.category ? <Badge variant={d.category === "secret" ? "destructive" : "muted"}>{d.category}</Badge> : "—"}</TD>
                    <TD className="font-medium">{d.detector}</TD>
                    <TD className="tabular-nums">{d.count}</TD>
                    <TD><Badge variant={actionVariant(d.action)}>{d.action || "logged"}</Badge></TD>
                  </TR>
                ))}
                {data.rows.length === 0 && <TR><TD colSpan={7} className="text-center text-muted-foreground py-8">No detections match these filters.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>{data.total} detection{data.total === 1 ? "" : "s"}</span>
        <span className="flex items-center gap-3">
          <Button variant="outline" size="sm" disabled={data.page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}><ChevronLeft className="h-4 w-4" /> Prev</Button>
          Page {data.page} / {totalPages}
          <Button variant="outline" size="sm" disabled={data.page >= totalPages || loading} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight className="h-4 w-4" /></Button>
        </span>
      </div>
    </div>
  );
}
