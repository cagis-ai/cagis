"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { X, Plus } from "lucide-react";

type ListKey = "allow" | "deny" | "ask";
type Perms = { allow: string[]; deny: string[]; ask: string[]; isDefault?: boolean };
const EMPTY: Perms = { allow: [], deny: [], ask: [] };

const LISTS = [
  { key: "allow", label: "Auto-allow", help: "runs with no prompt", ph: "Bash(npm audit:*)", variant: "success" },
  { key: "ask", label: "Always ask", help: "forces a prompt even if otherwise allowed", ph: "Bash(git push:*)", variant: "warning" },
  { key: "deny", label: "Hard-deny", help: "blocked on every machine", ph: "Bash(rm:*)", variant: "destructive" },
] as const;

export function PermissionManager() {
  const [perms, setPerms] = useState<Perms>(EMPTY);
  const [isDefault, setIsDefault] = useState(false);
  const [inputs, setInputs] = useState<Record<string, string>>({ allow: "", ask: "", deny: "" });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  function load() { apiJson<Perms>("/org/permissions").then((p) => { setPerms({ ...EMPTY, ...p }); setIsDefault(!!p.isDefault); }).catch((e) => setErr(e.message)).finally(() => setLoading(false)); }
  useEffect(() => { load(); }, []);

  async function save(next: Perms) {
    setSaving(true); setErr(""); setMsg("");
    try { const r = await apiJson<Perms>("/org/permissions", { method: "PUT", body: JSON.stringify(next) }); setPerms({ allow: r.allow, deny: r.deny, ask: r.ask }); setIsDefault(false); setMsg("Saved — applies to each employee on their next Claude Code session."); }
    catch (e: any) { setErr(e.message); load(); } finally { setSaving(false); }
  }
  function add(k: ListKey) {
    const v = (inputs[k] || "").trim();
    if (!v) return;
    setInputs({ ...inputs, [k]: "" });
    if (perms[k].includes(v)) return;
    save({ ...perms, [k]: [...perms[k], v] });
  }
  function remove(k: ListKey, v: string) { save({ ...perms, [k]: perms[k].filter((x) => x !== v) }); }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Command permissions <span className="text-xs font-normal text-muted-foreground">— synced to every employee's Claude Code</span></CardTitle>
        <CardDescription>Org-managed Claude Code permission rules. <b>Auto-allow</b> removes the native “Allow once?” prompt for trusted commands; <b>deny</b> blocks them everywhere. Claude Code rule syntax — e.g. <code>Bash(npm audit:*)</code>, <code>Read</code>, <code>Edit(src/**)</code>, <code>mcp__server__tool</code>.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
        {msg && <div className="rounded-md bg-emerald-50 text-emerald-700 text-sm px-3 py-2">{msg}</div>}
        {!loading && isDefault && (
          <div className="rounded-md bg-blue-50 text-blue-700 text-sm px-3 py-2">
            Showing Reins' recommended defaults — common read-only commands that auto-allow so your team isn't prompted for safe actions. These are <b>already active</b> for everyone. Add or remove any rule to make it your org's own policy.
          </div>
        )}
        {loading ? (
          <div className="text-sm text-muted-foreground">Loading…</div>
        ) : (
          LISTS.map((l) => (
            <div key={l.key} className="space-y-2">
              <div className="text-sm font-medium">{l.label} <span className="text-xs font-normal text-muted-foreground">— {l.help}</span></div>
              <div className="flex flex-wrap gap-1.5">
                {perms[l.key].map((p) => (
                  <Badge key={p} variant={l.variant as any} className="font-mono gap-1">
                    {p}
                    <button type="button" onClick={() => remove(l.key, p)} disabled={saving} className="opacity-60 hover:opacity-100" aria-label={`Remove ${p}`}><X className="h-3 w-3" /></button>
                  </Badge>
                ))}
                {perms[l.key].length === 0 && <span className="text-xs text-muted-foreground">None.</span>}
              </div>
              <form onSubmit={(e) => { e.preventDefault(); add(l.key); }} className="flex gap-2 max-w-md">
                <Input value={inputs[l.key]} onChange={(e) => setInputs({ ...inputs, [l.key]: e.target.value })} placeholder={l.ph} className="font-mono h-9" disabled={saving} />
                <Button type="submit" size="sm" variant="outline" disabled={saving}><Plus className="h-4 w-4" /> Add</Button>
              </form>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}
