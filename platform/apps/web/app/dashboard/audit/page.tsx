"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { RefreshCw } from "lucide-react";

const statusVariant = (s: string) =>
  s === "allow" ? "success" : s === "deny" ? "destructive" : s === "pending" ? "warning" : "muted";

export default function AuditPage() {
  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  function load() {
    setLoading(true);
    apiJson("/approvals").then(setRows).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);

  async function decide(id: string, decision: string) {
    try { await apiJson(`/approvals/${id}/decide`, { method: "POST", body: JSON.stringify({ decision }) }); load(); }
    catch (e: any) { alert(e.message); }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Audit</h1>
          <p className="text-muted-foreground">Every approval decision — who made it, and when.</p>
        </div>
        <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
      </div>
      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>When</TH><TH>Tool</TH><TH>Action</TH><TH>Risk</TH><TH>Status</TH><TH>By</TH><TH></TH></TR></THead>
              <TBody>
                {rows.map((r) => (
                  <TR key={r.id}>
                    <TD className="text-muted-foreground whitespace-nowrap">{new Date(r.createdAt).toLocaleString()}</TD>
                    <TD className="font-medium">{r.toolName || "—"}</TD>
                    <TD className="max-w-[240px] truncate text-muted-foreground" title={r.subject || ""}>{r.subject || r.summary || "—"}</TD>
                    <TD>{r.risk ? <Badge variant={r.risk === "high" ? "destructive" : r.risk === "medium" ? "warning" : "muted"}>{r.risk}</Badge> : "—"}</TD>
                    <TD><Badge variant={statusVariant(r.status)}>{r.status}</Badge></TD>
                    <TD className="text-muted-foreground">{r.decidedBy || "—"}</TD>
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
                {rows.length === 0 && <TR><TD colSpan={7} className="text-center text-muted-foreground py-8">No approvals yet.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
