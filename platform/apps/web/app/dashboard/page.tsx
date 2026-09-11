"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { Copy, Key, Lock, RefreshCw, Eye, User } from "lucide-react";

const API = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8091";

export default function MyAgentPage() {
  const [me, setMe] = useState<any>(null);
  const [token, setToken] = useState(""); // raw token, shown after generation or reveal
  const [isRevealed, setIsRevealed] = useState(false); // true when `token` came from Reveal (vs fresh rotate)
  const [pw, setPw] = useState({ currentPassword: "", newPassword: "" });
  const [msg, setMsg] = useState("");

  function loadMe() {
    apiJson("/auth/me").then(setMe).catch(() => {});
  }
  useEffect(() => { loadMe(); }, []);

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
  async function changePw(e: any) {
    e.preventDefault();
    try { await apiJson("/me/password", { method: "POST", body: JSON.stringify(pw) }); setPw({ currentPassword: "", newPassword: "" }); setMsg("Password changed."); } catch (e: any) { alert(e.message); }
  }
  function copy(t: string) { navigator.clipboard?.writeText(t); setMsg("Copied to clipboard."); }

  // ONE command finishes laptop setup: the host serves install.sh (staged from plugin/install.sh); it
  // stages the CLI, writes the hooks, wires Codex, and telemetry (usage+cost) auto-provisions with it.
  const WEB_ORIGIN = API.replace(/\/api\/?$/, ""); // the CAGIS host that serves /install.sh
  const installCmd = `curl -fsSL ${WEB_ORIGIN}/install.sh | sh -s -- --url ${API}`;
  const pluginSteps = `/plugin marketplace add dinesh2648/CAGIS-ai
/plugin install cagis@cagis
cagis install        # writes the approval hooks, sets URL + token`;

  const MCP_URL = API.replace(/\/api\/?$/, "/mcp"); // CAGIS MCP gateway = sibling of the API path
  const GATEWAY_URL = API.replace(/\/api\/?$/, "/llm"); // CAGIS LLM gateway = sibling of the API path
  const gatewaySteps = `export ANTHROPIC_BASE_URL="${GATEWAY_URL}"
export ANTHROPIC_API_KEY="<your agent token>"   # the cagis_… from the Agent token card above`;

  if (!me) return <div className="text-muted-foreground">Loading…</div>;

  return (
    <div className="space-y-6">
      <PageHeader icon={User} title="My Agent" description="Connect your laptop and manage your account." />
      {msg && <div className="rounded-md bg-success/10 text-success text-sm px-3 py-2">{msg}</div>}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Account</CardTitle>
          <CardDescription>Your CAGIS identity and organization.</CardDescription>
        </CardHeader>
        <CardContent>
          {/* Identity facts as one banded, hairline-separated strip — scannable at a glance. */}
          <div className="grid grid-cols-1 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-3">
            {[["User", me.username], ["Role", me.role], ["Organization", me.orgName || "—"]].map(([k, v]) => (
              <div key={k} className="bg-card px-4 py-3">
                <div className="break-words text-base font-semibold">{v}</div>
                <div className="text-xs text-muted-foreground">{k}</div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Key className="h-4 w-4" /> Agent token</CardTitle>
          <CardDescription>Authenticates your laptop's hook. {me.hasToken ? <Badge variant="primary">configured</Badge> : <Badge variant="muted">not generated</Badge>}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {token && (
            <div className="rounded-lg border bg-muted/30 p-3">
              <div className="text-xs text-muted-foreground mb-1">{isRevealed ? "Your current agent token:" : "New token generated — copy it into ~/.cagis/config.json (or run cagis config)."}</div>
              <div className="flex items-center gap-2"><code className="flex-1 break-all text-sm">{token}</code><Button size="sm" variant="outline" onClick={() => copy(token)}><Copy className="h-4 w-4" /></Button></div>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={rotate}><RefreshCw className="h-4 w-4" /> {me.hasToken ? "Regenerate token" : "Generate token"}</Button>
            {me.hasToken && <Button variant="outline" onClick={reveal}><Eye className="h-4 w-4" /> Reveal token</Button>}
          </div>
          {me.hasToken && <p className="text-xs text-muted-foreground">Reveal shows your existing token&apos;s value (decrypted) so you can re-copy it without rotating. Stored encrypted; reveals are audit-logged.</p>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">Connect your laptop <Badge variant="primary">1 command</Badge></CardTitle>
          <CardDescription>One command installs the governance gate <b>and</b> turns on usage metering — nothing to hand-edit. ~2 minutes.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5 text-sm">
          <div className="rounded-lg border bg-muted/30 px-3 py-2.5 text-xs">
            <span className="font-semibold text-foreground">Before you start:</span> <span className="text-muted-foreground">install <b className="text-foreground">Claude Code</b> (CLI or desktop) and sign in, and <b className="text-foreground">generate your agent token</b> in the card above — you’ll paste it when the command asks.</span>
          </div>
          {!token && !me.hasToken && (
            <div className="rounded-lg bg-warning/10 text-amber-700 px-3 py-2 text-xs">Generate a token above first — you’ll paste it during setup.</div>
          )}

          <div className="space-y-2">
            <p className="font-semibold">Run this in your terminal</p>
            <div className="relative">
              <pre className="overflow-x-auto rounded-lg bg-sidebar text-sidebar-foreground p-3 text-xs leading-relaxed">{installCmd}</pre>
              <Button size="sm" variant="outline" className="absolute right-2 top-2" onClick={() => copy(installCmd)}><Copy className="h-4 w-4" /></Button>
            </div>
            <ul className="list-disc pl-5 text-muted-foreground text-xs space-y-1.5 marker:text-foreground">
              <li>It stages the <code>cagis</code> CLI, <b className="text-foreground">writes the approval hooks into <code>~/.claude/settings.json</code></b> (governance works in the CLI <i>and</i> the desktop app) and wires OpenAI Codex, then <b className="text-foreground">prompts for your agent token</b> (paste the <code>cagis_…</code> from above) and verifies it against <code>{API}</code>.</li>
              <li><b className="text-foreground">Usage metering turns on automatically</b> with it — the SessionStart hook auto-provisions telemetry on your next session, so there’s no separate step. See your own numbers at <a href="/dashboard/my-usage" className="text-primary font-medium">My usage</a>.</li>
              <li>Then <b className="text-foreground">restart Claude Code</b>. Risky actions are evaluated against your org policy — allowed, blocked, or prompted; read-only commands run without a prompt.</li>
            </ul>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1 rounded-lg border bg-muted/30 px-3 py-2.5 text-xs">
              <p className="font-semibold text-foreground">Check it’s working</p>
              <p className="text-muted-foreground">Ask Claude Code to do something risky — <code>git push</code> or deleting a file. CAGIS allows, blocks, or prompts per your org policy; read-only commands run without a prompt.</p>
            </div>
            <div className="space-y-1 rounded-lg border bg-muted/30 px-3 py-2.5 text-xs">
              <p className="font-semibold text-foreground">Keep it updated</p>
              <p className="text-muted-foreground">Re-run the same command whenever your admin ships a CAGIS update. It’s idempotent and your token is kept.</p>
            </div>
          </div>

          <details className="text-xs">
            <summary className="cursor-pointer font-semibold text-muted-foreground">Prefer the plugin marketplace instead? (advanced)</summary>
            <div className="mt-2 space-y-2">
              <p className="text-muted-foreground">Inside Claude Code run the first two lines (one at a time), then <code>cagis install</code> in your terminal, then restart:</p>
              <div className="relative">
                <pre className="overflow-x-auto rounded-lg bg-sidebar text-sidebar-foreground p-3 leading-relaxed">{pluginSteps}</pre>
                <Button size="sm" variant="outline" className="absolute right-2 top-2" onClick={() => copy(pluginSteps)}><Copy className="h-4 w-4" /></Button>
              </div>
              <p className="text-muted-foreground">Local/dev: replace line 1 with <code>/plugin marketplace add &lt;your CAGIS repo path&gt;</code>.</p>
            </div>
          </details>

          <p className="rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"><b className="text-foreground">Privacy:</b> your usage (tokens, cost, activity) is visible to your admins and — on a team — your team lead, for cost management and enablement, <b className="text-foreground">not performance ranking</b>.</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Lock className="h-4 w-4" /> Optional add-ons <Badge variant="muted">most people skip these</Badge></CardTitle>
          <CardDescription>The one command above is all Claude Code (CLI + desktop) needs. These two are only for specific setups.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5 text-sm">
          <div className="space-y-2">
            <p className="font-semibold">Use CAGIS on claude.ai &amp; Cowork <Badge variant="muted">hosted surfaces</Badge></p>
            <p className="text-muted-foreground text-xs">Those surfaces have no plugin/hook — add the <b className="text-foreground">CAGIS MCP gateway</b> as a custom connector so tools routed through it are gated by your org policy. Skip this if you only use Claude Code.</p>
            <div className="flex items-center gap-2"><code className="flex-1 break-all rounded-lg border bg-muted/30 px-3 py-2 font-mono text-xs">{MCP_URL}</code><Button size="sm" variant="outline" onClick={() => copy(MCP_URL)}><Copy className="h-4 w-4" /></Button></div>
            <ul className="list-decimal pl-5 text-muted-foreground text-xs space-y-1 marker:text-foreground">
              <li><b className="text-foreground">Org owner</b> (once): claude.ai → <b className="text-foreground">Settings → Connectors → Add custom connector</b> → paste the URL.</li>
              <li><b className="text-foreground">Each person</b>: on connect, paste your <b className="text-foreground">agent token</b> so claude.ai calls tools <b className="text-foreground">as you</b> (policy enforced per-user).</li>
            </ul>
          </div>

          <div className="space-y-2 border-t pt-4">
            <p className="font-semibold">Route through the LLM gateway <Badge variant="muted">API-key sign-in only</Badge></p>
            <p className="text-muted-foreground text-xs">
              Only if your Claude Code signs in with an <b className="text-foreground">API key</b> (<code>ANTHROPIC_API_KEY</code>) — <b className="text-foreground">not</b> email / Pro / Max <b className="text-foreground">OAuth</b>. Routing adds provider <b className="text-foreground">failover, cost-optimized routing, and budgets</b>. <b className="text-foreground">Signed in with your email? Skip this</b> — setting a base URL would switch you off your subscription. Either way your usage &amp; cost are already captured via telemetry (<a href="/dashboard/my-usage" className="text-primary font-medium">My usage</a>), whichever way you sign in.
            </p>
            <div className="relative">
              <pre className="overflow-x-auto rounded-lg bg-sidebar text-sidebar-foreground p-3 text-xs leading-relaxed">{gatewaySteps}</pre>
              <Button size="sm" variant="outline" className="absolute right-2 top-2" onClick={() => copy(gatewaySteps)}><Copy className="h-4 w-4" /></Button>
            </div>
            <p className="rounded-lg border bg-muted/30 px-3 py-2 text-muted-foreground text-xs">
              <b className="text-foreground">You never paste a real Anthropic key here.</b> <code>ANTHROPIC_API_KEY</code> is your <b className="text-foreground">CAGIS agent token</b> (the <code>cagis_…</code> above). The real provider key is configured in <a href="/dashboard/routing" className="text-primary font-medium">LLM&nbsp;routing</a> — stored AES-encrypted — and the gateway swaps it in server-side, so the raw key never leaves CAGIS. If routing is off the gateway returns <code>cagis_routing_disabled</code>.
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Lock className="h-4 w-4" /> Change password</CardTitle>
          <CardDescription>Update the password for your CAGIS account.</CardDescription>
        </CardHeader>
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
