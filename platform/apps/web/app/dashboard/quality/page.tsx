"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Select } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { RefreshCw, Gauge, ShieldCheck, AlertTriangle, ThumbsUp, Sparkles, Play } from "lucide-react";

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
  // Jev/TypeSafe LLM-judge config (opt-in). The API key is write-only — the server returns only hasKey.
  type Policy = { enabled: boolean; endpoint: string; sampleRate: number; retentionDays: number; hasKey: boolean };
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [keyInput, setKeyInput] = useState("");
  const [savingP, setSavingP] = useState(false);
  const [judgeMsg, setJudgeMsg] = useState("");

  function load() {
    setLoading(true); setErr("");
    apiJson<Overview>(`/quality/overview?days=${days}`)
      .then(setData)
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [days]);
  useEffect(() => { apiJson<Policy>("/quality/policy").then(setPolicy).catch(() => setPolicy(null)); }, []);

  async function savePolicy(patch: Record<string, unknown>) {
    setSavingP(true); setErr(""); setJudgeMsg("");
    try { const p = await apiJson<Policy>("/quality/policy", { method: "PUT", body: JSON.stringify(patch) }); setPolicy(p); if ("apiKey" in patch) setKeyInput(""); }
    catch (e: any) { setErr(e.message); } finally { setSavingP(false); }
  }
  async function runJudge() {
    setSavingP(true); setErr(""); setJudgeMsg("Running…");
    try { const r = await apiJson<{ judged: number; skipped: string | number }>("/quality/judge", { method: "POST", body: JSON.stringify({ days: Number(days) }) }); setJudgeMsg(`Judged ${r.judged} session(s)${r.skipped ? ` (skipped ${r.skipped})` : ""}.`); }
    catch (e: any) { setErr(e.message); setJudgeMsg(""); } finally { setSavingP(false); }
  }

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

      {/* Jev/TypeSafe LLM-judge (opt-in) — scores REDACTED session transcripts for overall quality. Off by
          default; contracted directly with TypeSafe under a DPA. The API key is write-only (never returned). */}
      {policy && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><Sparkles className="h-4 w-4" /> Quality judge (Jev / TypeSafe)</CardTitle>
            <CardDescription>
              Optionally score <strong>redacted</strong> session transcripts for overall quality with TypeSafe&apos;s calibrated
              model (contract directly under a DPA — not the reseller). <strong>Off by default.</strong> Only sessions already
              retained in Forensic review are judged; Jev returns a number + confidence, never prose.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-4">
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Judge
                <Select aria-label="Quality judge" value={policy.enabled ? "on" : "off"} disabled={savingP} onChange={(e) => savePolicy({ enabled: e.target.value === "on" })} className="h-9">
                  <option value="off">Off</option>
                  <option value="on">On</option>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground sm:col-span-2">TypeSafe endpoint (https)
                <Input value={policy.endpoint} disabled={savingP} placeholder="https://api.typesafe.ai/v1/systemone" onChange={(e) => setPolicy({ ...policy, endpoint: e.target.value })} onBlur={(e) => { if (e.target.value !== policy.endpoint) savePolicy({ endpoint: e.target.value }); }} className="h-9 font-mono" />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Sample rate
                <Input type="number" min={0} max={1} step={0.1} value={policy.sampleRate} disabled={savingP} onChange={(e) => setPolicy({ ...policy, sampleRate: Number(e.target.value) })} onBlur={(e) => { const v = Number(e.target.value); if (v !== policy.sampleRate) savePolicy({ sampleRate: v }); }} className="h-9" />
              </label>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex min-w-[240px] flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">API key {policy.hasKey && <span className="font-normal text-success">(set)</span>}
                <Input type="password" value={keyInput} disabled={savingP} placeholder={policy.hasKey ? "•••••••• (leave blank to keep)" : "sk-ant-api01-…"} onChange={(e) => setKeyInput(e.target.value)} className="h-9 font-mono" />
              </label>
              <Button size="sm" variant="outline" disabled={savingP || !keyInput.trim()} onClick={() => savePolicy({ apiKey: keyInput.trim() })}>Save key</Button>
              <Button size="sm" disabled={savingP || !policy.enabled} onClick={runJudge}><Play className="h-4 w-4" /> Run judge</Button>
              {judgeMsg && <span className="text-sm text-muted-foreground self-center">{judgeMsg}</span>}
            </div>
            <p className="text-xs text-amber-700">Enabling sends redacted transcript text to TypeSafe for scoring — ensure your DPA is in place. Per-user capture still follows Forensic review / Hosted-AI settings.</p>
          </CardContent>
        </Card>
      )}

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
