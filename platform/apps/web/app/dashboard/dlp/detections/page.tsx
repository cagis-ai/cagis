"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { Dialog } from "@/components/ui/dialog";
import { RefreshCw, ChevronLeft, ChevronRight, ArrowLeft, ScanSearch, ShieldCheck } from "lucide-react";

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
  const [detail, setDetail] = useState<any | null>(null); // row opened for masked-sample detail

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
      <Link href="/dashboard/dlp" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft className="h-3.5 w-3.5" /> PII / DLP</Link>
      <PageHeader
        icon={ScanSearch}
        title="Detections"
        description="Every PII/secret detection across your agents. Click a row to see the masked sample — redacted proof the detector caught a real value; the raw value is never stored."
        actions={<Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>}
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {/* Detection log — the filter toolbar lives INSIDE the card header, directly above the table it scopes. */}
      <Card>
        <CardHeader className="gap-4">
          <div>
            <CardTitle className="text-base">Detection log</CardTitle>
            <CardDescription>Every PII/secret match across your agents, newest first. Click a row for the masked sample — the raw value is never stored.</CardDescription>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">From
              <Input type="date" value={f.from} onChange={(e) => set("from", e.target.value)} className="h-9 w-[150px]" />
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">To
              <Input type="date" value={f.to} onChange={(e) => set("to", e.target.value)} className="h-9 w-[150px]" />
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Employee
              <Select value={f.employee} onChange={(e) => set("employee", e.target.value)} className="h-9 w-[160px]"><option value="">All</option>{data.facets.employees.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Type
              <Select value={f.category} onChange={(e) => set("category", e.target.value)} className="h-9 w-[120px]"><option value="">All</option><option value="secret">Secret</option><option value="pii">PII</option></Select>
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Detector
              <Select value={f.detector} onChange={(e) => set("detector", e.target.value)} className="h-9 w-[150px]"><option value="">All</option>{data.facets.detectors.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Action
              <Select value={f.action} onChange={(e) => set("action", e.target.value)} className="h-9 w-[140px]"><option value="">All</option>{data.facets.actions.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Source
              <Select value={f.source} onChange={(e) => set("source", e.target.value)} className="h-9 w-[150px]"><option value="">All</option>{data.facets.sources.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
            </label>
            {hasFilters && <Button variant="ghost" size="sm" onClick={() => { setPage(1); setF(EMPTY_F); }} className="h-9">Clear</Button>}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-y bg-muted/30"><TH>When</TH><TH>Employee</TH><TH>Source</TH><TH>Type</TH><TH>Detector</TH><TH className="text-right">Count</TH><TH>Action</TH><TH>Sample</TH></TR></THead>
              <TBody>
                {data.rows.map((d) => (
                  <TR
                    key={d.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`View masked sample for ${d.detector} detection`}
                    className="cursor-pointer transition-colors hover:bg-muted/40 focus:bg-muted/40 focus:outline-none"
                    onClick={() => setDetail(d)}
                    onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setDetail(d); } }}
                  >
                    <TD className="whitespace-nowrap text-muted-foreground">{new Date(d.ts).toLocaleString()}</TD>
                    <TD>{d.userEmail || "—"}</TD>
                    <TD className="text-muted-foreground">{d.source || "—"}</TD>
                    <TD>{d.category ? <Badge variant={d.category === "secret" ? "destructive" : "muted"}>{d.category}</Badge> : "—"}</TD>
                    <TD className="font-medium">{d.detector}</TD>
                    <TD className="text-right tabular-nums">{d.count}</TD>
                    <TD><Badge variant={actionVariant(d.action)}>{d.action || "logged"}</Badge></TD>
                    <TD className="max-w-[220px]">
                      {d.sample
                        ? <code className="block truncate text-xs text-muted-foreground">{d.sample}</code>
                        : <span className="text-xs text-muted-foreground/60">metadata only</span>}
                    </TD>
                  </TR>
                ))}
                {data.rows.length === 0 && <TR><TD colSpan={8} className="py-10 text-center text-sm text-muted-foreground">No detections match these filters.</TD></TR>}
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

      <Dialog
        open={!!detail}
        onClose={() => setDetail(null)}
        title="Detection detail"
        description="A redacted snapshot of what triggered this detection."
      >
        {detail && (
          <div className="space-y-4 text-sm">
            <dl className="grid grid-cols-3 gap-x-4 gap-y-2 rounded-lg border bg-muted/30 px-4 py-3">
              <dt className="text-muted-foreground">When</dt><dd className="col-span-2">{new Date(detail.ts).toLocaleString()}</dd>
              <dt className="text-muted-foreground">Employee</dt><dd className="col-span-2">{detail.userEmail || "—"}</dd>
              <dt className="text-muted-foreground">Source</dt><dd className="col-span-2">{detail.source || "—"}</dd>
              <dt className="text-muted-foreground">Detector</dt>
              <dd className="col-span-2 flex items-center gap-2">
                <span className="font-medium">{detail.detector}</span>
                {detail.category && <Badge variant={detail.category === "secret" ? "destructive" : "muted"}>{detail.category}</Badge>}
              </dd>
              <dt className="text-muted-foreground">Matches</dt><dd className="col-span-2 tabular-nums">{detail.count}</dd>
              <dt className="text-muted-foreground">Action</dt><dd className="col-span-2"><Badge variant={actionVariant(detail.action)}>{detail.action || "logged"}</Badge></dd>
            </dl>

            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">Masked sample</div>
              {detail.sample ? (
                <>
                  <pre className="rounded-md bg-muted px-3 py-2 text-xs whitespace-pre-wrap break-all font-mono">{detail.sample}</pre>
                  <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                    <ShieldCheck className="h-3.5 w-3.5 mt-0.5 shrink-0 text-success" />
                    Redacted before storage — secrets are tokenized (<code>CGS_…</code>) and PII masked. The raw value was never persisted.
                  </p>
                </>
              ) : (
                <p className="rounded-md bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
                  No sample for this detection — it was reported as <span className="font-medium">metadata only</span> by the agent hook
                  (detector + count), so the matched value never left the endpoint. Samples are captured on the governed-action and
                  OTEL body-audit paths.
                </p>
              )}
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
