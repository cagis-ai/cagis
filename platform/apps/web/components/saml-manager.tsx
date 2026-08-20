"use client";
import { useEffect, useState } from "react";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { ShieldCheck } from "lucide-react";

type Saml = {
  enabled: boolean; idpEntityId: string; idpSsoUrl: string; hasCert: boolean; allowedDomains: string[];
  buttonLabel: string; nameIdFormat: string; wantAuthnResponseSigned: boolean; allowEmailLinking: boolean;
  spEntityId: string; acsUrl: string; metadataUrl: string;
};
const EMPTY: Saml = { enabled: false, idpEntityId: "", idpSsoUrl: "", hasCert: false, allowedDomains: [], buttonLabel: "", nameIdFormat: "", wantAuthnResponseSigned: false, allowEmailLinking: false, spEntityId: "", acsUrl: "", metadataUrl: "" };

// Org-admin SAML 2.0 SP config. The IdP signing certificate is stored write-only (masked as hasCert on
// read); JIT provisioning is gated by the allowed email domains. SP-initiated flow.
export function SamlManager() {
  const [s, setS] = useState<Saml>(EMPTY);
  const [cert, setCert] = useState("");
  const [domains, setDomains] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  function load() {
    apiJson<Saml>("/org/saml")
      .then((d) => { setS({ ...EMPTY, ...d }); setDomains((d.allowedDomains || []).join(", ")); })
      .catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);

  async function save() {
    setSaving(true); setErr(""); setMsg("");
    const allowedDomains = domains.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
    try {
      const r = await apiJson<{ saml: Saml }>("/org/saml", {
        method: "PUT",
        body: JSON.stringify({ enabled: s.enabled, idpEntityId: s.idpEntityId, idpSsoUrl: s.idpSsoUrl, ...(cert.trim() ? { idpCert: cert.trim() } : {}), allowedDomains, buttonLabel: s.buttonLabel, wantAuthnResponseSigned: s.wantAuthnResponseSigned, allowEmailLinking: s.allowEmailLinking }),
      });
      setS({ ...EMPTY, ...r.saml }); setDomains((r.saml.allowedDomains || []).join(", ")); setCert(""); setMsg("Saved.");
    } catch (e: any) { setErr(e.message); } finally { setSaving(false); }
  }

  if (loading) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-primary" /> Single sign-on (SAML 2.0) {s.enabled ? <Badge variant="success">enabled</Badge> : <Badge variant="muted">off</Badge>}
        </CardTitle>
        <CardDescription>
          SAML SP-initiated sign-in for IdPs like Okta, Microsoft Entra ID, OneLogin, or Ping. Users are provisioned just-in-time as <b>members</b>, gated by email domain. In your IdP, register these:
          <span className="mt-1 block font-mono text-xs">ACS (Reply) URL: {s.acsUrl || "<api>/auth/saml/acs"}</span>
          <span className="block font-mono text-xs">SP Entity ID: {s.spEntityId || "<api>/auth/saml/metadata"}</span>
          <span className="block font-mono text-xs">Metadata: {s.metadataUrl || "<api>/auth/saml/metadata"}</span>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {err && <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{err}</div>}
        {msg && <div className="rounded-md bg-success/10 px-3 py-2 text-sm text-success">{msg}</div>}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5"><Label>IdP Entity ID (Issuer)</Label><Input value={s.idpEntityId} onChange={(e) => setS({ ...s, idpEntityId: e.target.value })} placeholder="http://www.okta.com/exk…" className="font-mono text-xs" /></div>
          <div className="space-y-1.5"><Label>IdP SSO URL</Label><Input value={s.idpSsoUrl} onChange={(e) => setS({ ...s, idpSsoUrl: e.target.value })} placeholder="https://acme.okta.com/app/…/sso/saml" className="font-mono text-xs" /></div>
          <div className="space-y-1.5"><Label>Allowed email domains</Label><Input value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="acme.com, acme.io" className="font-mono text-xs" /></div>
          <div className="space-y-1.5"><Label>IdP signing certificate (PEM)</Label><Input type="password" value={cert} onChange={(e) => setCert(e.target.value)} placeholder={s.hasCert ? "•••• set — blank keeps it" : "-----BEGIN CERTIFICATE-----"} className="font-mono text-xs" /></div>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} /> Enable SAML for this org</label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={s.wantAuthnResponseSigned} onChange={(e) => setS({ ...s, wantAuthnResponseSigned: e.target.checked })} /> Require the IdP to sign the response (assertions are always required signed)</label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={s.allowEmailLinking} onChange={(e) => setS({ ...s, allowEmailLinking: e.target.checked })} /> Link SAML logins to existing accounts by email <span className="text-xs text-muted-foreground">(only if your IdP is authoritative for email)</span></label>
        </div>
        <div className="flex items-center gap-3">
          <Button onClick={save} disabled={saving}>{saving ? "Saving…" : "Save SAML settings"}</Button>
          <span className="text-xs text-muted-foreground">Cert stored at rest. Enabling requires the IdP entity ID, SSO URL, signing cert, and ≥1 allowed domain.</span>
        </div>
      </CardContent>
    </Card>
  );
}
