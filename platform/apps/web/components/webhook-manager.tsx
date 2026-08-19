"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Webhook as WebhookIcon, Send, Trash2, Copy, Check } from "lucide-react";

type Hook = {
  id: string; url: string; events: string[]; enabled: boolean; description: string;
  hasSecret: boolean; lastStatus: string | null; lastDeliveryAt: string | null; failureCount: number;
};

// Human labels for the event types the API exposes (WEBHOOK_EVENTS).
const EVENT_LABELS: Record<string, string> = {
  "request.blocked": "Blocked requests (deny)",
  "request.flagged": "Flagged for review (ask)",
  "pii.detected": "PII / secret detections",
  "injection.detected": "Prompt-injection / jailbreak",
  "mcp.threat_detected": "MCP threats (typosquat / drift)",
  "decision.logged": "All decisions (full trail → SIEM)",
};

function StatusBadge({ h }: { h: Hook }) {
  if (!h.lastStatus) return <Badge variant="muted">no deliveries yet</Badge>;
  const ok = /^2\d\d$/.test(h.lastStatus);
  return <Badge variant={ok ? "success" : "destructive"}>{ok ? "delivering" : h.lastStatus}{!ok && h.failureCount ? ` ·${h.failureCount}` : ""}</Badge>;
}

export function WebhookManager() {
  const [hooks, setHooks] = useState<Hook[]>([]);
  const [allEvents, setAllEvents] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [revealed, setRevealed] = useState<{ id: string; secret: string } | null>(null);
  const [copied, setCopied] = useState(false);

  // new-webhook form
  const [url, setUrl] = useState("");
  const [desc, setDesc] = useState("");
  const [events, setEvents] = useState<string[]>([]);

  function load() {
    apiJson<{ events: string[]; webhooks: Hook[] }>("/integrations/webhooks")
      .then((d) => { setHooks(d.webhooks || []); setAllEvents(d.events || []); if (!events.length) setEvents(d.events || []); })
      .catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleEvent = (e: string) => setEvents((cur) => cur.includes(e) ? cur.filter((x) => x !== e) : [...cur, e]);

  async function create() {
    setBusy(true); setErr(""); setRevealed(null);
    try {
      const r = await apiJson<{ webhook: Hook; signingSecret: string }>("/integrations/webhooks", {
        method: "POST", body: JSON.stringify({ url: url.trim(), description: desc.trim(), events }),
      });
      setRevealed({ id: r.webhook.id, secret: r.signingSecret });
      setUrl(""); setDesc(""); setEvents(allEvents); load();
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }

  async function patch(id: string, body: any) {
    setErr("");
    try { const r = await apiJson<{ webhook: Hook; signingSecret?: string }>(`/integrations/webhooks/${id}`, { method: "PUT", body: JSON.stringify(body) }); if (r.signingSecret) setRevealed({ id, secret: r.signingSecret }); load(); }
    catch (e: any) { setErr(e.message); }
  }
  async function remove(id: string) {
    setErr("");
    try { await apiJson(`/integrations/webhooks/${id}`, { method: "DELETE" }); load(); } catch (e: any) { setErr(e.message); }
  }
  async function test(id: string) {
    setErr("");
    try { const r = await apiJson<{ ok: boolean; status: string }>(`/integrations/webhooks/${id}/test`, { method: "POST", body: "{}" }); if (!r.ok) setErr(`Test delivery: ${r.status}`); load(); }
    catch (e: any) { setErr(e.message); }
  }

  if (loading) return null;
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><WebhookIcon className="h-4 w-4 text-primary" /> Event webhooks</CardTitle>
          <CardDescription>
            Stream governance events to your SIEM or automation. CAGIS <b>POST</b>s a JSON payload to your HTTPS endpoint for
            each blocked / flagged request and PII detection. Every request is signed —
            <span className="font-mono text-xs"> X-CAGIS-Signature: t=&lt;ts&gt;,v1=HMAC_SHA256(secret, "&lt;ts&gt;.&lt;body&gt;")</span> —
            so you can verify it came from CAGIS. Detection payloads carry metadata only (detector + count), never the matched value.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {err && <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{err}</div>}
          {revealed && (
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-sm">
              <div className="font-semibold text-amber-700 dark:text-amber-400">Signing secret — copy it now, it won’t be shown again</div>
              <div className="mt-1.5 flex items-center gap-2">
                <code className="flex-1 truncate rounded bg-background/60 px-2 py-1 font-mono text-xs">{revealed.secret}</code>
                <Button size="sm" variant="outline" onClick={() => { navigator.clipboard?.writeText(revealed.secret); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
                  {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                </Button>
              </div>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5"><Label>Endpoint URL</Label><Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://siem.acme.com/hooks/cagis" className="font-mono text-xs" /></div>
            <div className="space-y-1.5"><Label>Description (optional)</Label><Input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Splunk HEC — SecOps" /></div>
          </div>
          <div>
            <Label className="text-xs text-muted-foreground">Events</Label>
            <div className="mt-1.5 flex flex-wrap gap-3">
              {allEvents.map((e) => (
                <label key={e} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={events.includes(e)} onChange={() => toggleEvent(e)} /> {EVENT_LABELS[e] || e}</label>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-3">
            <Button onClick={create} disabled={busy || !url.trim() || !events.length}>{busy ? "Adding…" : "Add webhook"}</Button>
            <span className="text-xs text-muted-foreground">HTTPS only. Private / internal hosts are rejected. Up to 10 per org.</span>
          </div>
        </CardContent>
      </Card>

      {hooks.length > 0 && (
        <Card><CardContent className="p-0 divide-y">
          {hooks.map((h) => (
            <div key={h.id} className="flex flex-wrap items-center gap-3 p-4">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <code className="truncate font-mono text-sm">{h.url}</code>
                  {!h.enabled && <Badge variant="muted">disabled</Badge>}
                  <StatusBadge h={h} />
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  {(h.events || []).map((e) => <Badge key={e} variant="outline" className="text-[10px]">{EVENT_LABELS[e] || e}</Badge>)}
                  {h.description && <span className="text-xs text-muted-foreground">· {h.description}</span>}
                  {h.lastDeliveryAt && <span className="text-xs text-muted-foreground">· last {new Date(h.lastDeliveryAt).toLocaleString()}</span>}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="outline" onClick={() => test(h.id)} title="Send a test event"><Send className="h-4 w-4" /> Test</Button>
                <Button size="sm" variant="outline" onClick={() => patch(h.id, { enabled: !h.enabled })}>{h.enabled ? "Disable" : "Enable"}</Button>
                <Button size="sm" variant="outline" onClick={() => patch(h.id, { rotateSecret: true })} title="Generate a new signing secret">Rotate secret</Button>
                <Button size="sm" variant="ghost" onClick={() => remove(h.id)} title="Delete"><Trash2 className="h-4 w-4 text-destructive" /></Button>
              </div>
            </div>
          ))}
        </CardContent></Card>
      )}
    </div>
  );
}
