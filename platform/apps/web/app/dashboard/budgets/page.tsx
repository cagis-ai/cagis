"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { Wallet } from "lucide-react";

type Budget = { enabled: boolean; monthlyUsdLimit: number | null; perUserMonthlyUsdLimit: number | null; onExceed: "block" | "warn"; inherits?: boolean };
type Status = { enabled: boolean; over: boolean; blocked: boolean; orgSpendUsd: number; orgLimitUsd: number | null };
const EMPTY: Budget = { enabled: false, monthlyUsdLimit: null, perUserMonthlyUsdLimit: null, onExceed: "block" };

// Which level's budget you're editing — the gateway enforces the most-specific one per developer
// (user → team → org), measuring it against that level's spend (user / team / org).
type Scope = { kind: "org" } | { kind: "team"; id: string } | { kind: "user"; id: string };
const budgetPath = (s: Scope) => (s.kind === "org" ? "/org/budget" : s.kind === "team" ? `/teams/${s.id}/budget` : `/users/${s.id}/budget`);
const scopeLabel = (s: Scope) => (s.kind === "org" ? "org" : s.kind === "team" ? "team" : "user");
const inheritsFrom = (s: Scope) => (s.kind === "user" ? "their team or the org" : "the org");

export default function BudgetsPage() {
  const [b, setB] = useState<Budget>(EMPTY);
  const [status, setStatus] = useState<Status | null>(null);
  const [scope, setScope] = useState<Scope>({ kind: "org" });
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  const [members, setMembers] = useState<{ id: string; username: string; email: string | null }[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  useEffect(() => {
    apiJson<{ id: string; name: string }[]>("/teams").then(setTeams).catch(() => {});
    apiJson<{ id: string; username: string; email: string | null }[]>("/users").then(setMembers).catch(() => {});
  }, []);

  function load() {
    setLoading(true);
    apiJson<Budget>(budgetPath(scope)).then((d) => setB({ ...EMPTY, ...d })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
    if (scope.kind === "org") apiJson<Status>("/usage/budget-status").then(setStatus).catch(() => setStatus(null));
    else setStatus(null); // per-team/user live spend status is a follow-up; the org gauge stays org-only
  }
  useEffect(() => { setErr(""); setMsg(""); load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [scope]);

  async function save() {
    setSaving(true); setErr(""); setMsg("");
    try {
      const r = await apiJson<Budget>(budgetPath(scope), { method: "PUT", body: JSON.stringify(b) });
      setB({ ...EMPTY, ...r }); setMsg("Saved — the gateway enforces it within ~30s.");
      if (scope.kind === "org") apiJson<Status>("/usage/budget-status").then(setStatus).catch(() => {});
    } catch (e: any) { setErr(e.message); } finally { setSaving(false); }
  }

  async function resetInherit() {
    setSaving(true); setErr(""); setMsg("");
    try {
      const r = await apiJson<Budget>(budgetPath(scope), { method: "PUT", body: JSON.stringify({ inherit: true }) });
      setB({ ...EMPTY, ...r }); setMsg(`Cleared — this ${scopeLabel(scope)} now inherits ${inheritsFrom(scope)}.`);
    } catch (e: any) { setErr(e.message); } finally { setSaving(false); }
  }

  const numField = (v: number | null) => (v == null ? "" : String(v));
  const pct = status && status.orgLimitUsd ? Math.min(100, Math.round((status.orgSpendUsd / status.orgLimitUsd) * 100)) : null;
  const limitLabel = scope.kind === "team" ? "Team monthly limit (USD)" : scope.kind === "user" ? "This developer's monthly limit (USD)" : "Org monthly limit (USD)";

  return (
    <div className="space-y-6">
      <PageHeader icon={Wallet} title="LLM budgets" description="Cap monthly model spend routed through the CAGIS gateway — for the whole org, a team (cost center), or one developer. Enforced off metered usage; requires LLM routing to be on." />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      {msg && <div className="rounded-md bg-success/10 text-success text-sm px-3 py-2">{msg}</div>}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Editing budget for</CardTitle>
          <CardDescription>Budgets <b>stack</b>: the org cap is always enforced, and a team or developer budget adds a <b>tighter</b> sub-cap on top (it can&apos;t loosen the org ceiling). Each level is measured against its own spend; the tightest breach blocks first.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Scope
              <Select className="h-9 w-[220px]" value={scope.kind}
                onChange={(e) => { const k = e.target.value as Scope["kind"]; setScope(k === "org" ? { kind: "org" } : k === "team" ? { kind: "team", id: teams[0]?.id || "" } : { kind: "user", id: members[0]?.id || "" }); }}>
                <option value="org">Whole org (default)</option>
                <option value="team" disabled={!teams.length}>A team{teams.length ? "" : " — none yet"}</option>
                <option value="user" disabled={!members.length}>A developer</option>
              </Select>
            </label>
            {scope.kind === "team" && (
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Team
                <Select className="h-9 w-[220px]" value={scope.id} onChange={(e) => setScope({ kind: "team", id: e.target.value })}>
                  {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </Select>
              </label>
            )}
            {scope.kind === "user" && (
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Developer
                <Select className="h-9 w-[260px]" value={scope.id} onChange={(e) => setScope({ kind: "user", id: e.target.value })}>
                  {members.map((m) => <option key={m.id} value={m.id}>{m.username}{m.email ? ` (${m.email})` : ""}</option>)}
                </Select>
              </label>
            )}
            {scope.kind !== "org" && (
              <div className="flex items-center gap-2 pb-0.5">
                <Badge variant={b.inherits ? "muted" : "primary"}>{b.inherits ? `inheriting ${inheritsFrom(scope)}` : "override active"}</Badge>
                {!b.inherits && <Button size="sm" variant="outline" disabled={saving} onClick={resetInherit}>Reset to inherit</Button>}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {loading ? <div className="text-sm text-muted-foreground">Loading…</div> : (
        <>
          {scope.kind === "org" && status && status.enabled && status.orgLimitUsd != null && (
            <div className="grid gap-4 sm:grid-cols-3">
              <StatTile
                label="Org spend this month"
                icon={Wallet}
                value={`$${status.orgSpendUsd.toFixed(2)}`}
                track={pct ?? 0}
                tone={status.over ? "warn" : "good"}
                sub={<>of ${status.orgLimitUsd.toFixed(2)}{pct != null ? ` (${pct}%)` : ""}</>}
              />
              <StatTile
                label="Monthly limit"
                value={`$${status.orgLimitUsd.toFixed(2)}`}
                sub="Org-wide cap for this calendar month"
              />
              <StatTile
                label="This month"
                value={status.blocked ? <Badge variant="destructive">blocked</Badge> : status.over ? <Badge variant="warning">over</Badge> : <Badge variant="success">within budget</Badge>}
                tone={status.over ? "warn" : "good"}
                sub={status.blocked ? "further calls are refused" : status.over ? "over the monthly cap" : "spend is under the cap"}
              />
            </div>
          )}

          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center justify-between">
                <span>Budget {b.enabled ? <Badge variant="success">enabled</Badge> : <Badge variant="muted">off</Badge>}</span>
                <Button size="sm" variant={b.enabled ? "outline" : "default"} disabled={saving} onClick={() => setB({ ...b, enabled: !b.enabled })}>{b.enabled ? "Turn off" : "Turn on"}</Button>
              </CardTitle>
              <CardDescription>Spend is summed per calendar month from metered gateway usage. Off → no limit is enforced.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <div className="text-sm font-medium">{limitLabel}</div>
                  <Input type="number" min="0" step="1" value={numField(b.monthlyUsdLimit)} placeholder="e.g. 500 (blank = none)" onChange={(e) => setB({ ...b, monthlyUsdLimit: e.target.value === "" ? null : Number(e.target.value) })} />
                </div>
                {scope.kind !== "user" && (
                  <div className="space-y-1.5">
                    <div className="text-sm font-medium">Per-user monthly limit (USD)</div>
                    <Input type="number" min="0" step="1" value={numField(b.perUserMonthlyUsdLimit)} placeholder="e.g. 50 (blank = none)" onChange={(e) => setB({ ...b, perUserMonthlyUsdLimit: e.target.value === "" ? null : Number(e.target.value) })} />
                    <p className="text-xs text-muted-foreground">A sub-cap applied to each developer within this {scopeLabel(scope)}.</p>
                  </div>
                )}
              </div>
              <div className="space-y-1.5 border-t pt-4">
                <div className="text-sm font-medium">When a limit is reached</div>
                <div className="flex flex-wrap gap-2">
                  {(["block", "warn"] as const).map((m) => (
                    <Button key={m} size="sm" variant={b.onExceed === m ? "default" : "outline"} onClick={() => setB({ ...b, onExceed: m })}>
                      {m === "block" ? "Block calls (429)" : "Warn only (allow)"}
                    </Button>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">{b.onExceed === "block" ? "The gateway refuses further model calls until next month or the limit is raised." : "Calls still go through; over-budget responses are tagged with the X-CAGIS-Budget header."}</p>
              </div>
            </CardContent>
          </Card>

          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={save} disabled={saving}>{saving ? "Saving…" : "Save budget"}</Button>
            <span className="text-xs text-muted-foreground">Enforcement is ~30s-eventual (the gateway caches policy). See <b>Usage &amp; cost</b> for the full spend breakdown.</span>
          </div>
        </>
      )}
    </div>
  );
}
