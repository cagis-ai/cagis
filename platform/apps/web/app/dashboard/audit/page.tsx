"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { RefreshCw } from "lucide-react";

const statusVariant = (s: string) =>
  s === "allow" ? "success" : s === "deny" ? "destructive" : s === "pending" ? "warning" : "muted";

// Who/what made the decision.
function decidedBadge(r: any) {
  if (r.status === "pending") return <Badge variant="warning">awaiting</Badge>;
  if (r.decidedBy === "policy") return <Badge variant="primary">auto</Badge>;
  if (r.decidedBy === "timeout") return <Badge variant="muted">timeout</Badge>;
  return <Badge variant="success">{r.decidedBy || "human"}</Badge>;
}

const FILTERS = [
  { key: "escalated", label: "Escalated / human" },
  { key: "auto", label: "Auto-decided" },
  { key: "all", label: "All" },
];

export default function AuditPage() {
  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [filter, setFilter] = useState("escalated");

  function load(f = filter) {
    setLoading(true);
    apiJson(`/approvals?decided=${f}`).then(setRows).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(filter); }, [filter]);

  async function decide(id: string, decision: string) {
    try { await apiJson(`/approvals/${id}/decide`, { method: "POST", body: JSON.stringify({ decision }) }); load(); }
    catch (e: any) { alert(e.message); }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Audit</h1>
          <p className="text-muted-foreground">Every decision — auto (by policy), human, or timeout.</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => load()}><RefreshCw className="h-4 w-4" /> Refresh</Button>
      </div>

      <div className="flex w-fit gap-1 rounded-lg border p-1">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            onClick={() => setFilter(f.key)}
            className={cn(
              "rounded-md px-3 py-1 text-sm font-medium transition-colors",
              filter === f.key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary",
            )}
          >
            {f.label}
          </button>
        ))}
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>When</TH><TH>Tool</TH><TH>Action</TH><TH>Risk</TH><TH>Decision</TH><TH>By</TH><TH>Why</TH><TH></TH></TR></THead>
              <TBody>
                {rows.map((r) => (
                  <TR key={r.id}>
                    <TD className="text-muted-foreground whitespace-nowrap">{new Date(r.createdAt).toLocaleString()}</TD>
                    <TD className="font-medium">{r.toolName || "—"}</TD>
                    <TD className="max-w-[200px] truncate text-muted-foreground" title={r.subject || ""}>{r.subject || r.summary || "—"}</TD>
                    <TD>{r.risk ? <Badge variant={r.risk === "high" ? "destructive" : r.risk === "medium" ? "warning" : "muted"}>{r.risk}</Badge> : "—"}</TD>
                    <TD><Badge variant={statusVariant(r.status)}>{r.status}</Badge></TD>
                    <TD>{decidedBadge(r)}</TD>
                    <TD className="max-w-[170px] truncate text-xs text-muted-foreground" title={r.reason || ""}>{r.reason || "—"}</TD>
                    <TD className="text-right">
                      {r.status === "pending" && (
                        <span className="flex gap-1 justify-end">
                          <Button size="sm" onClick={() => decide(r.id, "allow")}>Allow</Button>
                          <Button size="sm" variant="destructive" onClick={() => decide(r.id, "deny")}>Deny</Button>
                        </span>
                      )}
                    </TD>
                  </TR>
                ))}
                {rows.length === 0 && <TR><TD colSpan={8} className="text-center text-muted-foreground py-8">No matching records.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
