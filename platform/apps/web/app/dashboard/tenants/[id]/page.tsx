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
import { PageHeader } from "@/components/ui/page-header";
import { PageNav, type PageNavItem } from "@/components/ui/page-nav";
import { Switch } from "@/components/ui/switch";
import { MENU_CATALOG } from "@/lib/menu";
import { cn } from "@/lib/utils";
import { lastActive } from "@/lib/last-active";
import { ArrowLeft, Plus, Trash2, Building2 } from "lucide-react";

export default function TenantDetailPage() {
  const { id } = useParams() as { id: string };
  const router = useRouter();
  const [org, setOrg] = useState<any>(null);
  const [members, setMembers] = useState<any[]>([]);
  const [err, setErr] = useState("");
  const [name, setName] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState({ username: "", password: "", role: "member" });
  const [saving, setSaving] = useState(false);
  const [menuConfig, setMenuConfig] = useState<Record<string, boolean>>({}); // per-tenant override (tri-state: true=show, false=hide)
  const [savingMenu, setSavingMenu] = useState(false);
  const [packages, setPackages] = useState<any[]>([]);
  const [savingPkg, setSavingPkg] = useState(false);

  function load() {
    apiJson(`/orgs/${id}`).then((o) => { setOrg(o); setName(o.name); }).catch((e) => setErr(e.message));
    apiJson(`/users?org=${id}`).then(setMembers).catch(() => {});
    apiJson<{ menuConfig: Record<string, boolean> }>(`/orgs/${id}/menu-config`).then((r) => setMenuConfig(r.menuConfig || {})).catch(() => {});
    apiJson<any[]>("/packages").then((p) => setPackages(p || [])).catch(() => {});
  }
  useEffect(() => { if (id) load(); }, [id]);

  // The package that sets this tenant's baseline (its assigned tier, else the platform default).
  const assignedPkg = packages.find((p) => p.id === org?.packageId) || packages.find((p) => p.isDefault) || null;
  const pkgMenu: Record<string, boolean> = assignedPkg?.menuConfig || {};
  // Effective visibility for a menu = the per-tenant override wins, else the package baseline, else visible.
  const isVisible = (key: string) => (key in menuConfig ? menuConfig[key] !== false : pkgMenu[key] !== false);

  // Assign a package (tier) to this tenant. "" → inherit the platform default.
  async function assignPackage(packageId: string) {
    setSavingPkg(true);
    try {
      await apiJson(`/packages/assign/${id}`, { method: "PUT", body: JSON.stringify({ packageId: packageId || null }) });
      load();
    } catch (e: any) { alert(e.message); } finally { setSavingPkg(false); }
  }

  // Per-tenant menu OVERRIDE: store the EXPLICIT choice so it wins over the package (true re-shows a
  // package-hidden menu, false hides). Persist optimistically; revert on failure.
  async function toggleMenu(key: string, visible: boolean) {
    const prev = menuConfig;
    const next = { ...menuConfig, [key]: visible };
    setMenuConfig(next); setSavingMenu(true);
    try {
      const r = await apiJson<{ menuConfig: Record<string, boolean> }>(`/orgs/${id}/menu-config`, { method: "PUT", body: JSON.stringify({ config: next }) });
      setMenuConfig(r.menuConfig || {});
    } catch (e: any) { alert(e.message); setMenuConfig(prev); } finally { setSavingMenu(false); }
  }
  // Group the flat catalog for display (insertion order already groups You → … → Organization).
  const menuByGroup = MENU_CATALOG.reduce((acc, it) => { (acc[it.group || "Other"] ||= []).push(it); return acc; }, {} as Record<string, typeof MENU_CATALOG>);

  async function rename() { setSavingName(true); try { await apiJson(`/orgs/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }); load(); } catch (e: any) { alert(e.message); } finally { setSavingName(false); } }
  async function addMember(e: any) { e.preventDefault(); setSaving(true); try { await apiJson(`/users`, { method: "POST", body: JSON.stringify({ ...form, org: id }) }); setAddOpen(false); setForm({ username: "", password: "", role: "member" }); load(); } catch (e: any) { alert(e.message); } finally { setSaving(false); } }
  async function changeRole(u: any, role: string) { try { await apiJson(`/users/${u.id}`, { method: "PATCH", body: JSON.stringify({ role }) }); load(); } catch (e: any) { alert(e.message); } }
  async function removeMember(u: any) { if (!confirm(`Remove ${u.username}?`)) return; try { await apiJson(`/users/${u.id}`, { method: "DELETE" }); load(); } catch (e: any) { alert(e.message); } }

  const back = (
    <button onClick={() => router.push("/dashboard/tenants")} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="h-4 w-4" /> All tenants
    </button>
  );

  if (err) return <div className="space-y-4">{back}<div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div></div>;
  if (!org) return <div className="text-muted-foreground">Loading…</div>;

  const navItems: PageNavItem[] = [
    { id: "organization", label: "Organization" },
    { id: "package", label: "Package" },
    { id: "menu-visibility", label: "Menu visibility" },
    { id: "policy", label: "Policy" },
    { id: "members", label: "Members" },
  ];

  return (
    <div className="space-y-6">
      {back}
      <PageHeader
        icon={Building2}
        title={org.name}
        description={`${org.slug} · ${org.userCount} members · created ${new Date(org.createdAt).toLocaleDateString()}`}
      />

      <PageNav items={navItems} />

      <div className="grid items-start gap-6 lg:grid-cols-2">
        <Card id="organization" className="scroll-mt-24">
          <CardHeader><CardTitle className="text-base">Organization name</CardTitle><CardDescription>Rename this tenant.</CardDescription></CardHeader>
          <CardContent>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
              Display name
              <div className="flex gap-2">
                <Input value={name} onChange={(e) => setName(e.target.value)} className="h-9" />
                <Button className="h-9 shrink-0" onClick={rename} disabled={savingName || name === org.name}>{savingName ? "Saving…" : "Save"}</Button>
              </div>
            </label>
          </CardContent>
        </Card>

        <Card id="package" className="scroll-mt-24">
          <CardHeader>
            <CardTitle className="text-base">Package</CardTitle>
            <CardDescription>The tier that sets this tenant&apos;s baseline features (functionality + menus). Manage tiers under <span className="font-medium">Packages</span>. The per-tenant settings below override the tier.</CardDescription>
          </CardHeader>
          <CardContent>
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
              Assigned tier
              <Select value={org.packageId || ""} disabled={savingPkg} onChange={(e) => assignPackage(e.target.value)} className="h-9 w-full sm:w-80">
                <option value="">Default{packages.find((p) => p.isDefault) ? ` — ${packages.find((p) => p.isDefault).name}` : " (none configured — all features on)"}</option>
                {packages.map((p) => <option key={p.id} value={p.id}>{p.name}{p.isDefault ? " (default)" : ""}</option>)}
              </Select>
            </label>
          </CardContent>
        </Card>
      </div>

      <Card id="menu-visibility" className="scroll-mt-24">
        <CardHeader>
          <CardTitle className="text-base">Menu visibility</CardTitle>
          <CardDescription>Per-tenant override of what this tenant&apos;s users see — on top of the package tier{assignedPkg ? ` (${assignedPkg.name})` : ""}. A hidden menu doesn&apos;t render for anyone in the org (super admins always see everything, so you can&apos;t lock yourself out). Changes save immediately.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-x-10 gap-y-6 sm:grid-cols-2">
          {Object.entries(menuByGroup).map(([group, items]) => (
            <div key={group}>
              <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{group}</div>
              <div className="divide-y rounded-lg border bg-muted/30">
                {items.map((it) => {
                  const visible = isVisible(it.key);
                  return (
                    <div key={it.key} className="flex items-center justify-between gap-3 px-3 py-2">
                      <span className={cn("text-sm", !visible && "text-muted-foreground line-through")}>{it.label}</span>
                      <Switch checked={visible} disabled={savingMenu} onCheckedChange={(v) => toggleMenu(it.key, v)} />
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <div id="policy" className="scroll-mt-24">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground mb-3">Policy</h2>
        <PolicyManager org={id} />
      </div>

      <Card id="members" className="scroll-mt-24">
        <CardHeader>
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-1.5">
              <CardTitle className="text-base">Members</CardTitle>
              <CardDescription>Employees in this organization.</CardDescription>
            </div>
            <Button size="sm" className="shrink-0" onClick={() => setAddOpen(true)}><Plus className="h-4 w-4" /> Add member</Button>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <THead>
              <TR className="border-y bg-muted/30">
                <TH>Username</TH>
                <TH>Role</TH>
                <TH>Token</TH>
                <TH>Last active</TH>
                <TH className="text-right">Actions</TH>
              </TR>
            </THead>
            <TBody>
              {members.map((u) => {
                const la = lastActive(u.lastSeenAt);
                return (
                <TR key={u.id} className="transition-colors hover:bg-muted/40">
                  <TD className="font-medium">{u.username}</TD>
                  <TD><Select value={u.role} onChange={(e) => changeRole(u, e.target.value)} className="h-8 w-32"><option value="member">member</option><option value="tenant_admin">admin</option></Select></TD>
                  <TD>{u.hasToken ? <Badge variant="primary">set</Badge> : <Badge variant="muted">none</Badge>}</TD>
                  <TD className="whitespace-nowrap">
                    <span className="inline-flex items-center gap-1.5 text-sm" title={u.lastSeenAt ? new Date(u.lastSeenAt).toLocaleString() : "No LLM/agent activity recorded"}>
                      <span className={cn("h-2 w-2 rounded-full", la.active ? "bg-emerald-500" : "bg-muted-foreground/40")} />
                      <span className={la.active ? "" : "text-muted-foreground"}>{la.label}</span>
                    </span>
                  </TD>
                  <TD className="text-right"><Button variant="ghost" size="sm" onClick={() => removeMember(u)} title="Remove"><Trash2 className="h-4 w-4 text-destructive" /></Button></TD>
                </TR>
                );
              })}
              {members.length === 0 && <TR><TD colSpan={5} className="py-10 text-center text-sm text-muted-foreground">No members yet.</TD></TR>}
            </TBody>
          </Table>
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
