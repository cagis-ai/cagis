"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { History } from "lucide-react";

type Row = { id: string; ts: string; actor: string | null; action: string; resource: string | null; detail: any };
type Data = { rows: Row[]; total: number; page: number; pageSize: number };

export default function AuditLogPage() {
  const [data, setData] = useState<Data | null>(null);
  const [err, setErr] = useState("");
  const [page, setPage] = useState(1);

  useEffect(() => {
    apiJson<Data>(`/audit-log?page=${page}&pageSize=50`).then(setData).catch((e) => setErr(e.message));
  }, [page]);

  const rows = data?.rows || [];
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <div className="space-y-6">
      <PageHeader
        icon={History}
        title="Config audit"
        description={<>Who changed policy, routing, budgets, capabilities, plan, permissions — and when. (Approval history is under <b>Audit</b>.)</>}
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Changes {data && <Badge variant="muted">{data.total}</Badge>}</CardTitle>
          <CardDescription>Newest first. Details are redacted metadata — never secret values.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <THead>
              <TR className="border-y bg-muted/30">
                <TH>When</TH>
                <TH>Actor</TH>
                <TH>Action</TH>
                <TH>Target</TH>
                <TH>Detail</TH>
              </TR>
            </THead>
            <TBody>
              {rows.length === 0 && (
                <TR>
                  <TD colSpan={5} className="py-10 text-center text-sm text-muted-foreground">No changes recorded yet.</TD>
                </TR>
              )}
              {rows.map((r) => (
                <TR key={r.id} className="align-top transition-colors hover:bg-muted/40">
                  <TD className="whitespace-nowrap text-muted-foreground">{new Date(r.ts).toLocaleString()}</TD>
                  <TD className="whitespace-nowrap">{r.actor || "—"}</TD>
                  <TD className="whitespace-nowrap"><Badge variant="secondary">{r.action}</Badge></TD>
                  <TD className="whitespace-nowrap font-mono text-xs text-muted-foreground">{r.resource || "—"}</TD>
                  <TD className="max-w-md truncate font-mono text-xs text-muted-foreground" title={r.detail ? JSON.stringify(r.detail) : "—"}>{r.detail ? JSON.stringify(r.detail) : "—"}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </CardContent>
      </Card>

      {pages > 1 && (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>Page {page} of {pages}</span>
          <span className="flex items-center gap-3">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</Button>
            <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</Button>
          </span>
        </div>
      )}
    </div>
  );
}
