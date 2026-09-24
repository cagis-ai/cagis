"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import Link from "next/link";
import { RefreshCw, TrendingUp, ShieldBan, Eye, EyeOff, AlertTriangle, ShieldCheck, GitPullRequest, Clock } from "lucide-react";

type Roi = {
  window: { days: number; since: string };
  headline: {
    sessions: number;
    sessionHealth: number | null;
    sessionHealthTrendPts: number | null;
    deniedActions: number;
    escalatedActions: number;
    dlpDetections: number | null;
    dlpRedactions: number;
    threats: number | null;
    reviewCoveragePct: number | null;
    aiReviewCoveragePct: number | null;
    prs: number;
  };
  estimatedValue: {
    directional: boolean;
    autoHandledEvents: number;
    estGovernanceHoursSaved: number;
    reworkSessionsAvoided: number;
    estReworkHoursAvoided: number;
    estTotalHoursSaved: number;
    assumptions: { minutesPerAutoHandledEvent: number; minutesPerReworkSession: number };
  };
};

const numOrDash = (n: number | null | undefined) => (n == null ? "—" : n.toLocaleString());
const trendSub = (pts: number | null) =>
  pts == null ? "no prior window" : pts === 0 ? "flat vs prior window" : `${pts > 0 ? "▲" : "▼"} ${Math.abs(pts)} pts vs prior ${""}window`;

export default function RoiPage() {
  const [days, setDays] = useState("30");
  const [data, setData] = useState<Roi | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  function load() {
    setLoading(true); setErr("");
    apiJson<Roi>(`/quality/roi?days=${days}`).then(setData).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [days]);

  const h = data?.headline;
  const v = data?.estimatedValue;

  return (
    <div className="space-y-6">
      <PageHeader
        icon={TrendingUp}
        title="ROI & value"
        description="What the control plane prevented and improved — risky actions blocked, sensitive data caught, and quality gained. Deterministic counts from your own governance data; the hours figure is a directional estimate. Pairs with Usage & cost for the spend side."
        actions={
          <div className="flex items-center gap-2">
            <Select value={days} onChange={(e) => setDays(e.target.value)} className="h-9 w-[130px]">
              <option value="30">Last 30 days</option>
              <option value="90">Last 90 days</option>
              <option value="180">Last 180 days</option>
            </Select>
            <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
          </div>
        }
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {/* Hero — the estimated value, stated honestly as directional. */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Clock className="h-4 w-4" /> Estimated time saved</CardTitle>
          <CardDescription>A directional estimate — real event counts × explicit assumptions, not a measured figure.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap items-end gap-x-10 gap-y-4">
            <div>
              <div className="text-5xl font-semibold tabular-nums tracking-tight">{v ? `${v.estTotalHoursSaved.toLocaleString()}` : "—"}<span className="ml-1 text-xl font-normal text-muted-foreground">hrs</span></div>
              <div className="mt-1 text-xs text-muted-foreground">over the last {data?.window.days ?? days} days</div>
            </div>
            <div className="grid grid-cols-2 gap-x-8 gap-y-2 text-sm">
              <div>
                <div className="text-muted-foreground text-xs">Auto-handled triage avoided</div>
                <div className="tabular-nums font-medium">{v ? `${v.estGovernanceHoursSaved} hrs` : "—"} <span className="text-xs text-muted-foreground">({v?.autoHandledEvents ?? 0} auto-resolved)</span></div>
              </div>
              <div>
                <div className="text-muted-foreground text-xs">Rework avoided</div>
                <div className="tabular-nums font-medium">{v ? `${v.estReworkHoursAvoided} hrs` : "—"} <span className="text-xs text-muted-foreground">({v?.reworkSessionsAvoided ?? 0} sessions)</span></div>
              </div>
            </div>
          </div>
          {v && (
            <p className="mt-4 text-xs text-muted-foreground">
              Counts only events the control plane resolved <strong>without a human</strong> — policy auto-blocks and auto-redactions. Escalations (routed to a person) and report-only detections are shown below but not counted here. Assumes ~{v.assumptions.minutesPerAutoHandledEvent} min of manual triage saved per auto-handled event, and ~{v.assumptions.minutesPerReworkSession} min of rework per error-hitting session avoided when the error rate improves versus the prior window. Directional only — tune to your team.
            </p>
          )}
        </CardContent>
      </Card>

      {/* Headline — the real counts behind the estimate. */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Link href="/dashboard/audit" className="block rounded-lg transition hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" title="Open the decision log">
          <StatTile label="Risky actions blocked" icon={ShieldBan} value={numOrDash(h?.deniedActions)} tone={h && h.deniedActions > 0 ? "good" : "default"} sub="policy denied these outright ›" />
        </Link>
        <Link href="/dashboard/audit" className="block rounded-lg transition hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" title="Open the decision log">
          <StatTile label="Escalated for review" icon={Eye} value={numOrDash(h?.escalatedActions)} sub="held for a human decision ›" />
        </Link>
        <Link href="/dashboard/dlp/detections" className="block rounded-lg transition hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" title="Open DLP detections">
          <StatTile label="Sensitive-data detections" icon={EyeOff} value={numOrDash(h?.dlpDetections)} tone={h && (h.dlpDetections ?? 0) > 0 ? "good" : "default"} sub={h ? `${(h.dlpRedactions ?? 0).toLocaleString()} auto-redacted ›` : "secrets / PII caught by DLP"} />
        </Link>
        <Link href="/dashboard/threats" className="block rounded-lg transition hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" title="Open threats">
          <StatTile label="Threats flagged" icon={AlertTriangle} value={numOrDash(h?.threats)} tone={h && (h.threats ?? 0) > 0 ? "warn" : "default"} sub="prompt-injection / MCP findings ›" />
        </Link>
        <Link href="/dashboard/quality" className="block rounded-lg transition hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" title="Open Quality">
          <StatTile label="Session health" icon={ShieldCheck} value={h?.sessionHealth == null ? "—" : `${h.sessionHealth}`} tone={h?.sessionHealth == null ? "default" : h.sessionHealth >= 80 ? "good" : "warn"} sub={`${trendSub(h?.sessionHealthTrendPts ?? null)} ›`} />
        </Link>
        <Link href="/dashboard/quality" className="block rounded-lg transition hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" title="Open Quality — PR scores">
          <StatTile label="PR review coverage" icon={GitPullRequest} value={h?.reviewCoveragePct == null ? "—" : `${h.reviewCoveragePct}%`} sub={h && h.prs ? `${h.aiReviewCoveragePct ?? 0}% CodeRabbit-checked › ` : "no PR scores yet"} />
        </Link>
      </div>

      <Card>
        <CardContent className="py-3">
          <p className="text-xs text-muted-foreground">
            All headline numbers are exact counts from your own governance data over the window (no content, no model, no egress). The
            time estimate is derived from those counts and the stated assumptions — treat it as directional, the same way the cost ROI on
            the Usage page is. {loading ? "Loading…" : ""}
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
