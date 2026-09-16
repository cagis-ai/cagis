"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Select } from "@/components/ui/select";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { UsersRound, Wallet, Users, Route } from "lucide-react";
import { cn } from "@/lib/utils";

// Capability keys → friendly labels (kept in parity with the People page). A member shows an amber
// chip for each capability their org/self has turned OFF; "all on" when nothing is disabled.
const CAP_LABELS: Record<string, string> = { gate: "Gating", dlp: "PII/DLP", audit: "Audit", ask: "Ask", inventory: "Inventory", forensics: "Forensics", hosted_visibility: "Hosted AI" };

type Cap = Record<string, boolean>;
type Member = {
  id: string; username: string; email: string | null; role: string; hasToken: boolean;
  capabilities: Cap; costUsd: number; events: number; activeDays: number; lastSeen: string | null;
  inputTokens: number; outputTokens: number;
};
type Budget = { enabled: boolean; monthlyUsdLimit: number | null; perUserMonthlyUsdLimit: number | null; onExceed: string; inherits?: boolean };
type Routing = { enabled: boolean; primary: string; providers: string[]; hasOwnKey: boolean; inherits?: boolean };
type TeamData = {
  team: { id: string; name: string; budget: Budget; routing: Routing; spendUsd: number; orgRoutingEnabled?: boolean; orgBudgetEnabled?: boolean };
  members: Member[];
  totals: { members: number; costUsd: number };
  days: number;
};
type LedTeam = { id: string; name: string };

const usd = (n: number) => `$${(n || 0).toFixed(2)}`;
const fmtDate = (s: string | null) => {
  if (!s) return "—";
  const d = new Date(s);
  return isNaN(d.getTime()) ? "—" : d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
};
const capsOff = (c: Cap) => Object.entries(c || {}).filter(([, v]) => v === false).map(([k]) => CAP_LABELS[k] || k);

export default function MyTeamPage() {
  const [teams, setTeams] = useState<LedTeam[]>([]);
  const [teamId, setTeamId] = useState<string>("");
  const [data, setData] = useState<TeamData | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  // Which teams does the signed-in user lead? (/auth/me → leadsTeamIds). Drives the switcher.
  useEffect(() => {
    apiJson<{ leadsTeamIds?: LedTeam[] }>("/auth/me")
      .then((me) => {
        const led = me.leadsTeamIds || [];
        setTeams(led);
        if (led.length) setTeamId(led[0].id);
        else setLoading(false);
      })
      .catch((e) => { setErr(e.message); setLoading(false); });
  }, []);

  useEffect(() => {
    if (!teamId) return;
    setLoading(true); setErr("");
    apiJson<TeamData>(`/teams/${teamId}/members?days=30`)
      .then(setData)
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }, [teamId]);

  const t = data?.team;
  const cap = t?.budget?.enabled ? t.budget.monthlyUsdLimit : null;
  const burn = cap ? Math.round(((t!.spendUsd || 0) / cap) * 100) : null;
  const overBudget = cap != null && (t!.spendUsd || 0) >= cap;
  // Only show the gateway/cost tiles when they're meaningful. LLM routing is a gateway feature — hide it
  // unless routing is enabled at the team OR org level (a team that "inherits" an org with no gateway is
  // NOT actually routed). Show Team spend when cost governance is on (routing/budget) OR real cost exists.
  const routingOn = !!(t?.routing?.enabled || t?.orgRoutingEnabled);
  const costGovOn = routingOn || !!(t?.budget?.enabled || t?.orgBudgetEnabled);
  const showSpend = costGovOn || (t?.spendUsd || 0) > 0;
  // Per-member $ cost is only meaningful when the LLM gateway is metering spend — hide the column when
  // the gateway is off (routing disabled at both team and org level). Same signal as the LLM-routing tile;
  // otherwise every row reads $0.00 and implies cost governance that isn't actually running.
  const showCost = routingOn;
  const tileCount = 1 + (showSpend ? 1 : 0) + (routingOn ? 1 : 0); // Members is always shown

  return (
    <div className="space-y-6">
      <PageHeader
        icon={UsersRound}
        title="My team"
        description="Everything about the team you lead — each member's usage, cost and governance posture this month, plus your team's spend against its budget. Read-only; ask an admin to change caps or access."
        actions={teams.length > 1 ? (
          <Select value={teamId} onChange={(e) => setTeamId(e.target.value)} className="h-9 w-56">
            {teams.map((tm) => <option key={tm.id} value={tm.id}>{tm.name}</option>)}
          </Select>
        ) : undefined}
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {loading ? (
        <div className="text-sm text-muted-foreground">Loading…</div>
      ) : teams.length === 0 ? (
        <Card><CardContent className="py-10 text-center text-sm text-muted-foreground">You don&apos;t lead any team yet. When an admin makes you a team lead, your team&apos;s members and cost show up here.</CardContent></Card>
      ) : !t ? null : (
        <>
          {/* Summary — the numbers a cost-center owner checks first. The gateway/cost tiles only appear when
              they mean something (see routingOn / showSpend); when the LLM gateway is off, just Members shows. */}
          <div className={cn("grid gap-4", tileCount >= 3 ? "sm:grid-cols-3" : tileCount === 2 ? "sm:grid-cols-2" : "sm:grid-cols-1")}>
            {showSpend && (
              <StatTile
                label="Team spend (this month)" icon={Wallet}
                value={usd(t.spendUsd)}
                tone={overBudget ? "warn" : "default"}
                track={burn ?? undefined}
                sub={cap != null ? <>of {usd(cap)} cap{burn != null && ` · ${burn}%`}{t.budget.inherits && " · inherited"}</> : <>no team budget set{" "}<span className="opacity-70">(org budget still applies)</span></>}
              />
            )}
            <StatTile label="Members" icon={Users} value={data!.totals.members} sub={<>{data!.members.filter((m) => m.events > 0).length} active in 30d</>} />
            {routingOn && (
              <StatTile
                label="LLM routing" icon={Route}
                value={t.routing.enabled ? (t.routing.hasOwnKey ? "Own key" : "On") : "Inherited"}
                sub={t.routing.enabled ? (t.routing.hasOwnKey ? `own provider key${t.routing.primary ? ` · ${t.routing.primary}` : ""}` : "no team key — org key used") : "uses the org's routing"}
              />
            )}
          </div>

          {/* Per-member detail. */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Members</CardTitle>
              <CardDescription>{showCost ? "Each developer's metered cost + activity over the last 30 days and their governance capability overrides. Sorted by spend." : "Each developer's activity over the last 30 days and their governance capability overrides."}</CardDescription>
            </CardHeader>
            <CardContent className="px-0">
              <Table>
                <THead>
                  <TR>
                    <TH>Developer</TH><TH>Role</TH>{showCost && <TH className="text-right">Cost (30d)</TH>}
                    <TH className="text-right">Active days</TH><TH>Last seen</TH><TH>Governance</TH>
                  </TR>
                </THead>
                <TBody>
                  {data!.members.map((m) => {
                    const off = capsOff(m.capabilities);
                    return (
                      <TR key={m.id}>
                        <TD>
                          <div className="font-medium">{m.username}{!m.hasToken && <Badge variant="muted" className="ml-2">no agent</Badge>}</div>
                          {m.email && <div className="text-xs text-muted-foreground">{m.email}</div>}
                        </TD>
                        <TD><Badge variant={m.role === "tenant_admin" ? "primary" : "muted"}>{m.role === "tenant_admin" ? "admin" : m.role}</Badge></TD>
                        {showCost && <TD className="text-right tabular-nums font-medium">{usd(m.costUsd)}</TD>}
                        <TD className="text-right tabular-nums">{m.events > 0 ? m.activeDays : <span className="text-muted-foreground">idle</span>}</TD>
                        <TD className="text-sm text-muted-foreground">{fmtDate(m.lastSeen)}</TD>
                        <TD>
                          {off.length === 0
                            ? <Badge variant="success">all on</Badge>
                            : <div className="flex flex-wrap gap-1">{off.map((c) => <Badge key={c} variant="warning">{c} off</Badge>)}</div>}
                        </TD>
                      </TR>
                    );
                  })}
                  {data!.members.length === 0 && (
                    <TR><TD colSpan={showCost ? 6 : 5} className="py-6 text-center text-sm text-muted-foreground">No members assigned to this team yet.</TD></TR>
                  )}
                </TBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
