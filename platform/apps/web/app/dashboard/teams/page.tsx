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
import { Plus, Trash2, Pencil, Users } from "lucide-react";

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
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Teams</h1>
          <p className="text-muted-foreground">Cost-center groups for per-team usage &amp; ROI. A team lead gets analytics access scoped to their own team.</p>
        </div>
        <Button size="sm" onClick={() => setAddOpen(true)}><Plus className="h-4 w-4" /> New team</Button>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : teams.length === 0 ? (
            <div className="flex items-start gap-3 p-6 text-sm text-muted-foreground"><Users className="h-4 w-4 mt-0.5 shrink-0" /> No teams yet. Create one, then assign developers below to see per-team cost &amp; ROI.</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>Team</TH><TH>Lead</TH><TH>Members</TH><TH className="text-right">Actions</TH></TR></THead>
              <TBody>
                {teams.map((t) => (
                  <TR key={t.id}>
                    <TD className="font-medium">{t.name}</TD>
                    <TD className="text-muted-foreground">{t.leadEmail || <span className="italic">no lead</span>}</TD>
                    <TD className="tabular-nums text-muted-foreground">{t.memberCount}</TD>
                    <TD className="text-right">
                      <div className="inline-flex gap-1">
                        <Button variant="outline" size="sm" onClick={() => { setEdit(t); setEditForm({ name: t.name, leadUserId: t.leadUserId || "" }); }}><Pencil className="h-3.5 w-3.5" /></Button>
                        <Button variant="outline" size="sm" onClick={() => remove(t)}><Trash2 className="h-3.5 w-3.5" /></Button>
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
        <CardContent className="py-5">
          <div className="mb-4 text-sm font-semibold">Assign developers</div>
          {assignable.length === 0 ? (
            <div className="text-sm text-muted-foreground">No developers in this org yet.</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>Developer</TH><TH>Role</TH><TH className="w-56">Team</TH></TR></THead>
              <TBody>
                {assignable.map((p) => (
                  <TR key={p.id}>
                    <TD className="font-medium">{label(p)}</TD>
                    <TD className="text-muted-foreground">{p.role === "tenant_admin" ? "Admin" : "Member"}</TD>
                    <TD>
                      <Select value={p.teamId || ""} onChange={(e) => assign(p.id, e.target.value)}>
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
