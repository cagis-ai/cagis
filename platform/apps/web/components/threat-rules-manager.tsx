"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Dialog } from "@/components/ui/dialog";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Plus, Trash2, ShieldAlert } from "lucide-react";

const SEV = ["critical", "high", "medium", "low"] as const;
const sevVariant = (s: string) => (s === "critical" || s === "high" ? "destructive" : s === "medium" ? "warning" : "default");
const EMPTY = { name: "", category: "custom", severity: "high", pattern: "", flags: "i" };

// Admin-authored behavioral threat rules — a regex per rule, scanned alongside the built-in catalog
// (raw + de-obfuscated views). A match raises the action's risk per the org's threat-enforcement mode.
// `org` scopes it to a tenant (super admin); omit for the signed-in user's own org.
export function ThreatRulesManager({ org }: { org?: string }) {
  const qs = org ? `?org=${org}` : "";
  const orgBody: any = org ? { org } : {};
  const [rules, setRules] = useState<any[] | null>(null);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<any>(EMPTY);
  const [saving, setSaving] = useState(false);

  function load() { apiJson(`/policy/custom-threats${qs}`).then((r) => setRules(r.rules || [])).catch((e) => setErr(e.message)); }
  useEffect(() => { load(); }, [org]);

  async function del(r: any) {
    if (!confirm(`Delete threat rule “${r.name}”?`)) return;
    try { await apiJson(`/policy/custom-threat/${r.id}${qs}`, { method: "DELETE" }); load(); } catch (e: any) { alert(e.message); }
  }
  async function submit(e: any) {
    e.preventDefault(); setSaving(true);
    try {
      await apiJson("/policy/custom-threat", { method: "POST", body: JSON.stringify({ ...form, ...orgBody }) });
      setOpen(false); setForm(EMPTY); load();
    } catch (e: any) { alert(e.message); } finally { setSaving(false); }
  }

  if (err) return <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>;

  return (
    <Card>
      <div className="flex items-center justify-between p-6 pb-3">
        <div>
          <h3 className="font-semibold tracking-tight flex items-center gap-2"><ShieldAlert className="h-4 w-4 text-primary" /> Custom threat rules</h3>
          <p className="text-sm text-muted-foreground">Your own behavioral rules, scanned alongside the 60-rule catalog. A match raises the action&apos;s risk per your threat-enforcement mode.</p>
        </div>
        <Button size="sm" onClick={() => { setForm(EMPTY); setOpen(true); }}><Plus className="h-4 w-4" /> Add rule</Button>
      </div>
      <CardContent className="p-0 pb-2">
        <Table>
          <THead><TR className="border-b"><TH>Name</TH><TH>Category</TH><TH>Severity</TH><TH>Pattern</TH><TH></TH></TR></THead>
          <TBody>
            {(rules || []).map((r: any) => (
              <TR key={r.id}>
                <TD className="font-medium">{r.name}</TD>
                <TD className="text-muted-foreground">{r.category}</TD>
                <TD><Badge variant={sevVariant(r.severity)}>{r.severity}</Badge></TD>
                <TD className="font-mono text-xs max-w-[280px] truncate" title={r.pattern}>{r.pattern}</TD>
                <TD className="text-right"><Button variant="ghost" size="sm" onClick={() => del(r)} title="Delete"><Trash2 className="h-4 w-4 text-destructive" /></Button></TD>
              </TR>
            ))}
            {rules && rules.length === 0 && <TR><TD colSpan={5} className="text-center text-muted-foreground py-8">No custom rules — the built-in catalog still applies.</TD></TR>}
            {!rules && <TR><TD colSpan={5} className="text-center text-muted-foreground py-8">Loading…</TD></TR>}
          </TBody>
        </Table>
      </CardContent>

      <Dialog open={open} onClose={() => setOpen(false)} title="Add custom threat rule" description="A regex tested against each agent command (raw + de-obfuscated). A match raises risk.">
        <form onSubmit={submit} className="space-y-3">
          <div className="space-y-1.5"><Label>Name</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Internal deploy tool" /></div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5"><Label>Category</Label><Input value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} placeholder="custom" /></div>
            <div className="space-y-1.5"><Label>Severity</Label><Select value={form.severity} onChange={(e) => setForm({ ...form, severity: e.target.value })}>{SEV.map((s) => <option key={s} value={s}>{s}</option>)}</Select></div>
          </div>
          <div className="space-y-1.5">
            <Label>Pattern (regex)</Label>
            <Input value={form.pattern} onChange={(e) => setForm({ ...form, pattern: e.target.value })} placeholder="internal-deploy-tool\\b" className="font-mono" />
            <p className="text-xs text-muted-foreground">Max 200 chars, case-insensitive by default. A match raises the action&apos;s risk — <span className="font-medium">critical → deny, high → ask</span> — per your threat-enforcement mode.</p>
          </div>
          <div className="flex justify-end gap-2 pt-2"><Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button><Button type="submit" disabled={saving}>{saving ? "Saving…" : "Add rule"}</Button></div>
        </form>
      </Dialog>
    </Card>
  );
}
