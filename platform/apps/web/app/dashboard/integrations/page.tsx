"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Slack } from "lucide-react";

export default function IntegrationsPage() {
  const [channels, setChannels] = useState<any[]>([]);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [bot, setBot] = useState("");
  const [app, setApp] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");

  function load() {
    setLoading(true);
    apiJson("/channels").then(setChannels).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);
  const slack = channels.find((c) => c.type === "slack");

  async function save(e: any) {
    e.preventDefault(); setSaving(true); setMsg("");
    try {
      await apiJson("/channels/slack", { method: "POST", body: JSON.stringify({ botToken: bot || undefined, appToken: app || undefined, enabled: true }) });
      setBot(""); setApp(""); setMsg("Saved."); load();
    } catch (e: any) { alert(e.message); } finally { setSaving(false); }
  }
  async function toggle() {
    if (!slack) return;
    try { await apiJson(`/channels/${slack.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !slack.enabled }) }); load(); } catch (e: any) { alert(e.message); }
  }

  const status = slack ? (slack.hasBotToken && slack.hasAppToken ? "Connected" : "Partially configured") : "Not connected";

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Integrations</h1>
        <p className="text-muted-foreground">Where approval requests are delivered.</p>
      </div>
      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      {loading ? (
        <div className="text-sm text-muted-foreground">Loading…</div>
      ) : (
        <Card>
          <div className="flex items-center justify-between p-6 pb-3">
            <div className="flex items-center gap-3">
              <div className="rounded-lg bg-[#4A154B] p-2 text-white"><Slack className="h-5 w-5" /></div>
              <div><h3 className="font-semibold tracking-tight">Slack</h3><p className="text-sm text-muted-foreground">{status}</p></div>
            </div>
            <div className="flex items-center gap-2">
              {slack && <Badge variant={slack.enabled ? "success" : "muted"}>{slack.enabled ? "enabled" : "disabled"}</Badge>}
              {slack && <Switch checked={slack.enabled} onCheckedChange={toggle} />}
            </div>
          </div>
          <CardContent className="space-y-4">
            <div className="flex gap-6 text-sm">
              <span className="flex items-center gap-2">Bot token {slack?.hasBotToken ? <Badge variant="success">set</Badge> : <Badge variant="muted">missing</Badge>}</span>
              <span className="flex items-center gap-2">App token {slack?.hasAppToken ? <Badge variant="success">set</Badge> : <Badge variant="muted">missing</Badge>}</span>
            </div>
            <form onSubmit={save} className="space-y-3 border-t pt-4">
              <div className="space-y-1.5"><Label>Bot token (xoxb-…)</Label><Input value={bot} onChange={(e) => setBot(e.target.value)} placeholder={slack?.hasBotToken ? "•••••• (leave blank to keep current)" : "xoxb-…"} className="font-mono" /></div>
              <div className="space-y-1.5"><Label>App-level token (xapp-…)</Label><Input value={app} onChange={(e) => setApp(e.target.value)} placeholder={slack?.hasAppToken ? "•••••• (leave blank to keep current)" : "xapp-…"} className="font-mono" /></div>
              <div className="flex items-center gap-3"><Button type="submit" disabled={saving}>{saving ? "Saving…" : "Save Slack tokens"}</Button>{msg && <span className="text-sm text-emerald-600">{msg}</span>}</div>
            </form>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">How to get your Slack tokens</CardTitle>
          <CardDescription>One-time setup, ~3 minutes — you create a private Slack app for your workspace.</CardDescription>
        </CardHeader>
        <CardContent className="text-sm">
          <ol className="list-decimal space-y-3 pl-5 text-muted-foreground marker:font-semibold marker:text-foreground">
            <li>Go to <a className="text-primary underline" href="https://api.slack.com/apps" target="_blank" rel="noreferrer">api.slack.com/apps</a> → <b className="text-foreground">Create New App</b> → <b className="text-foreground">From scratch</b>. Name it (e.g. “AiActions”) and pick your workspace.</li>
            <li>Left sidebar → <b className="text-foreground">Socket Mode</b> → turn <b>Enable Socket Mode</b> on.</li>
            <li><b className="text-foreground">OAuth &amp; Permissions</b> → <b>Bot Token Scopes</b> → add an OAuth scope for each: <code>chat:write</code>, <code>im:write</code>, <code>users:read</code>.</li>
            <li>Top of that page → <b className="text-foreground">Install to Workspace</b> → Allow. Copy the <b>Bot User OAuth Token</b> (<code>xoxb-…</code>) and paste it as the <b>Bot token</b> above.</li>
            <li><b className="text-foreground">Basic Information</b> → <b>App-Level Tokens</b> → <b>Generate Token and Scopes</b> → add scope <code>connections:write</code> → Generate → copy the <code>xapp-…</code> token and paste it as the <b>App-level token</b> above.</li>
            <li><b className="text-foreground">Interactivity &amp; Shortcuts</b> → toggle <b>Interactivity</b> on. (No Request URL needed — Socket Mode handles it.)</li>
            <li>Click <b className="text-foreground">Save Slack tokens</b> above. Approvals then DM each employee who has set their Slack member ID on <b>My Agent</b>.</li>
          </ol>
          <p className="text-xs text-muted-foreground border-t mt-4 pt-3">Microsoft Teams and Telegram are coming as additional channels — each tenant connects its own.</p>
        </CardContent>
      </Card>
    </div>
  );
}
