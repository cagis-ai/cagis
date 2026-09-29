"use client";
import { Fragment, useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Select } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { RefreshCw, Gauge, ShieldCheck, AlertTriangle, ThumbsUp, Sparkles, Play, GitPullRequest, Bot, Trophy, Lightbulb, Wallet } from "lucide-react";

type Asset = { kind: string; name: string; sessions: number; errorSessions: number; errorRate: number; score: number | null; measured?: boolean; recommendation?: { severity: "good" | "info" | "warn"; title: string; detail: string } | null };
type Overview = {
  window: { days: number; since: string };
  sessionHealth: { sessions: number; cleanSessions: number; cleanRate: number | null; score: number | null; avgDenialsPerSession: number; avgErrorsPerSession: number };
  errorSignal?: boolean;
  assetReliability: Asset[];
  agentAcceptance: { available: true; accepted: number; rejected: number; rate: number; score: number } | { available: false };
};

// A 0-100 quality score → a StatTile tone (good ≥ 80, else needs-attention).
const tone = (s: number | null): "default" | "good" | "warn" => (s == null ? "default" : s >= 80 ? "good" : "warn");
const scoreVariant = (s: number) => (s >= 80 ? "success" : s >= 50 ? "warning" : "destructive");
const pct = (n: number | null) => (n == null ? "—" : `${n}`);
const fmtTs = (ts: string) => { const d = ts ? new Date(ts) : null; return d && !isNaN(d.getTime()) ? d.toLocaleString() : "—"; };

// A click-to-expand detail row: renders a label/value grid (booleans as yes/no) plus an optional external
// link. Reused under the session / reviewer / PR tables to reveal each row's stored evidence.
// A deterministic "how to improve" recommendation attached to a score (server-computed, one source of truth).
type Rec = { severity: "good" | "info" | "warn"; title: string; detail: string };
function RecCallout({ rec, className = "" }: { rec?: Rec | null; className?: string }) {
  if (!rec) return null;
  const tone = rec.severity === "warn" ? "border-warning/30 bg-warning/5 text-amber-700 dark:text-amber-400"
    : rec.severity === "good" ? "border-success/30 bg-success/5 text-success"
    : "border-primary/20 bg-primary/5 text-foreground";
  return (
    <div className={`rounded-md border px-3 py-2 text-xs ${tone} ${className}`}>
      <span className="font-semibold">{rec.severity === "good" ? "✓ " : "How to improve — "}{rec.title}.</span>{" "}
      <span className="opacity-90">{rec.detail}</span>
    </div>
  );
}

function DetailRow({ colSpan, entries, link, children, rec }: { colSpan: number; entries: [string, unknown][]; link?: { href: string; label: string }; children?: any; rec?: Rec | null }) {
  const shown = entries.filter(([, v]) => v !== undefined && v !== null && v !== "");
  return (
    <TR className="bg-muted/20">
      <TD colSpan={colSpan} className="px-4 py-3">
        <RecCallout rec={rec} className="mb-2" />
        {shown.length > 0 && (
          <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs sm:grid-cols-3 lg:grid-cols-4">
            {shown.map(([k, v]) => (
              <div key={k} className="flex justify-between gap-2 border-b border-border/40 py-0.5">
                <span className="text-muted-foreground">{k}</span>
                <span className="font-medium tabular-nums">{typeof v === "boolean" ? (v ? "yes" : "no") : String(v)}</span>
              </div>
            ))}
          </div>
        )}
        {children}
        {link && <a href={link.href} target="_blank" rel="noreferrer" className="mt-2 inline-block text-xs text-primary underline">{link.label} ↗</a>}
      </TD>
    </TR>
  );
}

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
  // Provider preset for the Jev endpoint so the direct-vs-reseller URLs can't be mistyped. The endpoint
  // string stays the source of truth (server-side); the dropdown just fills the correct URL.
  const JEV_DIRECT = "https://api.typesafe.ai/v1/systemone";
  const JEV_RESELLER = "https://jev-ai.pro/api/v1/systemone";
  const jevProviderOf = (ep: string): "direct" | "reseller" | "custom" => (ep === JEV_DIRECT ? "direct" : ep === JEV_RESELLER ? "reseller" : ep ? "custom" : "direct");
  const [jevProvider, setJevProvider] = useState<"direct" | "reseller" | "custom">("direct");
  // GitHub / CodeRabbit PR-review scoring (opt-in). The token is write-only — the server returns only hasToken.
  type GhPolicy = { enabled: boolean; baseUrl: string; repos: string[]; lookbackDays: number; hasToken: boolean };
  type ScoreRow = { subjectId: string; value: number | null; confidence?: number | null; evaluator: string; evidence: any; ts: string; recommendation?: Rec | null };
  const [gh, setGh] = useState<GhPolicy | null>(null);
  const [ghToken, setGhToken] = useState("");
  const [ghReposInput, setGhReposInput] = useState("");
  const [ghMsg, setGhMsg] = useState("");
  const [reviewers, setReviewers] = useState<ScoreRow[]>([]);
  const [prs, setPrs] = useState<ScoreRow[]>([]);
  const [sessions, setSessions] = useState<ScoreRow[]>([]);
  // Click-to-expand row details (keys namespaced per table: sess:/rev:/pr:).
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggleRow = (k: string) => setExpanded((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  // Interactive props for a click-to-expand row — keyboard-accessible (Enter/Space), like StatTile.
  const rowProps = (k: string, activate?: () => void) => {
    const go = activate || (() => toggleRow(k));
    return {
      role: "button", tabIndex: 0, "aria-expanded": expanded.has(k),
      className: "cursor-pointer transition-colors hover:bg-muted/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2",
      onClick: go,
      onKeyDown: (e: any) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } },
    };
  };
  // Session-quality table filter/sort + per-session score history (trend across judge runs).
  const [sessDev, setSessDev] = useState("");
  const [sessMin, setSessMin] = useState(0);
  const [sessSort, setSessSort] = useState<"worst" | "best" | "recent">("worst");
  const [sessTrend, setSessTrend] = useState<Record<string, ScoreRow[]>>({});
  const [sessErr, setSessErr] = useState<Record<string, boolean>>({});
  // Leaderboard drill-down: filter the session table to one developer and scroll to it.
  const showDevSessions = (email: string) => { setSessDev(email); setSessMin(0); setTimeout(() => document.getElementById("session-quality")?.scrollIntoView({ behavior: "smooth", block: "start" }), 50); };
  // Fetch one session's full append-only history into the trend cache (marks an error on failure).
  const fetchTrend = (sid: string) => apiJson<ScoreRow[]>(`/quality/scores?subjectType=session&subjectId=${encodeURIComponent(sid)}&limit=50`)
    .then((rows) => setSessTrend((t) => ({ ...t, [sid]: rows })))
    .catch(() => setSessErr((e) => ({ ...e, [sid]: true })));
  // Open a session row and lazily load its score history (append-only → the trend across re-judges).
  const openSession = (sid: string, key: string) => {
    const opening = !expanded.has(key);
    toggleRow(key);
    if (opening && !sessTrend[sid]) { setSessErr((e) => { const n = { ...e }; delete n[sid]; return n; }); fetchTrend(sid); }
  };
  // After a re-judge the history changed — drop the cache and refresh any rows the user has open in place.
  const refreshSessionTrends = () => {
    const openSids = Array.from(expanded).filter((k) => k.startsWith("sess:")).map((k) => k.slice(5));
    setSessTrend({}); setSessErr({});
    openSids.forEach(fetchTrend);
  };
  // Phase 3 surfacing: per-person Coach (self) + team-lead Leaderboard (manager-scoped; 403 for others → hidden).
  type Nudge = { id: string; severity: "info" | "warn" | "good"; title: string; detail: string };
  type ModelEfficiency = { used: string; premiumShare: number; economyShare: number; savedUsd: number; suggestion: Rec | null };
  type Coach = { subject: string; sessions: number; score: number | null; avgDenials: number; avgErrors: number; aiQuality: number | null; nudges: Nudge[]; modelEfficiency?: ModelEfficiency };
  type LbRow = { key: string; label: string; email?: string | null; kind: string; team?: string | null; members?: number; sessions: number; score: number | null; avgDenials: number; avgErrors: number };
  const [coach, setCoach] = useState<Coach | null>(null);
  const [lb, setLb] = useState<LbRow[] | null>(null);
  const [lbGroup, setLbGroup] = useState<"user" | "team">("user");

  function load() {
    setLoading(true); setErr("");
    apiJson<Overview>(`/quality/overview?days=${days}`)
      .then(setData)
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [days]);
  useEffect(() => {
    apiJson<Policy>("/quality/policy").then((p) => {
      setPolicy(p);
      const prov = jevProviderOf(p.endpoint);
      setJevProvider(prov);
      // Self-heal a legacy enabled-but-no-endpoint state (the old save bug): persist the derived preset so the
      // server and the shown URL agree and Run judge works. Only direct/reseller have a preset to heal to.
      if (p.enabled && !p.endpoint && prov !== "custom") savePolicy({ endpoint: prov === "reseller" ? JEV_RESELLER : JEV_DIRECT });
    }).catch(() => setPolicy(null));
    /* eslint-disable-next-line */
  }, []);
  useEffect(() => { apiJson<GhPolicy>("/quality/github").then((g) => { setGh(g); setGhReposInput((g.repos || []).join("\n")); }).catch(() => setGh(null)); loadScoreboards(); /* eslint-disable-next-line */ }, []);

  function loadScoreboards() {
    apiJson<ScoreRow[]>("/quality/scores?subjectType=reviewer&limit=100").then(setReviewers).catch(() => setReviewers([]));
    apiJson<ScoreRow[]>("/quality/scores?subjectType=pr&limit=200").then(setPrs).catch(() => setPrs([]));
    apiJson<ScoreRow[]>("/quality/scores?subjectType=session&limit=100").then(setSessions).catch(() => setSessions([]));
  }
  useEffect(() => { apiJson<Coach>(`/quality/coach?days=${days}`).then(setCoach).catch(() => setCoach(null)); }, [days]);
  // The leaderboard is manager-scoped — a non-manager gets 403, so we just hide the card for them.
  useEffect(() => { apiJson<{ rows: LbRow[] }>(`/quality/leaderboard?groupBy=${lbGroup}&days=${days}`).then((r) => setLb(r.rows)).catch(() => setLb(null)); }, [days, lbGroup]);

  async function savePolicy(patch: Record<string, unknown>) {
    setSavingP(true); setErr(""); setJudgeMsg("");
    try { const p = await apiJson<Policy>("/quality/policy", { method: "PUT", body: JSON.stringify(patch) }); setPolicy(p); if ("apiKey" in patch) setKeyInput(""); }
    catch (e: any) { setErr(e.message); } finally { setSavingP(false); }
  }
  async function runJudge() {
    setSavingP(true); setErr(""); setJudgeMsg("Running…");
    try { const r = await apiJson<{ judged: number; skipped: string | number }>("/quality/judge", { method: "POST", body: JSON.stringify({ days: Number(days) }) }); setJudgeMsg(`Judged ${r.judged} session(s)${r.skipped ? ` (skipped ${r.skipped})` : ""}.`); loadScoreboards(); refreshSessionTrends(); }
    catch (e: any) { setErr(e.message); setJudgeMsg(""); } finally { setSavingP(false); }
  }
  async function saveGh(patch: Record<string, unknown>) {
    setSavingP(true); setErr(""); setGhMsg("");
    try { const g = await apiJson<GhPolicy>("/quality/github", { method: "PUT", body: JSON.stringify(patch) }); setGh(g); setGhReposInput((g.repos || []).join("\n")); if ("token" in patch) setGhToken(""); }
    catch (e: any) { setErr(e.message); } finally { setSavingP(false); }
  }
  async function syncGh() {
    setSavingP(true); setErr(""); setGhMsg("Syncing…");
    try { const r = await apiJson<{ synced: number; reviewers: number; skipped?: string }>("/quality/github/sync", { method: "POST", body: JSON.stringify({ days: Number(days) }) }); setGhMsg(r.skipped ? `Skipped (${r.skipped}).` : `Scored ${r.synced} PR(s), ${r.reviewers} reviewer(s).`); loadScoreboards(); }
    catch (e: any) { setErr(e.message); setGhMsg(""); } finally { setSavingP(false); }
  }
  const reviewerClass = (r: ScoreRow): string => String(r.evidence?.class || "human");

  const sh = data?.sessionHealth;
  const acc = data?.agentAcceptance;

  // Session-quality: distinct developers (for the filter) + the filtered/sorted view.
  const sessionDevs = Array.from(new Set(sessions.map((s) => s.evidence?.employee).filter(Boolean))).sort() as string[];
  const shownSessions = sessions
    .filter((s) => (!sessDev || s.evidence?.employee === sessDev) && (sessMin === 0 || (s.value != null && s.value >= sessMin)))
    .sort((a, b) =>
      sessSort === "recent" ? String(b.ts).localeCompare(String(a.ts))
        : sessSort === "best" ? (b.value ?? -1) - (a.value ?? -1)
          : (a.value ?? 101) - (b.value ?? 101),
    );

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

      {/* Per-person Coach (self-service) — the signed-in user's own signals + deterministic nudges. */}
      {coach && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><Lightbulb className="h-4 w-4" /> Your coaching</CardTitle>
            <CardDescription>
              Your own session quality this window — {coach.sessions} session{coach.sessions === 1 ? "" : "s"},
              {coach.score == null ? " no score yet" : ` ${coach.score}/100 clean`}
              {coach.aiQuality != null && `, AI-judged ${coach.aiQuality}/100`}. Nudges are deterministic — no content leaves your control plane.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {coach.nudges.map((n) => (
              <div key={n.id} className="flex items-start gap-3 rounded-md border bg-muted/20 px-3 py-2">
                <Badge variant={n.severity === "warn" ? "warning" : n.severity === "good" ? "success" : "muted"} className="mt-0.5 shrink-0">{n.severity === "warn" ? "action" : n.severity === "good" ? "good" : "info"}</Badge>
                <div className="min-w-0">
                  <div className="text-sm font-medium">{n.title}</div>
                  <div className="text-xs text-muted-foreground">{n.detail}</div>
                </div>
              </div>
            ))}
            {coach.modelEfficiency && coach.modelEfficiency.used && (
              <div className="rounded-md border bg-muted/20 px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                  <span className="flex items-center gap-1.5 font-medium"><Wallet className="h-3.5 w-3.5 text-muted-foreground" /> Model use</span>
                  <span className="text-muted-foreground">used: <span className="font-medium text-foreground">{coach.modelEfficiency.used}</span></span>
                  {coach.modelEfficiency.savedUsd > 0 && <span className="text-muted-foreground">routing saved: <span className="font-medium text-success">${coach.modelEfficiency.savedUsd.toFixed(2)}</span></span>}
                </div>
                {coach.modelEfficiency.suggestion
                  ? <RecCallout rec={coach.modelEfficiency.suggestion} className="mt-2" />
                  : <div className="mt-1.5 text-xs text-muted-foreground">Your model mix looks appropriate for this work — no change suggested.</div>}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Team-lead leaderboard (manager-scoped) — quality by developer or team, worst-first. Hidden for non-managers. */}
      {lb && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><Trophy className="h-4 w-4" /> Leaderboard</CardTitle>
            <CardDescription>Session quality rolled up {lbGroup === "team" ? "by team" : "by developer"}, worst first — where to coach next. Deterministic (clean-session rate); no content.</CardDescription>
            <div className="pt-2">
              <Select value={lbGroup} onChange={(e) => setLbGroup(e.target.value as "user" | "team")} className="h-9 w-[160px]">
                <option value="user">By developer</option>
                <option value="team">By team</option>
              </Select>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <THead><TR className="border-y bg-muted/30"><TH>{lbGroup === "team" ? "Team" : "Developer"}</TH><TH className="text-right">Sessions</TH><TH className="text-right">Avg denials</TH><TH className="text-right">Avg errors</TH><TH className="text-right">Score</TH></TR></THead>
              <TBody>
                {lb.map((r) => {
                  const drill = lbGroup === "user" && !!r.email;
                  const dp = drill ? { role: "button", tabIndex: 0, "aria-label": `${r.label} — view sessions`, className: "cursor-pointer transition-colors hover:bg-muted/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2", onClick: () => showDevSessions(r.email!), onKeyDown: (e: any) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); showDevSessions(r.email!); } } } : { className: "transition-colors hover:bg-muted/40" };
                  return (
                  <TR key={r.key} {...dp}>
                    <TD className="font-medium">{r.label}{drill && <span className="ml-1 text-xs text-primary">›</span>}{lbGroup === "user" && r.team ? <span className="ml-2 text-xs text-muted-foreground">{r.team}</span> : null}{lbGroup === "team" && r.members ? <span className="ml-2 text-xs text-muted-foreground">{r.members} member{r.members === 1 ? "" : "s"}</span> : null}</TD>
                    <TD className="text-right tabular-nums">{r.sessions}</TD>
                    <TD className="text-right tabular-nums">{r.avgDenials}</TD>
                    <TD className="text-right tabular-nums">{r.avgErrors}</TD>
                    <TD className="text-right">{r.score == null ? <span className="text-muted-foreground">—</span> : <Badge variant={scoreVariant(r.score)}>{r.score}</Badge>}</TD>
                  </TR>
                  );
                })}
                {!lb.length && <TR><TD colSpan={5} className="py-8 text-center text-sm text-muted-foreground">No session activity in this window yet.</TD></TR>}
              </TBody>
            </Table>
          </CardContent>
        </Card>
      )}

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
            <div className="grid gap-4 sm:grid-cols-3">
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Judge
                <Select aria-label="Quality judge" value={policy.enabled ? "on" : "off"} disabled={savingP} onChange={(e) => { const on = e.target.value === "on"; if (on && jevProvider === "custom" && !policy.endpoint.trim()) { setErr("Enter a custom endpoint before enabling the judge."); return; } const patch: Record<string, unknown> = { enabled: on }; if (on && jevProvider !== "custom") patch.endpoint = jevProvider === "reseller" ? JEV_RESELLER : JEV_DIRECT; savePolicy(patch); }} className="h-9">
                  <option value="off">Off</option>
                  <option value="on">On</option>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Provider
                <Select aria-label="Jev provider" value={jevProvider} disabled={savingP} onChange={(e) => { const v = e.target.value as "direct" | "reseller" | "custom"; setJevProvider(v); if (v === "direct") savePolicy({ endpoint: JEV_DIRECT }); else if (v === "reseller") savePolicy({ endpoint: JEV_RESELLER }); }} className="h-9">
                  <option value="direct">TypeSafe (direct — recommended)</option>
                  <option value="reseller">jev-ai.pro (reseller)</option>
                  <option value="custom">Custom endpoint</option>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Sample rate
                <Input type="number" min={0} max={1} step={0.1} value={policy.sampleRate} disabled={savingP} onChange={(e) => setPolicy({ ...policy, sampleRate: Number(e.target.value) })} onBlur={(e) => savePolicy({ sampleRate: Number(e.target.value) })} className="h-9" />
              </label>
            </div>
            {jevProvider === "custom" ? (
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Endpoint (https)
                <Input value={policy.endpoint} disabled={savingP} placeholder="https://your-typesafe-host/v1/systemone" onChange={(e) => setPolicy({ ...policy, endpoint: e.target.value })} onBlur={(e) => savePolicy({ endpoint: e.target.value })} className="h-9 font-mono" />
              </label>
            ) : (
              <div className="text-xs text-muted-foreground">Endpoint <span className="ml-1 font-mono text-foreground">{jevProvider === "reseller" ? JEV_RESELLER : JEV_DIRECT}</span></div>
            )}
            {jevProvider === "reseller" && (
              <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-inset ring-amber-200 dark:bg-amber-950/30 dark:text-amber-300 dark:ring-amber-900">
                <strong>Reseller — no DPA.</strong> jev-ai.pro proxies to TypeSafe and warns against submitting confidential data. CAGIS tokenizes PII &amp; secrets before sending, but for production use <strong>TypeSafe (direct)</strong> with a direct key under your own DPA. Your key must match the endpoint — a <span className="font-mono">sk_jev-ai_…</span> key only works with the reseller.
              </p>
            )}
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex min-w-[240px] flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">API key {policy.hasKey && <span className="font-normal text-success">(set)</span>}
                <Input type="password" value={keyInput} disabled={savingP} placeholder={policy.hasKey ? "•••••••• (leave blank to keep)" : jevProvider === "reseller" ? "sk_jev-ai_…" : "your TypeSafe key"} onChange={(e) => setKeyInput(e.target.value)} className="h-9 font-mono" />
              </label>
              <Button size="sm" variant="outline" disabled={savingP || !keyInput.trim()} onClick={() => savePolicy({ apiKey: keyInput.trim() })}>Save key</Button>
              <Button size="sm" disabled={savingP || !policy.enabled || !policy.endpoint.trim()} onClick={runJudge}><Play className="h-4 w-4" /> Run judge</Button>
              {judgeMsg && <span className="text-sm text-muted-foreground self-center">{judgeMsg}</span>}
            </div>
            <p className="text-xs text-amber-700">Enabling sends redacted transcript text to TypeSafe for scoring — ensure your DPA is in place. Per-user capture still follows Forensic review / Hosted-AI settings.</p>
          </CardContent>
        </Card>
      )}

      {/* Session quality — the Jev judge's output: one calibrated score per judged session (worst first). */}
      {sessions.length > 0 && (
        <Card id="session-quality">
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><Sparkles className="h-4 w-4" /> Session quality (Jev judge)</CardTitle>
            <CardDescription>Each judged session&apos;s calibrated goal-achievement score (0–100) — the AI reviewer&apos;s read of how well the session reached the user&apos;s goal. Click a row for details. Numbers only; no transcript stored here.</CardDescription>
            <div className="flex flex-wrap items-center gap-2 pt-2">
              <Select aria-label="Filter by developer" value={sessDev} onChange={(e) => setSessDev(e.target.value)} className="h-9 w-[180px]">
                <option value="">All developers</option>
                {sessionDevs.map((d) => <option key={d} value={d}>{d}</option>)}
              </Select>
              <Select aria-label="Minimum score" value={String(sessMin)} onChange={(e) => setSessMin(Number(e.target.value))} className="h-9 w-[150px]">
                <option value="0">Any score</option>
                <option value="1">Score ≥ 1</option>
                <option value="50">Score ≥ 50</option>
                <option value="80">Score ≥ 80</option>
              </Select>
              <Select aria-label="Sort sessions" value={sessSort} onChange={(e) => setSessSort(e.target.value as "worst" | "best" | "recent")} className="h-9 w-[150px]">
                <option value="worst">Worst first</option>
                <option value="best">Best first</option>
                <option value="recent">Most recent</option>
              </Select>
              <span className="text-xs text-muted-foreground">{shownSessions.length} of {sessions.length}</span>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <THead><TR className="border-y bg-muted/30"><TH>Session</TH><TH>Developer</TH><TH className="text-right">Turns</TH><TH className="text-right">Confidence</TH><TH className="text-right">Score</TH></TR></THead>
              <TBody>
                {shownSessions.map((s) => {
                  const key = `sess:${s.subjectId}`;
                  return (
                    <Fragment key={key}>
                      <TR {...rowProps(key, () => openSession(s.subjectId, key))}>
                        <TD className="font-mono text-xs" title={s.subjectId}>{expanded.has(key) ? "▾ " : "▸ "}{s.subjectId.length > 22 ? s.subjectId.slice(0, 22) + "…" : s.subjectId}</TD>
                        <TD className="text-xs">{s.evidence?.employee || <span className="text-muted-foreground">—</span>}</TD>
                        <TD className="text-right tabular-nums">{s.evidence?.turns ?? "—"}</TD>
                        <TD className="text-right tabular-nums">{s.confidence == null ? "—" : `${Math.round(Number(s.confidence) * 100)}%`}</TD>
                        <TD className="text-right">{s.value == null ? <span className="text-muted-foreground">—</span> : <Badge variant={scoreVariant(s.value)}>{s.value}</Badge>}</TD>
                      </TR>
                      {expanded.has(key) && (
                        <DetailRow colSpan={5} entries={[["session id", s.subjectId], ["score", s.value], ["confidence", s.confidence == null ? null : `${Math.round(Number(s.confidence) * 100)}%`], ["developer", s.evidence?.employee], ["turns", s.evidence?.turns], ["evaluator", s.evaluator], ["judged", fmtTs(s.ts)]]} rec={s.recommendation}>
                          {sessTrend[s.subjectId] && sessTrend[s.subjectId].length > 1 ? (
                            <div className="mt-2">
                              <div className="mb-1 text-xs text-muted-foreground">Score trend across re-judges (oldest → newest)</div>
                              <div className="flex flex-wrap items-center gap-1">
                                {[...sessTrend[s.subjectId]].reverse().map((h, i, arr) => (
                                  <span key={i} className="flex items-center gap-1">
                                    <Badge variant={scoreVariant(h.value ?? 0)} title={fmtTs(h.ts)}>{h.value ?? "—"}</Badge>
                                    {i < arr.length - 1 && <span className="text-muted-foreground">→</span>}
                                  </span>
                                ))}
                              </div>
                            </div>
                          ) : sessTrend[s.subjectId] ? (
                            <div className="mt-2 text-xs text-muted-foreground">Judged once — re-run the judge to build a trend.</div>
                          ) : sessErr[s.subjectId] ? (
                            <div className="mt-2 text-xs text-warning">Couldn&apos;t load history — reopen the row to retry.</div>
                          ) : (
                            <div className="mt-2 text-xs text-muted-foreground">Loading history…</div>
                          )}
                        </DetailRow>
                      )}
                    </Fragment>
                  );
                })}
                {!shownSessions.length && <TR><TD colSpan={5} className="py-8 text-center text-sm text-muted-foreground">No sessions match the filter.</TD></TR>}
              </TBody>
            </Table>
            <p className="border-t px-4 py-3 text-xs text-muted-foreground">Latest score per session. Re-run the judge to refresh; scores accumulate as a trend. &quot;Skipped&quot; sessions in a run had no retained transcript to judge (forensic capture off, or nothing flagged for that session).</p>
          </CardContent>
        </Card>
      )}

      {/* GitHub / CodeRabbit PR-review scoring (opt-in). Poll-based over the tenant's own repos; stores
          counts/metadata only (never PR or comment body text). The token is write-only (never returned). */}
      {gh && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><GitPullRequest className="h-4 w-4" /> Code review scoring (GitHub / CodeRabbit)</CardTitle>
            <CardDescription>
              Rate pull requests on review hygiene, and rate <strong>reviewer comments</strong> on usefulness — CodeRabbit
              scored apart from your developers. Deterministic; pulls PR metadata with a read-only token and stores
              <strong> counts only, never comment or PR body text</strong>. <strong>Off by default.</strong>
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-4">
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Scoring
                <Select aria-label="GitHub scoring" value={gh.enabled ? "on" : "off"} disabled={savingP} onChange={(e) => saveGh({ enabled: e.target.value === "on" })} className="h-9">
                  <option value="off">Off</option>
                  <option value="on">On</option>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground sm:col-span-2">API base (blank = github.com)
                <Input value={gh.baseUrl === "https://api.github.com" ? "" : gh.baseUrl} disabled={savingP} placeholder="https://api.github.com" onChange={(e) => setGh({ ...gh, baseUrl: e.target.value })} onBlur={(e) => saveGh({ baseUrl: e.target.value.trim() })} className="h-9 font-mono" />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Lookback (days)
                <Input type="number" min={1} max={365} value={gh.lookbackDays} disabled={savingP} onChange={(e) => setGh({ ...gh, lookbackDays: Number(e.target.value) })} onBlur={(e) => saveGh({ lookbackDays: Number(e.target.value) })} className="h-9" />
              </label>
            </div>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Repositories (one <span className="font-mono">owner/name</span> per line)
              <textarea value={ghReposInput} disabled={savingP} placeholder={"acme/api\nacme/web"} onChange={(e) => setGhReposInput(e.target.value)} onBlur={() => { const list = ghReposInput.split(/\s+/).map((s) => s.trim()).filter(Boolean); if (list.join("\n") !== (gh.repos || []).join("\n")) saveGh({ repos: list }); }} rows={3} className="rounded-md border bg-background px-3 py-2 font-mono text-sm" />
            </label>
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex min-w-[240px] flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">Access token {gh.hasToken && <span className="font-normal text-success">(set)</span>}
                <Input type="password" value={ghToken} disabled={savingP} placeholder={gh.hasToken ? "•••••••• (leave blank to keep)" : "ghp_… or github_pat_…"} onChange={(e) => setGhToken(e.target.value)} className="h-9 font-mono" />
              </label>
              <Button size="sm" variant="outline" disabled={savingP || !ghToken.trim()} onClick={() => saveGh({ token: ghToken.trim() })}>Save token</Button>
              <Button size="sm" disabled={savingP || !gh.enabled} onClick={syncGh}><RefreshCw className="h-4 w-4" /> Sync &amp; score</Button>
              {ghMsg && <span className="text-sm text-muted-foreground self-center">{ghMsg}</span>}
            </div>
            <p className="text-xs text-muted-foreground">Needs a token with read access to the repos&apos; pull requests (fine-grained: Pull requests → Read). Only PR/review/comment counts are read — no code, no comment text leaves your control plane.</p>
          </CardContent>
        </Card>
      )}

      {(reviewers.length > 0 || prs.length > 0) && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2"><Bot className="h-4 w-4" /> Reviewer usefulness</CardTitle>
              <CardDescription>Share of each reviewer&apos;s comments that were addressed — the review thread resolved or the flagged code changed — or endorsed (👍). CodeRabbit vs your developers.</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <THead><TR className="border-y bg-muted/30"><TH>Reviewer</TH><TH>Type</TH><TH className="text-right">Comments</TH><TH className="text-right">Useful</TH><TH className="text-right">Score</TH></TR></THead>
                <TBody>
                  {reviewers.map((r) => {
                    const key = `rev:${r.subjectId}`;
                    return (
                      <Fragment key={key}>
                        <TR {...rowProps(key)}>
                          <TD className="font-medium font-mono text-xs">{expanded.has(key) ? "▾ " : "▸ "}{r.subjectId}</TD>
                          <TD><Badge variant={reviewerClass(r) === "coderabbit" ? "primary" : reviewerClass(r) === "human" ? "outline" : "muted"}>{reviewerClass(r)}</Badge></TD>
                          <TD className="text-right tabular-nums">{r.evidence?.comments ?? 0}</TD>
                          <TD className="text-right tabular-nums">{r.evidence?.useful ?? 0}</TD>
                          <TD className="text-right">{r.value == null ? <span className="text-muted-foreground">—</span> : <Badge variant={scoreVariant(r.value)}>{r.value}</Badge>}</TD>
                        </TR>
                        {expanded.has(key) && (
                          <DetailRow colSpan={5} entries={[["type", r.evidence?.class], ["comments", r.evidence?.comments], ["useful", r.evidence?.useful], ["addressed (resolved / outdated)", r.evidence?.outdated], ["endorsed (👍)", r.evidence?.endorsed], ["changes requested", r.evidence?.changesRequested], ["evaluator", r.evaluator]]} rec={r.recommendation} />
                        )}
                      </Fragment>
                    );
                  })}
                  {!reviewers.length && <TR><TD colSpan={5} className="py-8 text-center text-sm text-muted-foreground">No reviewer scores yet — enable scoring and Sync.</TD></TR>}
                </TBody>
              </Table>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2"><GitPullRequest className="h-4 w-4" /> PR quality</CardTitle>
              <CardDescription>Review hygiene per PR: landed, human-reviewed, CodeRabbit-checked, minus change-request friction.</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <THead><TR className="border-y bg-muted/30"><TH>Pull request</TH><TH className="text-right">Reviews</TH><TH>Signals</TH><TH className="text-right">Score</TH></TR></THead>
                <TBody>
                  {prs.map((r) => {
                    const key = `pr:${r.subjectId}`;
                    const [repoPart, num] = r.subjectId.split("#");
                    // Derive the web host from the configured API base so GitHub Enterprise links are correct.
                    const webBase = !gh || gh.baseUrl === "https://api.github.com" ? "https://github.com" : (() => { try { return new URL(gh.baseUrl).origin; } catch { return "https://github.com"; } })();
                    const ghHref = num && repoPart ? `${webBase}/${repoPart}/pull/${num}` : undefined;
                    return (
                      <Fragment key={key}>
                        <TR {...rowProps(key)}>
                          <TD className="font-medium font-mono text-xs">{expanded.has(key) ? "▾ " : "▸ "}{r.subjectId}</TD>
                          <TD className="text-right tabular-nums">{r.evidence?.humanReviews ?? 0}</TD>
                          <TD className="space-x-1">
                            {r.evidence?.merged && <Badge variant="success">merged</Badge>}
                            {r.evidence?.coderabbitReviewed && <Badge variant="primary">CodeRabbit</Badge>}
                            {r.evidence?.changesRequestedRounds > 1 && <Badge variant="warning">{r.evidence.changesRequestedRounds}× changes</Badge>}
                          </TD>
                          <TD className="text-right">{r.value == null ? <span className="text-muted-foreground">—</span> : <Badge variant={scoreVariant(r.value)}>{r.value}</Badge>}</TD>
                        </TR>
                        {expanded.has(key) && (
                          <DetailRow colSpan={4} link={ghHref ? { href: ghHref, label: "View PR on GitHub" } : undefined} entries={[["repo", r.evidence?.repo], ["merged", r.evidence?.merged], ["human reviews", r.evidence?.humanReviews], ["CodeRabbit checked", r.evidence?.coderabbitReviewed], ["changes-requested rounds", r.evidence?.changesRequestedRounds], ["review comments", r.evidence?.reviewComments], ["CodeRabbit comments", r.evidence?.coderabbitComments], ["time to merge (h)", r.evidence?.timeToMergeHours], ["evaluator", r.evaluator]]} rec={r.recommendation} />
                        )}
                      </Fragment>
                    );
                  })}
                  {!prs.length && <TR><TD colSpan={4} className="py-8 text-center text-sm text-muted-foreground">No PR scores yet — enable scoring and Sync.</TD></TR>}
                </TBody>
              </Table>
            </CardContent>
          </Card>
        </div>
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
                  <TD className="font-medium">{a.name}
                    {a.recommendation && <div className={`mt-0.5 text-xs font-normal ${a.recommendation.severity === "warn" ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`} title={a.recommendation.detail}>{a.recommendation.title}</div>}
                  </TD>
                  <TD><Badge variant="outline">{a.kind}</Badge></TD>
                  <TD className="text-right tabular-nums">{a.sessions}</TD>
                  <TD className="text-right tabular-nums">{a.errorSessions}</TD>
                  <TD className="text-right">{a.score == null ? <span className="text-muted-foreground" title="No tool errors recorded in this window yet — reliability needs error signal to score.">—</span> : <Badge variant={scoreVariant(a.score)}>{a.score}</Badge>}</TD>
                </TR>
              ))}
              {!loading && !(data?.assetReliability || []).length && (
                <TR><TD colSpan={5} className="py-10 text-center text-sm text-muted-foreground">No skill/plugin/subagent activity in this window yet.</TD></TR>
              )}
            </TBody>
          </Table>
          {data && data.errorSignal === false && (data.assetReliability || []).length > 0 && (
            <p className="border-t bg-warning/5 px-4 py-3 text-xs text-amber-700 dark:text-amber-400">
              No tool errors were recorded in this window, so reliability isn&apos;t scored yet (shown as &quot;—&quot;, not a misleading 100%). A genuinely clean window can simply have none. If you expected errors, check that the endpoints are enrolled and their PostToolUse hook is firing — tool-error reporting ships with the CAGIS plugin (since v2.1.1).
            </p>
          )}
          <p className="border-t px-4 py-3 text-xs text-muted-foreground">
            Phase 0: deterministic first-party signals only — no model, no content. Rubric/LLM-judged output quality (per session and per PR) comes in later phases.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
