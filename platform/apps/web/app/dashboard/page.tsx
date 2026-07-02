"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Copy, Key, MessageSquare, Lock, RefreshCw, Send, Phone, Eye } from "lucide-react";

const API = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8091";

export default function MyAgentPage() {
  const [me, setMe] = useState<any>(null);
  const [token, setToken] = useState(""); // raw token, shown after generation or reveal
  const [isRevealed, setIsRevealed] = useState(false); // true when `token` came from Reveal (vs fresh rotate)
  const [slackId, setSlackId] = useState("");
  const [telegramId, setTelegramId] = useState("");
  const [phone, setPhone] = useState("");
  const [teamsCode, setTeamsCode] = useState("");
  const [chans, setChans] = useState<string[] | null>(null); // enabled channel types for the org
  const [pw, setPw] = useState({ currentPassword: "", newPassword: "" });
  const [msg, setMsg] = useState("");

  function loadMe() {
    apiJson("/auth/me").then((m) => { setMe(m); setSlackId(m.slackUserId || ""); setTelegramId(m.telegramChatId || ""); setPhone(m.phone || ""); }).catch(() => {});
  }
  useEffect(() => {
    loadMe();
    apiJson("/channels/enabled").then((r) => setChans(r.enabled || [])).catch(() => setChans([]));
  }, []);

  async function rotate() {
    if (!confirm("Generate a new token? Any existing token will stop working.")) return;
    try { const r = await apiJson("/me/token", { method: "POST" }); setToken(r.token); setIsRevealed(false); loadMe(); } catch (e: any) { alert(e.message); }
  }
  async function reveal() {
    try {
      const r = await apiJson<{ token: string | null }>("/me/token");
      if (!r.token) { alert("No revealable token yet — click Regenerate once to enable reveal for this account."); return; }
      setToken(r.token); setIsRevealed(true);
    } catch (e: any) { alert(e.message); }
  }
  async function saveSlack(e: any) {
    e.preventDefault();
    try { await apiJson("/me/slack", { method: "POST", body: JSON.stringify({ slackUserId: slackId }) }); setMsg("Slack member ID saved."); loadMe(); } catch (e: any) { alert(e.message); }
  }
  async function saveTelegram(e: any) {
    e.preventDefault();
    try { await apiJson("/me/telegram", { method: "POST", body: JSON.stringify({ telegramChatId: telegramId }) }); setMsg("Telegram chat ID saved."); loadMe(); } catch (e: any) { alert(e.message); }
  }
  async function savePhone(e: any) {
    e.preventDefault();
    try { await apiJson("/me/phone", { method: "POST", body: JSON.stringify({ phone }) }); setMsg("Phone number saved."); loadMe(); } catch (e: any) { alert(e.message); }
  }
  async function getTeamsCode() {
    try { const r = await apiJson("/me/teams/code", { method: "POST" }); setTeamsCode(r.code); } catch (e: any) { alert(e.message); }
  }
  async function changePw(e: any) {
    e.preventDefault();
    try { await apiJson("/me/password", { method: "POST", body: JSON.stringify(pw) }); setPw({ currentPassword: "", newPassword: "" }); setMsg("Password changed."); } catch (e: any) { alert(e.message); }
  }
  function copy(t: string) { navigator.clipboard?.writeText(t); setMsg("Copied to clipboard."); }

  const setupSteps = `/plugin marketplace add dinesh2648/AIReins
/plugin install aireins@aireins
aireins install        # ← one command: stages CLI, writes approval hooks (CLI + desktop), sets URL + token
# restart Claude Code`;

  const downloadCmd = `mkdir -p ~/.aiactions && \\
curl -fsSL ${API}/download/claude-approval-hook-v2.mjs -o ~/.aiactions/claude-approval-hook-v2.mjs`;

  const settingsJson = `{
  "disableAllHooks": false,
  "env": {
    "AIREINS_POLICY_URL": "${API}/v1/policy/evaluate",
    "AIREINS_APPROVALS_URL": "${API}/v1/approvals",
    "AIREINS_TOKEN": "${token || "<generate a token above>"}",
    "AIREINS_FAIL_MODE": "deny"
  },
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|Task|mcp__.*",
        "hooks": [{ "type": "command", "command": "node ~/.aiactions/claude-approval-hook-v2.mjs" }]
      }
    ]
  }
}`;

  const MCP_URL = API.replace(/\/api\/?$/, "/mcp"); // Reins MCP gateway = sibling of the API path

  if (!me) return <div className="text-muted-foreground">Loading…</div>;

  // Show only the channels the admin has enabled for the org; Slack is the fallback when none.
  const en = chans ?? [];
  const showSlack = en.length === 0 || en.includes("slack");
  const showTelegram = en.includes("telegram");
  const showPhone = en.includes("twilio");
  const showTeams = en.includes("teams");

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">My Agent</h1>
        <p className="text-muted-foreground">Connect your laptop and manage your account.</p>
      </div>
      {msg && <div className="rounded-md bg-emerald-50 text-emerald-700 text-sm px-3 py-2">{msg}</div>}

      <Card>
        <CardHeader><CardTitle className="text-base">Account</CardTitle></CardHeader>
        <CardContent>
          {[["User", me.username], ["Role", me.role], ["Organization", me.orgName || "—"]].map(([k, v]) => (
            <div key={k} className="flex justify-between border-b py-2 text-sm last:border-0">
              <span className="text-muted-foreground">{k}</span><span className="font-medium">{v}</span>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Key className="h-4 w-4" /> Agent token</CardTitle>
          <CardDescription>Authenticates your laptop's hook. {me.hasToken ? <Badge variant="primary">configured</Badge> : <Badge variant="muted">not generated</Badge>}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {token && (
            <div className="rounded-md border bg-secondary p-3">
              <div className="text-xs text-muted-foreground mb-1">{isRevealed ? "Your current agent token:" : "New token generated — copy it into ~/.aireins/config.json (or run aireins config)."}</div>
              <div className="flex items-center gap-2"><code className="flex-1 break-all text-sm">{token}</code><Button size="sm" variant="outline" onClick={() => copy(token)}><Copy className="h-4 w-4" /></Button></div>
            </div>
          )}
          <div className="flex gap-2">
            <Button variant="outline" onClick={rotate}><RefreshCw className="h-4 w-4" /> {me.hasToken ? "Regenerate token" : "Generate token"}</Button>
            {me.hasToken && <Button variant="outline" onClick={reveal}><Eye className="h-4 w-4" /> Reveal token</Button>}
          </div>
          {me.hasToken && <p className="text-xs text-muted-foreground">Reveal shows your existing token&apos;s value (decrypted) so you can re-copy it without rotating. Stored encrypted; reveals are audit-logged.</p>}
        </CardContent>
      </Card>

      {showSlack && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><MessageSquare className="h-4 w-4" /> Slack member ID</CardTitle>
            <CardDescription>Where your approval DMs are sent.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <form onSubmit={saveSlack} className="flex gap-2 max-w-md">
              <Input value={slackId} onChange={(e) => setSlackId(e.target.value)} placeholder="U01ABCDEF" className="font-mono" />
              <Button type="submit">Save</Button>
            </form>
            <details className="text-xs">
              <summary className="cursor-pointer text-primary font-medium">How to find your Slack member ID</summary>
              <ol className="list-decimal space-y-1.5 pl-5 mt-2 text-muted-foreground marker:text-foreground">
                <li>Open Slack → click your <b className="text-foreground">profile picture</b> (top-right) → <b className="text-foreground">Profile</b>.</li>
                <li>Click the <b className="text-foreground">⋯ (More)</b> button → <b className="text-foreground">Copy member ID</b>.</li>
                <li>It looks like <code>U01ABCDEF</code>. Paste it above and Save.</li>
              </ol>
            </details>
          </CardContent>
        </Card>
      )}

      {showTelegram && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><Send className="h-4 w-4" /> Telegram chat ID</CardTitle>
            <CardDescription>Where your Telegram approval messages are sent.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <form onSubmit={saveTelegram} className="flex gap-2 max-w-md">
              <Input value={telegramId} onChange={(e) => setTelegramId(e.target.value)} placeholder="123456789" className="font-mono" />
              <Button type="submit">Save</Button>
            </form>
            <details className="text-xs">
              <summary className="cursor-pointer text-primary font-medium">How to find your Telegram chat ID</summary>
              <ol className="list-decimal space-y-1.5 pl-5 mt-2 text-muted-foreground marker:text-foreground">
                <li>Open your org's Reins bot in Telegram (ask your admin for its name/link).</li>
                <li>Send it <b className="text-foreground">any message</b> — it replies with your <b className="text-foreground">chat ID</b> (a number).</li>
                <li>Paste that number above and Save.</li>
              </ol>
            </details>
          </CardContent>
        </Card>
      )}

      {showPhone && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><Phone className="h-4 w-4" /> Phone number</CardTitle>
            <CardDescription>For WhatsApp / SMS / voice approvals — E.164 format (e.g. +14155551234).</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={savePhone} className="flex gap-2 max-w-md">
              <Input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+14155551234" className="font-mono" />
              <Button type="submit">Save</Button>
            </form>
          </CardContent>
        </Card>
      )}

      {showTeams && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><MessageSquare className="h-4 w-4" /> Microsoft Teams</CardTitle>
            <CardDescription>Link Teams to get approvals there. {me.hasTeams ? <Badge variant="success">linked</Badge> : <Badge variant="muted">not linked</Badge>}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Button variant="outline" onClick={getTeamsCode}>Get link code</Button>
            {teamsCode && (
              <div className="space-y-2">
                <div className="flex items-center gap-2"><code className="rounded-md border bg-secondary px-3 py-2 font-mono text-sm">{teamsCode}</code><Button type="button" variant="outline" size="sm" onClick={() => copy(teamsCode)}>Copy</Button></div>
                <p className="text-xs text-muted-foreground">Open your org's Reins bot in Microsoft Teams and send it this code (within 10 minutes) to link this account.</p>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Connect your laptop</CardTitle>
          <CardDescription>Recommended: the one-command plugin — installs the approval gate + the ask-a-question tool, with no file editing.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5 text-sm">
          <div className="rounded-md border bg-secondary/50 px-3 py-2.5 text-xs space-y-1.5">
            <p className="font-semibold text-foreground">Before you start</p>
            <ul className="list-disc pl-4 text-muted-foreground space-y-1 marker:text-foreground">
              <li>Install <b className="text-foreground">Claude Code</b> (the CLI or the desktop app) and sign in — that&apos;s the tool Reins governs.</li>
              <li><b className="text-foreground">Generate your agent token</b> in the card above (you&apos;ll paste it in step 3).</li>
              <li>Takes ~2 minutes. macOS shows approvals as a desktop dialog; the Slack / phone escalation works on any OS.</li>
            </ul>
          </div>
          {!token && !me.hasToken && (
            <div className="rounded-md bg-amber-50 text-amber-700 px-3 py-2 text-xs">Generate a token above first — you’ll paste it during setup (step 3).</div>
          )}

          <div className="space-y-2">
            <p className="font-semibold">Setup — run these top to bottom</p>
            <div className="relative">
              <pre className="overflow-x-auto rounded-md bg-sidebar text-sidebar-foreground p-3 text-xs leading-relaxed">{setupSteps}</pre>
              <Button size="sm" variant="outline" className="absolute right-2 top-2" onClick={() => copy(setupSteps)}><Copy className="h-4 w-4" /></Button>
            </div>
            <ul className="list-disc pl-5 text-muted-foreground text-xs space-y-1.5 marker:text-foreground">
              <li><b className="text-foreground">Lines 1–2</b> run inside <b className="text-foreground">Claude Code</b> — paste one at a time (wait for the first to finish before the second).</li>
              <li><b className="text-foreground">Line 3</b> (<code>aireins install</code>) runs in your <b className="text-foreground">terminal</b> — this is the one command that finishes setup: it stages the CLI, <b className="text-foreground">writes the approval hooks into <code>~/.claude/settings.json</code></b> (so governance works in both the CLI <i>and</i> the desktop app), registers the <code>ask_human</code> MCP, then prompts for your <b className="text-foreground">server URL</b> (<code>{API}</code>) + <b className="text-foreground">agent token</b> and verifies it.</li>
              <li>Then <b className="text-foreground">restart Claude Code</b> and set your notification channel (above). Risky actions pop a desktop dialog and escalate through your org's channels; your agent can also ask you questions via <code>ask_human</code>.</li>
            </ul>
            <p className="text-muted-foreground text-xs">If <code>aireins: command not found</code>, reopen Claude Code once — installing the plugin puts <code>aireins</code> on your PATH at session start — then run line 3. Line 3 also <b className="text-foreground">disables the plugin's own hooks</b> so <code>settings.json</code> is the single source (no double prompts). Local/dev: replace line 1 with <code>/plugin marketplace add &lt;your Reins repo path&gt;</code>.</p>
          </div>

          <div className="space-y-2 border-t pt-4">
            <p className="font-semibold">Check it’s working</p>
            <p className="text-muted-foreground text-xs">In Claude Code, ask it to do something risky — e.g. <code>git push</code> or deleting a file. Reins should pop a <b className="text-foreground">desktop approval dialog</b>; if you don’t answer in time it escalates to your notification channel (set above). Read-only commands run without a prompt. <b className="text-foreground">Guardrails mode:</b> if your org runs it, you’ll instead see <b className="text-foreground">Claude Code’s own permission prompt</b> — no dialog, no channel needed; risky actions are still blocked/allowed per policy.</p>
          </div>

          <div className="space-y-2">
            <p className="font-semibold">Keep it updated</p>
            <p className="text-muted-foreground text-xs">When your admin ships a Reins update, re-run inside Claude Code: <code>/plugin marketplace update</code> → <code>/plugin update aireins</code>, then <code>aireins install</code> again in your terminal, and restart Claude Code. Your token and channel settings are kept.</p>
          </div>

          <details className="text-xs border-t pt-3">
            <summary className="cursor-pointer text-primary font-medium">Prefer manual setup (no plugin)?</summary>
            <div className="space-y-4 mt-3">
              <div className="space-y-2">
                <p className="font-semibold">A — Download the agent file</p>
                <p className="text-muted-foreground">Open <b>Terminal</b> (⌘-Space → “Terminal”), paste and press Enter:</p>
                <div className="relative">
                  <pre className="overflow-x-auto rounded-md bg-sidebar text-sidebar-foreground p-3 leading-relaxed">{downloadCmd}</pre>
                  <Button size="sm" variant="outline" className="absolute right-2 top-2" onClick={() => copy(downloadCmd)}><Copy className="h-4 w-4" /></Button>
                </div>
              </div>
              <div className="space-y-2">
                <p className="font-semibold">B — Merge into <code>~/.claude/settings.json</code></p>
                <div className="relative">
                  <pre className="overflow-x-auto rounded-md bg-sidebar text-sidebar-foreground p-3 leading-relaxed">{settingsJson}</pre>
                  <Button size="sm" variant="outline" className="absolute right-2 top-2" onClick={() => copy(settingsJson)}><Copy className="h-4 w-4" /></Button>
                </div>
              </div>
              <p className="text-muted-foreground">Then set your notification channel above and restart Claude Code.</p>
            </div>
          </details>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Lock className="h-4 w-4" /> Use Reins on claude.ai &amp; Cowork <Badge variant="muted">Enterprise</Badge></CardTitle>
          <CardDescription>Those surfaces have no plugin/hook — so add the <b>Reins MCP gateway</b> as a custom connector. Tools routed through it are gated by your org policy and can require Slack approval, just like Claude Code.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          <div className="space-y-2">
            <p className="font-semibold">Connector URL</p>
            <div className="flex items-center gap-2"><code className="flex-1 break-all rounded-md border bg-secondary px-3 py-2 font-mono text-xs">{MCP_URL}</code><Button size="sm" variant="outline" onClick={() => copy(MCP_URL)}><Copy className="h-4 w-4" /></Button></div>
          </div>
          <div className="space-y-2">
            <p className="font-semibold">Steps</p>
            <ul className="list-decimal pl-5 text-muted-foreground space-y-1.5 marker:text-foreground">
              <li><b className="text-foreground">Org owner</b> (once): claude.ai → <b className="text-foreground">Settings → Connectors → Add custom connector</b> → paste the URL above.</li>
              <li><b className="text-foreground">Each person</b>: when you connect, Reins shows a <b className="text-foreground">login page</b> — paste your <b className="text-foreground">agent token</b> (the <code>aia_…</code> from the Agent token card above). claude.ai then calls tools <b className="text-foreground">as you</b>, so policy &amp; approvals are per-user.</li>
              <li>In a chat or Cowork task, the agent calls <code>reins_governed_action</code> before sensitive work → Reins evaluates policy and, if needed, asks you to approve in <b className="text-foreground">Slack</b>, then it proceeds.</li>
            </ul>
          </div>
          <p className="text-muted-foreground text-xs"><b className="text-foreground">What it covers:</b> only tools routed through the gateway. Claude&apos;s built-in tools (web search, code execution, file handling) on these surfaces can&apos;t be gated — they&apos;re monitored under <b className="text-foreground">Hosted governance</b> instead. Approvals here use a short window (claude.ai times out tool calls ~60s; Cowork ~4min), so they don&apos;t run the full Slack ladder.</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base flex items-center gap-2"><Lock className="h-4 w-4" /> Change password</CardTitle></CardHeader>
        <CardContent>
          <form onSubmit={changePw} className="space-y-3 max-w-sm">
            <div className="space-y-1.5"><Label>Current password</Label><Input type="password" value={pw.currentPassword} onChange={(e) => setPw({ ...pw, currentPassword: e.target.value })} required /></div>
            <div className="space-y-1.5"><Label>New password</Label><Input type="password" value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} required /></div>
            <Button type="submit">Update password</Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
