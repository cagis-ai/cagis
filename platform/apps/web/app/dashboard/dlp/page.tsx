"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { RefreshCw, ShieldCheck, Play, Plus, Trash2 } from "lucide-react";

type DetectorPolicy = { id: string; name: string; category: string; action: string; custom?: boolean };
type Hit = { detector: string; category: string; count: number };
const catVariant = (c: string) => (c === "secret" ? "destructive" : "warning");
const ACTION_HELP: Record<string, string> = {
  default: "secret → block (prompt) / tokenize (output); PII → log",
  allow: "ignore — no action, not even logged",
  log: "record the detection, take no action",
  mask: "partial reveal in output (AKIA***5c); prompt logs",
  redact: "replace with [REDACTED] in output; prompt logs",
  tokenize: "reversible token + local vault in output; prompt logs",
  block: "block the prompt / suppress the output / escalate the action",
};

export default function DlpPage() {
  const [detectors, setDetectors] = useState<DetectorPolicy[]>([]);
  const [actions, setActions] = useState<string[]>([]);
  const [detections, setDetections] = useState<any[]>([]);
  const [text, setText] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [saving, setSaving] = useState("");
  const [err, setErr] = useState("");
  const [cd, setCd] = useState({ name: "", category: "pii", pattern: "" });
  const [adding, setAdding] = useState(false);

  function load() {
    setErr("");
    Promise.all([
      apiJson<{ actions: string[]; detectors: DetectorPolicy[] }>("/dlp/policy").catch(() => ({ actions: [], detectors: [] })),
      apiJson<any[]>("/detections").catch(() => []),
    ]).then(([p, det]) => { setDetectors(p.detectors); setActions(p.actions); setDetections(det); }).catch((e) => setErr(e.message));
  }
  useEffect(() => { load(); }, []);

  async function setAction(detector: string, action: string) {
    setSaving(detector);
    setErr("");
    setDetectors((ds) => ds.map((d) => (d.id === detector ? { ...d, action } : d))); // optimistic
    try { await apiJson("/dlp/policy", { method: "PUT", body: JSON.stringify({ detector, action }) }); }
    catch (e: any) { setErr(e.message); load(); }
    finally { setSaving(""); }
  }

  async function addCustom(e: any) {
    e.preventDefault(); setAdding(true); setErr("");
    try { await apiJson("/dlp/detectors", { method: "POST", body: JSON.stringify(cd) }); setCd({ name: "", category: "pii", pattern: "" }); load(); }
    catch (e: any) { setErr(e.message); }
    finally { setAdding(false); }
  }
  async function removeCustom(id: string) {
    if (!confirm("Delete this custom detector?")) return;
    try { await apiJson(`/dlp/detectors/${id}`, { method: "DELETE" }); load(); } catch (e: any) { alert(e.message); }
  }

  async function scan() {
    setScanning(true); setErr("");
    try { const r = await apiJson<{ hits: Hit[] }>("/dlp/test", { method: "POST", body: JSON.stringify({ text }) }); setHits(r.hits); }
    catch (e: any) { setErr(e.message); }
    finally { setScanning(false); }
  }

  const OPTIONS = ["default", ...actions];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">PII / DLP</h1>
          <p className="text-muted-foreground">Configure what each detector does to your agents' prompts, tool outputs, and actions. Detections are logged as metadata only — never the matched value.</p>
        </div>
        <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <Card>
        <CardContent className="p-0">
          <div className="flex items-center gap-2 px-4 pt-4 pb-2 text-sm font-medium"><ShieldCheck className="h-4 w-4" /> Detector policy</div>
          <Table>
            <THead><TR className="border-b"><TH>Detector</TH><TH>Type</TH><TH>Action</TH><TH>What it does</TH><TH></TH></TR></THead>
            <TBody>
              {detectors.map((d) => (
                <TR key={d.id}>
                  <TD className="font-medium">{d.name}{d.custom && <Badge variant="primary" className="ml-2">custom</Badge>}</TD>
                  <TD><Badge variant={catVariant(d.category)}>{d.category}</Badge></TD>
                  <TD>
                    <select
                      value={d.action}
                      disabled={saving === d.id}
                      onChange={(e) => setAction(d.id, e.target.value)}
                      className="h-8 rounded-md border bg-background px-2 text-sm capitalize"
                    >
                      {OPTIONS.map((a) => <option key={a} value={a}>{a}</option>)}
                    </select>
                  </TD>
                  <TD className="text-xs text-muted-foreground">{ACTION_HELP[d.action] || ""}</TD>
                  <TD className="text-right">{d.custom && <Button variant="ghost" size="sm" onClick={() => removeCustom(d.id)} title="Delete custom detector"><Trash2 className="h-4 w-4 text-destructive" /></Button>}</TD>
                </TR>
              ))}
              {detectors.length === 0 && <TR><TD colSpan={5} className="text-center text-muted-foreground py-8">No detectors loaded.</TD></TR>}
            </TBody>
          </Table>
          <form onSubmit={addCustom} className="flex flex-wrap items-end gap-2 border-t px-4 py-3">
            <div className="flex-1 min-w-[140px]"><label className="text-xs text-muted-foreground">Custom detector name</label><Input value={cd.name} onChange={(e) => setCd({ ...cd, name: e.target.value })} placeholder="e.g. Employee ID" className="h-8" required /></div>
            <div><label className="text-xs text-muted-foreground">Type</label><Select value={cd.category} onChange={(e) => setCd({ ...cd, category: e.target.value })} className="h-8"><option value="pii">pii</option><option value="secret">secret</option></Select></div>
            <div className="flex-1 min-w-[180px]"><label className="text-xs text-muted-foreground">Regex pattern</label><Input value={cd.pattern} onChange={(e) => setCd({ ...cd, pattern: e.target.value })} placeholder="EMP-\d{5}" className="h-8 font-mono" required /></div>
            <Button type="submit" size="sm" disabled={adding || !cd.name.trim() || !cd.pattern.trim()}><Plus className="h-4 w-4" /> {adding ? "Adding…" : "Add"}</Button>
          </form>
          <p className="px-4 pb-3 text-xs text-muted-foreground">
            Prompts can only be blocked or allowed (Claude Code can't rewrite a prompt) — so mask/redact/tokenize apply to <strong>tool output</strong>; on a prompt they log. Changes apply to each machine on its next session.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="py-5 space-y-3">
          <div className="text-sm font-medium">Test a detector</div>
          <Textarea rows={3} placeholder="Paste text to scan for PII / secrets…" value={text} onChange={(e) => setText(e.target.value)} />
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={scan} disabled={scanning || !text.trim()}><Play className="h-4 w-4" /> {scanning ? "Scanning…" : "Scan"}</Button>
            {hits && <span className="text-sm text-muted-foreground">{hits.length === 0 ? "No matches — clean." : `${hits.length} detector${hits.length === 1 ? "" : "s"} matched`}</span>}
          </div>
          {hits && hits.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {hits.map((h) => <Badge key={h.detector} variant={catVariant(h.category)}>{h.detector} ×{h.count}</Badge>)}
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
                  <TR><TD colSpan={5} className="text-center text-muted-foreground py-8">No detections yet.</TD></TR>
                )}
              </TBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
