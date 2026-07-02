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
import { Switch } from "@/components/ui/switch";
import { Plus, Trash2, Pencil } from "lucide-react";

const effectBadge = (e: string) =>
  e === "allow" ? <Badge variant="success">allow</Badge> : e === "deny" ? <Badge variant="destructive">deny</Badge> : <Badge variant="warning">ask</Badge>;
const EMPTY = { description: "", toolPattern: "", subjectPattern: "", low: "allow", medium: "ask", high: "deny" };
const RISK_LEVELS = ["low", "medium", "high"] as const;
const EFFECT_OPTS = [{ v: "", l: "Inherit" }, { v: "allow", l: "Allow" }, { v: "ask", l: "Ask" }, { v: "deny", l: "Deny" }];
const miniEffect = (e?: string) =>
  e === "allow" ? "text-emerald-700" : e === "deny" ? "text-red-700" : e === "ask" ? "text-amber-700" : "text-muted-foreground";

// Compact per-risk effect display for the rules table.
function RiskEffects({ rule }: { rule: any }) {
  const re = rule.riskEffects;
  if (!re) return <span className="flex items-center gap-1">{effectBadge(rule.effect)}{rule.maxRisk && <span className="text-xs text-muted-foreground">≤{rule.maxRisk}</span>}</span>;
  return (
    <span className="flex gap-2 text-xs font-medium">
      {RISK_LEVELS.map((lvl) => <span key={lvl} className={miniEffect(re[lvl])}>{lvl[0].toUpperCase()}:{re[lvl] || "—"}</span>)}
    </span>
  );
}

// Full policy editor (defaults + rules CRUD). `org` scopes it to a specific tenant
// (super admin); omit it to act on the signed-in user's own org.
export function PolicyManager({ org }: { org?: string }) {
  const qs = org ? `?org=${org}` : "";
  const orgBody: any = org ? { org } : {};
  const [policy, setPolicy] = useState<any>(null);
  const [err, setErr] = useState("");
  const [dlgOpen, setDlgOpen] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [form, setForm] = useState<any>(EMPTY);
  const [saving, setSaving] = useState(false);

  function load() { apiJson(`/policy${qs}`).then(setPolicy).catch((e) => setErr(e.message)); }
  useEffect(() => { load(); }, [org]);

  async function setDefault(effect: string) { try { await apiJson("/policy/default", { method: "PUT", body: JSON.stringify({ defaultEffect: effect, ...orgBody }) }); load(); } catch (e: any) { alert(e.message); } }
  async function setOnTimeout(v: string) { try { await apiJson("/policy/timeout", { method: "PUT", body: JSON.stringify({ onTimeout: v, ...orgBody }) }); load(); } catch (e: any) { alert(e.message); } }
  async function setApprovalMode(v: string) { try { await apiJson("/policy/approval-mode", { method: "PUT", body: JSON.stringify({ approvalMode: v, ...orgBody }) }); load(); } catch (e: any) { alert(e.message); } }
  async function setRisk(level: string, effect: string) { try { await apiJson("/policy/risk", { method: "PUT", body: JSON.stringify({ risk: level, effect, ...orgBody }) }); load(); } catch (e: any) { alert(e.message); } }
  async function toggleRule(r: any) { try { await apiJson(`/policy/rules/${r.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !r.enabled, ...orgBody }) }); load(); } catch (e: any) { alert(e.message); } }
  async function delRule(r: any) { if (!confirm("Delete this rule?")) return; try { await apiJson(`/policy/rules/${r.id}${qs}`, { method: "DELETE" }); load(); } catch (e: any) { alert(e.message); } }

  function openAdd() { setEditing(null); setForm(EMPTY); setDlgOpen(true); }
  function openEdit(r: any) {
    const re = r.riskEffects || {};
    const dflt = (lvl: string) => re[lvl] ?? (r.riskEffects ? "" : r.effect || ""); // legacy rule → seed all from its single effect
    setEditing(r);
    setForm({ description: r.description || "", toolPattern: r.toolPattern || "", subjectPattern: r.subjectPattern || "", low: dflt("low"), medium: dflt("medium"), high: dflt("high") });
    setDlgOpen(true);
  }

  async function submit(e: any) {
    e.preventDefault(); setSaving(true);
    const riskEffects: any = {};
    for (const lvl of RISK_LEVELS) if (["allow", "ask", "deny"].includes(form[lvl])) riskEffects[lvl] = form[lvl];
    const payload = {
      description: form.description || null,
      toolPattern: form.toolPattern || "*",
      subjectPattern: form.subjectPattern || null,
      riskEffects,
      ...orgBody,
    };
    try {
      if (editing) await apiJson(`/policy/rules/${editing.id}`, { method: "PATCH", body: JSON.stringify(payload) });
      else await apiJson("/policy/rules", { method: "POST", body: JSON.stringify(payload) });
      setDlgOpen(false); load();
    } catch (e: any) { alert(e.message); } finally { setSaving(false); }
  }

  if (err) return <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>;
  if (!policy) return <div className="text-sm text-muted-foreground">Loading policy…</div>;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Enforcement mode</CardTitle>
          <CardDescription>How an <b>ask</b> decision is handled. Deny/allow rules are enforced the same either way.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <Select value={policy.approvalMode || "ladder"} onChange={(e) => setApprovalMode(e.target.value)}>
            <option value="ladder">Approvals ladder — Reins dialog → Slack / channels</option>
            <option value="guardrails">Guardrails — defer to the AI tool&apos;s own prompt (no dialog / messenger)</option>
          </Select>
          <p className="text-xs text-muted-foreground">{policy.approvalMode === "guardrails"
            ? "Employees see their tool's native permission prompt on an ask — no notification channel needed. The dialog + escalation settings below are ignored in this mode."
            : "Ask decisions run the desktop dialog, then escalate through the channels below."}</p>
        </CardContent>
      </Card>
      <div className="grid grid-cols-2 gap-4">
        <Card>
          <CardHeader><CardTitle className="text-base">Default decision</CardTitle><CardDescription>When no rule matches.</CardDescription></CardHeader>
          <CardContent><Select value={policy.defaultEffect} onChange={(e) => setDefault(e.target.value)}><option value="ask">Ask (escalate)</option><option value="allow">Allow</option><option value="deny">Deny</option></Select></CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">On timeout</CardTitle><CardDescription>If nobody responds in time.</CardDescription></CardHeader>
          <CardContent><Select value={policy.onTimeout} onChange={(e) => setOnTimeout(e.target.value)}><option value="deny">Deny (fail-safe)</option><option value="allow">Allow</option><option value="ask">Defer to the AI tool's own prompt</option></Select></CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Auto-decide by risk level</CardTitle>
          <CardDescription>Applied when no rule below matches. “Use default” falls back to the default decision above.</CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-3 gap-4">
          {["low", "medium", "high"].map((level) => (
            <div key={level} className="space-y-1.5">
              <Label className="capitalize">{level} risk</Label>
              <Select value={policy.riskPolicy?.[level] || ""} onChange={(e) => setRisk(level, e.target.value)}>
                <option value="">Use default</option>
                <option value="allow">Auto-approve</option>
                <option value="ask">Ask</option>
                <option value="deny">Auto-deny</option>
              </Select>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <div className="flex items-center justify-between p-6 pb-3">
          <div><h3 className="font-semibold tracking-tight">Rules</h3><p className="text-sm text-muted-foreground">Evaluated top to bottom; first match wins.</p></div>
          <Button size="sm" onClick={openAdd}><Plus className="h-4 w-4" /> Add rule</Button>
        </div>
        <CardContent className="p-0 pb-2">
          <Table>
            <THead><TR className="border-b"><TH>#</TH><TH>Description</TH><TH>Tool</TH><TH>Subject</TH><TH>Effect by risk</TH><TH>On</TH><TH></TH></TR></THead>
            <TBody>
              {policy.rules.map((r: any) => (
                <TR key={r.id}>
                  <TD className="text-muted-foreground">{r.position}</TD>
                  <TD className="font-medium">{r.description || "—"}</TD>
                  <TD className="font-mono text-xs max-w-[150px] truncate" title={r.toolPattern}>{r.toolPattern || "*"}</TD>
                  <TD className="font-mono text-xs max-w-[130px] truncate" title={r.subjectPattern || ""}>{r.subjectPattern || "—"}</TD>
                  <TD><RiskEffects rule={r} /></TD>
                  <TD><Switch checked={r.enabled} onCheckedChange={() => toggleRule(r)} /></TD>
                  <TD className="text-right">
                    <span className="flex justify-end gap-1">
                      <Button variant="ghost" size="sm" onClick={() => openEdit(r)} title="Edit"><Pencil className="h-4 w-4" /></Button>
                      <Button variant="ghost" size="sm" onClick={() => delRule(r)} title="Delete"><Trash2 className="h-4 w-4 text-destructive" /></Button>
                    </span>
                  </TD>
                </TR>
              ))}
              {policy.rules.length === 0 && <TR><TD colSpan={7} className="text-center text-muted-foreground py-8">No rules — everything uses the default.</TD></TR>}
            </TBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog open={dlgOpen} onClose={() => setDlgOpen(false)} title={editing ? "Edit rule" : "Add rule"} description="Regex patterns match the tool name and the action/subject.">
        <form onSubmit={submit} className="space-y-3">
          <div className="space-y-1.5"><Label>Description</Label><Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="e.g. Read-only MCP calls" /></div>
          <div className="space-y-1.5"><Label>Tool pattern (regex)</Label><Input value={form.toolPattern} onChange={(e) => setForm({ ...form, toolPattern: e.target.value })} placeholder="^mcp__.*__(get|list|read)" className="font-mono" /></div>
          <div className="space-y-1.5"><Label>Subject pattern (regex, optional)</Label><Input value={form.subjectPattern} onChange={(e) => setForm({ ...form, subjectPattern: e.target.value })} className="font-mono" /></div>
          <div>
            <Label>Effect by risk level</Label>
            <p className="text-xs text-muted-foreground mb-1.5">What this rule does at each risk. “Inherit” = let the next rule / risk policy / default decide.</p>
            <div className="grid grid-cols-3 gap-3">
              {RISK_LEVELS.map((lvl) => (
                <div key={lvl} className="space-y-1.5">
                  <Label className="capitalize text-xs">{lvl}</Label>
                  <Select value={form[lvl]} onChange={(e) => setForm({ ...form, [lvl]: e.target.value })}>
                    {EFFECT_OPTS.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}
                  </Select>
                </div>
              ))}
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2"><Button type="button" variant="ghost" onClick={() => setDlgOpen(false)}>Cancel</Button><Button type="submit" disabled={saving}>{saving ? "Saving…" : editing ? "Save changes" : "Add rule"}</Button></div>
        </form>
      </Dialog>
    </div>
  );
}
