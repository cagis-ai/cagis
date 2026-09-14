"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { Dialog } from "@/components/ui/dialog";
import { Lightbulb, RefreshCw, Users, Boxes, Lock, Sparkles, Ban, Wallet, Wand2, Copy, Check, Loader2, PackageX, AlertTriangle } from "lucide-react";

type Rec = {
  id: string;
  kind: "team_skill" | "unused_install" | "used_not_inventoried" | "repeated_denial" | "repeated_failure" | "costly_vs_peers";
  priority: number;
  title: string;
  detail: string;
  asset: { kind: string; name: string };
  evidence: Record<string, any>;
};
type Data = { window: { days: number }; generatedAt: string; recommendations: Rec[] };

const KIND_LABEL: Record<string, string> = { skill: "Skill", mcp: "Plugin / MCP", subagent: "Subagent", tool: "Tool", cost: "Cost" };
// Per-kind presentation — an icon chip + a short tag, so the type of nudge reads at a glance.
const KINDS: Record<Rec["kind"], { icon: any; tag: string; tone: string }> = {
  team_skill: { icon: Users, tag: "Popular with your team", tone: "text-primary bg-primary/10" },
  unused_install: { icon: Boxes, tag: "Installed, unused", tone: "text-amber-700 bg-warning/10 dark:text-amber-400" },
  used_not_inventoried: { icon: PackageX, tag: "Not inventoried", tone: "text-amber-700 bg-warning/10 dark:text-amber-400" },
  repeated_denial: { icon: Ban, tag: "Repeatedly blocked", tone: "text-destructive bg-destructive/10" },
  repeated_failure: { icon: AlertTriangle, tag: "Repeated errors", tone: "text-destructive bg-destructive/10" },
  costly_vs_peers: { icon: Wallet, tag: "Cost signal", tone: "text-amber-700 bg-warning/10 dark:text-amber-400" },
};

type DraftResult =
  | { detected: false; reason?: string }
  | { detected: true; task: { label: string; count: number; sample: string }; draft: { slug: string; name: string; description: string; body: string } };

export default function CoachPage() {
  const [data, setData] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  // Recurring-task → skill: an explicit, self-initiated action (it reads the user's own redacted prompts),
  // kept separate from the passive metadata feed above.
  const [drafting, setDrafting] = useState(false);
  const [draft, setDraft] = useState<DraftResult | null>(null);
  const [draftOpen, setDraftOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  function findSkill() {
    setDrafting(true);
    setDraft(null);
    apiJson<DraftResult>("/recommendations/skill-draft")
      .then((d) => { setDraft(d); setDraftOpen(true); })
      .catch((e) => { setDraft({ detected: false, reason: e.message }); setDraftOpen(true); })
      .finally(() => setDrafting(false));
  }
  function copyBody() {
    const body = draft && draft.detected ? draft.draft.body : "";
    if (!body) return;
    navigator.clipboard?.writeText(body).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1800); }).catch(() => {});
  }

  function load() {
    setLoading(true);
    setErr("");
    apiJson<Data>("/recommendations")
      .then(setData)
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);

  const recs = data?.recommendations || [];

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Lightbulb}
        title="Coach"
        description="Personal suggestions to get more out of your AI agent — based only on how you already use it."
        actions={<Button variant="outline" size="sm" onClick={load} disabled={loading}><RefreshCw className="h-4 w-4" /> Refresh</Button>}
      />

      {/* Privacy framing is the whole point of this surface — say it up front. */}
      <div className="flex items-center gap-2.5 rounded-lg border bg-secondary/40 px-3.5 py-2.5 text-xs text-muted-foreground">
        <Lock className="h-3.5 w-3.5 shrink-0" />
        <span>Private to you. Built from your own usage <b className="font-medium text-foreground">metadata</b> — which skills and tools you run, how often — never your prompts or their contents.</span>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {loading ? (
        <Card><CardContent className="py-10 text-sm text-muted-foreground">Looking at how you work…</CardContent></Card>
      ) : recs.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-14 text-center">
            <div className="grid h-11 w-11 place-items-center rounded-xl bg-success/10 text-success"><Sparkles className="h-5 w-5" /></div>
            <div className="text-base font-semibold">Nothing to suggest right now</div>
            <p className="max-w-sm text-sm text-muted-foreground">You're making good use of what you have. As you (and your team) use more skills and agents, tailored suggestions will show up here.</p>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><Lightbulb className="h-4 w-4 text-muted-foreground" /> Suggestions for you</CardTitle>
            <CardDescription>{recs.length} idea{recs.length === 1 ? "" : "s"} to work faster with your agent{data?.window?.days ? `, from the last ${data.window.days} days` : ""}. Most useful first.</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <ul className="divide-y">
              {recs.map((r) => {
                const K = KINDS[r.kind];
                const Icon = K?.icon || Lightbulb;
                return (
                  <li key={r.id} className="flex items-start gap-3.5 px-6 py-4 transition-colors hover:bg-muted/40">
                    <div className={cn("mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-lg", K?.tone || "bg-primary/10 text-primary")}>
                      <Icon className="h-[18px] w-[18px]" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-foreground">{r.title}</span>
                        <Badge variant="muted" className="font-normal">{KIND_LABEL[r.asset.kind] || r.asset.kind}</Badge>
                      </div>
                      <p className="mt-1 text-sm text-muted-foreground">{r.detail}</p>
                      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                        <span className="font-medium uppercase tracking-wide text-[10px] opacity-70">{K?.tag}</span>
                        {r.kind === "team_skill" && (
                          <span className="tabular-nums">{r.evidence.adopters} {r.evidence.scope === "team" ? "teammate" : "colleague"}{r.evidence.adopters === 1 ? "" : "s"} · {r.evidence.runs} run{r.evidence.runs === 1 ? "" : "s"}</span>
                        )}
                        {r.kind === "unused_install" && (
                          <span className="tabular-nums">on {r.evidence.devices} machine{r.evidence.devices === 1 ? "" : "s"}</span>
                        )}
                        {r.kind === "used_not_inventoried" && (
                          <span className="tabular-nums">{r.evidence.invocations} run{r.evidence.invocations === 1 ? "" : "s"} · off-inventory</span>
                        )}
                        {r.kind === "repeated_denial" && (
                          <span className="tabular-nums">{r.evidence.denials} block{r.evidence.denials === 1 ? "" : "s"} · {r.evidence.sessions} session{r.evidence.sessions === 1 ? "" : "s"}</span>
                        )}
                        {r.kind === "repeated_failure" && (
                          <span className="tabular-nums">{r.evidence.failures} error{r.evidence.failures === 1 ? "" : "s"} · {r.evidence.sessions} session{r.evidence.sessions === 1 ? "" : "s"}</span>
                        )}
                        {r.kind === "costly_vs_peers" && (
                          <span className="tabular-nums">{r.evidence.multiple}× team median · {r.evidence.peers} peers</span>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}

      {/* Recurring-task → skill. This is the one action that looks at prompt text, so it's explicit
          (click), self-only, and reads the redacted forensic tier — the copy says so plainly. */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Wand2 className="h-4 w-4 text-primary" /> Turn a task you repeat into a skill</CardTitle>
          <CardDescription>Find a request you make over and over and draft a reusable skill for it — so you trigger it in one line instead of re-explaining it each time.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2 text-xs text-muted-foreground max-w-xl">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>Only when you click, and only yours: this looks at <b className="font-medium text-foreground">your own recent prompts</b> (redacted — secrets and personal data already masked) to spot the pattern. Nothing is shared.</span>
          </div>
          <Button onClick={findSkill} disabled={drafting}>
            {drafting ? <><Loader2 className="h-4 w-4 animate-spin" /> Looking…</> : <><Sparkles className="h-4 w-4" /> Find a repeatable task</>}
          </Button>
        </CardContent>
      </Card>

      <Dialog open={draftOpen} onClose={() => setDraftOpen(false)}
        title={draft?.detected ? "Draft skill ready" : "No repeatable task found yet"}
        description={draft?.detected ? `Built from ${draft.task.count} similar requests of your own.` : undefined}
        className="max-w-2xl">
        {draft?.detected ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-muted-foreground">Detected task:</span>
              <Badge variant="muted" className="font-normal">{draft.task.label}</Badge>
              <span className="text-xs text-muted-foreground">· seen {draft.task.count} times</span>
            </div>
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{draft.draft.slug}/SKILL.md</span>
                <Button variant="outline" size="sm" onClick={copyBody}>{copied ? <><Check className="h-3.5 w-3.5" /> Copied</> : <><Copy className="h-3.5 w-3.5" /> Copy</>}</Button>
              </div>
              <pre className="max-h-[42vh] overflow-auto rounded-lg border bg-muted/40 p-3 text-xs leading-relaxed whitespace-pre-wrap font-mono">{draft.draft.body}</pre>
            </div>
            <div className="rounded-lg border bg-secondary/40 px-3.5 py-2.5 text-xs text-muted-foreground">
              To use it now, save this to <code className="rounded bg-background px-1 py-0.5 font-mono">~/.claude/skills/{draft.draft.slug}/SKILL.md</code> — Claude Code picks it up next session. One-click install &amp; scheduling are coming.
            </div>
          </div>
        ) : (
          <p className="py-2 text-sm text-muted-foreground">
            {draft && "reason" in draft && draft.reason === "no-transcripts"
              ? "We don't have enough of your recent prompts captured to analyze yet — this needs forensic capture turned on for your workspace."
              : "No clearly repeated task stood out yet. Keep working with your agent and check back — once you ask for something similar a few times, we'll draft a skill for it."}
          </p>
        )}
      </Dialog>
    </div>
  );
}
