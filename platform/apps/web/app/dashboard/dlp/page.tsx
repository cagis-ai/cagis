"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import Link from "next/link";
import { RefreshCw, ShieldCheck, Play, Plus, Trash2, ArrowRight, KeyRound, EyeOff, Wrench, AtSign } from "lucide-react";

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
  const [text, setText] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [saving, setSaving] = useState("");
  const [err, setErr] = useState("");
  const [cd, setCd] = useState({ name: "", category: "pii", pattern: "" });
  const [adding, setAdding] = useState(false);
  // Email allowlist — internal domains / specific addresses whose emails are NOT flagged as PII. Edited as
  // free text (one per line, or comma/space separated); parsed to arrays on save.
  const [allowDomains, setAllowDomains] = useState("");
  const [allowAddrs, setAllowAddrs] = useState("");
  const [savingAllow, setSavingAllow] = useState(false);
  const [allowMsg, setAllowMsg] = useState("");

  function load() {
    setErr("");
    apiJson<{ actions: string[]; detectors: DetectorPolicy[] }>("/dlp/policy")
      .then((p) => { setDetectors(p.detectors); setActions(p.actions); })
      .catch((e) => setErr(e.message));
    apiJson<{ domains: string[]; addresses: string[] }>("/dlp/allowlist")
      .then((a) => { setAllowDomains((a.domains || []).join("\n")); setAllowAddrs((a.addresses || []).join("\n")); })
      .catch((e) => setErr(e.message));
  }
  useEffect(() => { load(); }, []);

  // Split a textarea into tokens on newlines/commas/semicolons/whitespace, dropping blanks.
  const tokens = (s: string) => s.split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);

  async function saveAllowlist() {
    setSavingAllow(true); setErr(""); setAllowMsg("");
    try {
      const r = await apiJson<{ allowlist: { domains: string[]; addresses: string[] } }>("/dlp/allowlist", {
        method: "PUT", body: JSON.stringify({ domains: tokens(allowDomains), addresses: tokens(allowAddrs) }),
      });
      setAllowDomains((r.allowlist.domains || []).join("\n"));
      setAllowAddrs((r.allowlist.addresses || []).join("\n"));
      setAllowMsg("Saved — applies to each machine on its next session.");
    } catch (e: any) { setErr(e.message); }
    finally { setSavingAllow(false); }
  }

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
      <PageHeader
        icon={ShieldCheck}
        title="PII / DLP"
        description="Configure what each detector does to your agents' prompts, tool outputs, and actions. Detections are logged as metadata only — never the matched value."
        actions={<Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>}
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {/* KPIs — coverage at a glance: how many detectors, how many cover secrets, how many are ignored
          (a coverage gap), and how many the org added themselves. */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile label="Detectors" icon={ShieldCheck} value={detectors.length} sub="PII + secret patterns" />
        <StatTile label="Secret detectors" icon={KeyRound} value={detectors.filter((d) => d.category === "secret").length} sub="keys, tokens, credentials" />
        <StatTile label="Ignored" icon={EyeOff} value={detectors.filter((d) => d.action === "allow").length} tone={detectors.some((d) => d.action === "allow") ? "warn" : "good"} sub={detectors.some((d) => d.action === "allow") ? "not logged — coverage gap" : "all detectors act"} />
        <StatTile label="Custom" icon={Wrench} value={detectors.filter((d) => d.custom).length} sub="org-defined detectors" />
      </div>

      {/* Detector policy — the add-custom form sits in the card header (below a divider), directly above
          the table it feeds, so the controls and their result read as one unit. */}
      <Card>
        <CardHeader className="gap-4">
          <div>
            <CardTitle className="text-base">Detector policy</CardTitle>
            <CardDescription>What each detector does to prompts, tool outputs, and actions across your agents.</CardDescription>
          </div>
          <form onSubmit={addCustom} className="flex flex-wrap items-end gap-2 border-t pt-3">
            <label className="flex min-w-[160px] flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">Custom detector name
              <Input value={cd.name} onChange={(e) => setCd({ ...cd, name: e.target.value })} placeholder="e.g. Employee ID" className="h-9" required />
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Type
              <Select value={cd.category} onChange={(e) => setCd({ ...cd, category: e.target.value })} className="h-9 w-[120px]">
                <option value="pii">pii</option>
                <option value="secret">secret</option>
              </Select>
            </label>
            <label className="flex min-w-[200px] flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">Regex pattern
              <Input value={cd.pattern} onChange={(e) => setCd({ ...cd, pattern: e.target.value })} placeholder="EMP-\d{5}" className="h-9 font-mono" required />
            </label>
            <Button type="submit" size="sm" className="h-9" disabled={adding || !cd.name.trim() || !cd.pattern.trim()}><Plus className="h-4 w-4" /> {adding ? "Adding…" : "Add"}</Button>
          </form>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <THead><TR className="border-y bg-muted/30"><TH>Detector</TH><TH>Type</TH><TH>Action</TH><TH>What it does</TH><TH></TH></TR></THead>
            <TBody>
              {detectors.map((d) => (
                <TR key={d.id} className="transition-colors hover:bg-muted/40">
                  <TD className="font-medium">{d.name}{d.custom && <Badge variant="primary" className="ml-2">custom</Badge>}</TD>
                  <TD><Badge variant={catVariant(d.category)}>{d.category}</Badge></TD>
                  <TD>
                    <select
                      value={d.action}
                      disabled={saving === d.id}
                      onChange={(e) => setAction(d.id, e.target.value)}
                      className="h-9 rounded-md border bg-background px-2 text-sm capitalize"
                    >
                      {OPTIONS.map((a) => <option key={a} value={a}>{a}</option>)}
                    </select>
                  </TD>
                  <TD className="text-xs text-muted-foreground">{ACTION_HELP[d.action] || ""}</TD>
                  <TD className="text-right">{d.custom && <Button variant="ghost" size="sm" onClick={() => removeCustom(d.id)} title="Delete custom detector"><Trash2 className="h-4 w-4 text-destructive" /></Button>}</TD>
                </TR>
              ))}
              {detectors.length === 0 && <TR><TD colSpan={5} className="py-10 text-center text-sm text-muted-foreground">No detectors loaded.</TD></TR>}
            </TBody>
          </Table>
          <p className="border-t px-4 py-3 text-xs text-muted-foreground">
            Prompts can only be blocked or allowed (Claude Code can't rewrite a prompt) — so mask/redact/tokenize apply to <strong>tool output</strong>; on a prompt they log. Changes apply to each machine on its next session.
          </p>
        </CardContent>
      </Card>

      {/* Email allowlist — internal/own emails an org whitelists so they aren't flagged as PII. External
          addresses are still caught. Kills the "my own email was flagged" false positives. */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><AtSign className="h-4 w-4" /> Email allowlist</CardTitle>
          <CardDescription>
            Emails on these internal domains or exact addresses are <strong>not flagged</strong> as PII — external
            addresses still are. Use it to stop your own / colleagues&apos; work emails triggering detections.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
              Internal domains
              <Textarea aria-label="Internal domains" rows={4} className="font-mono" placeholder={"astrolabs.com\nacme.io"} value={allowDomains} onChange={(e) => setAllowDomains(e.target.value)} />
              <span className="font-normal">Bare domains, one per line. Subdomains are covered (e.g. <code>eng.astrolabs.com</code>).</span>
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
              Specific addresses
              <Textarea aria-label="Specific addresses" rows={4} className="font-mono" placeholder={"ceo@partner.com"} value={allowAddrs} onChange={(e) => setAllowAddrs(e.target.value)} />
              <span className="font-normal">Full addresses, one per line — for whitelisting an external contact you trust.</span>
            </label>
          </div>
          <div className="flex items-center gap-3">
            <Button size="sm" onClick={saveAllowlist} disabled={savingAllow}><ShieldCheck className="h-4 w-4" /> {savingAllow ? "Saving…" : "Save allowlist"}</Button>
            {allowMsg && <span className="text-sm text-muted-foreground">{allowMsg}</span>}
          </div>
        </CardContent>
      </Card>

      {/* Test a detector — paste text and see which detectors match, without leaving the config page. */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Test a detector</CardTitle>
          <CardDescription>Paste sample text to see which detectors would match — nothing is stored.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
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

      <Link href="/dashboard/dlp/detections" className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
        View all detections <ArrowRight className="h-4 w-4" />
      </Link>
    </div>
  );
}
