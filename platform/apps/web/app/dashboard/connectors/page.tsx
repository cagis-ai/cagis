"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { PageHeader } from "@/components/ui/page-header";
import { RefreshCw, Trash2, Plus, Cable, ArrowRight } from "lucide-react";

const statusVariant = (s: string) => (s === "active" ? "success" : s === "error" ? "destructive" : s === "syncing" ? "warning" : "muted");

// Connector types the admin can add. Each maps to a provider sync path.
const TYPES: Record<string, { name: string; keyLabel: string; placeholder: string; help: string }> = {
  anthropic_admin: {
    name: "Claude (usage & cost)", keyLabel: "Anthropic Admin API key", placeholder: "sk-ant-admin-…",
    help: "Admin key (Anthropic Console → Settings → Admin keys). Pulls usage_report + cost_report → appears in Usage & cost.",
  },
  compliance_anthropic: {
    name: "Claude activity (Compliance API)", keyLabel: "Compliance Access key", placeholder: "sk-ant-api01-…",
    help: "⚠️ Requires a Claude ENTERPRISE plan (not Team/Pro). Compliance Access key (read:compliance_org_data + user_data + activities) from claude.ai. Pulls hosted-surface activity (claude.ai/Chat) → Activity. Fetches ONLY employees with Hosted AI enabled; manual sync.",
  },
  cowork_transcripts: {
    name: "Claude Cowork transcripts", keyLabel: "Compliance Access key", placeholder: "sk-ant-api01-…",
    help: "⚠️ Requires a Claude ENTERPRISE plan + a Compliance Access key with read:compliance_user_data. Pulls Cowork session TRANSCRIPTS (prompts + responses) → stored redacted + encrypted under PII/DLP → Forensic review. OFF until enabled on the PII/DLP page; fetches ONLY employees with Hosted AI enabled (excluded users like the CEO are never fetched); manual sync.",
  },
  claude_code_analytics: {
    name: "Claude Code analytics", keyLabel: "Anthropic Admin API key", placeholder: "sk-ant-admin01-…",
    help: "Admin key (Anthropic Console → Admin keys). Pulls daily Claude Code productivity metrics → appears in Claude Code. Stores ONLY employees with Hosted AI enabled.",
  },
  enterprise_analytics: {
    name: "Claude Enterprise analytics", keyLabel: "Analytics API key", placeholder: "read:analytics key",
    help: "⚠️ Requires a Claude ENTERPRISE plan (not Team/Pro). Analytics key from claude.ai → Organization settings → API (primary owner). Pulls org-wide engagement & adoption → appears in Adoption. Aggregate counts only.",
  },
};

export default function ConnectorsPage() {
  const [list, setList] = useState<any[]>([]);
  const [form, setForm] = useState({ type: "anthropic_admin", name: TYPES.anthropic_admin.name, apiKey: "" });
  const [adding, setAdding] = useState(false);
  const [syncing, setSyncing] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [enterprise, setEnterprise] = useState(false); // assume Team until /auth/me confirms Enterprise

  function load() { apiJson<any[]>("/connectors").then(setList).catch((e) => setErr(e.message)); }
  useEffect(() => {
    load();
    apiJson<{ plan?: string }>("/auth/me").then((m) => setEnterprise(m?.plan === "enterprise")).catch(() => {});
  }, []);

  function pickType(type: string) { setForm({ type, name: TYPES[type].name, apiKey: "" }); }

  async function add(e: any) {
    e.preventDefault(); setAdding(true); setErr(""); setMsg("");
    try { await apiJson("/connectors", { method: "POST", body: JSON.stringify({ type: form.type, name: form.name, apiKey: form.apiKey }) }); setForm({ type: "anthropic_admin", name: TYPES.anthropic_admin.name, apiKey: "" }); load(); }
    catch (e: any) { setErr(e.message); }
    finally { setAdding(false); }
  }
  async function sync(id: string, full = false) {
    setSyncing(id); setErr(""); setMsg("");
    try { const r = await apiJson<{ events: number; fetched?: number }>(`/connectors/${id}/sync`, { method: "POST", body: JSON.stringify({ full }) }); const extra = r.fetched != null && r.fetched !== r.events ? ` (of ${r.fetched} fetched — the rest were filtered out or already stored)` : ""; setMsg(`Synced ${r.events} record${r.events === 1 ? "" : "s"}${extra}.`); load(); }
    catch (e: any) { setErr(e.message); load(); }
    finally { setSyncing(""); }
  }
  async function remove(id: string) {
    if (!confirm("Remove this connector? (synced usage stays.)")) return;
    try { await apiJson(`/connectors/${id}`, { method: "DELETE" }); load(); } catch (e: any) { alert(e.message); }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Cable}
        title="Connectors"
        description={<>Sync cost &amp; usage directly from your AI providers' admin APIs. Synced data appears in <Link href="/dashboard/usage" className="text-primary hover:underline">Usage &amp; cost</Link>.</>}
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      {msg && <div className="rounded-md bg-success/10 text-success text-sm px-3 py-2">{msg}</div>}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Connected sources</CardTitle>
          <CardDescription>Provider admin APIs CAGIS pulls cost &amp; usage from. Sync on demand or backfill the full window.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <THead><TR className="border-y bg-muted/30"><TH>Source</TH><TH>Provider</TH><TH>Last synced</TH><TH className="text-right">Actions</TH></TR></THead>
            <TBody>
              {list.map((c) => (
                <TR key={c.id} className="transition-colors hover:bg-muted/40">
                  <TD>
                    <div className="flex items-start gap-3">
                      <div className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-secondary text-muted-foreground"><Cable className="h-4 w-4" /></div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 font-medium">{c.name} <Badge variant={statusVariant(c.status)}>{c.status}</Badge></div>
                        {c.lastError && <div className="mt-0.5 text-xs text-destructive" title={c.lastError}>{c.lastError.slice(0, 220)}</div>}
                      </div>
                    </div>
                  </TD>
                  <TD className="text-muted-foreground">{c.provider}</TD>
                  <TD className="whitespace-nowrap text-muted-foreground">{c.lastSyncAt ? `last synced ${new Date(c.lastSyncAt).toLocaleString()}` : "never synced"}</TD>
                  <TD className="text-right">
                    <div className="flex justify-end gap-1">
                      <Button variant="outline" size="sm" onClick={() => sync(c.id)} disabled={syncing === c.id}><RefreshCw className={"h-4 w-4 " + (syncing === c.id ? "animate-spin" : "")} /> {syncing === c.id ? "Syncing…" : "Sync now"}</Button>
                      <Button variant="ghost" size="sm" onClick={() => sync(c.id, true)} disabled={syncing === c.id} title="Re-pull the full 30-day window (ignore last sync)">Backfill</Button>
                      <Button variant="ghost" size="sm" onClick={() => remove(c.id)} title="Remove"><Trash2 className="h-4 w-4 text-destructive" /></Button>
                    </div>
                  </TD>
                </TR>
              ))}
              {list.length === 0 && (
                <TR><TD colSpan={4} className="py-10 text-center text-sm text-muted-foreground">No connectors yet. Add your Claude admin API key below to start syncing cost &amp; usage.</TD></TR>
              )}
            </TBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Add connector</CardTitle>
          <CardDescription>Connect a provider admin API key to start syncing. Encrypted at rest, never shown again.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={add} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5"><Label>Type</Label>
                <Select value={form.type} onChange={(e) => pickType(e.target.value)} className="h-9">
                  <option value="anthropic_admin">Claude — usage &amp; cost</option>
                  <option value="claude_code_analytics">Claude Code — analytics</option>
                  {enterprise && <option value="enterprise_analytics">Claude Enterprise — adoption</option>}
                  {enterprise && <option value="compliance_anthropic">Claude — activity / Compliance</option>}
                  {enterprise && <option value="cowork_transcripts">Claude Cowork — transcripts</option>}
                </Select>
              </div>
              <div className="space-y-1.5"><Label>Name</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="h-9" /></div>
              <div className="space-y-1.5"><Label>{TYPES[form.type].keyLabel}</Label><Input type="password" value={form.apiKey} onChange={(e) => setForm({ ...form, apiKey: e.target.value })} placeholder={TYPES[form.type].placeholder} required className="h-9 font-mono" /></div>
            </div>
            <p className="text-xs text-muted-foreground">{TYPES[form.type].help} Encrypted at rest, never shown again.</p>
            {!enterprise && <p className="text-xs text-muted-foreground">Enterprise connectors (Adoption, Compliance/Activity) are hidden on the Team plan. An admin can switch the tenant to Enterprise on the <Link href="/dashboard/team" className="underline">Team</Link> page once your org is upgraded.</p>}
            <div className="flex items-center gap-2 border-t pt-3">
              <Button type="submit" size="sm" disabled={adding || !form.apiKey.trim()}><Plus className="h-4 w-4" /> {adding ? "Adding…" : "Add connector"}</Button>
              {(() => { const dest = form.type === "compliance_anthropic" ? { href: "/dashboard/activity", label: "Activity" } : form.type === "cowork_transcripts" ? { href: "/dashboard/dlp/bodies", label: "Forensic review" } : form.type === "claude_code_analytics" ? { href: "/dashboard/cc-analytics", label: "Claude Code" } : form.type === "enterprise_analytics" ? { href: "/dashboard/adoption", label: "Adoption" } : { href: "/dashboard/usage", label: "Usage & cost" };
                return <Link href={dest.href} className="text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1">View {dest.label} <ArrowRight className="h-3.5 w-3.5" /></Link>; })()}
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
