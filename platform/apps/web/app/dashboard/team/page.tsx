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
import { Plus, Trash2, Slack, Key, Pencil } from "lucide-react";
import { cn } from "@/lib/utils";

// Per-user capability toggles (default on). Disabling makes the agent work as normal for that area.
const CAPS = [
  { key: "gate", label: "Gating" },
  { key: "dlp", label: "PII/DLP" },
  { key: "audit", label: "Audit" },
  { key: "ask", label: "Ask" },
  { key: "inventory", label: "Inventory" },
  { key: "forensics", label: "Forensics" },
  { key: "hosted_visibility", label: "Hosted AI" },
];

function genPassword(len = 14) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const a = new Uint32Array(len);
  crypto.getRandomValues(a);
  return Array.from(a, (n) => chars[n % chars.length]).join("");
}

export default function TeamPage() {
  const [users, setUsers] = useState<any[]>([]);
  const [orgCaps, setOrgCaps] = useState<Record<string, boolean>>({});
  const [plan, setPlan] = useState("team");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState({ username: "", password: "", email: "", role: "member" });
  const [saving, setSaving] = useState(false);
  const [editUser, setEditUser] = useState<any | null>(null);
  const [editEmail, setEditEmail] = useState("");
  const [editSaving, setEditSaving] = useState(false);
  const [editErr, setEditErr] = useState("");
  const [slackOpen, setSlackOpen] = useState(false);
  const [slackUsers, setSlackUsers] = useState<any[]>([]);
  const [slackLoading, setSlackLoading] = useState(false);
  const [picks, setPicks] = useState<Record<string, boolean>>({});
  const [importResult, setImportResult] = useState<any[] | null>(null);
  const [pwUser, setPwUser] = useState<any | null>(null);
  const [pwValue, setPwValue] = useState("");
  const [pwSaving, setPwSaving] = useState(false);
  const [pwErr, setPwErr] = useState("");
  const [pwDone, setPwDone] = useState(false);

  function load() {
    setLoading(true);
    Promise.all([apiJson<any[]>("/users"), apiJson<any>("/org/capabilities").catch(() => ({ capabilities: {} }))])
      .then(([u, o]) => { setUsers(u); setOrgCaps(o.capabilities || {}); setPlan(o.plan || "team"); })
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);

  async function changePlan(p: string) {
    setPlan(p); // optimistic
    try { await apiJson("/org/plan", { method: "PUT", body: JSON.stringify({ plan: p }) }); }
    catch (e: any) { alert(e.message); load(); }
  }

  async function toggleOrgCap(key: string) {
    const enabled = orgCaps[key] === false; // off → enable; on → disable
    setOrgCaps((c) => ({ ...c, [key]: enabled })); // optimistic
    try { await apiJson("/org/capabilities", { method: "PUT", body: JSON.stringify({ capability: key, enabled }) }); }
    catch (e: any) { alert(e.message); load(); }
  }

  async function add(e: any) {
    e.preventDefault(); setSaving(true); setErr("");
    try { await apiJson("/users", { method: "POST", body: JSON.stringify(form) }); setAddOpen(false); setForm({ username: "", password: "", email: "", role: "member" }); load(); }
    catch (e: any) { setErr(e.message); } finally { setSaving(false); }
  }
  async function changeRole(u: any, role: string) {
    try { await apiJson(`/users/${u.id}`, { method: "PATCH", body: JSON.stringify({ role }) }); load(); } catch (e: any) { alert(e.message); }
  }
  function openEdit(u: any) { setEditUser(u); setEditEmail(u.email || ""); setEditErr(""); }
  async function saveEdit(e: any) {
    e.preventDefault(); setEditSaving(true); setEditErr("");
    try { await apiJson(`/users/${editUser.id}`, { method: "PATCH", body: JSON.stringify({ email: editEmail.trim() }) }); setEditUser(null); load(); }
    catch (e: any) { setEditErr(e.message); } finally { setEditSaving(false); }
  }
  async function toggleCap(u: any, key: string) {
    const enabled = u.capabilities?.[key] === false; // currently off → enable; on → disable
    setUsers((us) => us.map((x) => (x.id === u.id ? { ...x, capabilities: { ...x.capabilities, [key]: enabled } } : x))); // optimistic
    try { await apiJson(`/users/${u.id}/capabilities`, { method: "PUT", body: JSON.stringify({ capability: key, enabled }) }); }
    catch (e: any) { alert(e.message); load(); }
  }
  async function remove(u: any) {
    if (!confirm(`Remove ${u.username}?`)) return;
    try { await apiJson(`/users/${u.id}`, { method: "DELETE" }); load(); } catch (e: any) { alert(e.message); }
  }
  function openReset(u: any) { setPwUser(u); setPwValue(genPassword()); setPwErr(""); setPwDone(false); }
  async function savePassword(e: any) {
    e.preventDefault(); setPwSaving(true); setPwErr("");
    try { await apiJson(`/users/${pwUser.id}/password`, { method: "POST", body: JSON.stringify({ newPassword: pwValue }) }); setPwDone(true); }
    catch (e: any) { setPwErr(e.message); } finally { setPwSaving(false); }
  }
  async function openSlack() {
    setSlackOpen(true); setImportResult(null); setPicks({}); setSlackLoading(true);
    try { setSlackUsers(await apiJson("/onboarding/slack/users")); }
    catch (e: any) { setErr(e.message); setSlackOpen(false); } finally { setSlackLoading(false); }
  }
  async function runImport() {
    const chosen = slackUsers.filter((u) => picks[u.id]).map((u) => ({ slackUserId: u.id, username: u.name }));
    if (!chosen.length) return;
    setSaving(true);
    try { setImportResult(await apiJson("/onboarding/slack/create", { method: "POST", body: JSON.stringify({ picks: chosen }) })); load(); }
    catch (e: any) { alert(e.message); } finally { setSaving(false); }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Team</h1>
          <p className="text-muted-foreground">Manage employees and onboard them from Slack.</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={openSlack}><Slack className="h-4 w-4" /> Import from Slack</Button>
          <Button onClick={() => setAddOpen(true)}><Plus className="h-4 w-4" /> Add employee</Button>
        </div>
      </div>
      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <Card>
        <CardContent className="py-5 flex flex-wrap items-end justify-between gap-4">
          <div className="space-y-1">
            <div className="text-sm font-medium">Plan</div>
            <p className="text-xs text-muted-foreground max-w-xl">Enterprise unlocks the Analytics &amp; Compliance connectors and the Adoption / Activity / Org governance dashboards (those Anthropic APIs require a Claude Enterprise plan). Set to Enterprise once your org is upgraded.</p>
          </div>
          <Select value={plan} onChange={(e) => changePlan(e.target.value)} className="h-9 w-[180px]">
            <option value="team">Team / Pro</option>
            <option value="enterprise">Enterprise</option>
          </Select>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="py-5 space-y-3">
          <div>
            <div className="text-sm font-medium">Organization capabilities</div>
            <p className="text-xs text-muted-foreground">Off here = off for everyone, and hidden from the per-employee toggles below.</p>
          </div>
          <span className="flex flex-wrap gap-1.5">
            {CAPS.map((c) => {
              const on = orgCaps[c.key] !== false;
              return (
                <button
                  key={c.key}
                  onClick={() => toggleOrgCap(c.key)}
                  title={`${on ? "Disable" : "Enable"} ${c.label} org-wide`}
                  className={cn(
                    "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                    on ? "border-primary/20 bg-primary/10 text-primary" : "border-transparent bg-muted text-muted-foreground line-through",
                  )}
                >
                  {c.label}
                </button>
              );
            })}
          </span>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>Username</TH><TH>Role</TH><TH>Capabilities <span className="font-normal text-muted-foreground">(click to toggle)</span></TH><TH>Slack</TH><TH>Token</TH><TH></TH></TR></THead>
              <TBody>
                {users.map((u) => (
                  <TR key={u.id}>
                    <TD className="font-medium">{u.username}{u.email && <span className="text-muted-foreground font-normal"> · {u.email}</span>}</TD>
                    <TD>
                      <Select value={u.role} onChange={(e) => changeRole(u, e.target.value)} className="h-8 w-32">
                        <option value="member">member</option>
                        <option value="tenant_admin">admin</option>
                      </Select>
                    </TD>
                    <TD>
                      <span className="flex flex-wrap gap-1">
                        {CAPS.filter((c) => orgCaps[c.key] !== false).map((c) => {
                          const on = u.capabilities?.[c.key] !== false;
                          return (
                            <button
                              key={c.key}
                              onClick={() => toggleCap(u, c.key)}
                              title={`${on ? "Disable" : "Enable"} ${c.label} for ${u.username}`}
                              className={cn(
                                "rounded-full border px-2 py-0.5 text-xs font-medium transition-colors",
                                on ? "border-primary/20 bg-primary/10 text-primary" : "border-transparent bg-muted text-muted-foreground line-through",
                              )}
                            >
                              {c.label}
                            </button>
                          );
                        })}
                      </span>
                    </TD>
                    <TD>{u.slackUserId ? <Badge variant="success">linked</Badge> : <Badge variant="muted">—</Badge>}</TD>
                    <TD>{u.hasToken ? <Badge variant="primary">set</Badge> : <Badge variant="muted">none</Badge>}</TD>
                    <TD className="text-right">
                      <span className="flex gap-1 justify-end">
                        <Button variant="ghost" size="sm" onClick={() => openEdit(u)} title="Edit email"><Pencil className="h-4 w-4" /></Button>
                        <Button variant="ghost" size="sm" onClick={() => openReset(u)} title="Reset password"><Key className="h-4 w-4" /></Button>
                        <Button variant="ghost" size="sm" onClick={() => remove(u)} title="Remove"><Trash2 className="h-4 w-4 text-destructive" /></Button>
                      </span>
                    </TD>
                  </TR>
                ))}
                {users.length === 0 && <TR><TD colSpan={6} className="text-center text-muted-foreground py-8">No employees yet.</TD></TR>}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Dialog open={addOpen} onClose={() => setAddOpen(false)} title="Add employee" description="They can sign in immediately with these credentials.">
        <form onSubmit={add} className="space-y-3">
          <div className="space-y-1.5"><Label>Username</Label><Input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} required autoFocus /></div>
          <div className="space-y-1.5"><Label>Email <span className="text-muted-foreground font-normal">(optional)</span></Label><Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="name@company.com" /></div>
          <div className="space-y-1.5"><Label>Password</Label><Input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required /></div>
          <div className="space-y-1.5"><Label>Role</Label><Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}><option value="member">Member</option><option value="tenant_admin">Tenant admin</option></Select></div>
          <div className="flex justify-end gap-2 pt-2"><Button type="button" variant="ghost" onClick={() => setAddOpen(false)}>Cancel</Button><Button type="submit" disabled={saving}>{saving ? "Adding…" : "Add employee"}</Button></div>
        </form>
      </Dialog>

      <Dialog open={!!editUser} onClose={() => setEditUser(null)} title={`Edit email${editUser ? ` — ${editUser.username}` : ""}`} description="Set or update this employee's email address.">
        <form onSubmit={saveEdit} className="space-y-3">
          {editErr && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{editErr}</div>}
          <div className="space-y-1.5">
            <Label>Email</Label>
            <Input type="email" value={editEmail} onChange={(e) => setEditEmail(e.target.value)} placeholder="name@company.com" autoFocus />
            <p className="text-xs text-muted-foreground">Leave blank to clear it.</p>
          </div>
          <div className="flex justify-end gap-2 pt-2"><Button type="button" variant="ghost" onClick={() => setEditUser(null)}>Cancel</Button><Button type="submit" disabled={editSaving}>{editSaving ? "Saving…" : "Save"}</Button></div>
        </form>
      </Dialog>

      <Dialog open={!!pwUser} onClose={() => setPwUser(null)} title={`Reset password${pwUser ? ` — ${pwUser.username}` : ""}`} description="Set a new password for this member. Share it with them; they can change it later from My Agent.">
        {pwDone ? (
          <div className="space-y-3">
            <div className="rounded-md border bg-secondary text-sm px-3 py-2">Password updated for <b>{pwUser?.username}</b>. Share this with them now — it won't be shown again:</div>
            <div className="flex items-center gap-2"><code className="flex-1 rounded-md border bg-secondary px-3 py-2 font-mono text-sm break-all">{pwValue}</code><Button type="button" variant="outline" size="sm" onClick={() => navigator.clipboard?.writeText(pwValue)}>Copy</Button></div>
            <div className="flex justify-end pt-2"><Button onClick={() => setPwUser(null)}>Done</Button></div>
          </div>
        ) : (
          <form onSubmit={savePassword} className="space-y-3">
            {pwErr && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{pwErr}</div>}
            <div className="space-y-1.5">
              <Label>New password</Label>
              <div className="flex gap-2">
                <Input value={pwValue} onChange={(e) => setPwValue(e.target.value)} required minLength={8} autoFocus className="font-mono" />
                <Button type="button" variant="outline" onClick={() => setPwValue(genPassword())}>Generate</Button>
              </div>
              <p className="text-xs text-muted-foreground">At least 8 characters. The member can change it later from My Agent → Change password.</p>
            </div>
            <div className="flex justify-end gap-2 pt-2"><Button type="button" variant="ghost" onClick={() => setPwUser(null)}>Cancel</Button><Button type="submit" disabled={pwSaving || pwValue.length < 8}>{pwSaving ? "Saving…" : "Set password"}</Button></div>
          </form>
        )}
      </Dialog>

      <Dialog open={slackOpen} onClose={() => setSlackOpen(false)} title="Import from Slack" description="Each selected person gets an account and a DM with their temp password." className="max-w-xl">
        {importResult ? (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">Created {importResult.length} account(s):</p>
            <div className="max-h-72 overflow-y-auto rounded-md border divide-y">
              {importResult.map((r, i) => (
                <div key={i} className="flex items-center justify-between px-3 py-2 text-sm">
                  <span className="font-medium">{r.username}</span>
                  {r.error ? <Badge variant="destructive">{r.error}</Badge> : (
                    <span className="flex items-center gap-2"><span className="font-mono text-xs">{r.tempPassword}</span>{r.dmed ? <Badge variant="success">DM sent</Badge> : <Badge variant="warning">no DM</Badge>}</span>
                  )}
                </div>
              ))}
            </div>
            <div className="flex justify-end pt-2"><Button onClick={() => setSlackOpen(false)}>Done</Button></div>
          </div>
        ) : slackLoading ? (
          <div className="text-sm text-muted-foreground py-6 text-center">Loading Slack members…</div>
        ) : (
          <div className="space-y-3">
            <div className="max-h-72 overflow-y-auto rounded-md border divide-y">
              {slackUsers.map((u) => (
                <label key={u.id} className="flex items-center gap-3 px-3 py-2 text-sm cursor-pointer hover:bg-secondary">
                  <input type="checkbox" checked={!!picks[u.id]} onChange={(e) => setPicks({ ...picks, [u.id]: e.target.checked })} />
                  <span className="font-medium">{u.name}</span>
                  <span className="text-muted-foreground">{u.realName}</span>
                </label>
              ))}
              {slackUsers.length === 0 && <div className="px-3 py-6 text-center text-muted-foreground text-sm">No Slack members found.</div>}
            </div>
            <div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setSlackOpen(false)}>Cancel</Button><Button onClick={runImport} disabled={saving}>{saving ? "Importing…" : "Import selected"}</Button></div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
