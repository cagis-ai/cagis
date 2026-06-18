"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { RefreshCw, Activity, ArrowDownToLine, ArrowUpFromLine, DollarSign, Info } from "lucide-react";

type Summary = { events: number; inputTokens: number; outputTokens: number; costUsd: number; byModel: Record<string, number> };
const EMPTY: Summary = { events: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, byModel: {} };
const RANGES = [7, 30, 90];
const fmt = (n: number) => n.toLocaleString();

export default function UsagePage() {
  const [data, setData] = useState<Summary>(EMPTY);
  const [days, setDays] = useState(30);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  function load() {
    setLoading(true);
    setErr("");
    apiJson<Summary>(`/usage/summary?days=${days}`).then((d) => setData({ ...EMPTY, ...d })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [days]);

  const models = Object.entries(data.byModel || {}).sort((a, b) => b[1] - a[1]);
  const maxTok = models.length ? Math.max(...models.map((m) => m[1])) : 0;

  const STATS = [
    { label: "Events", value: fmt(data.events), icon: Activity },
    { label: "Input tokens", value: fmt(data.inputTokens), icon: ArrowDownToLine },
    { label: "Output tokens", value: fmt(data.outputTokens), icon: ArrowUpFromLine },
    { label: "Est. cost", value: `$${data.costUsd.toFixed(2)}`, icon: DollarSign },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Usage &amp; cost</h1>
          <p className="text-muted-foreground">Token usage and estimated spend across your org's AI agents.</p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex w-fit gap-1 rounded-lg border p-1">
            {RANGES.map((r) => (
              <button
                key={r}
                onClick={() => setDays(r)}
                className={cn("rounded-md px-3 py-1 text-sm font-medium transition-colors", days === r ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary")}
              >
                {r}d
              </button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
        </div>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <div className="grid grid-cols-4 gap-4">
        {STATS.map((s) => {
          const Icon = s.icon;
          return (
            <Card key={s.label}>
              <CardContent className="py-5">
                <div className="flex items-center gap-2 text-sm text-muted-foreground"><Icon className="h-4 w-4" /> {s.label}</div>
                <div className="mt-2 text-2xl font-bold tabular-nums">{loading ? "…" : s.value}</div>
              </CardContent>
            </Card>
          );
        })}
      </div>

      <Card>
        <CardContent className="p-0">
          {models.length === 0 ? (
            <div className="flex items-start gap-3 p-6 text-sm text-muted-foreground">
              <Info className="h-4 w-4 mt-0.5 shrink-0" />
              <div>
                No usage recorded for this period. The Reins plugin forwards Claude Code token metrics over OpenTelemetry —
                set <code className="text-foreground">CLAUDE_CODE_ENABLE_TELEMETRY=1</code> and point the OTLP exporter at <code className="text-foreground">/v1/otlp</code> on your Reins server to start collecting.
              </div>
            </div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>Model</TH><TH>Tokens</TH><TH className="w-1/2"></TH></TR></THead>
              <TBody>
                {models.map(([model, tok]) => (
                  <TR key={model}>
                    <TD className="font-medium">{model}</TD>
                    <TD className="tabular-nums text-muted-foreground">{fmt(tok)}</TD>
                    <TD>
                      <div className="h-2 rounded-full bg-secondary">
                        <div className="h-2 rounded-full bg-primary" style={{ width: `${maxTok ? (tok / maxTok) * 100 : 0}%` }} />
                      </div>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
