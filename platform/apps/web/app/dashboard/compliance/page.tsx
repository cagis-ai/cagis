"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { PageHeader } from "@/components/ui/page-header";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { StatTile } from "@/components/ui/stat-tile";
import { Badge } from "@/components/ui/badge";
import { FileCheck2, ArrowUpRight } from "lucide-react";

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
          {/* Framework KPIs — clauses mapped per framework, with the share backed by live evidence as the track. */}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {data.frameworks.map((f: any) => (
              <StatTile
                key={f.id}
                label={f.name}
                icon={FileCheck2}
                value={<>{f.mappedClauses}<span className="text-sm font-normal text-muted-foreground"> clauses mapped</span></>}
                sub={<><span className="block text-muted-foreground">{f.full}</span>{f.clausesWithEvidence} backed by live evidence</>}
                tone={Number(f.clausesWithEvidence) > 0 ? "good" : "default"}
                track={Number(f.mappedClauses) ? Math.round((Number(f.clausesWithEvidence) / Number(f.mappedClauses)) * 100) : 0}
              />
            ))}
          </div>

          {/* Control coverage — one row per CAGIS control: its framework crosswalk and the live evidence it produces. */}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Control coverage</CardTitle>
              <CardDescription>Each CAGIS control, the framework clauses it supports, and the live evidence it produces in your org.</CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <THead>
                  <TR className="border-y bg-muted/30">
                    <TH>Control</TH>
                    <TH>Framework clauses</TH>
                    <TH className="text-right">Evidence</TH>
                  </TR>
                </THead>
                <TBody>
                  {data.controls.length === 0 && (
                    <TR>
                      <TD colSpan={3} className="py-10 text-center text-sm text-muted-foreground">No controls to show yet.</TD>
                    </TR>
                  )}
                  {data.controls.map((c: any) => (
                    <TR key={c.id} className="transition-colors hover:bg-muted/40">
                      <TD className="align-top">
                        <div className="flex items-center gap-2 font-semibold">
                          {c.control}
                          {c.active ? <Badge variant="success">active</Badge> : <Badge>no evidence yet</Badge>}
                        </div>
                        <p className="mt-1 max-w-md text-sm text-muted-foreground">{c.description}</p>
                        <p className="mt-1 text-xs text-muted-foreground">Evidence: {c.evidence}</p>
                      </TD>
                      <TD className="align-top">
                        <div className="flex flex-wrap gap-x-6 gap-y-2">
                          {data.frameworks
                            .filter((fw: any) => (c.frameworks[fw.id] || []).length)
                            .map((fw: any) => (
                              <div key={fw.id}>
                                <div className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{fw.name}</div>
                                <div className="mt-1 flex flex-wrap gap-1">
                                  {c.frameworks[fw.id].map((x: string) => <span key={x} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{x}</span>)}
                                </div>
                              </div>
                            ))}
                        </div>
                      </TD>
                      <TD className="align-top text-right">
                        <Link href={c.link} className="inline-flex shrink-0 items-center gap-1 text-sm font-medium text-primary hover:underline" title="View evidence">
                          <span className="tabular-nums">{Number(c.evidenceCount).toLocaleString()}</span> <ArrowUpRight className="h-3.5 w-3.5" />
                        </Link>
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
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
