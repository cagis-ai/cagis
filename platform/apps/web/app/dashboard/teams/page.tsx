"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Dialog } from "@/components/ui/dialog";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { Plus, Trash2, Pencil, Users, UserCog, UserMinus } from "lucide-react";

type Team = { id: string; name: string; slug: string; leadUserId: string | null; leadEmail: string | null; memberCount: number };
type Person = { id: string; username: string; email: string | null; role: string; teamId: string | null };

export default function TeamsPage() {
  const [teams, setTeams] = useState<Team[]>([]);
  const [people, setPeople] = useState<Person[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState({ name: "", leadUserId: "" });
  const [edit, setEdit] = useState<Team | null>(null);
  const [editForm, setEditForm] = useState({ name: "", leadUserId: "" });
  const [busy, setBusy] = useState(false);

  function load() {
    setLoading(true);
    setErr("");
    Promise.all([apiJson<Team[]>("/teams"), apiJson<Person[]>("/users")])
      .then(([t, u]) => { setTeams(t || []); setPeople(u || []); })
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);

  const label = (p: Person) => p.email || p.username;
  const assignable = people.filter((p) => p.role !== "super_admin");

  async function create() {
    if (!form.name.trim()) return;
    setBusy(true);
    try { await apiJson("/teams", { method: "POST", body: JSON.stringify({ name: form.name.trim(), leadUserId: form.leadUserId || null }) }); setAddOpen(false); setForm({ name: "", leadUserId: "" }); load(); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  async function saveEdit() {
    if (!edit) return;
    setBusy(true);
    try { await apiJson(`/teams/${edit.id}`, { method: "PATCH", body: JSON.stringify({ name: editForm.name.trim(), leadUserId: editForm.leadUserId || null }) }); setEdit(null); load(); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  async function remove(t: Team) {
    if (!confirm(`Delete team "${t.name}"? Members will be unassigned.`)) return;
    try { await apiJson(`/teams/${t.id}`, { method: "DELETE" }); load(); } catch (e: any) { setErr(e.message); }
  }
  async function assign(userId: string, teamId: string) {
    setPeople((ps) => ps.map((p) => (p.id === userId ? { ...p, teamId: teamId || null } : p))); // optimistic
    try { await apiJson(`/users/${userId}/team`, { method: "POST", body: JSON.stringify({ teamId: teamId || null }) }); load(); }
    catch (e: any) { setErr(e.message); load(); }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Users}
        title="Teams"
        description="Cost-center groups for per-team usage & ROI. A team lead gets analytics access scoped to their own team."
        actions={<><Button size="sm" onClick={() => setAddOpen(true)}><Plus className="h-4 w-4" /> New team</Button></>}
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {/* KPIs — the three numbers an admin scans first: how many cost centers, how many developers, and
          how many developers still sit outside a team (the actionable gap). */}
      <div className="grid gap-4 sm:grid-cols-3">
        <StatTile label="Teams" icon={Users} value={teams.length} sub={teams.length === 1 ? "cost center" : "cost centers"} />
        <StatTile label="Developers" icon={UserCog} value={assignable.length} sub="assignable to teams" />
        <StatTile
          label="Unassigned"
          icon={UserMinus}
          value={assignable.filter((p) => !p.teamId).length}
          tone={assignable.filter((p) => !p.teamId).length > 0 ? "warn" : "good"}
          sub={assignable.filter((p) => !p.teamId).length > 0 ? "not in any team" : "all assigned"}
        />
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">All teams</CardTitle>
          <CardDescription>Each team is a cost center; assign a lead to grant them team-scoped analytics.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : teams.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-12 text-center text-sm text-muted-foreground"><Users className="h-6 w-6" /> No teams yet. Create one, then assign developers below to see per-team cost &amp; ROI.</div>
          ) : (
            <Table>
              <THead><TR className="border-y bg-muted/30"><TH>Team</TH><TH>Lead</TH><TH className="text-right">Members</TH><TH className="text-right">Actions</TH></TR></THead>
              <TBody>
                {teams.map((t) => (
                  <TR key={t.id} className="transition-colors hover:bg-muted/40">
                    <TD className="font-medium">{t.name}</TD>
                    <TD>{t.leadEmail ? <span className="text-muted-foreground">{t.leadEmail}</span> : <Badge variant="muted">no lead</Badge>}</TD>
                    <TD className="text-right tabular-nums text-muted-foreground">{t.memberCount}</TD>
                    <TD className="text-right">
                      <div className="inline-flex gap-1">
                        <Button variant="outline" size="sm" aria-label="Edit team" onClick={() => { setEdit(t); setEditForm({ name: t.name, leadUserId: t.leadUserId || "" }); }}><Pencil className="h-3.5 w-3.5" /></Button>
                        <Button variant="outline" size="sm" aria-label="Delete team" onClick={() => remove(t)}><Trash2 className="h-3.5 w-3.5" /></Button>
                      </div>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Assign developers</CardTitle>
          <CardDescription>Put each developer into a cost center to attribute their usage and ROI.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {assignable.length === 0 ? (
            <div className="p-6 text-sm text-muted-foreground">No developers in this org yet.</div>
          ) : (
            <Table>
              <THead><TR className="border-y bg-muted/30"><TH>Developer</TH><TH>Role</TH><TH className="w-56">Team</TH></TR></THead>
              <TBody>
                {assignable.map((p) => (
                  <TR key={p.id} className="transition-colors hover:bg-muted/40">
                    <TD className="font-medium">{label(p)}</TD>
                    <TD><Badge variant={p.role === "tenant_admin" ? "primary" : "muted"}>{p.role === "tenant_admin" ? "Admin" : "Member"}</Badge></TD>
                    <TD>
                      <Select value={p.teamId || ""} onChange={(e) => assign(p.id, e.target.value)} className="h-9 w-56">
                        <option value="">— none —</option>
                        {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                      </Select>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Dialog open={addOpen} onClose={() => setAddOpen(false)} title="New team" description="Group developers into a cost center for per-team analytics.">
        <div className="space-y-4">
          <div><Label>Name</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Platform" /></div>
          <div><Label>Lead (optional)</Label>
            <Select value={form.leadUserId} onChange={(e) => setForm({ ...form, leadUserId: e.target.value })}>
              <option value="">— no lead —</option>
              {assignable.map((p) => <option key={p.id} value={p.id}>{label(p)}</option>)}
            </Select>
            <p className="mt-1 text-xs text-muted-foreground">The lead can view analytics scoped to this team.</p>
          </div>
          <div className="flex justify-end gap-2"><Button variant="outline" onClick={() => setAddOpen(false)}>Cancel</Button><Button onClick={create} disabled={busy || !form.name.trim()}>Create</Button></div>
        </div>
      </Dialog>

      <Dialog open={!!edit} onClose={() => setEdit(null)} title={edit ? `Edit ${edit.name}` : ""}>
        <div className="space-y-4">
          <div><Label>Name</Label><Input value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} /></div>
          <div><Label>Lead</Label>
            <Select value={editForm.leadUserId} onChange={(e) => setEditForm({ ...editForm, leadUserId: e.target.value })}>
              <option value="">— no lead —</option>
              {assignable.map((p) => <option key={p.id} value={p.id}>{label(p)}</option>)}
            </Select>
          </div>
          <div className="flex justify-end gap-2"><Button variant="outline" onClick={() => setEdit(null)}>Cancel</Button><Button onClick={saveEdit} disabled={busy || !editForm.name.trim()}>Save</Button></div>
        </div>
      </Dialog>
    </div>
  );
}
