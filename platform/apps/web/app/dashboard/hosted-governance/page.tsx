"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ShieldCheck, Eye, Lock, AlertTriangle } from "lucide-react";

// Layer-1 (detective) + Layer-2 (MCP-gateway preventive) governance posture for the HOSTED
// surfaces — claude.ai / Chat / Cowork — which have no client hook. See
// platform/docs/hosted-surface-governance.md.
type Det = { rows?: any[]; total?: number; counts?: Record<string, number>; sources?: string[] };

export default function HostedGovernancePage() {
  const [det, setDet] = useState<Det | null>(null);
  const [engaged, setEngaged] = useState<number | null>(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    apiJson<Det>("/detections?pageSize=5").then(setDet).catch((e) => setErr(e.message));
    apiJson<any>("/connectors/engagement").then((e) => {
      const rows = e?.rows || e?.days || e?.engagement || [];
      const users = e?.activeUsers ?? e?.totalUsers ?? (Array.isArray(rows) ? rows.length : null);
      setEngaged(typeof users === "number" ? users : null);
    }).catch(() => setEngaged(null));
  }, []);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Hosted-surface governance</h1>
        <p className="text-muted-foreground">claude.ai · Chat · Cowork — surfaces with no client hook. Governed by visibility (detective) + the Reins MCP gateway (preventive, for MCP-routed tools).</p>
      </div>

      {err && <div className="rounded-md bg-amber-50 text-amber-700 text-sm px-3 py-2">Some data needs an Enterprise plan + the Compliance/Analytics connectors: {err}</div>}

      {/* Posture summary */}
      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-sm flex items-center gap-2 text-muted-foreground"><Eye className="h-4 w-4" /> DLP findings (detective)</CardTitle></CardHeader>
          <CardContent><div className="text-2xl font-bold">{det?.total ?? "—"}</div><div className="text-xs text-muted-foreground">secrets/PII detected in hosted conversations</div></CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-sm flex items-center gap-2 text-muted-foreground"><ShieldCheck className="h-4 w-4" /> Tracked users</CardTitle></CardHeader>
          <CardContent><div className="text-2xl font-bold">{engaged ?? "—"}</div><div className="text-xs text-muted-foreground">claude.ai/Chat/Cowork via Analytics API</div></CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-sm flex items-center gap-2 text-muted-foreground"><Lock className="h-4 w-4" /> Preventive (MCP gateway)</CardTitle></CardHeader>
          <CardContent><div className="text-2xl font-bold">MCP-routed</div><div className="text-xs text-muted-foreground">tool calls gated + approved via Slack</div></CardContent>
        </Card>
      </div>

      {/* What's gateable vs observable — set expectations honestly */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">What Reins can do on hosted surfaces</CardTitle>
          <CardDescription>These surfaces have no client hook — so the Claude Code real-time approval dialog isn&apos;t available. Coverage:</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <div className="flex items-start gap-2"><Badge variant="success">Preventive</Badge><span><b>Tools routed through the Reins MCP gateway</b> — each call runs org policy and can require Slack approval before it proceeds.</span></div>
          <div className="flex items-start gap-2"><Badge variant="primary">Detective</Badge><span><b>All activity</b> (prompts, conversations, cost, adoption) — ingested via the Compliance + Analytics APIs, DLP-scanned, audited, and alerted on.</span></div>
          <div className="flex items-start gap-2"><Badge variant="destructive">Not gateable</Badge><span><b>Built-in tools</b> (web search, code execution, file handling, artifacts) — controlled by Anthropic; observable only, not approvable.</span></div>
        </CardContent>
      </Card>

      {/* The MCP gateway — the preventive layer */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Lock className="h-4 w-4" /> Reins MCP gateway <Badge variant="muted">connector</Badge></CardTitle>
          <CardDescription>Add as a custom connector in claude.ai/Cowork (Org settings → Connectors → Add custom connector). Tools that flow through it are gated + approved through your existing Slack ladder.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <p className="flex items-start gap-2"><AlertTriangle className="h-4 w-4 mt-0.5 text-amber-600" /> Hosted tool calls time out (~60s claude.ai, ~4min Cowork), so approvals use a <b>short window</b> or a <b>pre-approve &amp; retry</b> pattern — not the full 480s ladder.</p>
          <p className="text-muted-foreground">Each user connects with their Reins agent token, so policy + approval are per-user. Setup: <code>platform/services/mcp-gateway</code>.</p>
        </CardContent>
      </Card>

      {/* Recent hosted DLP findings */}
      <Card>
        <CardHeader><CardTitle className="text-base">Recent hosted DLP findings</CardTitle><CardDescription>Detective — from claude.ai/Chat conversations via the Compliance API.</CardDescription></CardHeader>
        <CardContent>
          {det?.rows?.length ? (
            <div className="space-y-1.5 text-sm">
              {det.rows.slice(0, 5).map((r: any, i: number) => (
                <div key={i} className="flex items-center justify-between border-b pb-1.5 last:border-0">
                  <span className="font-mono">{r.detector}</span>
                  <span className="text-muted-foreground text-xs">{r.source} · {r.action} · ×{r.count}{r.userEmail ? ` · ${r.userEmail}` : ""}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-sm text-muted-foreground">No findings yet (or connect the Compliance connector on the Connectors page).</div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
