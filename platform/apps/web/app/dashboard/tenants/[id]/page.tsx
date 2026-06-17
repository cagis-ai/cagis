"use client";
import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { apiJson } from "@/lib/api";
import { PolicyManager } from "@/components/policy-manager";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Dialog } from "@/components/ui/dialog";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { ArrowLeft, Plus, Trash2, Slack } from "lucide-react";

export default function TenantDetailPage() {
  const { id } = useParams() as { id: string };
  const router = useRouter();
  const [org, setOrg] = useState<any>(null);
  const [members, setMembers] = useState<any[]>([]);
  const [channels, setChannels] = useState<any[]>([]);
  const [err, setErr] = useState("");
  const [name, setName] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState({ username: "", password: "", role: "member" });
  const [saving, setSaving] = useState(false);

  function load() {
    apiJson(`/orgs/${id}`).then((o) => { setOrg(o); setName(o.name); }).catch((e) => setErr(e.message));
    apiJson(`/users?org=${id}`).then(setMembers).catch(() => {});
    apiJson(`/channels?org=${id}`).then(setChannels).catch(() => {});
  }
  useEffect(() => { if (id) load(); }, [id]);

  async function rename() { setSavingName(true); try { await apiJson(`/orgs/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }); load(); } catch (e: any) { alert(e.message); } finally { setSavingName(false); } }
  async function addMember(e: any) { e.preventDefault(); setSaving(true); try { await apiJson(`/users`, { method: "POST", body: JSON.stringify({ ...form, org: id }) }); setAddOpen(false); setForm({ username: "", password: "", role: "member" }); load(); } catch (e: any) { alert(e.message); } finally { setSaving(false); } }
  async function changeRole(u: any, role: string) { try { await apiJson(`/users/${u.id}`, { method: "PATCH", body: JSON.stringify({ role }) }); load(); } catch (e: any) { alert(e.message); } }
  async function removeMember(u: any) { if (!confirm(`Remove ${u.username}?`)) return; try { await apiJson(`/users/${u.id}`, { method: "DELETE" }); load(); } catch (e: any) { alert(e.message); } }

  const slack = channels.find((c) => c.type === "slack");
  const back = (
    <button onClick={() => router.push("/dashboard/tenants")} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="h-4 w-4" /> All tenants
    </button>
  );

  if (err) return <div className="space-y-4">{back}<div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div></div>;
  if (!org) return <div className="text-muted-foreground">Loading…</div>;

  return (
    <div className="space-y-6">
      {back}
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{org.name}</h1>
        <p className="text-muted-foreground">{org.slug} · {org.userCount} members · created {new Date(org.createdAt).toLocaleDateString()}</p>
      </div>

      <Card className="max-w-xl">
        <CardHeader><CardTitle className="text-base">Organization name</CardTitle><CardDescription>Rename this tenant.</CardDescription></CardHeader>
        <CardContent><div className="flex gap-2"><Input value={name} onChange={(e) => setName(e.target.value)} /><Button onClick={rename} disabled={savingName || name === org.name}>{savingName ? "Saving…" : "Save"}</Button></div></CardContent>
      </Card>

      <div>
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground mb-3">Policy</h2>
        <PolicyManager org={id} />
      </div>

      <Card>
        <div className="flex items-center justify-between p-6 pb-3">
          <div><h3 className="font-semibold tracking-tight">Members</h3><p className="text-sm text-muted-foreground">Employees in this organization.</p></div>
          <Button size="sm" onClick={() => setAddOpen(true)}><Plus className="h-4 w-4" /> Add member</Button>
        </div>
        <CardContent className="p-0 pb-2">
          <Table>
            <THead><TR className="border-b"><TH>Username</TH><TH>Role</TH><TH>Slack</TH><TH>Token</TH><TH></TH></TR></THead>
            <TBody>
              {members.map((u) => (
                <TR key={u.id}>
                  <TD className="font-medium">{u.username}</TD>
                  <TD><Select value={u.role} onChange={(e) => changeRole(u, e.target.value)} className="h-8 w-32"><option value="member">member</option><option value="tenant_admin">admin</option></Select></TD>
                  <TD>{u.slackUserId ? <Badge variant="success">linked</Badge> : <Badge variant="muted">—</Badge>}</TD>
                  <TD>{u.hasToken ? <Badge variant="primary">set</Badge> : <Badge variant="muted">none</Badge>}</TD>
                  <TD className="text-right"><Button variant="ghost" size="sm" onClick={() => removeMember(u)} title="Remove"><Trash2 className="h-4 w-4 text-destructive" /></Button></TD>
                </TR>
              ))}
              {members.length === 0 && <TR><TD colSpan={5} className="text-center text-muted-foreground py-8">No members yet.</TD></TR>}
            </TBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base flex items-center gap-2"><Slack className="h-4 w-4" /> Slack</CardTitle></CardHeader>
        <CardContent className="text-sm">
          {slack ? (
            <span className="flex items-center gap-3 flex-wrap">Status <Badge variant={slack.enabled ? "success" : "muted"}>{slack.enabled ? "enabled" : "disabled"}</Badge> · Bot {slack.hasBotToken ? <Badge variant="success">set</Badge> : <Badge variant="muted">missing</Badge>} · App {slack.hasAppToken ? <Badge variant="success">set</Badge> : <Badge variant="muted">missing</Badge>}</span>
          ) : <span className="text-muted-foreground">No Slack channel configured for this org.</span>}
        </CardContent>
      </Card>

      <Dialog open={addOpen} onClose={() => setAddOpen(false)} title="Add member" description={`New employee in ${org.name}.`}>
        <form onSubmit={addMember} className="space-y-3">
          <div className="space-y-1.5"><Label>Username</Label><Input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} required autoFocus /></div>
          <div className="space-y-1.5"><Label>Password</Label><Input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required /></div>
          <div className="space-y-1.5"><Label>Role</Label><Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}><option value="member">Member</option><option value="tenant_admin">Tenant admin</option></Select></div>
          <div className="flex justify-end gap-2 pt-2"><Button type="button" variant="ghost" onClick={() => setAddOpen(false)}>Cancel</Button><Button type="submit" disabled={saving}>{saving ? "Adding…" : "Add member"}</Button></div>
        </form>
      </Dialog>
    </div>
  );
}
