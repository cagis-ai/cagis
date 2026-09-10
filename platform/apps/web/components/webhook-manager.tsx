"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Webhook as WebhookIcon, Send, Trash2, Copy, Check } from "lucide-react";

type Hook = {
  id: string; kind: string; config: any; url: string; events: string[]; enabled: boolean; description: string;
  hasSecret: boolean; lastStatus: string | null; lastDeliveryAt: string | null; failureCount: number;
};

const EVENT_LABELS: Record<string, string> = {
  "request.blocked": "Blocked requests (deny)",
  "request.flagged": "Flagged for review (ask)",
  "pii.detected": "PII / secret detections",
  "injection.detected": "Prompt-injection / jailbreak",
  "mcp.threat_detected": "MCP threats (typosquat / drift)",
  "decision.logged": "All decisions (full trail → SIEM)",
  "audit.checkpoint": "Audit-chain checkpoints (tamper-evidence)",
};
const KINDS = [
  { id: "generic", label: "Generic (signed JSON)" },
  { id: "splunk_hec", label: "Splunk HEC" },
  { id: "datadog", label: "Datadog Logs" },
  { id: "sentinel", label: "Microsoft Sentinel" },
  { id: "elastic", label: "Elasticsearch / Elastic" },
  { id: "syslog", label: "Syslog (TCP/TLS)" },
];
const KIND_LABEL: Record<string, string> = { generic: "Generic", splunk_hec: "Splunk HEC", datadog: "Datadog", sentinel: "Sentinel", elastic: "Elastic", syslog: "Syslog" };
const SENTINEL_CLOUDS = [
  { id: "commercial", label: "Azure Commercial" },
  { id: "gov", label: "Azure Government" },
  { id: "china", label: "Azure China" },
];
const DATADOG_DEFAULT_URL = "https://http-intake.logs.datadoghq.com/api/v2/logs";

function StatusBadge({ h }: { h: Hook }) {
  if (!h.lastStatus) return <Badge variant="muted">no deliveries yet</Badge>;
  const ok = /^2\d\d$/.test(h.lastStatus) || h.lastStatus === "sent";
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

  // new-connector form
  const [kind, setKind] = useState("generic");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [authKey, setAuthKey] = useState(""); // generic: customer auth key CAGIS sends to their endpoint
  const [cfg, setCfg] = useState<any>({ authScheme: "Bearer" });
  const [desc, setDesc] = useState("");
  const [events, setEvents] = useState<string[]>([]);

  function load() {
    apiJson<{ events: string[]; webhooks: Hook[] }>("/integrations/webhooks")
      .then((d) => { setHooks(d.webhooks || []); setAllEvents(d.events || []); if (!events.length) setEvents(d.events || []); })
      .catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function pickKind(k: string) {
    setKind(k);
    setUrl(k === "datadog" ? DATADOG_DEFAULT_URL : "");
    setToken("");
    setAuthKey("");
    setCfg(k === "syslog" ? { tls: true, port: 6514 } : k === "sentinel" ? { cloud: "commercial" } : k === "generic" ? { authScheme: "Bearer" } : {});
  }
  const setC = (patch: any) => setCfg((c: any) => ({ ...c, ...patch }));
  const toggleEvent = (e: string) => setEvents((cur) => cur.includes(e) ? cur.filter((x) => x !== e) : [...cur, e]);

  const canAdd = events.length > 0 && (
    kind === "syslog" ? !!String(cfg.host || "").trim()
    : kind === "sentinel" ? (!!String(cfg.workspaceId || "").trim() && !!token.trim())
    : (!!url.trim() && (kind === "generic" || !!token.trim())));

  async function create() {
    setBusy(true); setErr(""); setRevealed(null);
    try {
      const body: any = { kind, description: desc.trim(), events };
      if (kind === "syslog") {
        body.config = { host: String(cfg.host || "").trim(), port: Number(cfg.port) || undefined, tls: cfg.tls !== false, appName: String(cfg.appName || "").trim() || undefined };
      } else if (kind === "sentinel") {
        // No URL — the API derives the ingest host from the workspace ID (+ sovereign cloud).
        body.config = { workspaceId: String(cfg.workspaceId || "").trim(), logType: String(cfg.logType || "").trim() || undefined, cloud: cfg.cloud || "commercial" };
        body.token = token.trim();
      } else {
        body.url = url.trim();
        if (kind === "splunk_hec") body.config = { sourcetype: String(cfg.sourcetype || "").trim() || undefined, index: String(cfg.index || "").trim() || undefined };
        if (kind === "datadog") body.config = { service: String(cfg.service || "").trim() || undefined, tags: String(cfg.tags || "").trim() || undefined };
        if (kind === "elastic") body.config = { index: String(cfg.index || "").trim() || undefined, pipeline: String(cfg.pipeline || "").trim() || undefined };
        if (kind === "generic") {
          body.config = { authHeader: String(cfg.authHeader || "").trim() || undefined, authScheme: String(cfg.authScheme ?? "").trim() || undefined };
          if (authKey.trim()) body.authKey = authKey.trim();
        }
        if (kind !== "generic") body.token = token.trim();
      }
      const r = await apiJson<{ webhook: Hook; signingSecret?: string }>("/integrations/webhooks", { method: "POST", body: JSON.stringify(body) });
      if (r.signingSecret) setRevealed({ id: r.webhook.id, secret: r.signingSecret });
      pickKind("generic"); setDesc(""); setEvents(allEvents); load();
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
          <CardTitle className="text-base flex items-center gap-2"><WebhookIcon className="h-4 w-4 text-primary" /> Event connectors</CardTitle>
          <CardDescription>
            Stream governance events — blocked / flagged requests, PII &amp; injection detections, the full decision trail — to your SIEM.
            Turnkey <b>Splunk HEC</b>, <b>Datadog</b>, <b>Microsoft Sentinel</b>, <b>Elasticsearch</b>, and <b>syslog</b> connectors need no custom collector;
            a <b>generic</b> HMAC-signed JSON webhook is also available (<span className="font-mono text-xs">X-CAGIS-Signature: t=&lt;ts&gt;,v1=HMAC_SHA256(secret,"&lt;ts&gt;.&lt;body&gt;")</span>).
            Payloads carry metadata only — never the matched value.
          </CardDescription>
          <details className="mt-2 text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none font-medium text-foreground">What CAGIS sends — payload &amp; expected response</summary>
            <div className="mt-2 space-y-2">
              <div>Each event is a <span className="font-mono">POST</span> with this JSON body:</div>
              <pre className="overflow-x-auto rounded-md bg-sidebar p-3 text-[11px] text-sidebar-foreground">{`{
  "id": "evt_…",              // delivery id (also X-CAGIS-Delivery)
  "type": "request.blocked",  // one of the subscribed events
  "orgId": "…",
  "occurredAt": "2026-09-10T12:00:00.000Z",
  "data": {                   // metadata only — never the matched value
    "tool": "Bash", "decision": "deny", "reason": "…",
    "risk": "high", "user": "alice", "subject": "…"
  }
}`}</pre>
              <div>Request headers (generic webhook):</div>
              <ul className="ml-4 list-disc space-y-0.5 font-mono text-[11px]">
                <li>X-CAGIS-Event: &lt;type&gt;</li>
                <li>X-CAGIS-Delivery: &lt;delivery id&gt;</li>
                <li>X-CAGIS-Signature: t=&lt;ts&gt;,v1=HMAC_SHA256(secret,&quot;&lt;ts&gt;.&lt;body&gt;&quot;)</li>
                <li>+ your Authorization header, when an auth key is set</li>
              </ul>
              <div><b>Expected response:</b> any <span className="font-mono">2xx</span> = delivered. A non-2xx or a 5s timeout is recorded as a failure (the connector shows its last status) — respond fast; delivery is fire-and-forget and never blocks an agent.</div>
            </div>
          </details>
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
            <div className="space-y-1.5"><Label>Connector type</Label>
              <Select value={kind} onChange={(e) => pickKind(e.target.value)} className="h-9">{KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}</Select>
            </div>
            <div className="space-y-1.5"><Label>Description (optional)</Label><Input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="SecOps — Splunk" /></div>
          </div>

          {/* Per-connector fields */}
          {kind !== "syslog" && kind !== "sentinel" && (
            <div className="space-y-1.5">
              <Label>{kind === "splunk_hec" ? "HEC collector URL" : kind === "datadog" ? "Logs intake URL" : kind === "elastic" ? "Elasticsearch base URL" : "Endpoint URL"}</Label>
              <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder={kind === "splunk_hec" ? "https://splunk.acme.com:8088/services/collector" : kind === "elastic" ? "https://abc123.es.us-east-1.aws.elastic-cloud.com:443" : "https://siem.acme.com/hooks/cagis"} className="font-mono text-xs" />
              {kind === "elastic" && <p className="text-xs text-muted-foreground">Events are indexed via <span className="font-mono">POST &lt;base&gt;/&lt;index&gt;/_doc</span>.</p>}
            </div>
          )}
          {kind === "generic" && (
            <div className="space-y-2 rounded-lg border bg-secondary/30 p-3">
              <div className="text-sm font-medium">Authenticate to your endpoint <span className="font-normal text-muted-foreground">(optional)</span></div>
              <p className="text-xs text-muted-foreground">If your endpoint needs an API key, CAGIS sends it on the header below (stored AES-encrypted). This is separate from — and in addition to — the HMAC signature CAGIS always sends.</p>
              <div className="grid gap-3 sm:grid-cols-[1fr_150px_120px]">
                <div className="space-y-1.5"><Label>Auth key</Label><Input type="password" value={authKey} onChange={(e) => setAuthKey(e.target.value)} placeholder="sk_live_… (stored encrypted)" className="font-mono text-xs" /></div>
                <div className="space-y-1.5"><Label>Header</Label><Input value={cfg.authHeader ?? ""} onChange={(e) => setC({ authHeader: e.target.value })} placeholder="Authorization" className="font-mono text-xs" /></div>
                <div className="space-y-1.5"><Label>Scheme</Label><Input value={cfg.authScheme ?? ""} onChange={(e) => setC({ authScheme: e.target.value })} placeholder="Bearer" className="font-mono text-xs" /></div>
              </div>
              <p className="text-[11px] text-muted-foreground">Sends <span className="font-mono">{cfg.authHeader || "Authorization"}: {cfg.authScheme ? cfg.authScheme + " " : ""}&lt;key&gt;</span>. Leave the scheme blank to send the raw key.</p>
            </div>
          )}
          {(kind === "splunk_hec" || kind === "datadog") && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5"><Label>{kind === "splunk_hec" ? "HEC token" : "Datadog API key"}</Label><Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="stored encrypted, shown once" className="font-mono text-xs" /></div>
              {kind === "splunk_hec" ? (
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1.5"><Label>Sourcetype</Label><Input value={cfg.sourcetype || ""} onChange={(e) => setC({ sourcetype: e.target.value })} placeholder="cagis:governance" /></div>
                  <div className="space-y-1.5"><Label>Index</Label><Input value={cfg.index || ""} onChange={(e) => setC({ index: e.target.value })} placeholder="(default)" /></div>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1.5"><Label>Service</Label><Input value={cfg.service || ""} onChange={(e) => setC({ service: e.target.value })} placeholder="cagis-governance" /></div>
                  <div className="space-y-1.5"><Label>Tags</Label><Input value={cfg.tags || ""} onChange={(e) => setC({ tags: e.target.value })} placeholder="env:prod,team:sec" /></div>
                </div>
              )}
            </div>
          )}
          {kind === "sentinel" && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5"><Label>Workspace ID</Label><Input value={cfg.workspaceId || ""} onChange={(e) => setC({ workspaceId: e.target.value })} placeholder="00000000-0000-0000-0000-000000000000" className="font-mono text-xs" /></div>
              <div className="space-y-1.5"><Label>Primary / secondary key</Label><Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="stored encrypted, shown once" className="font-mono text-xs" /></div>
              <div className="space-y-1.5"><Label>Log type (table)</Label><Input value={cfg.logType || ""} onChange={(e) => setC({ logType: e.target.value })} placeholder="CAGISGovernance" /></div>
              <div className="space-y-1.5"><Label>Azure cloud</Label><Select value={cfg.cloud || "commercial"} onChange={(e) => setC({ cloud: e.target.value })} className="h-9">{SENTINEL_CLOUDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}</Select></div>
            </div>
          )}
          {kind === "elastic" && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5"><Label>API key</Label><Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="base64 id:key — stored encrypted" className="font-mono text-xs" /></div>
              <div className="space-y-1.5"><Label>Index</Label><Input value={cfg.index || ""} onChange={(e) => setC({ index: e.target.value })} placeholder="cagis-governance" /></div>
              <div className="space-y-1.5"><Label>Ingest pipeline (optional)</Label><Input value={cfg.pipeline || ""} onChange={(e) => setC({ pipeline: e.target.value })} placeholder="(none)" /></div>
            </div>
          )}
          {kind === "syslog" && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5"><Label>Host</Label><Input value={cfg.host || ""} onChange={(e) => setC({ host: e.target.value })} placeholder="syslog.acme.com" className="font-mono text-xs" /></div>
              <div className="grid grid-cols-3 gap-2">
                <div className="space-y-1.5"><Label>Port</Label><Input type="number" value={cfg.port ?? ""} onChange={(e) => setC({ port: e.target.value })} placeholder="6514" /></div>
                <div className="space-y-1.5"><Label>App name</Label><Input value={cfg.appName || ""} onChange={(e) => setC({ appName: e.target.value })} placeholder="cagis" /></div>
                <label className="flex items-end gap-2 pb-2 text-sm"><input type="checkbox" checked={cfg.tls !== false} onChange={(e) => setC({ tls: e.target.checked })} /> TLS</label>
              </div>
            </div>
          )}

          <div>
            <Label className="text-xs text-muted-foreground">Events</Label>
            <div className="mt-1.5 flex flex-wrap gap-3">
              {allEvents.map((e) => (
                <label key={e} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={events.includes(e)} onChange={() => toggleEvent(e)} /> {EVENT_LABELS[e] || e}</label>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-3">
            <Button onClick={create} disabled={busy || !canAdd}>{busy ? "Adding…" : "Add connector"}</Button>
            <span className="text-xs text-muted-foreground">Public endpoints only (private / internal hosts rejected unless self-hosted). Up to 10 per org.</span>
          </div>
        </CardContent>
      </Card>

      {hooks.length > 0 && (
        <Card><CardContent className="p-0 divide-y">
          {hooks.map((h) => (
            <div key={h.id} className="flex flex-wrap items-center gap-3 p-4">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <Badge variant="primary" className="text-[10px] shrink-0">{KIND_LABEL[h.kind] || h.kind}</Badge>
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
                {h.kind === "generic" && <Button size="sm" variant="outline" onClick={() => patch(h.id, { rotateSecret: true })} title="Generate a new signing secret">Rotate secret</Button>}
                <Button size="sm" variant="ghost" onClick={() => remove(h.id)} title="Delete"><Trash2 className="h-4 w-4 text-destructive" /></Button>
              </div>
            </div>
          ))}
        </CardContent></Card>
      )}
    </div>
  );
}
