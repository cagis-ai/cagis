"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { AGENT_IDS, AGENT_LABELS, DEFAULT_AGENT, agentLabel } from "@/lib/agents";
import { RefreshCw, ChevronLeft, ChevronRight, ShieldCheck, ListChecks, CircleCheck, Ban, CircleHelp } from "lucide-react";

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

// Who/what made the decision. Every decision is now policy-decided.
function decidedBadge(r: any) {
  return <Badge variant="primary">{r.decidedBy || "policy"}</Badge>;
}

// Which AI coding agent made the call. A row with no recorded source predates attribution and came from
// an old (Claude Code) plugin — the API's claude-code filter matches those rows too, so label them so.
// Rendered as a text child (escaped): an id this build doesn't know shows raw, never as markup.
const rowAgent = (r: any) => agentLabel(r?.source) || AGENT_LABELS[DEFAULT_AGENT];
// The id behind the label (hover text), bounded like the label.
const rowAgentId = (r: any) => (typeof r?.source === "string" && r.source.trim() ? r.source.trim().slice(0, 64) : DEFAULT_AGENT);

type Data = { rows: any[]; total: number; page: number; pageSize: number; counts: { all: number; allow: number; deny: number; ask: number } };
const EMPTY: Data = { rows: [], total: 0, page: 1, pageSize: 25, counts: { all: 0, allow: 0, deny: 0, ask: 0 } };

export default function AuditPage() {
  const [data, setData] = useState<Data>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [filter, setFilter] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [employee, setEmployee] = useState("");
  const [agent, setAgent] = useState(""); // agent id from AGENT_IDS; "" = every agent (no source param)
  const [employees, setEmployees] = useState<any[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [qInput, setQInput] = useState(""); // what's typed in the search box
  const [q, setQ] = useState("");           // debounced value actually sent to the API
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<any>(null);
  const [integrity, setIntegrity] = useState<any>(null); // tamper-evident hash-chain verify (admin)

  // Debounce the Action-text search so we don't fire a request per keystroke. Committing a NEW query
  // resets to page 1. When the box holds what is already committed (on mount, or typed and erased),
  // nothing is scheduled: an unchanged search must not move the user off the page they chose.
  useEffect(() => {
    const next = qInput.trim();
    if (next === q) return;
    const t = setTimeout(() => { setQ(next); setPage(1); }, 350);
    return () => clearTimeout(t);
  }, [qInput, q]);

  // The employee filter + column are admin-only. GET /users is admin-scoped (403 for members), so a
  // successful load doubles as "this viewer is an org admin" and provides the dropdown options.
  useEffect(() => {
    apiJson("/users")
      .then((rows: any[]) => { setEmployees(Array.isArray(rows) ? rows : []); setIsAdmin(true); })
      .catch(() => setIsAdmin(false));
  }, []);

  // Verify the tamper-evident hash chain (admin-only) — surfaces a "chain verified / broken" badge.
  useEffect(() => {
    if (!isAdmin) return;
    apiJson("/approvals/verify").then(setIntegrity).catch(() => setIntegrity(null));
  }, [isAdmin]);

  function load() {
    setLoading(true);
    setErr("");
    const qs = new URLSearchParams({ status: filter, page: String(page), pageSize: "25" });
    if (from) qs.set("from", new Date(from + "T00:00:00").toISOString());
    if (to) qs.set("to", new Date(to + "T23:59:59.999").toISOString());
    if (employee) qs.set("employee", employee);
    if (agent) qs.set("source", agent);
    if (q) qs.set("q", q);
    apiJson(`/approvals?${qs.toString()}`).then(setData).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [filter, from, to, employee, agent, q, page]);

  const FILTERS = [
    { key: "all", label: "All", n: data.counts.all },
    { key: "allow", label: "Allowed", n: data.counts.allow },
    { key: "deny", label: "Denied", n: data.counts.deny },
    { key: "ask", label: "Ask", n: data.counts.ask },
  ];
  const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));

  return (
    <div className="space-y-6">
      <PageHeader
        icon={ShieldCheck}
        title="Audit"
        description="Every policy decision — allow, deny, or ask — and who the agent acted as."
        actions={<>
          {integrity && (integrity.ok
            ? <Badge variant="success" title={`Hash chain verified through #${integrity.throughSeq ?? 0}`}>Chain verified{integrity.chained ? ` · ${integrity.chained}` : ""}</Badge>
            : <Badge variant="destructive" title={integrity.reason}>Chain broken @ #{integrity.brokenAtSeq}</Badge>)}
          <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
        </>}
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {/* KPIs — decision mix for the current range, the numbers a reviewer scans first. */}
      <div className="grid gap-4 sm:grid-cols-4">
        <StatTile label="All decisions" icon={ListChecks} value={data.counts.all} sub="in range" />
        <StatTile label="Allowed" icon={CircleCheck} value={data.counts.allow} tone="good" />
        <StatTile label="Denied" icon={Ban} value={data.counts.deny} tone={data.counts.deny > 0 ? "warn" : "default"} />
        <StatTile label="Ask" icon={CircleHelp} value={data.counts.ask} tone={data.counts.ask > 0 ? "warn" : "default"} />
      </div>

      {/* Decision log — filters scope the table directly below; status tabs sit under a divider. */}
      <Card>
        <CardHeader className="gap-4">
          <div>
            <CardTitle className="text-base">Decision log</CardTitle>
            <CardDescription>Every gate decision across your org, newest first. Click a row for the full record.</CardDescription>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Action
              <Input type="search" value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder="Search action text…" className="h-9 w-[200px]" />
            </label>
            {isAdmin && (
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Employee
                <Select value={employee} onChange={(e) => { setEmployee(e.target.value); setPage(1); }} className="h-9 w-[200px]">
                  <option value="">All employees</option>
                  {employees.map((u) => (
                    <option key={u.id} value={u.id}>{u.username}{u.email ? ` (${u.email})` : ""}</option>
                  ))}
                </Select>
              </label>
            )}
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Agent
              <Select value={agent} onChange={(e) => { setAgent(e.target.value); setPage(1); }} aria-label="Agent" className="h-9 w-[180px]">
                <option value="">All agents</option>
                {AGENT_IDS.map((id) => <option key={id} value={id}>{AGENT_LABELS[id]}</option>)}
              </Select>
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">From
              <Input type="date" value={from} onChange={(e) => { setFrom(e.target.value); setPage(1); }} className="h-9 w-[150px]" />
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">To
              <Input type="date" value={to} onChange={(e) => { setTo(e.target.value); setPage(1); }} className="h-9 w-[150px]" />
            </label>
            {(from || to || employee || agent || qInput) && <Button variant="ghost" size="sm" onClick={() => { setFrom(""); setTo(""); setEmployee(""); setAgent(""); setQInput(""); setQ(""); setPage(1); }} className="h-9">Clear</Button>}
          </div>
          <div className="flex flex-wrap gap-1 border-t pt-3">
            {FILTERS.map((f) => (
              <button
                key={f.key}
                onClick={() => { setFilter(f.key); setPage(1); }}
                className={cn(
                  "rounded-md px-3 py-1 text-sm font-medium transition-colors",
                  filter === f.key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted/60",
                )}
              >
                {f.label} <span className="opacity-60">{f.n}</span>
              </button>
            ))}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-y bg-muted/30"><TH>When</TH>{isAdmin && <TH>Employee</TH>}<TH>Agent</TH><TH>Tool</TH><TH>Action</TH><TH>Risk</TH><TH>Decision</TH><TH>By</TH><TH>Why</TH></TR></THead>
              <TBody>
                {data.rows.map((r) => (
                  <TR key={r.id} onClick={() => setSelected(r)} className="cursor-pointer transition-colors hover:bg-muted/40">
                    <TD className="text-muted-foreground whitespace-nowrap">{new Date(r.createdAt).toLocaleString()}</TD>
                    {isAdmin && <TD className="max-w-[160px] truncate" title={r.userEmail || r.userName || ""}>{r.userName || r.userEmail || "—"}</TD>}
                    <TD className="max-w-[180px] truncate whitespace-nowrap" title={rowAgentId(r)}>{rowAgent(r)}</TD>
                    <TD className="font-medium">{r.toolName || "—"}</TD>
                    <TD className="max-w-[200px] truncate text-muted-foreground" title={r.subject || ""}>{r.subject || r.summary || "—"}</TD>
                    <TD>{r.risk ? <Badge variant={r.risk === "high" ? "destructive" : r.risk === "medium" ? "warning" : "muted"}>{r.risk}</Badge> : "—"}</TD>
                    <TD><Badge variant={statusVariant(r.status)}>{r.status}</Badge></TD>
                    <TD>{decidedBadge(r)}</TD>
                    <TD className="max-w-[170px] truncate text-xs text-muted-foreground" title={r.reason || ""}>{r.reason || "—"}</TD>
                  </TR>
                ))}
                {data.rows.length === 0 && <TR><TD colSpan={isAdmin ? 9 : 8} className="py-10 text-center text-sm text-muted-foreground">No matching records.</TD></TR>}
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
              <Field label="Agent" value={<span title={rowAgentId(selected)}>{rowAgent(selected)}</span>} />
              <Field label="Session" value={selected.sessionId} />
            </div>
            <Block label="Action / subject" value={selected.subject || selected.summary} mono />
            {selected.summary && selected.subject && <Block label="Summary" value={selected.summary} />}
            <Block label="Reason" value={selected.reason} />
            {selected.cwd && <Block label="Working directory" value={selected.cwd} mono />}
          </div>
        )}
      </Dialog>
    </div>
  );
}
