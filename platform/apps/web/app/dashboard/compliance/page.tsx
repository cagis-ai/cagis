"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { FileCheck2, ArrowUpRight } from "lucide-react";

const FW = [
  { id: "soc2", name: "SOC 2" },
  { id: "iso27001", name: "ISO 27001" },
  { id: "gdpr", name: "GDPR" },
  { id: "hipaa", name: "HIPAA" },
];

export default function CompliancePage() {
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState("");
  useEffect(() => { apiJson("/compliance/coverage").then(setData).catch((e) => setErr(e.message)); }, []);

  return (
    <div className="space-y-6">
      <PageHeader
        icon={FileCheck2}
        title="Compliance"
        description="How CAGIS controls map to the frameworks you report against — with live evidence from your fleet."
      />
      {err && <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{err}</div>}
      {!data && !err && <div className="text-sm text-muted-foreground">Loading coverage…</div>}

      {data && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {data.frameworks.map((f: any) => (
              <Card key={f.id}>
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">{f.name}</CardTitle>
                  <CardDescription className="text-xs">{f.full}</CardDescription>
                </CardHeader>
                <CardContent>
                  <div className="font-display text-3xl font-bold tabular-nums">
                    {f.mappedClauses}<span className="text-sm font-normal text-muted-foreground"> clauses mapped</span>
                  </div>
                  <div className="mt-1 text-sm text-muted-foreground">{f.clausesWithEvidence} backed by live evidence</div>
                </CardContent>
              </Card>
            ))}
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Control coverage</CardTitle>
              <CardDescription>Each CAGIS control, the framework clauses it supports, and the live evidence it produces in your org.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {data.controls.map((c: any) => (
                <div key={c.id} className="rounded-xl border border-border p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2 font-semibold">
                        {c.control}
                        {c.active ? <Badge variant="success">active</Badge> : <Badge>no evidence yet</Badge>}
                      </div>
                      <p className="mt-1 text-sm text-muted-foreground">{c.description}</p>
                      <p className="mt-1 text-xs text-muted-foreground">Evidence: {c.evidence}</p>
                    </div>
                    <Link href={c.link} className="inline-flex shrink-0 items-center gap-1 text-sm font-medium text-primary hover:underline" title="View evidence">
                      <span className="tabular-nums">{Number(c.evidenceCount).toLocaleString()}</span> <ArrowUpRight className="h-3.5 w-3.5" />
                    </Link>
                  </div>
                  <div className="mt-3 grid gap-2 sm:grid-cols-4">
                    {FW.map((fw) => (
                      <div key={fw.id}>
                        <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{fw.name}</div>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {(c.frameworks[fw.id] || []).length
                            ? c.frameworks[fw.id].map((x: string) => <span key={x} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{x}</span>)
                            : <span className="text-[11px] text-muted-foreground">—</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>

          <p className="text-xs text-muted-foreground">
            A crosswalk that supports your evidence and reporting — not a certification. Generated {new Date(data.generatedAt).toLocaleString()}.
          </p>
        </>
      )}
    </div>
  );
}
