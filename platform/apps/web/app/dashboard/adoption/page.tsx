"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { RefreshCw } from "lucide-react";

type Row = any;
type Data = { rows: Row[]; latest: Row | null };
const nf = (n: any) => Number(n || 0).toLocaleString();
const pct = (n: any) => `${Number(n || 0).toFixed(0)}%`;

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card><CardContent className="py-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-2xl font-bold tracking-tight">{value}</div>
      {sub && <div className="text-xs text-muted-foreground mt-0.5">{sub}</div>}
    </CardContent></Card>
  );
}

export default function AdoptionPage() {
  const [data, setData] = useState<Data>({ rows: [], latest: null });
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  function load() {
    setLoading(true); setErr("");
    apiJson<Data>("/connectors/engagement").then((d) => setData({ rows: d.rows || [], latest: d.latest || null })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);

  const l = data.latest;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Adoption</h1>
          <p className="text-muted-foreground">Org-wide Claude engagement &amp; adoption (Enterprise Analytics) — active users, seat adoption, Cowork. Aggregate counts, no per-person data.</p>
        </div>
        <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
      </div>

      <div className="rounded-md border bg-secondary/40 text-xs text-muted-foreground px-3 py-2">
        Configure the Analytics API key (claude.ai → Organization settings → API) under <Link href="/dashboard/connectors" className="underline">Connectors → Claude Enterprise analytics</Link>, then <b>Sync now</b>. Data starts 2026-01-01, finalized with a 3-day lag.
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {l && (
        <>
          <div className="text-xs text-muted-foreground">Latest finalized day · {new Date(l.date).toLocaleDateString()}</div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Tile label="Assigned seats" value={nf(l.assignedSeats)} sub={`${nf(l.pendingInvites)} pending invites`} />
            <Tile label="Daily active" value={nf(l.dau)} sub={`${pct(l.dailyAdoptionRate)} of seats`} />
            <Tile label="Weekly active" value={nf(l.wau)} sub={`${pct(l.weeklyAdoptionRate)} of seats`} />
            <Tile label="Monthly active" value={nf(l.mau)} sub={`${pct(l.monthlyAdoptionRate)} of seats`} />
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Tile label="Cowork — daily" value={nf(l.coworkDau)} />
            <Tile label="Cowork — weekly" value={nf(l.coworkWau)} />
            <Tile label="Cowork — monthly" value={nf(l.coworkMau)} />
          </div>
        </>
      )}

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>Date</TH><TH>Seats</TH><TH>DAU</TH><TH>WAU</TH><TH>MAU</TH><TH>Daily %</TH><TH>Weekly %</TH><TH>Monthly %</TH></TR></THead>
              <TBody>
                {data.rows.map((r) => (
                  <TR key={r.id}>
                    <TD className="text-muted-foreground whitespace-nowrap">{new Date(r.date).toLocaleDateString()}</TD>
                    <TD className="tabular-nums">{nf(r.assignedSeats)}</TD>
                    <TD className="tabular-nums">{nf(r.dau)}</TD>
                    <TD className="tabular-nums">{nf(r.wau)}</TD>
                    <TD className="tabular-nums">{nf(r.mau)}</TD>
                    <TD className="tabular-nums">{pct(r.dailyAdoptionRate)}</TD>
                    <TD className="tabular-nums">{pct(r.weeklyAdoptionRate)}</TD>
                    <TD className="tabular-nums">{pct(r.monthlyAdoptionRate)}</TD>
                  </TR>
                ))}
                {data.rows.length === 0 && <TR><TD colSpan={8} className="text-center text-muted-foreground py-8">No engagement data yet. Add the Enterprise analytics connector, then Sync now.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
