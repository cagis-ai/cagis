"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Select } from "@/components/ui/select";
import { Slack, Send, ArrowUp, ArrowDown, Trash2, Plus } from "lucide-react";

const CHANNEL_LABELS: Record<string, string> = { dialog: "Desktop dialog", slack: "Slack", telegram: "Telegram", whatsapp: "WhatsApp", sms: "SMS", voice: "Voice call", teams: "MS Teams" };
const API = process.env.NEXT_PUBLIC_API_URL || "";

export default function IntegrationsPage() {
  const [channels, setChannels] = useState<any[]>([]);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [bot, setBot] = useState("");
  const [app, setApp] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");
  const [tgBot, setTgBot] = useState("");
  const [tgSaving, setTgSaving] = useState(false);
  const [tgMsg, setTgMsg] = useState("");
  const [tw, setTw] = useState({ accountSid: "", authToken: "", smsFrom: "", whatsappFrom: "" });
  const [twSaving, setTwSaving] = useState(false);
  const [twMsg, setTwMsg] = useState("");
  const [tm, setTm] = useState({ appId: "", appPassword: "" });
  const [tmSaving, setTmSaving] = useState(false);
  const [tmMsg, setTmMsg] = useState("");
  const [chain, setChain] = useState<{ channel: string; windowSec: number }[]>([]);
  const [chainSaving, setChainSaving] = useState(false);
  const [chainMsg, setChainMsg] = useState("");

  function load() {
    setLoading(true);
    apiJson("/channels").then(setChannels).catch((e) => setErr(e.message)).finally(() => setLoading(false));
    apiJson("/policy").then((p) => setChain(Array.isArray(p.escalationChain) ? p.escalationChain : [])).catch(() => {});
  }
  useEffect(() => { load(); }, []);
  const slack = channels.find((c) => c.type === "slack");
  const telegram = channels.find((c) => c.type === "telegram");
  const twilio = channels.find((c) => c.type === "twilio");
  const teams = channels.find((c) => c.type === "teams");
  // Only connected + enabled channels appear in the ladder. The desktop dialog is always
  // available (it runs on the developer's machine — no setup).
  const available = ["dialog", ...(slack?.enabled ? ["slack"] : []), ...(telegram?.enabled ? ["telegram"] : []), ...(twilio?.enabled ? ["whatsapp", "sms", "voice"] : []), ...(teams?.enabled ? ["teams"] : [])];

  async function saveSlack(e: any) {
    e.preventDefault(); setSaving(true); setMsg("");
    try {
      await apiJson("/channels/slack", { method: "POST", body: JSON.stringify({ botToken: bot || undefined, appToken: app || undefined, enabled: true }) });
      setBot(""); setApp(""); setMsg("Saved."); load();
    } catch (e: any) { alert(e.message); } finally { setSaving(false); }
  }
  async function toggleSlack() {
    if (!slack) return;
    try { await apiJson(`/channels/${slack.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !slack.enabled }) }); load(); } catch (e: any) { alert(e.message); }
  }
  async function saveTelegram(e: any) {
    e.preventDefault(); setTgSaving(true); setTgMsg("");
    try {
      await apiJson("/channels/telegram", { method: "POST", body: JSON.stringify({ botToken: tgBot || undefined, enabled: true }) });
      setTgBot(""); setTgMsg("Saved."); load();
    } catch (e: any) { alert(e.message); } finally { setTgSaving(false); }
  }
  async function toggleTelegram() {
    if (!telegram) return;
    try { await apiJson(`/channels/${telegram.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !telegram.enabled }) }); load(); } catch (e: any) { alert(e.message); }
  }
  async function saveTwilio(e: any) {
    e.preventDefault(); setTwSaving(true); setTwMsg("");
    try {
      await apiJson("/channels/twilio", { method: "POST", body: JSON.stringify({ accountSid: tw.accountSid || undefined, authToken: tw.authToken || undefined, smsFrom: tw.smsFrom || undefined, whatsappFrom: tw.whatsappFrom || undefined, enabled: true }) });
      setTw({ accountSid: "", authToken: "", smsFrom: "", whatsappFrom: "" }); setTwMsg("Saved."); load();
    } catch (e: any) { alert(e.message); } finally { setTwSaving(false); }
  }
  async function toggleTwilio() {
    if (!twilio) return;
    try { await apiJson(`/channels/${twilio.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !twilio.enabled }) }); load(); } catch (e: any) { alert(e.message); }
  }
  async function saveTeams(e: any) {
    e.preventDefault(); setTmSaving(true); setTmMsg("");
    try {
      await apiJson("/channels/teams", { method: "POST", body: JSON.stringify({ appId: tm.appId || undefined, appPassword: tm.appPassword || undefined, enabled: true }) });
      setTm({ appId: "", appPassword: "" }); setTmMsg("Saved."); load();
    } catch (e: any) { alert(e.message); } finally { setTmSaving(false); }
  }
  async function toggleTeams() {
    if (!teams) return;
    try { await apiJson(`/channels/${teams.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !teams.enabled }) }); load(); } catch (e: any) { alert(e.message); }
  }

  function addStep() { setChain([...chain, { channel: available[0] || "dialog", windowSec: 60 }]); }
  function updateStep(i: number, patch: any) { setChain(chain.map((s, idx) => (idx === i ? { ...s, ...patch } : s))); }
  function removeStep(i: number) { setChain(chain.filter((_, idx) => idx !== i)); }
  function move(i: number, dir: number) {
    const j = i + dir;
    if (j < 0 || j >= chain.length) return;
    const next = [...chain]; [next[i], next[j]] = [next[j], next[i]]; setChain(next);
  }
  async function saveChain() {
    setChainSaving(true); setChainMsg("");
    try { await apiJson("/policy/escalation", { method: "PUT", body: JSON.stringify({ chain }) }); setChainMsg("Ladder saved."); }
    catch (e: any) { alert(e.message); } finally { setChainSaving(false); }
  }

  const slackStatus = slack ? (slack.hasBotToken && slack.hasAppToken ? "Connected" : "Partially configured") : "Not connected";

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Integrations</h1>
        <p className="text-muted-foreground">Where approval requests are delivered — and in what order.</p>
      </div>
      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      {loading ? (
        <div className="text-sm text-muted-foreground">Loading…</div>
      ) : (
        <>
          <Card>
            <div className="flex items-center justify-between p-6 pb-3">
              <div className="flex items-center gap-3">
                <div className="rounded-lg bg-[#4A154B] p-2 text-white"><Slack className="h-5 w-5" /></div>
                <div><h3 className="font-semibold tracking-tight">Slack</h3><p className="text-sm text-muted-foreground">{slackStatus}</p></div>
              </div>
              <div className="flex items-center gap-2">
                {slack && <Badge variant={slack.enabled ? "success" : "muted"}>{slack.enabled ? "enabled" : "disabled"}</Badge>}
                {slack && <Switch checked={slack.enabled} onCheckedChange={toggleSlack} />}
              </div>
            </div>
            <CardContent className="space-y-4">
              <div className="flex gap-6 text-sm">
                <span className="flex items-center gap-2">Bot token {slack?.hasBotToken ? <Badge variant="success">set</Badge> : <Badge variant="muted">missing</Badge>}</span>
                <span className="flex items-center gap-2">App token {slack?.hasAppToken ? <Badge variant="success">set</Badge> : <Badge variant="muted">missing</Badge>}</span>
              </div>
              <form onSubmit={saveSlack} className="space-y-3 border-t pt-4">
                <div className="space-y-1.5"><Label>Bot token (xoxb-…)</Label><Input value={bot} onChange={(e) => setBot(e.target.value)} placeholder={slack?.hasBotToken ? "•••••• (leave blank to keep current)" : "xoxb-…"} className="font-mono" /></div>
                <div className="space-y-1.5"><Label>App-level token (xapp-…)</Label><Input value={app} onChange={(e) => setApp(e.target.value)} placeholder={slack?.hasAppToken ? "•••••• (leave blank to keep current)" : "xapp-…"} className="font-mono" /></div>
                <div className="flex items-center gap-3"><Button type="submit" disabled={saving}>{saving ? "Saving…" : "Save Slack tokens"}</Button>{msg && <span className="text-sm text-emerald-600">{msg}</span>}</div>
              </form>
            </CardContent>
          </Card>

          <Card>
            <div className="flex items-center justify-between p-6 pb-3">
              <div className="flex items-center gap-3">
                <div className="rounded-lg bg-[#229ED9] p-2 text-white"><Send className="h-5 w-5" /></div>
                <div><h3 className="font-semibold tracking-tight">Telegram</h3><p className="text-sm text-muted-foreground">{telegram ? (telegram.hasBotToken ? "Connected" : "Partially configured") : "Not connected"}</p></div>
              </div>
              <div className="flex items-center gap-2">
                {telegram && <Badge variant={telegram.enabled ? "success" : "muted"}>{telegram.enabled ? "enabled" : "disabled"}</Badge>}
                {telegram && <Switch checked={telegram.enabled} onCheckedChange={toggleTelegram} />}
              </div>
            </div>
            <CardContent className="space-y-4">
              <div className="flex gap-6 text-sm">
                <span className="flex items-center gap-2">Bot token {telegram?.hasBotToken ? <Badge variant="success">set</Badge> : <Badge variant="muted">missing</Badge>}</span>
              </div>
              <form onSubmit={saveTelegram} className="space-y-3 border-t pt-4">
                <div className="space-y-1.5"><Label>Bot token (from @BotFather)</Label><Input value={tgBot} onChange={(e) => setTgBot(e.target.value)} placeholder={telegram?.hasBotToken ? "•••••• (leave blank to keep current)" : "123456:ABC-…"} className="font-mono" /></div>
                <div className="flex items-center gap-3"><Button type="submit" disabled={tgSaving}>{tgSaving ? "Saving…" : "Save Telegram bot"}</Button>{tgMsg && <span className="text-sm text-emerald-600">{tgMsg}</span>}</div>
              </form>
              <details className="text-xs">
                <summary className="cursor-pointer text-primary font-medium">How to create the Telegram bot</summary>
                <ol className="list-decimal space-y-1.5 pl-5 mt-2 text-muted-foreground marker:text-foreground">
                  <li>In Telegram, message <b className="text-foreground">@BotFather</b> → <code>/newbot</code> → name it. Copy the <b>bot token</b> and paste it above.</li>
                  <li>Each employee opens the bot and sends it any message — it replies with their <b>chat ID</b>; they paste that on <b>My Agent → Telegram</b>.</li>
                </ol>
              </details>
            </CardContent>
          </Card>

          <Card>
            <div className="flex items-center justify-between p-6 pb-3">
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#F22F46] text-xs font-bold text-white">TW</div>
                <div><h3 className="font-semibold tracking-tight">Twilio · WhatsApp / SMS</h3><p className="text-sm text-muted-foreground">{twilio ? (twilio.hasSid && twilio.hasAuthToken ? "Connected" : "Partially configured") : "Not connected"}</p></div>
              </div>
              <div className="flex items-center gap-2">
                {twilio && <Badge variant={twilio.enabled ? "success" : "muted"}>{twilio.enabled ? "enabled" : "disabled"}</Badge>}
                {twilio && <Switch checked={twilio.enabled} onCheckedChange={toggleTwilio} />}
              </div>
            </div>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
                <span className="flex items-center gap-2">Account SID {twilio?.hasSid ? <Badge variant="success">set</Badge> : <Badge variant="muted">missing</Badge>}</span>
                <span className="flex items-center gap-2">Auth token {twilio?.hasAuthToken ? <Badge variant="success">set</Badge> : <Badge variant="muted">missing</Badge>}</span>
                {twilio?.smsFrom && <span className="text-muted-foreground">SMS from {twilio.smsFrom}</span>}
                {twilio?.whatsappFrom && <span className="text-muted-foreground">WhatsApp from {twilio.whatsappFrom}</span>}
              </div>
              {twilio?.webhookSecret && (
                <div className="space-y-1 rounded-md border bg-secondary p-2 text-xs">
                  <div className="text-muted-foreground">Set this as the number's (&amp; WhatsApp sender's) inbound webhook in Twilio:</div>
                  <code className="block break-all">{API}/v1/twilio/inbound?s={twilio.webhookSecret}</code>
                </div>
              )}
              <form onSubmit={saveTwilio} className="space-y-3 border-t pt-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5"><Label>Account SID</Label><Input value={tw.accountSid} onChange={(e) => setTw({ ...tw, accountSid: e.target.value })} placeholder={twilio?.hasSid ? "•••••• (keep)" : "ACxxxxxxxx"} className="font-mono" /></div>
                  <div className="space-y-1.5"><Label>Auth token</Label><Input value={tw.authToken} onChange={(e) => setTw({ ...tw, authToken: e.target.value })} placeholder={twilio?.hasAuthToken ? "•••••• (keep)" : "your auth token"} className="font-mono" /></div>
                  <div className="space-y-1.5"><Label>SMS from number</Label><Input value={tw.smsFrom} onChange={(e) => setTw({ ...tw, smsFrom: e.target.value })} placeholder="+14155551234" className="font-mono" /></div>
                  <div className="space-y-1.5"><Label>WhatsApp from</Label><Input value={tw.whatsappFrom} onChange={(e) => setTw({ ...tw, whatsappFrom: e.target.value })} placeholder="+14155238886" className="font-mono" /></div>
                </div>
                <div className="flex items-center gap-3"><Button type="submit" disabled={twSaving}>{twSaving ? "Saving…" : "Save Twilio"}</Button>{twMsg && <span className="text-sm text-emerald-600">{twMsg}</span>}</div>
              </form>
              <details className="text-xs">
                <summary className="cursor-pointer text-primary font-medium">Setup &amp; inbound webhook</summary>
                <ol className="list-decimal space-y-1.5 pl-5 mt-2 text-muted-foreground marker:text-foreground">
                  <li>From the <b className="text-foreground">Twilio Console</b>: copy your <b>Account SID</b> + <b>Auth Token</b>; add an SMS-capable number and/or enable the <b>WhatsApp sender</b>.</li>
                  <li>Set the number's (and WhatsApp sender's) <b className="text-foreground">inbound webhook</b> to the per-org URL shown above (HTTP POST).</li>
                  <li>On the server set <code>ENABLE_TWILIO_DELIVERY=1</code> and — for <b>voice</b> — <code>TWILIO_PUBLIC_BASE=https://&lt;host&gt;/aireins/api</code>; restart. (The webhook secret is per-org — no shared env secret.)</li>
                  <li>Each employee saves their <b>phone number</b> on <b>My Agent</b>, then add WhatsApp/SMS to the escalation ladder below.</li>
                </ol>
              </details>
            </CardContent>
          </Card>

          <Card>
            <div className="flex items-center justify-between p-6 pb-3">
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-[#4B53BC] text-sm font-bold text-white">T</div>
                <div><h3 className="font-semibold tracking-tight">Microsoft Teams</h3><p className="text-sm text-muted-foreground">{teams ? (teams.hasAppId && teams.hasAppPassword ? "Connected" : "Partially configured") : "Not connected"}</p></div>
              </div>
              <div className="flex items-center gap-2">
                {teams && <Badge variant={teams.enabled ? "success" : "muted"}>{teams.enabled ? "enabled" : "disabled"}</Badge>}
                {teams && <Switch checked={teams.enabled} onCheckedChange={toggleTeams} />}
              </div>
            </div>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
                <span className="flex items-center gap-2">App ID {teams?.hasAppId ? <Badge variant="success">set</Badge> : <Badge variant="muted">missing</Badge>}</span>
                <span className="flex items-center gap-2">App password {teams?.hasAppPassword ? <Badge variant="success">set</Badge> : <Badge variant="muted">missing</Badge>}</span>
              </div>
              {teams?.webhookSecret && (
                <div className="space-y-1 rounded-md border bg-secondary p-2 text-xs">
                  <div className="text-muted-foreground">Set this as the Azure Bot's messaging endpoint:</div>
                  <code className="block break-all">{API}/v1/teams/messages?s={teams.webhookSecret}</code>
                </div>
              )}
              <form onSubmit={saveTeams} className="space-y-3 border-t pt-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5"><Label>Microsoft App ID</Label><Input value={tm.appId} onChange={(e) => setTm({ ...tm, appId: e.target.value })} placeholder={teams?.hasAppId ? "•••••• (keep)" : "00000000-0000-…"} className="font-mono" /></div>
                  <div className="space-y-1.5"><Label>App password / client secret</Label><Input value={tm.appPassword} onChange={(e) => setTm({ ...tm, appPassword: e.target.value })} placeholder={teams?.hasAppPassword ? "•••••• (keep)" : "client secret"} className="font-mono" /></div>
                </div>
                <div className="flex items-center gap-3"><Button type="submit" disabled={tmSaving}>{tmSaving ? "Saving…" : "Save Teams"}</Button>{tmMsg && <span className="text-sm text-emerald-600">{tmMsg}</span>}</div>
              </form>
              <details className="text-xs">
                <summary className="cursor-pointer text-primary font-medium">Setup (Azure Bot) &amp; messaging endpoint</summary>
                <ol className="list-decimal space-y-1.5 pl-5 mt-2 text-muted-foreground marker:text-foreground">
                  <li>In the <b className="text-foreground">Azure Portal</b> create an <b>Azure Bot</b> → copy its <b>Microsoft App ID</b> + create a <b>client secret</b>; paste both above.</li>
                  <li>Set the bot's <b className="text-foreground">messaging endpoint</b> to the per-org URL shown above.</li>
                  <li>Enable the <b>Microsoft Teams</b> channel on the bot and install it for your users.</li>
                  <li>On the server set <code>ENABLE_TEAMS_DELIVERY=1</code> (and optionally <code>TEAMS_VALIDATE_JWT=1</code> to verify the Bot Framework JWT); restart. (Webhook secret is per-org — no shared env secret.)</li>
                  <li>Each employee links via <b>My Agent → Microsoft Teams</b> (get a code, send it to the bot), then add Teams to the ladder.</li>
                </ol>
              </details>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Escalation ladder</CardTitle>
              <CardDescription>
                Reins tries these steps <b>in order</b> — each waits its window before falling through to the next, then
                your on-timeout policy decides. Add <b>Desktop dialog</b> as a step (it runs on the developer's machine);
                only channels you've connected &amp; enabled above appear here. Empty = notify all enabled channels at once.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {chain.length === 0 && <p className="text-sm text-muted-foreground">No ladder set — all enabled channels are notified together.</p>}
              {chain.map((s, i) => (
                <div key={i} className="flex items-center gap-2">
                  <span className="w-5 text-xs text-muted-foreground">{i + 1}.</span>
                  <Select value={s.channel} onChange={(e) => updateStep(i, { channel: e.target.value })} className="h-9 w-44">
                    {Array.from(new Set([s.channel, ...available])).map((c) => <option key={c} value={c}>{CHANNEL_LABELS[c] || c}{available.includes(c) ? "" : " (disabled)"}</option>)}
                  </Select>
                  <span className="text-sm text-muted-foreground">wait</span>
                  <Input type="number" min={5} max={600} value={s.windowSec} onChange={(e) => updateStep(i, { windowSec: Number(e.target.value) })} className="h-9 w-20" />
                  <span className="text-sm text-muted-foreground">sec</span>
                  <Button variant="ghost" size="sm" onClick={() => move(i, -1)} disabled={i === 0}><ArrowUp className="h-4 w-4" /></Button>
                  <Button variant="ghost" size="sm" onClick={() => move(i, 1)} disabled={i === chain.length - 1}><ArrowDown className="h-4 w-4" /></Button>
                  <Button variant="ghost" size="sm" onClick={() => removeStep(i)}><Trash2 className="h-4 w-4 text-destructive" /></Button>
                </div>
              ))}
              <div className="flex items-center gap-3 pt-1">
                <Button variant="outline" size="sm" onClick={addStep}><Plus className="h-4 w-4" /> Add step</Button>
                <Button size="sm" onClick={saveChain} disabled={chainSaving}>{chainSaving ? "Saving…" : "Save ladder"}</Button>
                {chainMsg && <span className="text-sm text-emerald-600">{chainMsg}</span>}
              </div>
              <p className="text-xs text-muted-foreground border-t pt-3">Tip: put <b>Desktop dialog</b> first so at-desk approvals resolve instantly, then add remote channels as fallback. Disabling a channel above removes it from the options here. (Desktop-dialog control needs plugin v1.2.0+ on the developer's machine.)</p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">How to get your Slack tokens</CardTitle>
              <CardDescription>One-time setup, ~3 minutes — you create a private Slack app for your workspace.</CardDescription>
            </CardHeader>
            <CardContent className="text-sm">
              <ol className="list-decimal space-y-3 pl-5 text-muted-foreground marker:font-semibold marker:text-foreground">
                <li>Go to <a className="text-primary underline" href="https://api.slack.com/apps" target="_blank" rel="noreferrer">api.slack.com/apps</a> → <b className="text-foreground">Create New App</b> → <b className="text-foreground">From scratch</b>. Name it (e.g. “Reins”) and pick your workspace.</li>
                <li>Left sidebar → <b className="text-foreground">Socket Mode</b> → turn <b>Enable Socket Mode</b> on.</li>
                <li><b className="text-foreground">OAuth &amp; Permissions</b> → <b>Bot Token Scopes</b> → add: <code>chat:write</code>, <code>im:write</code>, <code>users:read</code>.</li>
                <li>Top of that page → <b className="text-foreground">Install to Workspace</b> → Allow. Copy the <b>Bot User OAuth Token</b> (<code>xoxb-…</code>) above.</li>
                <li><b className="text-foreground">Basic Information</b> → <b>App-Level Tokens</b> → <b>Generate Token and Scopes</b> → add <code>connections:write</code> → copy the <code>xapp-…</code> token above.</li>
                <li><b className="text-foreground">Interactivity &amp; Shortcuts</b> → toggle <b>Interactivity</b> on. (No Request URL — Socket Mode handles it.)</li>
                <li>Click <b className="text-foreground">Save Slack tokens</b>. Approvals then DM each employee who set their Slack member ID on <b>My Agent</b>.</li>
              </ol>
              <p className="text-xs text-muted-foreground border-t mt-4 pt-3">Twilio (WhatsApp / SMS / voice) and Microsoft Teams are coming as additional channels — each tenant connects its own.</p>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
