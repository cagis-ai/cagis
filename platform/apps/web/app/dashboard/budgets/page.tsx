"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Wallet } from "lucide-react";

type Budget = { enabled: boolean; monthlyUsdLimit: number | null; perUserMonthlyUsdLimit: number | null; onExceed: "block" | "warn" };
type Status = { enabled: boolean; over: boolean; blocked: boolean; orgSpendUsd: number; orgLimitUsd: number | null };
const EMPTY: Budget = { enabled: false, monthlyUsdLimit: null, perUserMonthlyUsdLimit: null, onExceed: "block" };

export default function BudgetsPage() {
  const [b, setB] = useState<Budget>(EMPTY);
  const [status, setStatus] = useState<Status | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  function load() {
    apiJson<Budget>("/org/budget").then((d) => setB({ ...EMPTY, ...d })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
    apiJson<Status>("/usage/budget-status").then(setStatus).catch(() => setStatus(null));
  }
  useEffect(() => { load(); }, []);

  async function save() {
    setSaving(true); setErr(""); setMsg("");
    try {
      const r = await apiJson<Budget>("/org/budget", { method: "PUT", body: JSON.stringify(b) });
      setB({ ...EMPTY, ...r }); setMsg("Saved — the gateway enforces it within ~30s.");
      apiJson<Status>("/usage/budget-status").then(setStatus).catch(() => {});
    } catch (e: any) { setErr(e.message); } finally { setSaving(false); }
  }

  const numField = (v: number | null) => (v == null ? "" : String(v));
  const pct = status && status.orgLimitUsd ? Math.min(100, Math.round((status.orgSpendUsd / status.orgLimitUsd) * 100)) : null;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2"><Wallet className="h-6 w-6" /> LLM budgets</h1>
        <p className="text-muted-foreground">Cap monthly model spend routed through the Reins gateway. Enforced off metered usage; requires <b>LLM routing</b> to be on.</p>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      {msg && <div className="rounded-md bg-emerald-50 text-emerald-700 text-sm px-3 py-2">{msg}</div>}

      {loading ? <div className="text-sm text-muted-foreground">Loading…</div> : (
        <>
          {status && status.enabled && status.orgLimitUsd != null && (
            <Card>
              <CardHeader><CardTitle className="text-base">This month {status.blocked ? <Badge variant="destructive">blocked</Badge> : status.over ? <Badge variant="warning">over</Badge> : <Badge variant="success">within budget</Badge>}</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                <div className="text-sm">Org spend: <b>${status.orgSpendUsd.toFixed(2)}</b> / ${status.orgLimitUsd.toFixed(2)}{pct != null && <span className="text-muted-foreground"> ({pct}%)</span>}</div>
                <div className="h-2 rounded bg-secondary overflow-hidden"><div className={`h-full ${status.over ? "bg-destructive" : "bg-primary"}`} style={{ width: `${pct ?? 0}%` }} /></div>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center justify-between">
                <span>Budget {b.enabled ? <Badge variant="success">enabled</Badge> : <Badge variant="muted">off</Badge>}</span>
                <Button size="sm" variant={b.enabled ? "outline" : "default"} disabled={saving} onClick={() => setB({ ...b, enabled: !b.enabled })}>{b.enabled ? "Turn off" : "Turn on"}</Button>
              </CardTitle>
              <CardDescription>Spend is summed per calendar month from metered gateway usage. Off → no limit is enforced.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1.5 max-w-xs">
                <div className="text-sm font-medium">Org monthly limit (USD)</div>
                <Input type="number" min="0" step="1" value={numField(b.monthlyUsdLimit)} placeholder="e.g. 500 (blank = none)" onChange={(e) => setB({ ...b, monthlyUsdLimit: e.target.value === "" ? null : Number(e.target.value) })} />
              </div>
              <div className="space-y-1.5 max-w-xs">
                <div className="text-sm font-medium">Per-user monthly limit (USD)</div>
                <Input type="number" min="0" step="1" value={numField(b.perUserMonthlyUsdLimit)} placeholder="e.g. 50 (blank = none)" onChange={(e) => setB({ ...b, perUserMonthlyUsdLimit: e.target.value === "" ? null : Number(e.target.value) })} />
              </div>
              <div className="space-y-1.5">
                <div className="text-sm font-medium">When a limit is reached</div>
                <div className="flex gap-2">
                  {(["block", "warn"] as const).map((m) => (
                    <Button key={m} size="sm" variant={b.onExceed === m ? "default" : "outline"} onClick={() => setB({ ...b, onExceed: m })}>
                      {m === "block" ? "Block calls (429)" : "Warn only (allow)"}
                    </Button>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">{b.onExceed === "block" ? "The gateway refuses further model calls until next month or the limit is raised." : "Calls still go through; over-budget responses are tagged with the X-Reins-Budget header."}</p>
              </div>
            </CardContent>
          </Card>

          <div className="flex items-center gap-3">
            <Button onClick={save} disabled={saving}>{saving ? "Saving…" : "Save budget"}</Button>
            <span className="text-xs text-muted-foreground">Enforcement is ~30s-eventual (the gateway caches policy). See <b>Usage &amp; cost</b> for the full spend breakdown.</span>
          </div>
        </>
      )}
    </div>
  );
}
