"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { PageNav, type PageNavItem } from "@/components/ui/page-nav";
import { X, Plus, Route } from "lucide-react";

type Provider = { type?: string; baseUrl?: string; hasKey?: boolean };
type Policy = { enabled: boolean; primary: string; fallback: string[]; providers: Record<string, Provider>; aliases: Record<string, string>; inherits?: boolean };
const EMPTY: Policy = { enabled: false, primary: "", fallback: [], providers: {}, aliases: {} };
const API = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8091";
const LLM = API.replace(/\/api\/?$/, "/llm"); // CAGIS LLM gateway base (sibling of the API path)
const defaultBase = (type: string) => (type === "openai" ? "https://api.openai.com" : "https://api.anthropic.com");

// Scope of the policy being edited. The gateway resolves the effective policy per user as
// user → team → org (most-specific level wins wholesale); this picks WHICH level you're editing.
type Scope = { kind: "org" } | { kind: "team"; id: string } | { kind: "user"; id: string };
const routingPath = (s: Scope) => (s.kind === "org" ? "/org/routing" : s.kind === "team" ? `/teams/${s.id}/routing` : `/users/${s.id}/routing`);
const scopeLabel = (s: Scope) => (s.kind === "org" ? "org" : s.kind === "team" ? "team" : "user");
const inheritsFrom = (s: Scope) => (s.kind === "user" ? "their team or the org" : "the org"); // what a cleared level falls back to

export default function RoutingPage() {
  const [p, setP] = useState<Policy>(EMPTY);
  const [keys, setKeys] = useState<Record<string, string>>({}); // new/changed provider keys (blank = keep existing)
  const [np, setNp] = useState({ name: "", type: "anthropic", baseUrl: "https://api.anthropic.com", key: "" });
  const [na, setNa] = useState({ from: "", to: "" }); // new model alias (cost optimization)
  const [scope, setScope] = useState<Scope>({ kind: "org" });
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  const [members, setMembers] = useState<{ id: string; username: string; email: string | null }[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  // Teams + members feed the scope pickers (both admin-scoped). Best-effort — a fetch failure just
  // leaves that picker empty; the org-level editor still works.
  useEffect(() => {
    apiJson<{ id: string; name: string }[]>("/teams").then(setTeams).catch(() => {});
    apiJson<{ id: string; username: string; email: string | null }[]>("/users").then(setMembers).catch(() => {});
  }, []);

  function load() { setLoading(true); apiJson<Policy>(routingPath(scope)).then((d) => setP({ ...EMPTY, ...d })).catch((e) => setErr(e.message)).finally(() => setLoading(false)); }
  useEffect(() => { setErr(""); setMsg(""); setKeys({}); load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [scope]);

  async function save() {
    setSaving(true); setErr(""); setMsg("");
    const providers: any = {};
    for (const [n, pr] of Object.entries(p.providers)) providers[n] = { type: pr.type || "anthropic", baseUrl: pr.baseUrl || "", ...(keys[n]?.trim() ? { key: keys[n].trim() } : {}) };
    try {
      const r = await apiJson<Policy>(routingPath(scope), { method: "PUT", body: JSON.stringify({ enabled: p.enabled, primary: p.primary, fallback: p.fallback, providers, aliases: p.aliases }) });
      setP({ ...EMPTY, ...r }); setKeys({}); setMsg("Saved — the gateway picks it up within ~30s.");
    } catch (e: any) { setErr(e.message); } finally { setSaving(false); }
  }

  // Clear a team/user override so it falls back to the level above (whole policy inherited).
  async function resetInherit() {
    setSaving(true); setErr(""); setMsg("");
    try {
      const r = await apiJson<Policy>(routingPath(scope), { method: "PUT", body: JSON.stringify({ inherit: true }) });
      setP({ ...EMPTY, ...r }); setKeys({}); setMsg(`Cleared — this ${scopeLabel(scope)} now inherits ${inheritsFrom(scope)}.`);
    } catch (e: any) { setErr(e.message); } finally { setSaving(false); }
  }

  const names = Object.keys(p.providers);
  function addProvider() {
    const name = np.name.trim().replace(/\s+/g, "_");
    if (!name || p.providers[name]) return;
    setP({ ...p, providers: { ...p.providers, [name]: { type: np.type, baseUrl: np.baseUrl.trim() } }, primary: p.primary || name });
    if (np.key.trim()) setKeys({ ...keys, [name]: np.key.trim() });
    setNp({ name: "", type: "anthropic", baseUrl: "https://api.anthropic.com", key: "" });
  }
  function removeProvider(n: string) {
    const providers = { ...p.providers }; delete providers[n];
    setP({ ...p, providers, primary: p.primary === n ? "" : p.primary, fallback: p.fallback.filter((f) => f !== n) });
  }
  function addAlias() {
    const from = na.from.trim(), to = na.to.trim();
    if (!from || !to || from === to) return;
    setP({ ...p, aliases: { ...p.aliases, [from]: to } });
    setNa({ from: "", to: "" });
  }
  function removeAlias(from: string) {
    const aliases = { ...p.aliases }; delete aliases[from];
    setP({ ...p, aliases });
  }

  const navItems: PageNavItem[] = [
    { id: "scope", label: "Editing policy" },
    ...(!loading ? [
      { id: "routing-status", label: "Status" },
      { id: "providers", label: "Providers" },
      { id: "fallback", label: "Primary & fallback" },
      { id: "aliases", label: "Model aliases" },
      { id: "connect", label: "Connect a tool" },
    ] : []),
  ];

  return (
    <div className="space-y-6">
      <PageHeader icon={Route} title="LLM routing" description="Opt-in model routing: passthrough to your primary provider, with automatic fallback when it's down or rate-limited. Set a policy for the whole org, a single team (its own key + budget = a cost center), or one developer — the gateway resolves the most-specific one per user (user → team → org)." />

      <PageNav items={navItems} />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      {msg && <div className="rounded-md bg-success/10 text-success text-sm px-3 py-2">{msg}</div>}

      <Card id="scope" className="scroll-mt-24">
        <CardHeader>
          <CardTitle className="text-base">Editing policy for</CardTitle>
          <CardDescription>Pick the level to configure. A team or developer inherits the level above until you save an override here; the gateway always applies the <b>most-specific</b> configured level for each developer.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Level
              <Select className="h-9 w-[210px]" value={scope.kind}
                onChange={(e) => { const k = e.target.value as Scope["kind"]; setScope(k === "org" ? { kind: "org" } : k === "team" ? { kind: "team", id: teams[0]?.id || "" } : { kind: "user", id: members[0]?.id || "" }); }}>
                <option value="org">Whole org (default)</option>
                <option value="team" disabled={!teams.length}>A team{teams.length ? "" : " — none yet"}</option>
                <option value="user" disabled={!members.length}>A developer</option>
              </Select>
            </label>
            {scope.kind === "team" && (
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Team
                <Select className="h-9 w-[240px]" value={scope.id} onChange={(e) => setScope({ kind: "team", id: e.target.value })}>
                  {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </Select>
              </label>
            )}
            {scope.kind === "user" && (
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Developer
                <Select className="h-9 w-[280px]" value={scope.id} onChange={(e) => setScope({ kind: "user", id: e.target.value })}>
                  {members.map((m) => <option key={m.id} value={m.id}>{m.username}{m.email ? ` (${m.email})` : ""}</option>)}
                </Select>
              </label>
            )}
            {scope.kind !== "org" && (
              <div className="flex items-center gap-2 pb-0.5">
                <Badge variant={p.inherits ? "muted" : "primary"}>{p.inherits ? `inheriting ${inheritsFrom(scope)}` : `override active`}</Badge>
                {!p.inherits && <Button size="sm" variant="outline" disabled={saving} onClick={resetInherit}>Reset to inherit</Button>}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {loading ? <div className="text-sm text-muted-foreground">Loading…</div> : (
        <>
          <Card id="routing-status" className="scroll-mt-24">
            <CardHeader>
              <CardTitle className="text-base flex items-center justify-between gap-3">
                <span className="flex items-center gap-2">Routing {p.enabled ? <Badge variant="success">enabled</Badge> : <Badge variant="muted">off</Badge>}</span>
                <Button size="sm" variant={p.enabled ? "outline" : "default"} disabled={saving} onClick={() => setP({ ...p, enabled: !p.enabled })}>{p.enabled ? "Turn off" : "Turn on"}</Button>
              </CardTitle>
              <CardDescription>Off → the gateway returns 503 and clients use their provider directly. On → requests route per the policy below.</CardDescription>
            </CardHeader>
          </Card>

          <Card id="providers" className="scroll-mt-24">
            <CardHeader>
              <CardTitle className="text-base">Providers</CardTitle>
              <CardDescription>Anthropic- or OpenAI-compatible endpoints (pick the type + base URL + key). Keys are stored AES-encrypted; leave a key blank to keep the saved one. <span className="text-muted-foreground">Bedrock/Vertex signing is coming (P2b).</span> <b>This is the only place a real provider key is entered</b> — developers point <code>ANTHROPIC_BASE_URL</code> at the gateway using their <b>CAGIS agent token</b> (never a real key), and the gateway swaps in the key you save here. Applies only to <b>API-key</b> sign-in; email/OAuth (Pro/Max) sessions don&apos;t route through the gateway.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {names.length === 0 && <div className="rounded-lg border border-dashed bg-muted/30 px-4 py-6 text-center text-sm text-muted-foreground">No providers yet — add your primary below.</div>}
              {names.map((n) => (
                <div key={n} className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2.5">
                  <span className="font-mono text-sm w-40 shrink-0">{n} <Badge variant="muted">{p.providers[n].type || "anthropic"}</Badge>{p.primary === n && <Badge variant="primary" className="ml-1">primary</Badge>}</span>
                  <Input className="h-9 flex-1 min-w-[200px] font-mono text-xs" value={p.providers[n].baseUrl || ""} placeholder="https://api.anthropic.com" onChange={(e) => setP({ ...p, providers: { ...p.providers, [n]: { ...p.providers[n], baseUrl: e.target.value } } })} />
                  <Input className="h-9 w-48 font-mono text-xs" type="password" value={keys[n] ?? ""} placeholder={p.providers[n].hasKey ? "•••• set — blank keeps it" : "provider API key"} onChange={(e) => setKeys({ ...keys, [n]: e.target.value })} />
                  <Button size="sm" variant="ghost" disabled={saving} onClick={() => removeProvider(n)} aria-label={`Remove ${n}`}><X className="h-4 w-4" /></Button>
                </div>
              ))}
              <form onSubmit={(e) => { e.preventDefault(); addProvider(); }} className="flex flex-wrap items-center gap-2 border-t pt-3">
                <Input className="h-9 w-32" value={np.name} placeholder="name" onChange={(e) => setNp({ ...np, name: e.target.value })} />
                <Select className="h-9 w-[120px] text-xs" value={np.type} onChange={(e) => { const type = e.target.value; setNp({ ...np, type, baseUrl: defaultBase(type) }); }}>
                  <option value="anthropic">anthropic</option>
                  <option value="openai">openai</option>
                </Select>
                <Input className="h-9 flex-1 min-w-[200px] font-mono text-xs" value={np.baseUrl} placeholder="base URL" onChange={(e) => setNp({ ...np, baseUrl: e.target.value })} />
                <Input className="h-9 w-48 font-mono text-xs" type="password" value={np.key} placeholder="API key" onChange={(e) => setNp({ ...np, key: e.target.value })} />
                <Button type="submit" size="sm" variant="outline"><Plus className="h-4 w-4" /> Add</Button>
              </form>
            </CardContent>
          </Card>

          <Card id="fallback" className="scroll-mt-24">
            <CardHeader>
              <CardTitle className="text-base">Primary &amp; fallback chain</CardTitle>
              <CardDescription>Primary serves every request; on 5xx / 429 / timeout it fails over down the fallback chain (in order). Keep fallbacks the <b>same model class</b> (e.g. another Anthropic endpoint) for resilience with no quality change.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">Primary
                <Select className="h-9 w-full max-w-xs text-sm" value={p.primary} disabled={!names.length} onChange={(e) => setP({ ...p, primary: e.target.value, fallback: p.fallback.filter((f) => f !== e.target.value) })}>
                  <option value="">— select —</option>
                  {names.map((n) => <option key={n} value={n}>{n}</option>)}
                </Select>
              </label>
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-muted-foreground">Fallback chain</div>
                <div className="flex flex-wrap gap-1.5">
                  {p.fallback.map((n, i) => (
                    <Badge key={n} variant="warning" className="font-mono gap-1">{i + 1}. {n}<button type="button" onClick={() => setP({ ...p, fallback: p.fallback.filter((f) => f !== n) })} className="opacity-60 hover:opacity-100"><X className="h-3 w-3" /></button></Badge>
                  ))}
                  {p.fallback.length === 0 && <span className="text-xs text-muted-foreground">None — primary only.</span>}
                </div>
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {names.filter((n) => n !== p.primary && !p.fallback.includes(n)).map((n) => (
                    <Button key={n} size="sm" variant="outline" className="h-7" onClick={() => setP({ ...p, fallback: [...p.fallback, n] })}><Plus className="h-3 w-3" /> {n}</Button>
                  ))}
                </div>
              </div>
            </CardContent>
          </Card>

          <Card id="aliases" className="scroll-mt-24">
            <CardHeader>
              <CardTitle className="text-base">Cost optimization — model aliases</CardTitle>
              <CardDescription>Rewrite a requested model to a cheaper (or preferred) substitute before it reaches the provider — e.g. route <span className="font-mono">claude-opus-4-8</span> → <span className="font-mono">claude-haiku-4-5</span> for non-critical agents. Applied to every routed request. <span className="text-muted-foreground">Map a <b>real model id</b> to a cheaper one and the savings show up on the Usage dashboard.</span></CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {Object.keys(p.aliases).length === 0 && <div className="rounded-lg border border-dashed bg-muted/30 px-4 py-6 text-center text-sm text-muted-foreground">No aliases — models pass through unchanged.</div>}
              {Object.entries(p.aliases).map(([from, to]) => (
                <div key={from} className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2.5">
                  <span className="font-mono text-sm">{from}</span>
                  <span className="text-muted-foreground">→</span>
                  <span className="font-mono text-sm text-primary">{to}</span>
                  <Button size="sm" variant="ghost" className="ml-auto" disabled={saving} onClick={() => removeAlias(from)} aria-label={`Remove alias ${from}`}><X className="h-4 w-4" /></Button>
                </div>
              ))}
              <form onSubmit={(e) => { e.preventDefault(); addAlias(); }} className="flex flex-wrap items-center gap-2 border-t pt-3">
                <Input className="h-9 min-w-[180px] flex-1 font-mono text-xs" value={na.from} placeholder="requested model (e.g. claude-opus-4-8)" onChange={(e) => setNa({ ...na, from: e.target.value })} />
                <span className="text-muted-foreground">→</span>
                <Input className="h-9 min-w-[180px] flex-1 font-mono text-xs" value={na.to} placeholder="substitute model (e.g. claude-haiku-4-5)" onChange={(e) => setNa({ ...na, to: e.target.value })} />
                <Button type="submit" size="sm" variant="outline"><Plus className="h-4 w-4" /> Add alias</Button>
              </form>
            </CardContent>
          </Card>

          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={save} disabled={saving}>{saving ? "Saving…" : "Save routing policy"}</Button>
            <span className="text-xs text-muted-foreground">Provider keys encrypted at rest. Routing uses <b>metered API keys</b>, not a Claude subscription.</span>
          </div>

          <Card id="connect" className="scroll-mt-24">
            <CardHeader>
              <CardTitle className="text-base">Connect a coding tool</CardTitle>
              <CardDescription>Point your agent at the gateway with a CAGIS agent token — never a real provider key.</CardDescription>
            </CardHeader>
            <CardContent className="text-sm space-y-2">
              <p>Claude Code / Cursor (<b>Anthropic</b> API):</p>
              <pre className="overflow-x-auto rounded-md bg-sidebar text-sidebar-foreground p-3 text-xs">{`ANTHROPIC_BASE_URL=${LLM}\nANTHROPIC_API_KEY=<your CAGIS agent token>`}</pre>
              <p>Codex / OpenAI-SDK tools (<b>OpenAI</b> API):</p>
              <pre className="overflow-x-auto rounded-md bg-sidebar text-sidebar-foreground p-3 text-xs">{`OPENAI_BASE_URL=${LLM}/v1\nOPENAI_API_KEY=<your CAGIS agent token>`}</pre>
              <p className="text-muted-foreground text-xs">The gateway routes as you (per-org policy + fallback), meters token usage + cost to the <b>Usage</b> dashboard, and tags responses with <code>X-CAGIS-Provider</code>. It's a dependency — turning routing off here makes it return 503 so clients revert to the provider directly.</p>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
