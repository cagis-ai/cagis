"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { RefreshCw, ShieldCheck, Play } from "lucide-react";

type Detector = { id: string; name: string; category: string };
type Hit = { detector: string; category: string; count: number };
const catVariant = (c: string) => (c === "secret" ? "destructive" : "warning");

export default function DlpPage() {
  const [detectors, setDetectors] = useState<Detector[]>([]);
  const [detections, setDetections] = useState<any[]>([]);
  const [text, setText] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [err, setErr] = useState("");

  function load() {
    setErr("");
    Promise.all([
      apiJson<Detector[]>("/dlp/detectors").catch(() => []),
      apiJson<any[]>("/detections").catch(() => []),
    ]).then(([d, det]) => { setDetectors(d); setDetections(det); }).catch((e) => setErr(e.message));
  }
  useEffect(() => { load(); }, []);

  async function scan() {
    setScanning(true);
    setErr("");
    try { const r = await apiJson<{ hits: Hit[] }>("/dlp/test", { method: "POST", body: JSON.stringify({ text }) }); setHits(r.hits); }
    catch (e: any) { setErr(e.message); }
    finally { setScanning(false); }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">PII / DLP</h1>
          <p className="text-muted-foreground">Detect secrets and personal data in your agents' inputs and outputs. Detections are logged as metadata only — never the matched value.</p>
        </div>
        <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <Card>
        <CardContent className="py-5 space-y-3">
          <div className="flex items-center gap-2 text-sm font-medium"><ShieldCheck className="h-4 w-4" /> Active detectors <span className="text-muted-foreground font-normal">({detectors.length})</span></div>
          <div className="flex flex-wrap gap-1.5">
            {detectors.map((d) => (
              <Badge key={d.id} variant={catVariant(d.category)}>{d.name}</Badge>
            ))}
            {detectors.length === 0 && <span className="text-sm text-muted-foreground">No detectors loaded.</span>}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="py-5 space-y-3">
          <div className="text-sm font-medium">Test a detector</div>
          <Textarea rows={4} placeholder="Paste text to scan for PII / secrets…" value={text} onChange={(e) => setText(e.target.value)} />
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={scan} disabled={scanning || !text.trim()}><Play className="h-4 w-4" /> {scanning ? "Scanning…" : "Scan"}</Button>
            {hits && <span className="text-sm text-muted-foreground">{hits.length === 0 ? "No matches — clean." : `${hits.length} detector${hits.length === 1 ? "" : "s"} matched`}</span>}
          </div>
          {hits && hits.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {hits.map((h) => (
                <Badge key={h.detector} variant={catVariant(h.category)}>{h.detector} ×{h.count}</Badge>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <div>
        <h2 className="text-sm font-semibold text-muted-foreground mb-2">Recent detections</h2>
        <Card>
          <CardContent className="p-0">
            <Table>
              <THead><TR className="border-b"><TH>When</TH><TH>Source</TH><TH>Detector</TH><TH>Count</TH><TH>Action</TH></TR></THead>
              <TBody>
                {detections.map((d) => (
                  <TR key={d.id}>
                    <TD className="text-muted-foreground whitespace-nowrap">{new Date(d.ts).toLocaleString()}</TD>
                    <TD>{d.source || "—"}</TD>
                    <TD className="font-medium">{d.detector}</TD>
                    <TD className="tabular-nums">{d.count}</TD>
                    <TD><Badge variant="muted">{d.action || "logged"}</Badge></TD>
                  </TR>
                ))}
                {detections.length === 0 && (
                  <TR><TD colSpan={5} className="text-center text-muted-foreground py-8">
                    No detections yet. Action-level scanning of agent tool inputs runs through the Reins approval hook — coming online next.
                  </TD></TR>
                )}
              </TBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
