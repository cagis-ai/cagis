"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { KeyRound } from "lucide-react";

type Sso = { enabled: boolean; issuer: string; clientId: string; hasSecret: boolean; allowedDomains: string[]; buttonLabel: string };
const EMPTY: Sso = { enabled: false, issuer: "", clientId: "", hasSecret: false, allowedDomains: [], buttonLabel: "" };

// Org-admin OIDC SSO config. The client secret is write-only (masked as hasSecret on read); JIT
// provisioning is gated by the allowed email domains.
export function SsoManager() {
  const [s, setS] = useState<Sso>(EMPTY);
  const [secret, setSecret] = useState("");
  const [domains, setDomains] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  function load() {
    apiJson<Sso>("/org/sso")
      .then((d) => { setS({ ...EMPTY, ...d }); setDomains((d.allowedDomains || []).join(", ")); })
      .catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);

  async function save() {
    setSaving(true); setErr(""); setMsg("");
    const allowedDomains = domains.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
    try {
      const r = await apiJson<{ sso: Sso }>("/org/sso", {
        method: "PUT",
        body: JSON.stringify({ enabled: s.enabled, issuer: s.issuer, clientId: s.clientId, ...(secret.trim() ? { clientSecret: secret.trim() } : {}), allowedDomains, buttonLabel: s.buttonLabel }),
      });
      setS({ ...EMPTY, ...r.sso }); setDomains((r.sso.allowedDomains || []).join(", ")); setSecret(""); setMsg("Saved.");
    } catch (e: any) { setErr(e.message); } finally { setSaving(false); }
  }

  if (loading) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-primary" /> Single sign-on (OIDC) {s.enabled ? <Badge variant="success">enabled</Badge> : <Badge variant="muted">off</Badge>}
        </CardTitle>
        <CardDescription>
          Members sign in through your identity provider (Google, Okta, Azure AD, Auth0…). Users are provisioned just-in-time as <b>members</b>, gated by verified email domain. In your IdP, set the redirect URI to <span className="font-mono">{"<your API base>"}/auth/sso/callback</span>.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {err && <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{err}</div>}
        {msg && <div className="rounded-md bg-success/10 px-3 py-2 text-sm text-success">{msg}</div>}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5"><Label>Issuer (OIDC discovery URL)</Label><Input value={s.issuer} onChange={(e) => setS({ ...s, issuer: e.target.value })} placeholder="https://accounts.google.com" className="font-mono text-xs" /></div>
          <div className="space-y-1.5"><Label>Client ID</Label><Input value={s.clientId} onChange={(e) => setS({ ...s, clientId: e.target.value })} className="font-mono text-xs" /></div>
          <div className="space-y-1.5"><Label>Client secret</Label><Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={s.hasSecret ? "•••• set — blank keeps it" : "client secret"} className="font-mono text-xs" /></div>
          <div className="space-y-1.5"><Label>Allowed email domains</Label><Input value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="acme.com, acme.io" className="font-mono text-xs" /></div>
        </div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} /> Enable SSO for this org</label>
        <div className="flex items-center gap-3">
          <Button onClick={save} disabled={saving}>{saving ? "Saving…" : "Save SSO settings"}</Button>
          <span className="text-xs text-muted-foreground">Secret is encrypted at rest. Enabling requires issuer, client ID, a secret, and ≥1 allowed domain.</span>
        </div>
      </CardContent>
    </Card>
  );
}
