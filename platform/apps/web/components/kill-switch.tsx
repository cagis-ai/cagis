"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { OctagonX, ShieldCheck } from "lucide-react";

type KS = { armed: boolean; reason: string | null; by: string | null; at: string | null };

// Emergency stop. When armed, the gate denies every agent action org-wide (immediate, per-call) and
// the permission sync locks new sessions. Reversible — disarm restores the normal policy.
export function KillSwitch() {
  const [ks, setKs] = useState<KS | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  function load() { apiJson<KS>("/policy/kill-switch").then(setKs).catch((e) => setErr(e.message)); }
  useEffect(() => { load(); }, []);

  async function set(armed: boolean) {
    setBusy(true); setErr("");
    try {
      const r = await apiJson<{ killSwitch: KS }>("/policy/kill-switch", { method: "POST", body: JSON.stringify({ armed, reason: reason.trim() }) });
      setKs(r.killSwitch); setReason("");
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }

  if (!ks) return null;

  return (
    <Card className={ks.armed ? "border-destructive bg-destructive/5" : ""}>
      <CardContent className="space-y-3 p-4">
        <div className="flex items-center gap-2">
          <OctagonX className={ks.armed ? "h-5 w-5 text-destructive" : "h-5 w-5 text-muted-foreground"} />
          <span className="text-base font-semibold">Emergency stop</span>
          {ks.armed && <span className="rounded-full bg-destructive px-2 py-0.5 text-xs font-semibold text-white">ACTIVE</span>}
        </div>

        {err && <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{err}</div>}

        {ks.armed ? (
          <>
            <p className="text-sm text-destructive">
              Every agent action across the org is being <b>denied</b> right now. New sessions are also locked at the Claude Code layer.
            </p>
            <div className="text-xs text-muted-foreground">
              {ks.reason && <>Reason: <b>{ks.reason}</b> · </>}
              {ks.by && <>armed by {ks.by} </>}
              {ks.at && <>· {new Date(ks.at).toLocaleString()}</>}
            </div>
            <Button variant="outline" onClick={() => set(false)} disabled={busy}>
              <ShieldCheck className="h-4 w-4" /> {busy ? "Disarming…" : "Disarm — resume normal policy"}
            </Button>
          </>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              Instantly deny every agent action org-wide — a break-glass control for a suspected compromise or runaway agent. Takes effect on the next tool call; fully reversible.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional, shown in the audit trail)" className="h-9 max-w-sm" />
              <Button variant="destructive" onClick={() => set(true)} disabled={busy}>
                <OctagonX className="h-4 w-4" /> {busy ? "Arming…" : "Arm emergency stop"}
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
