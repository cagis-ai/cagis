"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { RefreshCw, ChevronLeft, ChevronRight } from "lucide-react";

const statusVariant = (s: string) =>
  s === "allow" ? "success" : s === "deny" ? "destructive" : s === "pending" ? "warning" : "muted";

const Field = ({ label, value }: { label: string; value: any }) => (
  <div><div className="text-xs text-muted-foreground">{label}</div><div className="text-sm">{value || "—"}</div></div>
);
const Block = ({ label, value, mono }: { label: string; value: any; mono?: boolean }) => (
  <div>
    <div className="text-xs text-muted-foreground mb-1">{label}</div>
    <div className={cn("rounded-md border bg-secondary px-3 py-2 text-sm whitespace-pre-wrap break-words max-h-48 overflow-auto", mono && "font-mono text-xs")}>{value || "—"}</div>
  </div>
);

// Who/what made the decision.
function decidedBadge(r: any) {
  if (r.status === "pending") return <Badge variant="warning">awaiting</Badge>;
  if (r.decidedBy === "policy") return <Badge variant="primary">auto</Badge>;
  if (r.decidedBy === "timeout") return <Badge variant="muted">timeout</Badge>;
  return <Badge variant="success">{r.decidedBy || "human"}</Badge>;
}

type Data = { rows: any[]; total: number; page: number; pageSize: number; counts: { all: number; auto: number; escalated: number } };
const EMPTY: Data = { rows: [], total: 0, page: 1, pageSize: 25, counts: { all: 0, auto: 0, escalated: 0 } };

export default function AuditPage() {
  const [data, setData] = useState<Data>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [filter, setFilter] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [employee, setEmployee] = useState("");
  const [employees, setEmployees] = useState<any[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [qInput, setQInput] = useState(""); // what's typed in the search box
  const [q, setQ] = useState("");           // debounced value actually sent to the API
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<any>(null);

  // Debounce the Action-text search so we don't fire a request per keystroke. Committing a new
  // query resets to page 1. Setting state to an unchanged value is a no-op (no extra load).
  useEffect(() => {
    const t = setTimeout(() => { setQ(qInput.trim()); setPage(1); }, 350);
    return () => clearTimeout(t);
  }, [qInput]);

  // The employee filter + column are admin-only. GET /users is admin-scoped (403 for members), so a
  // successful load doubles as "this viewer is an org admin" and provides the dropdown options.
  useEffect(() => {
    apiJson("/users")
      .then((rows: any[]) => { setEmployees(Array.isArray(rows) ? rows : []); setIsAdmin(true); })
      .catch(() => setIsAdmin(false));
  }, []);

  function load() {
    setLoading(true);
    setErr("");
    const qs = new URLSearchParams({ decided: filter, page: String(page), pageSize: "25" });
    if (from) qs.set("from", new Date(from + "T00:00:00").toISOString());
    if (to) qs.set("to", new Date(to + "T23:59:59.999").toISOString());
    if (employee) qs.set("employee", employee);
    if (q) qs.set("q", q);
    apiJson(`/approvals?${qs.toString()}`).then(setData).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [filter, from, to, employee, q, page]);

  async function decide(id: string, decision: string) {
    try { await apiJson(`/approvals/${id}/decide`, { method: "POST", body: JSON.stringify({ decision }) }); setSelected(null); load(); }
    catch (e: any) { alert(e.message); }
  }

  const FILTERS = [
    { key: "all", label: "All", n: data.counts.all },
    { key: "escalated", label: "Escalated / human", n: data.counts.escalated },
    { key: "auto", label: "Auto-decided", n: data.counts.auto },
  ];
  const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Audit</h1>
          <p className="text-muted-foreground">Every decision — auto (by policy), human, or timeout.</p>
        </div>
        <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
      </div>

      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex w-fit gap-1 rounded-lg border p-1">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              onClick={() => { setFilter(f.key); setPage(1); }}
              className={cn(
                "rounded-md px-3 py-1 text-sm font-medium transition-colors",
                filter === f.key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary",
              )}
            >
              {f.label} <span className="opacity-60">{f.n}</span>
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">Action
            <Input type="search" value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder="Search action text…" className="h-9 w-[200px]" />
          </label>
          {isAdmin && (
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">Employee
              <Select value={employee} onChange={(e) => { setEmployee(e.target.value); setPage(1); }} className="h-9 w-[200px]">
                <option value="">All employees</option>
                {employees.map((u) => (
                  <option key={u.id} value={u.id}>{u.username}{u.email ? ` (${u.email})` : ""}</option>
                ))}
              </Select>
            </label>
          )}
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">From
            <Input type="date" value={from} onChange={(e) => { setFrom(e.target.value); setPage(1); }} className="h-9 w-[150px]" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">To
            <Input type="date" value={to} onChange={(e) => { setTo(e.target.value); setPage(1); }} className="h-9 w-[150px]" />
          </label>
          {(from || to || employee || qInput) && <Button variant="ghost" size="sm" onClick={() => { setFrom(""); setTo(""); setEmployee(""); setQInput(""); setQ(""); setPage(1); }}>Clear</Button>}
        </div>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>When</TH>{isAdmin && <TH>Employee</TH>}<TH>Tool</TH><TH>Action</TH><TH>Risk</TH><TH>Decision</TH><TH>By</TH><TH>Why</TH><TH></TH></TR></THead>
              <TBody>
                {data.rows.map((r) => (
                  <TR key={r.id} onClick={() => setSelected(r)} className="cursor-pointer hover:bg-secondary/50">
                    <TD className="text-muted-foreground whitespace-nowrap">{new Date(r.createdAt).toLocaleString()}</TD>
                    {isAdmin && <TD className="max-w-[160px] truncate" title={r.userEmail || r.userName || ""}>{r.userName || r.userEmail || "—"}</TD>}
                    <TD className="font-medium">{r.toolName || "—"}</TD>
                    <TD className="max-w-[200px] truncate text-muted-foreground" title={r.subject || ""}>{r.subject || r.summary || "—"}</TD>
                    <TD>{r.risk ? <Badge variant={r.risk === "high" ? "destructive" : r.risk === "medium" ? "warning" : "muted"}>{r.risk}</Badge> : "—"}</TD>
                    <TD><Badge variant={statusVariant(r.status)}>{r.status}</Badge></TD>
                    <TD>{decidedBadge(r)}</TD>
                    <TD className="max-w-[170px] truncate text-xs text-muted-foreground" title={r.reason || ""}>{r.reason || "—"}</TD>
                    <TD className="text-right">
                      {r.status === "pending" && (
                        <span className="flex gap-1 justify-end" onClick={(e) => e.stopPropagation()}>
                          <Button size="sm" onClick={() => decide(r.id, "allow")}>Allow</Button>
                          <Button size="sm" variant="destructive" onClick={() => decide(r.id, "deny")}>Deny</Button>
                        </span>
                      )}
                    </TD>
                  </TR>
                ))}
                {data.rows.length === 0 && <TR><TD colSpan={isAdmin ? 9 : 8} className="text-center text-muted-foreground py-8">No matching records.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>{data.total} record{data.total === 1 ? "" : "s"}</span>
        <span className="flex items-center gap-3">
          <Button variant="outline" size="sm" disabled={data.page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>
            <ChevronLeft className="h-4 w-4" /> Prev
          </Button>
          Page {data.page} / {totalPages}
          <Button variant="outline" size="sm" disabled={data.page >= totalPages || loading} onClick={() => setPage((p) => p + 1)}>
            Next <ChevronRight className="h-4 w-4" />
          </Button>
        </span>
      </div>

      <Dialog open={!!selected} onClose={() => setSelected(null)} title="Decision detail" description={selected?.toolName || ""}>
        {selected && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <Field label="When" value={new Date(selected.createdAt).toLocaleString()} />
              <Field label="Resolved" value={selected.resolvedAt ? new Date(selected.resolvedAt).toLocaleString() : "—"} />
              {isAdmin && <Field label="Employee" value={selected.userName || selected.userEmail || "—"} />}
              <Field label="Tool" value={selected.toolName} />
              <Field label="Risk" value={selected.risk ? <Badge variant={selected.risk === "high" ? "destructive" : selected.risk === "medium" ? "warning" : "muted"}>{selected.risk}</Badge> : "—"} />
              <Field label="Decision" value={<Badge variant={statusVariant(selected.status)}>{selected.status}</Badge>} />
              <Field label="Decided by" value={decidedBadge(selected)} />
              <Field label="Source" value={selected.source} />
              <Field label="Session" value={selected.sessionId} />
            </div>
            <Block label="Action / subject" value={selected.subject || selected.summary} mono />
            {selected.summary && selected.subject && <Block label="Summary" value={selected.summary} />}
            <Block label="Reason" value={selected.reason} />
            {selected.cwd && <Block label="Working directory" value={selected.cwd} mono />}
            {selected.status === "pending" && (
              <div className="flex justify-end gap-2 pt-1">
                <Button onClick={() => decide(selected.id, "allow")}>Allow</Button>
                <Button variant="destructive" onClick={() => decide(selected.id, "deny")}>Deny</Button>
              </div>
            )}
          </div>
        )}
      </Dialog>
    </div>
  );
}
