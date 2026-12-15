"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
import { PageNav, type PageNavItem } from "@/components/ui/page-nav";
import { SsoManager } from "@/components/sso-manager";
import { SamlManager } from "@/components/saml-manager";
import { RefreshCw, ShieldCheck } from "lucide-react";

type Gov = {
  configured: boolean; org?: { uuid: string; name: string }; orgs?: any[];
  settings?: any[]; roles?: any[]; groups?: any[]; errors?: Record<string, string>;
};

// Render a setting value (boolean | integer | string_list | data_retention | …).
function settingValue(s: any): string {
  const v = s?.value;
  if (v == null) return "—";
  if (s?.type === "boolean") return v ? "Enabled" : "Disabled";
  if (s?.type === "string_list") return Array.isArray(v) ? v.join(", ") : String(v);
  if (s?.type === "data_retention" || typeof v === "object") {
    try {
      return Object.entries(v).map(([k, x]: any) => `${k}: ${x?.duration ? `${x.duration} ${x.timescale}${x.duration === 1 ? "" : "s"}` : x?.type || JSON.stringify(x)}`).join(" · ");
    } catch { return JSON.stringify(v); }
  }
  return String(v);
}

export default function OrgGovernancePage() {
  const [gov, setGov] = useState<Gov | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  function load() {
    setLoading(true); setErr("");
    apiJson<Gov>("/connectors/org-governance").then(setGov).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);

  const navItems: PageNavItem[] = [
    { id: "sso", label: "Single sign-on" },
    { id: "saml", label: "SAML" },
    ...(gov?.configured ? [{ id: "effective-settings", label: "Effective settings" }, { id: "roles-groups", label: "Roles & groups" }] : []),
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        icon={ShieldCheck}
        title="Org governance"
        description="Single sign-on and SAML for this server, plus — on Claude Enterprise — effective org settings, roles & groups read live from Anthropic (nothing stored)."
        actions={<><Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button></>}
      />

      <PageNav items={navItems} />

      <div id="sso" className="scroll-mt-24"><SsoManager /></div>
      <div id="saml" className="scroll-mt-24"><SamlManager /></div>

      {err && <div className="rounded-lg bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      {loading && <div className="text-sm text-muted-foreground">Reading from the provider…</div>}

      {gov && !gov.configured && (
        <div className="rounded-lg border bg-muted/30 text-sm text-muted-foreground px-4 py-3">
          SSO and SAML above work on any Claude plan. Effective settings, roles and groups come from Anthropic&apos;s Compliance API, which only Claude Enterprise orgs have: set your plan on <Link href="/dashboard/team#plan" className="underline">People → Claude plan</Link>, then add a Compliance Access key under <Link href="/dashboard/connectors" className="underline">Connectors → Claude — activity (Compliance)</Link> with <code>read:compliance_org_data</code>, <code>read:compliance_user_data</code> and <code>read:compliance_org_settings</code> scopes.
        </div>
      )}

      {gov?.configured && (
        <>
          {gov.org && <div className="text-xs text-muted-foreground">Organization · <b>{gov.org.name}</b> {gov.orgs && gov.orgs.length > 1 ? `(+${gov.orgs.length - 1} more linked)` : ""}</div>}
          {gov.errors && Object.keys(gov.errors).length > 0 && (
            <div className="rounded-lg bg-warning/10 text-amber-700 text-xs px-3 py-2">Some sections couldn't be read (key scope): {Object.entries(gov.errors).map(([k, v]) => `${k} — ${v}`).join("; ")}</div>
          )}

          <Card id="effective-settings" className="scroll-mt-24">
            <CardHeader>
              <CardTitle className="text-base">Effective settings</CardTitle>
              <CardDescription>Enforced state — for attestation.</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <THead><TR className="border-y bg-muted/30"><TH>Setting</TH><TH>Value</TH></TR></THead>
                <TBody>
                  {(gov.settings || []).map((s: any, i: number) => (
                    <TR key={i} className="transition-colors hover:bg-muted/40"><TD className="font-medium">{s.name}</TD><TD className="text-muted-foreground">{settingValue(s)}</TD></TR>
                  ))}
                  {(gov.settings || []).length === 0 && <TR><TD colSpan={2} className="py-10 text-center text-sm text-muted-foreground">No settings returned (needs read:compliance_org_settings).</TD></TR>}
                </TBody>
              </Table>
            </CardContent>
          </Card>

          <div id="roles-groups" className="scroll-mt-24 grid md:grid-cols-2 gap-4">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Roles</CardTitle>
                <CardDescription>Directory roles synced from the provider.</CardDescription>
              </CardHeader>
              <CardContent className="p-0">
                <Table>
                  <THead><TR className="border-y bg-muted/30"><TH>Role</TH><TH>Description</TH></TR></THead>
                  <TBody>
                    {(gov.roles || []).map((r: any) => (<TR key={r.id} className="transition-colors hover:bg-muted/40"><TD className="font-medium">{r.name}</TD><TD className="text-muted-foreground text-sm">{r.description || "—"}</TD></TR>))}
                    {(gov.roles || []).length === 0 && <TR><TD colSpan={2} className="py-10 text-center text-sm text-muted-foreground">No roles.</TD></TR>}
                  </TBody>
                </Table>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Groups</CardTitle>
                <CardDescription>Group membership and its source of truth.</CardDescription>
              </CardHeader>
              <CardContent className="p-0">
                <Table>
                  <THead><TR className="border-y bg-muted/30"><TH>Group</TH><TH>Source</TH></TR></THead>
                  <TBody>
                    {(gov.groups || []).map((g: any) => (<TR key={g.id} className="transition-colors hover:bg-muted/40"><TD className="font-medium">{g.name}</TD><TD><Badge variant={g.source_type === "scim" ? "primary" : "muted"}>{g.source_type || "direct"}</Badge></TD></TR>))}
                    {(gov.groups || []).length === 0 && <TR><TD colSpan={2} className="py-10 text-center text-sm text-muted-foreground">No groups.</TD></TR>}
                  </TBody>
                </Table>
              </CardContent>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
