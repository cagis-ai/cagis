"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Select } from "@/components/ui/select";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { RefreshCw, Gauge, ShieldCheck, AlertTriangle, ThumbsUp } from "lucide-react";

type Asset = { kind: string; name: string; sessions: number; errorSessions: number; errorRate: number; score: number };
type Overview = {
  window: { days: number; since: string };
  sessionHealth: { sessions: number; cleanSessions: number; cleanRate: number | null; score: number | null; avgDenialsPerSession: number; avgErrorsPerSession: number };
  assetReliability: Asset[];
  agentAcceptance: { available: true; accepted: number; rejected: number; rate: number; score: number } | { available: false };
};

// A 0-100 quality score → a StatTile tone (good ≥ 80, else needs-attention).
const tone = (s: number | null): "default" | "good" | "warn" => (s == null ? "default" : s >= 80 ? "good" : "warn");
const scoreVariant = (s: number) => (s >= 80 ? "success" : s >= 50 ? "warning" : "destructive");
const pct = (n: number | null) => (n == null ? "—" : `${n}`);

export default function QualityPage() {
  const [days, setDays] = useState("30");
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  function load() {
    setLoading(true); setErr("");
    apiJson<Overview>(`/quality/overview?days=${days}`)
      .then(setData)
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [days]);

  const sh = data?.sessionHealth;
  const acc = data?.agentAcceptance;

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Gauge}
        title="Quality"
        description="How well your skills, agents, and sessions are performing — derived from first-party governance signals (gate denials, tool errors, acceptance). Deterministic; no content leaves your control plane."
        actions={
          <div className="flex items-center gap-2">
            <Select value={days} onChange={(e) => setDays(e.target.value)} className="h-9 w-[130px]">
              <option value="7">Last 7 days</option>
              <option value="30">Last 30 days</option>
              <option value="90">Last 90 days</option>
            </Select>
            <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
          </div>
        }
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile
          label="Session health" icon={ShieldCheck}
          value={sh && sh.score != null ? `${sh.score}` : "—"}
          tone={tone(sh?.score ?? null)}
          sub={sh ? `${sh.cleanSessions}/${sh.sessions} clean sessions` : "no sessions yet"}
        />
        <StatTile label="Sessions" icon={Gauge} value={sh?.sessions ?? 0} sub={`last ${data?.window.days ?? days}d`} />
        <StatTile
          label="Avg denials / session" icon={AlertTriangle}
          value={sh ? pct(sh.avgDenialsPerSession) : "—"}
          tone={sh && sh.avgDenialsPerSession > 0.5 ? "warn" : "good"}
          sub={sh ? `${pct(sh.avgErrorsPerSession)} tool errors / session` : ""}
        />
        <StatTile
          label="Agent acceptance" icon={ThumbsUp}
          value={acc && acc.available ? `${acc.score}` : "—"}
          tone={acc && acc.available ? tone(acc.score) : "default"}
          sub={acc && acc.available ? `${acc.accepted} accepted / ${acc.rejected} rejected` : "needs Claude Code analytics"}
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Asset reliability</CardTitle>
          <CardDescription>
            For each skill / plugin / subagent, the share of its sessions that hit a tool error — worst first.
            A low score flags an asset that correlates with rough sessions (a candidate to fix or retire).
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <THead><TR className="border-y bg-muted/30"><TH>Asset</TH><TH>Type</TH><TH className="text-right">Sessions</TH><TH className="text-right">Error sessions</TH><TH className="text-right">Reliability</TH></TR></THead>
            <TBody>
              {(data?.assetReliability || []).map((a) => (
                <TR key={`${a.kind}:${a.name}`} className="transition-colors hover:bg-muted/40">
                  <TD className="font-medium">{a.name}</TD>
                  <TD><Badge variant="outline">{a.kind}</Badge></TD>
                  <TD className="text-right tabular-nums">{a.sessions}</TD>
                  <TD className="text-right tabular-nums">{a.errorSessions}</TD>
                  <TD className="text-right"><Badge variant={scoreVariant(a.score)}>{a.score}</Badge></TD>
                </TR>
              ))}
              {!loading && !(data?.assetReliability || []).length && (
                <TR><TD colSpan={5} className="py-10 text-center text-sm text-muted-foreground">No skill/plugin/subagent activity in this window yet.</TD></TR>
              )}
            </TBody>
          </Table>
          <p className="border-t px-4 py-3 text-xs text-muted-foreground">
            Phase 0: deterministic first-party signals only — no model, no content. Rubric/LLM-judged output quality (per session and per PR) comes in later phases.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
