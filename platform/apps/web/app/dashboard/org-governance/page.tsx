"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/ui/page-header";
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

  return (
    <div className="space-y-6">
      <PageHeader
        icon={ShieldCheck}
        title="Org governance"
        description="Effective org settings, roles & groups (Compliance Org Data) — read live, nothing stored."
        actions={<><Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button></>}
      />

      <SsoManager />
      <SamlManager />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}
      {loading && <div className="text-sm text-muted-foreground">Reading from the provider…</div>}

      {gov && !gov.configured && (
        <div className="rounded-md border bg-secondary/40 text-sm text-muted-foreground px-3 py-3">
          No Compliance connector configured. Add a Compliance Access key under <Link href="/dashboard/connectors" className="underline">Connectors → Claude — activity (Compliance)</Link> with <code>read:compliance_org_data</code>, <code>read:compliance_user_data</code> and <code>read:compliance_org_settings</code> scopes.
        </div>
      )}

      {gov?.configured && (
        <>
          {gov.org && <div className="text-xs text-muted-foreground">Organization · <b>{gov.org.name}</b> {gov.orgs && gov.orgs.length > 1 ? `(+${gov.orgs.length - 1} more linked)` : ""}</div>}
          {gov.errors && Object.keys(gov.errors).length > 0 && (
            <div className="rounded-md bg-warning/10 text-amber-700 text-xs px-3 py-2">Some sections couldn't be read (key scope): {Object.entries(gov.errors).map(([k, v]) => `${k} — ${v}`).join("; ")}</div>
          )}

          <div>
            <div className="text-sm font-medium mb-2">Effective settings <span className="text-xs font-normal text-muted-foreground">(enforced state — for attestation)</span></div>
            <Card><CardContent className="p-0">
              <Table>
                <THead><TR className="border-b"><TH>Setting</TH><TH>Value</TH></TR></THead>
                <TBody>
                  {(gov.settings || []).map((s: any, i: number) => (
                    <TR key={i}><TD className="font-medium">{s.name}</TD><TD>{settingValue(s)}</TD></TR>
                  ))}
                  {(gov.settings || []).length === 0 && <TR><TD colSpan={2} className="text-center text-muted-foreground py-6">No settings returned (needs read:compliance_org_settings).</TD></TR>}
                </TBody>
              </Table>
            </CardContent></Card>
          </div>

          <div className="grid md:grid-cols-2 gap-4">
            <div>
              <div className="text-sm font-medium mb-2">Roles</div>
              <Card><CardContent className="p-0">
                <Table>
                  <THead><TR className="border-b"><TH>Role</TH><TH>Description</TH></TR></THead>
                  <TBody>
                    {(gov.roles || []).map((r: any) => (<TR key={r.id}><TD className="font-medium">{r.name}</TD><TD className="text-muted-foreground text-sm">{r.description || "—"}</TD></TR>))}
                    {(gov.roles || []).length === 0 && <TR><TD colSpan={2} className="text-center text-muted-foreground py-6">No roles.</TD></TR>}
                  </TBody>
                </Table>
              </CardContent></Card>
            </div>
            <div>
              <div className="text-sm font-medium mb-2">Groups</div>
              <Card><CardContent className="p-0">
                <Table>
                  <THead><TR className="border-b"><TH>Group</TH><TH>Source</TH></TR></THead>
                  <TBody>
                    {(gov.groups || []).map((g: any) => (<TR key={g.id}><TD className="font-medium">{g.name}</TD><TD><Badge variant={g.source_type === "scim" ? "primary" : "muted"}>{g.source_type || "direct"}</Badge></TD></TR>))}
                    {(gov.groups || []).length === 0 && <TR><TD colSpan={2} className="text-center text-muted-foreground py-6">No groups.</TD></TR>}
                  </TBody>
                </Table>
              </CardContent></Card>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
