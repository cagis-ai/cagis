"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { RefreshCw, Trash2, Plus, Cable, ArrowRight } from "lucide-react";

const statusVariant = (s: string) => (s === "active" ? "success" : s === "error" ? "destructive" : s === "syncing" ? "warning" : "muted");

export default function ConnectorsPage() {
  const [list, setList] = useState<any[]>([]);
  const [form, setForm] = useState({ name: "Claude (Anthropic)", apiKey: "" });
  const [adding, setAdding] = useState(false);
  const [syncing, setSyncing] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  function load() { apiJson<any[]>("/connectors").then(setList).catch((e) => setErr(e.message)); }
  useEffect(() => { load(); }, []);

  async function add(e: any) {
    e.preventDefault(); setAdding(true); setErr(""); setMsg("");
    try { await apiJson("/connectors", { method: "POST", body: JSON.stringify({ type: "anthropic_admin", name: form.name, apiKey: form.apiKey }) }); setForm({ name: "Claude (Anthropic)", apiKey: "" }); load(); }
    catch (e: any) { setErr(e.message); }
    finally { setAdding(false); }
  }
  async function sync(id: string) {
    setSyncing(id); setErr(""); setMsg("");
    try { const r = await apiJson<{ events: number }>(`/connectors/${id}/sync`, { method: "POST", body: "{}" }); setMsg(`Synced ${r.events} usage record${r.events === 1 ? "" : "s"} from Claude.`); load(); }
    catch (e: any) { setErr(e.message); load(); }
    finally { setSyncing(""); }
  }
  async function remove(id: string) {
    if (!confirm("Remove this connector? (synced usage stays.)")) return;
    try { await apiJson(`/connectors/${id}`, { method: "DELETE" }); load(); } catch (e: any) { alert(e.message); }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Connectors</h1>
        <p className="text-muted-foreground">Sync cost &amp; usage directly from your AI providers' admin APIs. Synced data appears in <Link href="/dashboard/usage" className="text-primary hover:underline">Usage &amp; cost</Link>.</p>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      {msg && <div className="rounded-md bg-emerald-50 text-emerald-700 text-sm px-3 py-2">{msg}</div>}

      <div className="space-y-3">
        {list.map((c) => (
          <Card key={c.id}>
            <CardContent className="flex items-center justify-between py-4">
              <div className="flex items-center gap-3">
                <div className="rounded-lg bg-secondary p-2.5 text-muted-foreground"><Cable className="h-5 w-5" /></div>
                <div>
                  <div className="font-medium">{c.name} <Badge variant={statusVariant(c.status)} className="ml-1">{c.status}</Badge></div>
                  <div className="text-xs text-muted-foreground">
                    {c.provider} · {c.lastSyncAt ? `last synced ${new Date(c.lastSyncAt).toLocaleString()}` : "never synced"}
                    {c.lastError && <span className="text-destructive"> · {c.lastError.slice(0, 80)}</span>}
                  </div>
                </div>
              </div>
              <div className="flex gap-1">
                <Button variant="outline" size="sm" onClick={() => sync(c.id)} disabled={syncing === c.id}><RefreshCw className={"h-4 w-4 " + (syncing === c.id ? "animate-spin" : "")} /> {syncing === c.id ? "Syncing…" : "Sync now"}</Button>
                <Button variant="ghost" size="sm" onClick={() => remove(c.id)} title="Remove"><Trash2 className="h-4 w-4 text-destructive" /></Button>
              </div>
            </CardContent>
          </Card>
        ))}
        {list.length === 0 && <p className="text-sm text-muted-foreground">No connectors yet. Add your Claude admin API key below to start syncing cost &amp; usage.</p>}
      </div>

      <Card>
        <CardContent className="py-5">
          <form onSubmit={add} className="space-y-3">
            <div className="text-sm font-medium">Add Claude (Anthropic) connector</div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5"><Label>Name</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
              <div className="space-y-1.5"><Label>Anthropic Admin API key</Label><Input type="password" value={form.apiKey} onChange={(e) => setForm({ ...form, apiKey: e.target.value })} placeholder="sk-ant-admin-…" required className="font-mono" /></div>
            </div>
            <p className="text-xs text-muted-foreground">Create an <strong>Admin</strong> key in the Anthropic Console (Settings → Admin keys). It's encrypted at rest and never shown again. Pulls the org's usage_report + cost_report (last 30 days on first sync).</p>
            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" disabled={adding || !form.apiKey.trim()}><Plus className="h-4 w-4" /> {adding ? "Adding…" : "Add connector"}</Button>
              <Link href="/dashboard/usage" className="text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1">View Usage &amp; cost <ArrowRight className="h-3.5 w-3.5" /></Link>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
