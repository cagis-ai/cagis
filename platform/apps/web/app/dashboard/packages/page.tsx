"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog } from "@/components/ui/dialog";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { MENU_CATALOG } from "@/lib/menu";
import { Boxes, Plus, Trash2, Star } from "lucide-react";

// Friendly labels for the capability keys the API catalog returns.
const CAP_LABELS: Record<string, string> = {
  gate: "Approval gate", dlp: "PII / DLP", audit: "Audit trail", ask: "Ask / escalation",
  inventory: "Inventory & usage", forensics: "Forensic capture", hosted_visibility: "Hosted AI visibility",
};

type Pkg = { id: string; name: string; capabilities: Record<string, boolean>; menuConfig: Record<string, boolean>; isDefault: boolean; assignedCount: number };
type Form = { id: string | null; name: string; capabilities: Record<string, boolean>; menuHidden: Record<string, boolean>; isDefault: boolean };

const blankForm = (caps: string[]): Form => ({
  id: null, name: "", isDefault: false,
  capabilities: Object.fromEntries(caps.map((c) => [c, true])), // every feature on by default in a new tier
  menuHidden: {},
});

export default function PackagesPage() {
  const [packages, setPackages] = useState<Pkg[]>([]);
  const [caps, setCaps] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [form, setForm] = useState<Form | null>(null); // open editor (null = closed)
  const [saving, setSaving] = useState(false);

  function load() {
    setLoading(true); setErr("");
    apiJson<Pkg[]>("/packages").then((p) => setPackages(p || [])).catch((e) => setErr(e.message)).finally(() => setLoading(false));
    apiJson<{ capabilities: string[] }>("/packages/catalog").then((c) => setCaps(c.capabilities || [])).catch(() => {});
  }
  useEffect(() => { load(); }, []);

  const menuByGroup = MENU_CATALOG.reduce((acc, it) => { (acc[it.group || "Other"] ||= []).push(it); return acc; }, {} as Record<string, typeof MENU_CATALOG>);

  function openNew() { setForm(blankForm(caps)); }
  function openEdit(p: Pkg) {
    setForm({
      id: p.id, name: p.name, isDefault: p.isDefault,
      capabilities: Object.fromEntries(caps.map((c) => [c, p.capabilities?.[c] !== false])),
      menuHidden: Object.fromEntries(Object.entries(p.menuConfig || {}).filter(([, v]) => v === false).map(([k]) => [k, true])),
    });
  }

  async function save() {
    if (!form) return;
    if (!form.name.trim()) { alert("Name is required"); return; }
    setSaving(true);
    // menuConfig: send only the HIDDEN menus (false); visible ones are omitted (absent = visible baseline).
    const menuConfig = Object.fromEntries(Object.keys(form.menuHidden).filter((k) => form.menuHidden[k]).map((k) => [k, false]));
    const body = { name: form.name.trim(), capabilities: form.capabilities, menuConfig, isDefault: form.isDefault };
    try {
      if (form.id) await apiJson(`/packages/${form.id}`, { method: "PUT", body: JSON.stringify(body) });
      else await apiJson("/packages", { method: "POST", body: JSON.stringify(body) });
      setForm(null); load();
    } catch (e: any) { alert(e.message); } finally { setSaving(false); }
  }

  async function makeDefault(p: Pkg) { try { await apiJson(`/packages/${p.id}/default`, { method: "POST" }); load(); } catch (e: any) { alert(e.message); } }
  async function remove(p: Pkg) {
    if (!confirm(`Delete package "${p.name}"? Tenants assigned to it will fall back to the default.`)) return;
    try { await apiJson(`/packages/${p.id}`, { method: "DELETE" }); load(); } catch (e: any) { alert(e.message); }
  }

  const disabledCaps = (p: Pkg) => caps.filter((c) => p.capabilities?.[c] === false);
  const hiddenMenus = (p: Pkg) => Object.entries(p.menuConfig || {}).filter(([, v]) => v === false).map(([k]) => k);

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Boxes}
        title="Packages"
        description="Named tiers that set the baseline features (functionality + menus) for each tenant. Assign a package to a tenant under Tenants; the default applies to any tenant with none assigned. Per-tenant settings override the tier."
        actions={<Button size="sm" onClick={openNew} disabled={!caps.length}><Plus className="h-4 w-4" /> New package</Button>}
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">All tiers</CardTitle>
          <CardDescription>Each tier sets a baseline of features and menu visibility; per-tenant settings still override it.</CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead>
                <TR className="border-y bg-muted/30">
                  <TH>Package</TH>
                  <TH className="text-right">Assigned</TH>
                  <TH>Disabled features</TH>
                  <TH>Hidden menus</TH>
                  <TH className="text-right">Actions</TH>
                </TR>
              </THead>
              <TBody>
                {packages.length === 0 ? (
                  <TR>
                    <TD colSpan={5} className="py-10 text-center text-sm text-muted-foreground">No packages yet. Create a tier (e.g. Starter, Pro, Enterprise) and assign it to tenants.</TD>
                  </TR>
                ) : packages.map((p) => (
                  <TR key={p.id} className="transition-colors hover:bg-muted/40">
                    <TD>
                      <div className="flex items-center gap-2 font-medium">
                        {p.name}
                        {p.isDefault && <Badge variant="primary"><Star className="h-3 w-3" /> Default</Badge>}
                      </div>
                    </TD>
                    <TD className="whitespace-nowrap text-right tabular-nums text-muted-foreground">{p.assignedCount} tenant{p.assignedCount === 1 ? "" : "s"}</TD>
                    <TD>
                      {disabledCaps(p).length ? (
                        <div className="flex flex-wrap gap-1">{disabledCaps(p).map((c) => <Badge key={c} variant="muted">{CAP_LABELS[c] || c}</Badge>)}</div>
                      ) : <span className="text-xs text-success">none (all on)</span>}
                    </TD>
                    <TD>
                      {hiddenMenus(p).length ? (
                        <div className="flex flex-wrap gap-1">{hiddenMenus(p).map((k) => <Badge key={k} variant="muted">{k}</Badge>)}</div>
                      ) : <span className="text-xs text-success">none</span>}
                    </TD>
                    <TD className="text-right">
                      <div className="inline-flex items-center gap-1">
                        <Button variant="outline" size="sm" onClick={() => openEdit(p)}>Edit</Button>
                        {!p.isDefault && <Button variant="ghost" size="sm" onClick={() => makeDefault(p)}><Star className="h-3.5 w-3.5" /> Make default</Button>}
                        <Button variant="ghost" size="sm" aria-label="Delete" title="Delete" onClick={() => remove(p)}><Trash2 className="h-4 w-4 text-destructive" /></Button>
                      </div>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!form} onClose={() => setForm(null)} title={form?.id ? "Edit package" : "New package"} description="A tier's baseline. Per-tenant settings still override it." className="max-w-2xl">
        {form && (
          <div className="space-y-5">
            <div className="space-y-1.5"><Label>Name</Label><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Starter" autoFocus /></div>

            <div>
              <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Functionality (server-enforced)</div>
              <div className="grid gap-2 sm:grid-cols-2">
                {caps.map((c) => (
                  <div key={c} className="flex items-center justify-between gap-3 rounded-lg border bg-muted/30 px-3 py-2">
                    <span className={form.capabilities[c] ? "text-sm" : "text-sm text-muted-foreground line-through"}>{CAP_LABELS[c] || c}</span>
                    <Switch checked={form.capabilities[c]} onCheckedChange={(v) => setForm({ ...form, capabilities: { ...form.capabilities, [c]: v } })} />
                  </div>
                ))}
              </div>
            </div>

            <div>
              <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Menu visibility</div>
              <div className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
                {Object.entries(menuByGroup).map(([group, items]) => (
                  <div key={group}>
                    <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground/70">{group}</div>
                    <div className="space-y-1.5">
                      {items.map((it) => {
                        const visible = !form.menuHidden[it.key];
                        return (
                          <div key={it.key} className="flex items-center justify-between gap-3">
                            <span className={visible ? "text-sm" : "text-sm text-muted-foreground line-through"}>{it.label}</span>
                            <Switch checked={visible} onCheckedChange={(v) => setForm({ ...form, menuHidden: { ...form.menuHidden, [it.key]: !v } })} />
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.isDefault} onChange={(e) => setForm({ ...form, isDefault: e.target.checked })} />
              Set as the platform default (applied to tenants with no package assigned)
            </label>

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button>
              <Button onClick={save} disabled={saving}>{saving ? "Saving…" : form.id ? "Save changes" : "Create package"}</Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
