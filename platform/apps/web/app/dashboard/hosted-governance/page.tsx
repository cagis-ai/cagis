"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { StatTile } from "@/components/ui/stat-tile";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { PageHeader } from "@/components/ui/page-header";
import { PageNav, type PageNavItem } from "@/components/ui/page-nav";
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

  const navItems: PageNavItem[] = [
    { id: "coverage", label: "What CAGIS can do" },
    { id: "mcp-gateway", label: "MCP gateway" },
    { id: "dlp-findings", label: "DLP findings" },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        icon={ShieldCheck}
        title="Hosted-surface governance"
        description="claude.ai · Chat · Cowork — surfaces with no client hook. Governed by visibility (detective) + the CAGIS MCP gateway (preventive, for MCP-routed tools)."
      />

      <PageNav items={navItems} />

      {err && <div className="rounded-md bg-warning/10 text-amber-700 text-sm px-3 py-2">Some data needs a Claude Enterprise plan + the Compliance/Analytics connectors: {err}</div>}

      {/* Posture summary — the three numbers that describe hosted-surface coverage. */}
      <div className="grid gap-4 sm:grid-cols-3">
        <StatTile
          label="DLP findings (detective)"
          icon={Eye}
          value={det?.total ?? "—"}
          sub="secrets/PII detected in hosted conversations"
          tone={det?.total ? "warn" : "default"}
        />
        <StatTile
          label="Tracked users"
          icon={ShieldCheck}
          value={engaged ?? "—"}
          sub="claude.ai/Chat/Cowork via Analytics API"
        />
        <StatTile
          label="Preventive (MCP gateway)"
          icon={Lock}
          value="MCP-routed"
          sub="tool calls gated by org policy"
        />
      </div>

      {/* What's gateable vs observable — set expectations honestly */}
      <Card id="coverage" className="scroll-mt-24">
        <CardHeader>
          <CardTitle className="text-base">What CAGIS can do on hosted surfaces</CardTitle>
          <CardDescription>These surfaces have no client hook — so the Claude Code real-time approval dialog isn&apos;t available. Coverage:</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <div className="flex items-start gap-2 rounded-lg border bg-muted/30 px-3 py-2"><Badge variant="success">Preventive</Badge><span><b>Tools routed through the CAGIS MCP gateway</b> — each call runs org policy before it proceeds.</span></div>
          <div className="flex items-start gap-2 rounded-lg border bg-muted/30 px-3 py-2"><Badge variant="primary">Detective</Badge><span><b>All activity</b> (prompts, conversations, cost, adoption) — ingested via the Compliance + Analytics APIs, DLP-scanned, audited, and alerted on.</span></div>
          <div className="flex items-start gap-2 rounded-lg border bg-muted/30 px-3 py-2"><Badge variant="destructive">Not gateable</Badge><span><b>Built-in tools</b> (web search, code execution, file handling, artifacts) — controlled by Anthropic; observable only, not approvable.</span></div>
        </CardContent>
      </Card>

      {/* The MCP gateway — the preventive layer */}
      <Card id="mcp-gateway" className="scroll-mt-24">
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Lock className="h-4 w-4" /> CAGIS MCP gateway <Badge variant="muted">connector</Badge></CardTitle>
          <CardDescription>Add as a custom connector in claude.ai/Cowork (Org settings → Connectors → Add custom connector). Tools that flow through it are gated by your org policy.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <p className="flex items-start gap-2 rounded-lg border bg-warning/10 px-3 py-2 text-amber-700"><AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" /> Hosted tool calls time out (~60s claude.ai, ~4min Cowork), so the gateway returns its policy decision within that window.</p>
          <p className="text-muted-foreground">Each user connects with their CAGIS agent token, so policy + approval are per-user. Setup: <code>platform/services/mcp-gateway</code>.</p>
        </CardContent>
      </Card>

      {/* Recent hosted DLP findings */}
      <Card id="dlp-findings" className="scroll-mt-24">
        <CardHeader><CardTitle className="text-base">Recent hosted DLP findings</CardTitle><CardDescription>Detective — from claude.ai/Chat conversations via the Compliance API.</CardDescription></CardHeader>
        <CardContent className="p-0">
          {det?.rows?.length ? (
            <Table>
              <THead><TR className="border-y bg-muted/30"><TH>Detector</TH><TH>Source</TH><TH>Action</TH><TH className="text-right">Count</TH><TH>User</TH></TR></THead>
              <TBody>
                {det.rows.slice(0, 5).map((r: any, i: number) => (
                  <TR key={i} className="transition-colors hover:bg-muted/40">
                    <TD className="font-mono">{r.detector}</TD>
                    <TD className="text-muted-foreground">{r.source}</TD>
                    <TD className="text-muted-foreground">{r.action}</TD>
                    <TD className="text-right tabular-nums">×{r.count}</TD>
                    <TD className="text-muted-foreground">{r.userEmail || "—"}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          ) : (
            <div className="px-3 py-10 text-center text-sm text-muted-foreground">No findings yet (or connect the Compliance connector on the Connectors page).</div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
