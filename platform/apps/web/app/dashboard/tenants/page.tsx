"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog } from "@/components/ui/dialog";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { Plus, Trash2, Building2, Settings2 } from "lucide-react";

export default function TenantsPage() {
  const router = useRouter();
  const [orgs, setOrgs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: "", adminUsername: "", adminPassword: "" });
  const [saving, setSaving] = useState(false);

  function load() {
    setLoading(true);
    apiJson("/orgs").then(setOrgs).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);

  async function create(e: any) {
    e.preventDefault();
    setSaving(true); setErr("");
    try {
      await apiJson("/orgs", { method: "POST", body: JSON.stringify(form) });
      setOpen(false); setForm({ name: "", adminUsername: "", adminPassword: "" }); load();
    } catch (e: any) { setErr(e.message); } finally { setSaving(false); }
  }
  async function remove(o: any) {
    if (!confirm(`Delete tenant "${o.name}"? This removes all of its data.`)) return;
    try { await apiJson(`/orgs/${o.id}`, { method: "DELETE" }); load(); } catch (e: any) { alert(e.message); }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Building2}
        title="Tenants"
        description="Every organization on the platform."
        actions={<><Button onClick={() => setOpen(true)}><Plus className="h-4 w-4" /> New tenant</Button></>}
      />
      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {/* All organizations — one titled card wrapping the roster table. */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Organizations</CardTitle>
          <CardDescription>Every tenant on the platform, with its slug, member count and creation date. Open one to manage it.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead>
                <TR className="border-y bg-muted/30">
                  <TH>Name</TH>
                  <TH>Slug</TH>
                  <TH className="text-right">Members</TH>
                  <TH>Created</TH>
                  <TH className="text-right">Actions</TH>
                </TR>
              </THead>
              <TBody>
                {orgs.map((o) => (
                  <TR key={o.id} className="transition-colors hover:bg-muted/40">
                    <TD className="font-medium"><span className="flex items-center gap-2"><Building2 className="h-4 w-4 text-muted-foreground" />{o.name}</span></TD>
                    <TD className="font-mono text-xs text-muted-foreground">{o.slug}</TD>
                    <TD className="text-right"><Badge variant="muted">{o.userCount}</Badge></TD>
                    <TD className="whitespace-nowrap text-muted-foreground">{new Date(o.createdAt).toLocaleDateString()}</TD>
                    <TD className="text-right">
                      <span className="flex justify-end gap-1">
                        <Button variant="outline" size="sm" onClick={() => router.push(`/dashboard/tenants/${o.id}`)}><Settings2 className="h-4 w-4" /> Manage</Button>
                        <Button variant="ghost" size="sm" onClick={() => remove(o)} title="Delete"><Trash2 className="h-4 w-4 text-destructive" /></Button>
                      </span>
                    </TD>
                  </TR>
                ))}
                {orgs.length === 0 && <TR><TD colSpan={5} className="py-10 text-center text-sm text-muted-foreground">No tenants yet.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Dialog open={open} onClose={() => setOpen(false)} title="Create tenant" description="Creates the organization and its first tenant admin.">
        <form onSubmit={create} className="space-y-3">
          <div className="space-y-1.5"><Label>Organization name</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required autoFocus /></div>
          <div className="space-y-1.5"><Label>Admin username</Label><Input value={form.adminUsername} onChange={(e) => setForm({ ...form, adminUsername: e.target.value })} required /></div>
          <div className="space-y-1.5"><Label>Admin password</Label><Input type="password" value={form.adminPassword} onChange={(e) => setForm({ ...form, adminPassword: e.target.value })} required /></div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" disabled={saving}>{saving ? "Creating…" : "Create tenant"}</Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
