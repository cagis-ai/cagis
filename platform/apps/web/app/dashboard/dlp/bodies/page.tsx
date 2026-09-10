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
import { Dialog } from "@/components/ui/dialog";
import { PageHeader } from "@/components/ui/page-header";
import { RefreshCw, ChevronLeft, ChevronRight, ArrowLeft, FileSearch } from "lucide-react";

type Policy = { mode: string; form: string; retentionDays: number };
type Facets = { employees: string[]; surfaces: string[] };
type Data = { rows: any[]; total: number; page: number; pageSize: number; facets: Facets };
const EMPTY: Data = { rows: [], total: 0, page: 1, pageSize: 25, facets: { employees: [], surfaces: [] } };
const EMPTY_F = { from: "", to: "", employee: "", surface: "" };

export default function ForensicBodiesPage() {
  const [data, setData] = useState<Data>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [f, setF] = useState(EMPTY_F);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<any>(null);
  const [body, setBody] = useState<any>(null);
  const [bodyLoading, setBodyLoading] = useState(false);
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);

  function load() {
    setLoading(true); setErr("");
    const qs = new URLSearchParams({ page: String(page), pageSize: "25" });
    if (f.from) qs.set("from", new Date(f.from + "T00:00:00").toISOString());
    if (f.to) qs.set("to", new Date(f.to + "T23:59:59.999").toISOString());
    if (f.employee) qs.set("employee", f.employee);
    if (f.surface) qs.set("surface", f.surface);
    apiJson<Data>(`/audit-bodies?${qs.toString()}`).then((d) => setData({ ...EMPTY, ...d })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [page, f]);
  useEffect(() => { apiJson<Policy>("/forensics/policy").then(setPolicy).catch(() => {}); }, []);

  async function savePolicy(patch: Partial<Policy>) {
    setSavingPolicy(true);
    try { setPolicy(await apiJson<Policy>("/forensics/policy", { method: "PUT", body: JSON.stringify(patch) })); }
    catch (e: any) { setErr(e.message); } finally { setSavingPolicy(false); }
  }
  function set(k: string, v: string) { setPage(1); setF((p) => ({ ...p, [k]: v })); }
  async function openRow(r: any) {
    setSelected(r); setBody(null); setBodyLoading(true);
    try { setBody(await apiJson(`/audit-bodies/${r.id}`)); } catch (e: any) { setBody({ body: `(error: ${e.message})` }); } finally { setBodyLoading(false); }
  }
  const hasFilters = Object.values(f).some(Boolean);
  const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));

  return (
    <div className="space-y-6">
      <Link href="/dashboard/dlp" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft className="h-3.5 w-3.5" /> PII / DLP</Link>
      <PageHeader
        icon={FileSearch}
        title="Forensic review"
        description={<>Flagged LLM bodies, retained redacted &amp; encrypted — secrets are tokenized, PII masked. No live secrets are stored.</>}
        actions={<Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>}
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {policy && (
        <Card><CardContent className="py-4 flex flex-wrap items-end gap-4">
          <div className="space-y-1">
            <div className="text-sm font-medium">Retention policy</div>
            <p className="text-xs text-muted-foreground max-w-xl">
              <b>Flagged</b> keeps only bodies with a detected secret/PII. <b>All</b> keeps every prompt/response.
              Requires employees on <b>audit + forensics</b> with OTEL raw bodies flowing (otherwise nothing arrives to retain).
            </p>
          </div>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">Capture
            <Select value={policy.mode} disabled={savingPolicy} onChange={(e) => savePolicy({ mode: e.target.value })} className="h-9 w-[160px]">
              <option value="flagged">Flagged only</option>
              <option value="all">All bodies</option>
            </Select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">Retention (days)
            <Input type="number" min={1} max={365} defaultValue={policy.retentionDays} disabled={savingPolicy}
              onBlur={(e) => { const v = Number(e.target.value); if (v && v !== policy.retentionDays) savePolicy({ retentionDays: v }); }} className="h-9 w-[120px]" />
          </label>
          {policy.mode === "all" && <span className="text-xs text-amber-700 self-center">Storing every body — higher volume.</span>}
        </CardContent></Card>
      )}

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
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">Surface
          <Select value={f.surface} onChange={(e) => set("surface", e.target.value)} className="h-9 w-[160px]"><option value="">All</option>{data.facets.surfaces.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
        </label>
        {hasFilters && <Button variant="ghost" size="sm" onClick={() => { setPage(1); setF(EMPTY_F); }}>Clear</Button>}
      </div>

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : data.rows.length === 0 && !hasFilters ? (
            <div className="px-6 py-10">
              <div className="mx-auto max-w-xl space-y-4">
                <div className="flex items-center gap-2 font-medium"><FileSearch className="h-4 w-4 text-muted-foreground" /> No forensic bodies retained yet</div>
                <p className="text-sm text-muted-foreground">Forensic review stores <b>redacted, encrypted</b> copies of flagged LLM prompts/responses (secrets tokenized, PII masked). It stays empty until all three are true:</p>
                <ol className="space-y-2 text-sm">
                  <li><span className="font-medium">1. Forensics + Audit capabilities on</span> for the employees you want captured — set per user under <Link href="/dashboard/team" className="text-primary hover:underline">People</Link> (both default on).</li>
                  <li><span className="font-medium">2. Raw LLM bodies reach CAGIS</span> — agents must export OTLP raw bodies (<code className="rounded bg-secondary px-1 text-xs">OTEL_LOG_RAW_API_BODIES=1</code>), which the CAGIS plugin&apos;s telemetry sets up on install. Without it there is nothing to retain.</li>
                  <li><span className="font-medium">3. A detection fires</span> (secret/PII) while Capture is <b>Flagged</b> — or set Capture to <b>All bodies</b> above to retain every body (higher volume).</li>
                </ol>
                <p className="text-xs text-muted-foreground">Quickest way to confirm it works: set Capture to <b>All bodies</b> above, restart Claude Code (so it picks up the telemetry the plugin configured on install), run one agent session, then Refresh. No LLM gateway or routing required — bodies flow straight from the agent via OTLP.</p>
              </div>
            </div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>When</TH><TH>Employee</TH><TH>Surface</TH><TH>Detections</TH><TH>Form</TH><TH></TH></TR></THead>
              <TBody>
                {data.rows.map((r) => (
                  <TR key={r.id} onClick={() => openRow(r)} className="cursor-pointer hover:bg-secondary/50">
                    <TD className="text-muted-foreground whitespace-nowrap">{new Date(r.ts).toLocaleString()}</TD>
                    <TD>{r.userEmail || "—"}</TD>
                    <TD className="text-muted-foreground">{r.surface || "—"}</TD>
                    <TD>
                      <span className="flex flex-wrap gap-1">
                        {(r.detections || []).map((d: any, i: number) => (
                          <Badge key={i} variant={d.category === "secret" ? "destructive" : "muted"}>{d.detector}{d.count > 1 ? ` ×${d.count}` : ""}</Badge>
                        ))}
                      </span>
                    </TD>
                    <TD><Badge variant="primary">{r.form || "redacted"}</Badge></TD>
                    <TD className="text-right text-xs text-muted-foreground">view →</TD>
                  </TR>
                ))}
                {data.rows.length === 0 && <TR><TD colSpan={6} className="text-center text-muted-foreground py-8">No bodies match these filters.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>{data.total} body{data.total === 1 ? "" : "ies"}</span>
        <span className="flex items-center gap-3">
          <Button variant="outline" size="sm" disabled={data.page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}><ChevronLeft className="h-4 w-4" /> Prev</Button>
          Page {data.page} / {totalPages}
          <Button variant="outline" size="sm" disabled={data.page >= totalPages || loading} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight className="h-4 w-4" /></Button>
        </span>
      </div>

      <Dialog open={!!selected} onClose={() => setSelected(null)} title="Retained body" description={selected ? `${selected.surface} · ${new Date(selected.ts).toLocaleString()}` : ""} className="max-w-2xl">
        {selected && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div><div className="text-xs text-muted-foreground">Employee</div>{selected.userEmail || "—"}</div>
              <div><div className="text-xs text-muted-foreground">Form</div><Badge variant="primary">{selected.form || "redacted"}</Badge></div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground mb-1">Body (redacted — secrets tokenized, PII masked)</div>
              <div className="rounded-md border bg-secondary px-3 py-2 text-xs font-mono whitespace-pre-wrap break-words max-h-80 overflow-auto">
                {bodyLoading ? "Decrypting…" : (body?.body || "—")}
              </div>
              <p className="text-xs text-muted-foreground mt-1">Real values are recoverable only on the employee's machine via <code>cagis reveal</code> — never stored server-side.</p>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
