"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { PageHeader } from "@/components/ui/page-header";
import { RefreshCw, ChevronLeft, ChevronRight, ArrowLeft, FileSearch, Building2, MessagesSquare, List } from "lucide-react";

type Policy = { mode: string; form: string; retentionDays: number };
type Cowork = { enabled: boolean; retentionDays: number; captureLocal: boolean };
type Facets = { employees: string[]; surfaces: string[] };
type Data = { rows: any[]; total: number; page: number; pageSize: number; facets: Facets };
type SessionRow = { sessionId: string; turns: number; firstTs: string; lastTs: string; employee: string };
type Sessions = { rows: SessionRow[]; total: number; page: number; pageSize: number };
type Org = { id: string; name: string };
const EMPTY: Data = { rows: [], total: 0, page: 1, pageSize: 25, facets: { employees: [], surfaces: [] } };
const EMPTY_S: Sessions = { rows: [], total: 0, page: 1, pageSize: 25 };
const EMPTY_F = { from: "", to: "", employee: "", surface: "" };
// A prompt/response surface reads as one side of the conversation.
const turnRole = (surface?: string) => (String(surface || "").includes("response") ? "assistant" : "user");

export default function ForensicBodiesPage() {
  const [data, setData] = useState<Data>(EMPTY);
  const [sessions, setSessions] = useState<Sessions>(EMPTY_S);
  const [view, setView] = useState<"turns" | "sessions">("turns");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [f, setF] = useState(EMPTY_F);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<any>(null);
  const [body, setBody] = useState<any>(null);
  const [bodyLoading, setBodyLoading] = useState(false);
  // Session thread (grouped conversation) — one session's turns, oldest→newest.
  const [sessSel, setSessSel] = useState<SessionRow | null>(null);
  const [thread, setThread] = useState<any>(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [cowork, setCowork] = useState<Cowork | null>(null);
  const [savingCowork, setSavingCowork] = useState(false);
  // A super-admin has no org of their own, so forensics (policy + bodies) is scoped to a chosen tenant.
  // A tenant-admin's org comes from their token → no picker, no `org` param.
  const [role, setRole] = useState<string>("");
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [orgId, setOrgId] = useState<string>("");
  const superMode = role === "super_admin";
  const ready = !superMode || !!orgId;                       // gate every org-scoped call until a tenant is chosen
  const orgParam = superMode && orgId ? orgId : "";          // "" → omit (tenant-admin derives org from the token)
  const withOrg = (path: string) => (orgParam ? `${path}${path.includes("?") ? "&" : "?"}org=${encodeURIComponent(orgParam)}` : path);

  function load() {
    if (!ready) { setLoading(false); return; }               // super-admin hasn't picked a tenant yet
    setLoading(true); setErr("");
    const qs = new URLSearchParams({ page: String(page), pageSize: "25" });
    if (f.from) qs.set("from", new Date(f.from + "T00:00:00").toISOString());
    if (f.to) qs.set("to", new Date(f.to + "T23:59:59.999").toISOString());
    if (f.employee) qs.set("employee", f.employee);
    if (orgParam) qs.set("org", orgParam);
    if (view === "sessions") {
      apiJson<Sessions>(`/audit-bodies/sessions?${qs.toString()}`).then((d) => setSessions({ ...EMPTY_S, ...d })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
    } else {
      if (f.surface) qs.set("surface", f.surface);
      apiJson<Data>(`/audit-bodies?${qs.toString()}`).then((d) => setData({ ...EMPTY, ...d })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
    }
  }
  // Who am I? Drives whether a tenant must be chosen. Super-admins also load the org list for the picker.
  useEffect(() => {
    apiJson<{ role?: string }>("/auth/me")
      .then((me) => {
        setRole(me.role || "");
        if (me.role === "super_admin") apiJson<Org[]>("/orgs").then((os) => setOrgs((os || []).map((o) => ({ id: o.id, name: o.name })))).catch(() => {});
      })
      .catch(() => {});
  }, []);
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [page, f, orgId, ready, view]);
  // Capture/retention policy — scoped to the chosen tenant for a super-admin. Surface the error instead of
  // swallowing it: before, a failed load silently hid the whole Capture control (the super-admin's exact bug).
  useEffect(() => {
    if (!ready) { setPolicy(null); setCowork(null); return; }
    apiJson<Policy>(withOrg("/forensics/policy")).then(setPolicy).catch((e) => { setPolicy(null); setErr(e?.message || "couldn't load the capture policy"); });
    apiJson<Cowork>(withOrg("/cowork/policy")).then(setCowork).catch(() => setCowork(null));
    /* eslint-disable-next-line */
  }, [orgId, ready]);

  async function saveCowork(patch: Partial<Cowork>) {
    setSavingCowork(true);
    try { setCowork(await apiJson<Cowork>("/cowork/policy", { method: "PUT", body: JSON.stringify({ ...patch, ...(orgParam ? { org: orgParam } : {}) }) })); }
    catch (e: any) { setErr(e.message); } finally { setSavingCowork(false); }
  }

  async function savePolicy(patch: Partial<Policy>) {
    setSavingPolicy(true);
    try { setPolicy(await apiJson<Policy>("/forensics/policy", { method: "PUT", body: JSON.stringify({ ...patch, ...(orgParam ? { org: orgParam } : {}) }) })); }
    catch (e: any) { setErr(e.message); } finally { setSavingPolicy(false); }
  }
  function set(k: string, v: string) { setPage(1); setF((p) => ({ ...p, [k]: v })); }
  function switchView(v: "turns" | "sessions") { setPage(1); setView(v); }
  async function openRow(r: any) {
    setSelected(r); setBody(null); setBodyLoading(true);
    try { setBody(await apiJson(withOrg(`/audit-bodies/${r.id}`))); } catch (e: any) { setBody({ body: `(error: ${e.message})` }); } finally { setBodyLoading(false); }
  }
  async function openSession(s: SessionRow) {
    setSessSel(s); setThread(null); setThreadLoading(true);
    // bodies=1 → the whole conversation decrypted inline, so it reads as a chat without clicking each turn.
    try { setThread(await apiJson(withOrg(`/audit-bodies/session/${encodeURIComponent(s.sessionId)}?bodies=1`))); }
    catch (e: any) { setThread({ turns: [], error: e.message }); } finally { setThreadLoading(false); }
  }
  const hasFilters = Object.values(f).some(Boolean);
  const total = view === "sessions" ? sessions.total : data.total;
  const pageSize = view === "sessions" ? sessions.pageSize : data.pageSize;
  const curPage = view === "sessions" ? sessions.page : data.page;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const needsTenant = superMode && !orgId; // pick-a-tenant gate
  // Employee options: union of the flat-list facets and the sessions currently shown, so the filter works in either view.
  const employeeOpts = Array.from(new Set([...(data.facets.employees || []), ...sessions.rows.map((s) => s.employee)])).filter(Boolean).sort();

  return (
    <div className="space-y-6">
      <Link href="/dashboard/dlp" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft className="h-3.5 w-3.5" /> PII / DLP</Link>
      <PageHeader
        icon={FileSearch}
        title="Forensic review"
        description={<>Flagged LLM bodies, retained redacted &amp; encrypted — secrets are tokenized, PII masked. No live secrets are stored.</>}
        actions={
          <div className="flex items-end gap-2">
            {superMode && (
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">Tenant
                <Select aria-label="Tenant" value={orgId} onChange={(e) => { setPage(1); setOrgId(e.target.value); }} className="h-9 w-52">
                  <option value="">Select…</option>
                  {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </Select>
              </label>
            )}
            <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
          </div>
        }
      />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {needsTenant ? (
        <Card><CardContent className="px-6 py-10">
          <div className="mx-auto max-w-xl space-y-3 text-center">
            <div className="flex items-center justify-center gap-2 font-medium"><Building2 className="h-4 w-4 text-muted-foreground" /> Select a tenant to review its forensic bodies</div>
            <p className="text-sm text-muted-foreground">Forensic capture and retention are per-organization. Choose a tenant in the <b>Tenant</b> picker above to view its retained bodies and set its Capture mode (Flagged / All).</p>
          </div>
        </CardContent></Card>
      ) : (
        <>
          {policy && (
            <Card><CardContent className="py-4 flex flex-wrap items-end gap-4">
              <div className="space-y-1">
                <div className="text-sm font-medium">Retention policy</div>
                <p className="text-xs text-muted-foreground max-w-xl">
                  <b>Flagged</b> keeps only bodies with a detected secret/PII. <b>All</b> keeps every prompt/response.
                  Requires employees on <b>audit + forensics</b> with OTEL raw bodies flowing (otherwise nothing arrives to retain).
                </p>
              </div>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">Capture
                <Select aria-label="Capture" value={policy.mode} disabled={savingPolicy} onChange={(e) => savePolicy({ mode: e.target.value })} className="h-9 w-[160px]">
                  <option value="flagged">Flagged only</option>
                  <option value="all">All bodies</option>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">Retention (days)
                <Input type="number" min={1} max={365} defaultValue={policy.retentionDays} disabled={savingPolicy}
                  onBlur={(e) => { const v = Number(e.target.value); if (v && v !== policy.retentionDays) savePolicy({ retentionDays: v }); }} className="h-9 w-[120px]" />
              </label>
              {policy.mode === "all" && <span className="text-xs text-amber-700 self-center">Storing every body — higher volume.</span>}
            </CardContent></Card>
          )}

          {/* Cowork transcript capture (Anthropic Compliance API). OFF by default. Per-user capture is
              governed by the Hosted AI toggle on the Team page — turning it off for someone (e.g. the CEO)
              excludes them entirely (never fetched for cloud sessions, dropped before store for desktop). */}
          {cowork && (
            <Card><CardContent className="py-4 flex flex-wrap items-end gap-4">
              <div className="space-y-1">
                <div className="text-sm font-medium">Cowork transcript capture</div>
                <p className="text-xs text-muted-foreground max-w-xl">
                  Retain redacted <b>Claude Cowork</b> session transcripts via the Compliance API (Enterprise; add the
                  <b> Cowork transcripts</b> connector, then Sync). Per-user exclusion uses the <b>Hosted AI</b> toggle on the
                  <b> Team</b> page — turn it off for someone (e.g. the CEO) and they are never captured. Cloud (remote)
                  Cowork is always covered when enabled; <b>desktop (local)</b> Cowork requires the toggle below.
                </p>
              </div>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">Capture
                <Select aria-label="Cowork capture" value={cowork.enabled ? "on" : "off"} disabled={savingCowork} onChange={(e) => saveCowork({ enabled: e.target.value === "on" })} className="h-9 w-[140px]">
                  <option value="off">Off</option>
                  <option value="on">On</option>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">Desktop (local)
                <Select aria-label="Cowork capture local" value={cowork.captureLocal ? "on" : "off"} disabled={savingCowork || !cowork.enabled} onChange={(e) => saveCowork({ captureLocal: e.target.value === "on" })} className="h-9 w-[140px]">
                  <option value="off">Off</option>
                  <option value="on">On</option>
                </Select>
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">Retention (days)
                <Input type="number" min={1} max={365} value={cowork.retentionDays} disabled={savingCowork || !cowork.enabled}
                  onChange={(e) => setCowork({ ...cowork, retentionDays: Number(e.target.value) })}
                  onBlur={(e) => { const v = Number(e.target.value); if (v && v !== cowork.retentionDays) saveCowork({ retentionDays: v }); }} className="h-9 w-[120px]" />
              </label>
              {cowork.enabled && <span className="text-xs text-amber-700 self-center">Storing conversation content — redacted + encrypted; sensitive.</span>}
            </CardContent></Card>
          )}

          {/* View toggle — flat turns vs. conversations grouped by session. */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-lg border bg-secondary/40 p-0.5">
              <button aria-pressed={view === "sessions"} onClick={() => switchView("sessions")}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${view === "sessions" ? "bg-background shadow-sm text-foreground" : "text-muted-foreground hover:text-foreground"}`}>
                <MessagesSquare className="h-4 w-4" /> Sessions
              </button>
              <button aria-pressed={view === "turns"} onClick={() => switchView("turns")}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${view === "turns" ? "bg-background shadow-sm text-foreground" : "text-muted-foreground hover:text-foreground"}`}>
                <List className="h-4 w-4" /> All turns
              </button>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">From
                <Input type="date" value={f.from} onChange={(e) => set("from", e.target.value)} className="h-9 w-[150px]" />
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">To
                <Input type="date" value={f.to} onChange={(e) => set("to", e.target.value)} className="h-9 w-[150px]" />
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">Employee
                <Select value={f.employee} onChange={(e) => set("employee", e.target.value)} className="h-9 w-[160px]"><option value="">All</option>{employeeOpts.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
              </label>
              {view === "turns" && (
                <label className="flex flex-col gap-1 text-xs text-muted-foreground">Surface
                  <Select value={f.surface} onChange={(e) => set("surface", e.target.value)} className="h-9 w-[160px]"><option value="">All</option>{data.facets.surfaces.map((x) => <option key={x} value={x}>{x}</option>)}</Select>
                </label>
              )}
              {hasFilters && <Button variant="ghost" size="sm" onClick={() => { setPage(1); setF(EMPTY_F); }}>Clear</Button>}
            </div>
          </div>

          <Card>
            <CardContent className="p-0">
              {loading ? (
                <div className="p-6 text-sm text-muted-foreground">Loading…</div>
              ) : view === "turns" && data.rows.length === 0 && !hasFilters ? (
                <div className="px-6 py-10">
                  <div className="mx-auto max-w-xl space-y-4">
                    <div className="flex items-center gap-2 font-medium"><FileSearch className="h-4 w-4 text-muted-foreground" /> No forensic bodies retained yet</div>
                    <p className="text-sm text-muted-foreground">Forensic review stores <b>redacted, encrypted</b> copies of flagged LLM prompts/responses (secrets tokenized, PII masked). It stays empty until all three are true:</p>
                    <ol className="space-y-2 text-sm">
                      <li><span className="font-medium">1. Forensics + Audit capabilities on</span> for the employees you want captured — set per user under <Link href="/dashboard/team" className="text-primary hover:underline">People</Link> (both default on).</li>
                      <li><span className="font-medium">2. Raw LLM bodies reach CAGIS</span> — agents must export OTLP raw bodies (<code className="rounded bg-secondary px-1 text-xs">OTEL_LOG_RAW_API_BODIES=1</code>), which the CAGIS plugin&apos;s telemetry sets up on install. Without it there is nothing to retain.</li>
                      <li><span className="font-medium">3. A detection fires</span> (secret/PII) while Capture is <b>Flagged</b> — or set Capture to <b>All bodies</b> above to retain every body (higher volume).</li>
                    </ol>
                    <p className="text-xs text-muted-foreground">Quickest way to confirm it works: set Capture to <b>All bodies</b> above, restart Claude Code (so it picks up the telemetry the plugin configured on install), run one agent session, then Refresh. No LLM gateway or routing required — bodies flow straight from the agent via OTLP.</p>
                  </div>
                </div>
              ) : view === "sessions" ? (
                <Table>
                  <THead><TR className="border-b"><TH>Last activity</TH><TH>Employee</TH><TH>Turns</TH><TH>Session</TH><TH></TH></TR></THead>
                  <TBody>
                    {sessions.rows.map((s) => (
                      <TR key={s.sessionId} onClick={() => openSession(s)} className="cursor-pointer hover:bg-secondary/50">
                        <TD className="text-muted-foreground whitespace-nowrap">{new Date(s.lastTs).toLocaleString()}</TD>
                        <TD>{s.employee || "—"}</TD>
                        <TD><Badge variant="muted">{s.turns} turn{s.turns === 1 ? "" : "s"}</Badge></TD>
                        <TD className="font-mono text-xs text-muted-foreground">{s.sessionId.length > 28 ? s.sessionId.slice(0, 28) + "…" : s.sessionId}</TD>
                        <TD className="text-right text-xs text-muted-foreground">open →</TD>
                      </TR>
                    ))}
                    {sessions.rows.length === 0 && <TR><TD colSpan={5} className="text-center text-muted-foreground py-8">No conversations {hasFilters ? "match these filters" : "captured yet"}.</TD></TR>}
                  </TBody>
                </Table>
              ) : (
                <Table>
                  <THead><TR className="border-b"><TH>When</TH><TH>Employee</TH><TH>Surface</TH><TH>Detections</TH><TH>Form</TH><TH></TH></TR></THead>
                  <TBody>
                    {data.rows.map((r) => (
                      <TR key={r.id} onClick={() => openRow(r)} className="cursor-pointer hover:bg-secondary/50">
                        <TD className="text-muted-foreground whitespace-nowrap">{new Date(r.ts).toLocaleString()}</TD>
                        <TD>{r.userEmail || "—"}</TD>
                        <TD className="text-muted-foreground">{r.surface || "—"}</TD>
                        <TD>
                          <span className="flex flex-wrap gap-1">
                            {(r.detections || []).map((d: any, i: number) => (
                              <Badge key={i} variant={d.category === "secret" ? "destructive" : "muted"}>{d.detector}{d.count > 1 ? ` ×${d.count}` : ""}</Badge>
                            ))}
                          </span>
                        </TD>
                        <TD><Badge variant="primary">{r.form || "redacted"}</Badge></TD>
                        <TD className="text-right text-xs text-muted-foreground">view →</TD>
                      </TR>
                    ))}
                    {data.rows.length === 0 && <TR><TD colSpan={6} className="text-center text-muted-foreground py-8">No bodies match these filters.</TD></TR>}
                  </TBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <div className="flex items-center justify-between text-sm text-muted-foreground">
            <span>{total} {view === "sessions" ? `conversation${total === 1 ? "" : "s"}` : `body${total === 1 ? "" : "ies"}`}</span>
            <span className="flex items-center gap-3">
              <Button variant="outline" size="sm" disabled={curPage <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}><ChevronLeft className="h-4 w-4" /> Prev</Button>
              Page {curPage} / {totalPages}
              <Button variant="outline" size="sm" disabled={curPage >= totalPages || loading} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight className="h-4 w-4" /></Button>
            </span>
          </div>
        </>
      )}

      {/* Session thread — the whole conversation, oldest→newest; click a turn to decrypt it. */}
      <Dialog open={!!sessSel} onClose={() => setSessSel(null)} title="Conversation"
        description={sessSel ? `${sessSel.turns} turn${sessSel.turns === 1 ? "" : "s"} · ${sessSel.employee || "—"}` : ""} className="max-w-2xl">
        {sessSel && (
          <div className="space-y-3">
            <div className="text-xs text-muted-foreground font-mono break-all">session {sessSel.sessionId}</div>
            {threadLoading ? (
              <div className="text-sm text-muted-foreground">Loading conversation…</div>
            ) : (thread?.turns || []).length === 0 ? (
              <div className="text-sm text-muted-foreground py-2">No turns retained for this session.</div>
            ) : (
              // Chat window — the whole conversation inline; user prompts right, assistant responses left.
              <div className="space-y-2.5 max-h-[62vh] overflow-auto pr-1">
                {(thread?.turns || []).map((r: any) => {
                  const mine = turnRole(r.surface) === "user";
                  return (
                    <div key={r.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                      <div className={`max-w-[82%] rounded-2xl border px-3.5 py-2 ${mine ? "bg-primary/10 border-primary/20" : "bg-secondary border-transparent"}`}>
                        <div className="mb-1 flex flex-wrap items-center gap-2">
                          <span className={`text-[11px] font-semibold uppercase tracking-wide ${mine ? "text-primary" : "text-muted-foreground"}`}>{mine ? "User" : "Assistant"}</span>
                          <span className="text-[11px] text-muted-foreground">{new Date(r.ts).toLocaleTimeString()}</span>
                          {(r.detections || []).map((d: any, i: number) => <Badge key={i} variant={d.category === "secret" ? "destructive" : "muted"}>{d.detector}</Badge>)}
                        </div>
                        <div className="whitespace-pre-wrap break-words text-sm">{r.body || <span className="italic text-muted-foreground">(no content retained)</span>}</div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            <p className="text-xs text-muted-foreground">Redacted — secrets tokenized, PII masked. Real values are recoverable only on the employee&apos;s machine via <code>cagis reveal</code>.</p>
          </div>
        )}
      </Dialog>

      <Dialog open={!!selected} onClose={() => setSelected(null)} title="Retained body" description={selected ? `${selected.surface} · ${new Date(selected.ts).toLocaleString()}` : ""} className="max-w-2xl">
        {selected && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div><div className="text-xs text-muted-foreground">Employee</div>{selected.userEmail || "—"}</div>
              <div><div className="text-xs text-muted-foreground">Form</div><Badge variant="primary">{selected.form || "redacted"}</Badge></div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground mb-1">Body (redacted — secrets tokenized, PII masked)</div>
              <div className="rounded-md border bg-secondary px-3 py-2 text-xs font-mono whitespace-pre-wrap break-words max-h-80 overflow-auto">
                {bodyLoading ? "Decrypting…" : (body?.body || "—")}
              </div>
              <p className="text-xs text-muted-foreground mt-1">Real values are recoverable only on the employee's machine via <code>cagis reveal</code> — never stored server-side.</p>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
