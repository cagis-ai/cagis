"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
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
      <div>
        <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2"><History className="h-6 w-6" /> Config audit</h1>
        <p className="text-muted-foreground">Who changed policy, routing, budgets, capabilities, plan, permissions — and when. (Approval history is under <b>Audit</b>.)</p>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Changes {data && <Badge variant="muted">{data.total}</Badge>}</CardTitle>
          <CardDescription>Newest first. Details are redacted metadata — never secret values.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-muted-foreground border-b">
                <tr><th className="px-4 py-2 font-medium">When</th><th className="px-4 py-2 font-medium">Actor</th><th className="px-4 py-2 font-medium">Action</th><th className="px-4 py-2 font-medium">Target</th><th className="px-4 py-2 font-medium">Detail</th></tr>
              </thead>
              <tbody>
                {rows.length === 0 && <tr><td colSpan={5} className="px-4 py-6 text-center text-muted-foreground">No changes recorded yet.</td></tr>}
                {rows.map((r) => (
                  <tr key={r.id} className="border-b last:border-0 align-top">
                    <td className="px-4 py-2 whitespace-nowrap text-muted-foreground">{new Date(r.ts).toLocaleString()}</td>
                    <td className="px-4 py-2 whitespace-nowrap">{r.actor || "—"}</td>
                    <td className="px-4 py-2 whitespace-nowrap font-mono text-xs"><Badge variant="secondary">{r.action}</Badge></td>
                    <td className="px-4 py-2 whitespace-nowrap font-mono text-xs text-muted-foreground">{r.resource || "—"}</td>
                    <td className="px-4 py-2 font-mono text-xs text-muted-foreground max-w-md truncate">{r.detail ? JSON.stringify(r.detail) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      {pages > 1 && (
        <div className="flex items-center gap-3 text-sm">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</Button>
          <span className="text-muted-foreground">Page {page} of {pages}</span>
          <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</Button>
        </div>
      )}
    </div>
  );
}
