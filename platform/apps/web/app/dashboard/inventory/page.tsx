"use client";
import { useEffect, useMemo, useState } from "react";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { StatTile } from "@/components/ui/stat-tile";
import { PageHeader } from "@/components/ui/page-header";
import { PageNav, type PageNavItem } from "@/components/ui/page-nav";
import { DrillDown, type DrillColumn } from "@/components/ui/drill-down";
import { RefreshCw, HardDrive, Boxes, ShieldAlert, Search, X, Laptop, Activity, ChevronRight } from "lucide-react";

const riskVariant = (r: string) => (r === "high" ? "destructive" : r === "medium" ? "warning" : "muted");
const TYPE_LABEL: Record<string, string> = { skill: "Skill", agent: "Agent", hook: "Hook", mcp_server: "MCP server", plugin: "Plugin", ai_app: "AI app" };
// Where a captured MCP server was resolved from (CAGIS inventory hook). user = ~/.claude.json top-level;
// project = ~/.claude.json projects[*] (per-repo `claude mcp add`); project-file = a checked-in .mcp.json;
// managed = ~/.claude/settings.json; desktop = Claude Desktop; plugin = a bundled plugin server.
const SCOPE_LABEL: Record<string, string> = { user: "User", project: "Project", "project-file": "Project file", managed: "Managed", desktop: "Desktop", plugin: "Plugin" };
const KIND_LABEL: Record<string, string> = { skill: "Skill", mcp: "Plugin/MCP", subagent: "Subagent" };
const nf = (n: any) => Number(n || 0).toLocaleString();
const dt = (v: any) => (v ? new Date(v).toLocaleDateString() : "—");

// Column specs for the usage drill-downs (the rows a usage cell expands to via <DrillDown>).
const USERS_OF_ASSET_COLS: DrillColumn[] = [
  { header: "User", cell: (r) => <span className="font-medium">{r.user}</span> },
  { header: "Runs", align: "right", cell: (r) => nf(r.invocations) },
  { header: "Last used", align: "right", cell: (r) => dt(r.lastUsed) },
];
const ASSETS_OF_USER_COLS: DrillColumn[] = [
  { header: "Kind", cell: (r) => <Badge variant="muted">{KIND_LABEL[r.kind] || r.kind}</Badge> },
  { header: "Name", cell: (r) => <span className="font-medium">{r.name}</span> },
  { header: "Runs", align: "right", cell: (r) => nf(r.invocations) },
  { header: "Last used", align: "right", cell: (r) => dt(r.lastUsed) },
];
// KPI-strip drill-downs work off the in-memory rollup (no fetch) — a distinct list of assets, or users.
const ASSET_LIST_COLS: DrillColumn[] = [
  { header: "Name", cell: (r) => <span className="font-medium">{r.name}</span> },
  { header: "Kind", cell: (r) => <Badge variant="muted">{KIND_LABEL[r.kind] || r.kind}</Badge> },
  { header: "Runs", align: "right", cell: (r) => nf(r.invocations) },
  { header: "Users", align: "right", cell: (r) => nf(r.users) },
];
const USER_LIST_COLS: DrillColumn[] = [
  { header: "User", cell: (r) => <span className="font-medium">{r.user}</span> },
  { header: "Runs", align: "right", cell: (r) => nf(r.invocations) },
  { header: "Distinct assets", align: "right", cell: (r) => nf(r.distinctAssets) },
];

export default function InventoryPage() {
  const [devices, setDevices] = useState<any[]>([]);
  const [assets, setAssets] = useState<any[]>([]);
  const [usage, setUsage] = useState<any>(null);
  const [usageDays, setUsageDays] = useState(30);
  const [usageUser, setUsageUser] = useState(""); // "" = all employees; otherwise a userId
  const [usageUsers, setUsageUsers] = useState<{ id: string; name: string }[]>([]); // filter options (from the unfiltered rollup)
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [type, setType] = useState("all");
  const [owner, setOwner] = useState(""); // "" = all employees; otherwise an ownerEmail
  const [risk, setRisk] = useState("all"); // all | low | medium | high
  const [source, setSource] = useState("all"); // all | a distinct asset source
  const [scope, setScope] = useState("all"); // all | an MCP-server scope (user/project/project-file/managed/desktop)
  const [device, setDevice] = useState("all"); // all | a deviceId
  const [q, setQ] = useState(""); // free-text name search
  const [showRemoved, setShowRemoved] = useState(false); // include reconciled-removed (uninstalled/disabled) assets
  const [tick, setTick] = useState(0);    // Refresh bumps this to re-fetch both inventory + usage
  const [drill, setDrill] = useState<any>(null); // active usage drill-down config, or null

  // Inventory (devices + assets) — independent of the usage window, so toggling the window never
  // reloads or flashes the asset table.
  function load() {
    setLoading(true);
    setErr("");
    Promise.all([apiJson("/inventory/devices"), apiJson("/inventory/assets")])
      .then(([d, a]) => { setDevices(d); setAssets(a); })
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [tick]);
  // Usage rollup — keyed on the window (+ Refresh). Latest-wins so a fast window toggle can't render a
  // stale window; best-effort (its own capability + fresh instrumentation) so it never fails the page.
  useEffect(() => {
    let ignore = false;
    const qs = `days=${usageDays}${usageUser ? `&user=${encodeURIComponent(usageUser)}` : ""}`;
    apiJson<any>(`/inventory/usage?${qs}`).then((u) => {
      if (ignore) return;
      setUsage(u);
      // Populate the user filter from the UNFILTERED response only, so narrowing to one user doesn't
      // collapse the dropdown to that single option.
      if (!usageUser) setUsageUsers((u?.byUser || []).filter((r: any) => r.userId).map((r: any) => ({ id: r.userId, name: r.user })));
    }).catch(() => { if (!ignore) setUsage(null); });
    return () => { ignore = true; };
  }, [usageDays, usageUser, tick]);
  const refresh = () => setTick((t) => t + 1);

  const hostById = useMemo(() => Object.fromEntries(devices.map((d) => [d.id, d.hostname])), [devices]);
  // Split installed (active) from reconciled-removed (removed_at set — a full snapshot no longer listed
  // it, i.e. uninstalled/disabled). All the primary views work off `active` so counts reflect what's
  // actually installed; removed assets are shown only via the "Show removed" toggle.
  const active = useMemo(() => assets.filter((a) => !a.removedAt), [assets]);
  const removed = useMemo(() => assets.filter((a) => a.removedAt), [assets]);
  // Distinct asset owners, labelled with the resolved name — populates the filter. Keyed on the
  // LOWER-CASED email (option value + `owner` state are lowercased): stored emails aren't normalized
  // to a single case, so the same person can appear with different casing across machines/over time.
  // Matching the backend's case-insensitive name resolution keeps one person as one dropdown entry.
  const owners = useMemo(() => {
    const m = new Map<string, string>(); // lowercased email → display label
    for (const a of active) {
      if (!a.ownerEmail) continue;
      const key = a.ownerEmail.toLowerCase();
      if (!m.has(key)) m.set(key, a.ownerName ? `${a.ownerName} (${a.ownerEmail})` : a.ownerEmail);
    }
    return [...m.entries()].sort((x, y) => x[1].localeCompare(y[1]));
  }, [active]);
  // Narrow to the selected employee first; the type tabs + table then work off that subset so their
  // counts stay consistent with the active employee filter. Compare case-insensitively (see above).
  const byOwner = useMemo(() => (owner ? active.filter((a) => a.ownerEmail?.toLowerCase() === owner) : active), [active, owner]);
  // If the selected employee disappears after a refresh (e.g. their assets aged out of the fetched
  // window, or the last one was removed), reset the filter so the dropdown, counts, and table don't
  // silently desync. Self-terminating: once owner is cleared the guard is false.
  useEffect(() => {
    if (owner && !owners.some(([email]) => email === owner)) { setOwner(""); setType("all"); }
  }, [owners, owner]);
  // Distinct source + device options for the filter dropdowns (scoped to the owner-filtered set).
  const sources = useMemo(() => [...new Set(byOwner.map((a) => a.source).filter(Boolean))].sort() as string[], [byOwner]);
  // Distinct MCP-server scopes present — populates the scope filter (shown only when scoped MCP servers
  // exist). This is what lets a security owner isolate the per-repo connectors from the user-level ones.
  const scopes = useMemo(() => [...new Set(byOwner.filter((a) => a.type === "mcp_server").map((a) => a.meta?.scope).filter(Boolean))].sort() as string[], [byOwner]);
  const deviceOpts = useMemo(() => {
    const ids = [...new Set(byOwner.map((a) => a.deviceId).filter(Boolean))] as string[];
    return ids.map((id) => [id, hostById[id] || id] as [string, string]).sort((x, y) => x[1].localeCompare(y[1]));
  }, [byOwner, hostById]);
  // Additional (non-type) filters — risk / source / device / name search — kept separate from the type
  // tabs so the tab counts reflect these narrowings and stay consistent with the table.
  const needle = q.trim().toLowerCase();
  const matchExtra = (a: any) =>
    (risk === "all" || (a.riskLevel || "low") === risk) &&
    (source === "all" || a.source === source) &&
    (scope === "all" || a.meta?.scope === scope) &&
    (device === "all" || a.deviceId === device) &&
    (!needle || String(a.name || "").toLowerCase().includes(needle));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const filtered = useMemo(() => byOwner.filter(matchExtra), [byOwner, risk, source, scope, device, needle]);
  const types = useMemo(() => {
    const c: Record<string, number> = {};
    for (const a of filtered) c[a.type] = (c[a.type] || 0) + 1;
    return c;
  }, [filtered]);
  const attention = active.filter((a) => a.riskLevel === "medium" || a.riskLevel === "high").length;
  const base = type === "all" ? filtered : filtered.filter((a) => a.type === type);
  // Removed rows matching the current filters, appended only when "Show removed" is on.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const removedShown = useMemo(() => (showRemoved ? removed.filter((a) => (!owner || a.ownerEmail?.toLowerCase() === owner) && matchExtra(a) && (type === "all" || a.type === type)) : []), [showRemoved, removed, owner, type, risk, source, scope, device, needle]);
  const shown = [...base, ...removedShown];
  const clearFilters = () => { setOwner(""); setType("all"); setRisk("all"); setSource("all"); setScope("all"); setDevice("all"); setQ(""); };
  const activeFilters = (owner ? 1 : 0) + (risk !== "all" ? 1 : 0) + (source !== "all" ? 1 : 0) + (scope !== "all" ? 1 : 0) + (device !== "all" ? 1 : 0) + (needle ? 1 : 0);
  const shownDevices = owner ? devices.filter((d) => d.userEmail?.toLowerCase() === owner) : devices;

  const assetTypes = useMemo(() => new Set(active.map((a) => a.type)).size, [active]);

  // Usage query string reused for the drill-down paths, so a drill respects the active window + employee.
  const usageQs = `days=${usageDays}${usageUser ? `&user=${encodeURIComponent(usageUser)}` : ""}`;
  const winLabel = `in the last ${usageDays} days`;
  const navItems: PageNavItem[] = [
    { id: "assets", label: "Assets" },
    { id: "usage", label: "Skill & plugin usage" },
    ...(devices.length > 0 ? [{ id: "devices", label: "Devices" }] : []),
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        icon={Boxes}
        title="Inventory"
        description="Every AI agent, skill, hook, MCP server and plugin reported across your org's machines."
        actions={<Button variant="outline" size="sm" onClick={refresh}><RefreshCw className="h-4 w-4" /> Refresh</Button>}
      />

      <PageNav items={navItems} />

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      {/* KPIs — the three numbers a security owner checks first. */}
      <div className="grid gap-4 sm:grid-cols-3">
        <StatTile label="Devices" icon={HardDrive} value={devices.length} sub={`${devices.length === 1 ? "machine" : "machines"} reporting`} />
        <StatTile label="AI assets" icon={Boxes} value={active.length} sub={`${assetTypes} ${assetTypes === 1 ? "type" : "types"} installed`} />
        <StatTile label="Need attention" icon={ShieldAlert} value={attention} tone={attention > 0 ? "warn" : "good"} sub={attention > 0 ? "medium + high risk" : "all clear"} />
      </div>

      {/* Assets — the filter toolbar + type tabs live INSIDE the card, directly above the table they scope,
          so the controls and their result read as one unit instead of floating above a separate table. */}
      <Card id="assets" className="scroll-mt-24">
        <CardHeader className="gap-4">
          <div>
            <CardTitle className="text-base">Assets</CardTitle>
            <CardDescription>AI agents, skills, hooks, MCP servers and plugins installed across your machines.</CardDescription>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-[200px] flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">Search
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name…" className="h-9 pl-8" />
              </div>
            </label>
            {owners.length > 0 && (
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Employee
                <Select value={owner} onChange={(e) => { setOwner(e.target.value); setType("all"); }} className="h-9 w-[190px]">
                  <option value="">All employees</option>
                  {owners.map(([email, label]) => <option key={email} value={email}>{label}</option>)}
                </Select>
              </label>
            )}
            <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Risk
              <Select value={risk} onChange={(e) => setRisk(e.target.value)} className="h-9 w-[120px]">
                {["all", "high", "medium", "low"].map((r) => <option key={r} value={r}>{r === "all" ? "All risk" : r}</option>)}
              </Select>
            </label>
            {sources.length > 1 && (
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Source
                <Select value={source} onChange={(e) => setSource(e.target.value)} className="h-9 w-[140px]">
                  <option value="all">All sources</option>
                  {sources.map((s) => <option key={s} value={s}>{s}</option>)}
                </Select>
              </label>
            )}
            {scopes.length > 0 && (
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">MCP scope
                <Select value={scope} onChange={(e) => setScope(e.target.value)} aria-label="MCP scope" className="h-9 w-[150px]">
                  <option value="all">All scopes</option>
                  {scopes.map((s) => <option key={s} value={s}>{SCOPE_LABEL[s] || s}</option>)}
                </Select>
              </label>
            )}
            {deviceOpts.length > 1 && (
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">Device
                <Select value={device} onChange={(e) => setDevice(e.target.value)} className="h-9 w-[160px]">
                  <option value="all">All devices</option>
                  {deviceOpts.map(([id, host]) => <option key={id} value={id}>{host}</option>)}
                </Select>
              </label>
            )}
            {activeFilters > 0 && <Button variant="ghost" size="sm" onClick={clearFilters} className="h-9"><X className="h-4 w-4" /> Clear ({activeFilters})</Button>}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
            <div className="flex w-fit flex-wrap gap-1">
              {[["all", "All"], ...Object.keys(types).sort().map((t) => [t, TYPE_LABEL[t] || t])].map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setType(key)}
                  className={cn(
                    "rounded-full px-3 py-1 text-sm font-medium transition-colors",
                    type === key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary",
                  )}
                >
                  {label} <span className={cn("ml-0.5 tabular-nums", type === key ? "opacity-80" : "opacity-50")}>{key === "all" ? filtered.length : types[key] || 0}</span>
                </button>
              ))}
            </div>
            {removed.length > 0 && (
              <button
                onClick={() => setShowRemoved((v) => !v)}
                className={cn("rounded-full border px-3 py-1 text-sm font-medium transition-colors", showRemoved ? "bg-secondary text-foreground" : "text-muted-foreground hover:bg-secondary")}
              >
                {showRemoved ? "Hide" : "Show"} removed <span className="opacity-60">{removed.length}</span>
              </button>
            )}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-y bg-muted/30"><TH>Type</TH><TH>Name</TH><TH>Owner</TH><TH>Risk</TH><TH>Source</TH><TH>Device</TH><TH className="text-right">Last seen</TH></TR></THead>
              <TBody>
                {shown.map((a) => (
                  <TR key={a.id} className={cn("transition-colors hover:bg-muted/40", a.removedAt && "opacity-55")}>
                    <TD><Badge variant="muted">{TYPE_LABEL[a.type] || a.type}</Badge></TD>
                    <TD className="font-medium">{a.name}{a.meta?.plugin && <span className="ml-1 text-xs font-normal text-muted-foreground">via {a.meta.plugin}</span>}{a.type === "mcp_server" && a.meta?.scope && <Badge variant="outline" className="ml-1.5 align-middle font-normal" title="Where this MCP server is configured">{SCOPE_LABEL[a.meta.scope] || a.meta.scope}</Badge>}{a.removedAt && <Badge variant="muted" className="ml-1.5 align-middle">Removed</Badge>}</TD>
                    <TD className="max-w-[180px] truncate text-muted-foreground" title={a.ownerEmail || a.ownerName || ""}>{a.ownerName || a.ownerEmail || "—"}</TD>
                    <TD><Badge variant={riskVariant(a.riskLevel)}>{a.riskLevel || "low"}</Badge></TD>
                    <TD className="text-muted-foreground">{a.source || "—"}</TD>
                    <TD className="text-muted-foreground">{hostById[a.deviceId] || "—"}</TD>
                    <TD className="whitespace-nowrap text-right text-muted-foreground">{a.lastSeenAt ? new Date(a.lastSeenAt).toLocaleDateString() : "—"}</TD>
                  </TR>
                ))}
                {shown.length === 0 && (
                  <TR><TD colSpan={7} className="py-12 text-center text-sm text-muted-foreground">
                    {assets.length === 0
                      ? "No assets yet. Install the CAGIS plugin on a machine — it reports inventory on each session start."
                      : "No assets match the current filter."}
                  </TD></TR>
                )}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* First-party skill / plugin / subagent usage — captured by the CAGIS hook on any plan (no
          Enterprise Analytics dependency). Shows per-asset + per-user rollups and the inventory gaps. */}
      <Card id="usage" className="scroll-mt-24">
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle className="text-base flex items-center gap-2"><Activity className="h-4 w-4 text-muted-foreground" /> Skill &amp; plugin usage</CardTitle>
              <CardDescription>Who runs what, and how often — captured first-party by the CAGIS hook.</CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <Select value={usageUser} onChange={(e) => setUsageUser(e.target.value)} className="h-8 w-[170px]" aria-label="Filter usage by employee">
                <option value="">All employees</option>
                {usageUsers.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </Select>
              <Select value={String(usageDays)} onChange={(e) => setUsageDays(Number(e.target.value))} className="h-8 w-[130px]">
                {[7, 30, 90].map((d) => <option key={d} value={d}>Last {d} days</option>)}
              </Select>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          {!usage || (usage.totals?.events ?? 0) === 0 ? (
            usageUser ? (
              <p className="text-sm text-muted-foreground">No skill/plugin usage recorded for this employee in this window.</p>
            ) : (
              <p className="text-sm text-muted-foreground">
                No skill/plugin usage recorded yet in this window. Usage is captured first-party by the CAGIS plugin
                (PostToolUse hook) — it needs the <b>inventory</b> capability enabled and an updated plugin on the machines.
              </p>
            )
          ) : (
            <>
              {/* KPI strip — hairline-separated cells so the five metrics read as one banded unit. Each
                  cell is a drill-down: it expands to the distinct list behind the count (no fetch — off
                  the in-memory rollup). Cells with a zero count stay inert. */}
              <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-5">
                {([
                  { label: "Invocations", v: usage.totals.events, cfg: { title: "All usage", description: `Every skill, plugin & subagent run ${winLabel}`, rows: usage.byAsset || [], columns: ASSET_LIST_COLS } },
                  { label: "Skills", v: usage.totals.skills, cfg: { title: "Skills used", description: `Distinct skills run ${winLabel}`, rows: (usage.byAsset || []).filter((a: any) => a.kind === "skill"), columns: ASSET_LIST_COLS } },
                  { label: "Plugins / MCP", v: usage.totals.mcp, cfg: { title: "Plugins / MCP used", description: `Distinct plugins / MCP servers run ${winLabel}`, rows: (usage.byAsset || []).filter((a: any) => a.kind === "mcp"), columns: ASSET_LIST_COLS } },
                  { label: "Subagents", v: usage.totals.subagents, cfg: { title: "Subagents used", description: `Distinct subagents run ${winLabel}`, rows: (usage.byAsset || []).filter((a: any) => a.kind === "subagent"), columns: ASSET_LIST_COLS } },
                  { label: "Active users", v: usage.totals.activeUsers, cfg: { title: "Active users", description: `Employees who ran a skill / plugin ${winLabel}`, rows: usage.byUser || [], columns: USER_LIST_COLS } },
                ]).map(({ label, v, cfg }) =>
                  Number(v) > 0 ? (
                    <button key={label} type="button" onClick={() => setDrill(cfg)}
                      className="group bg-card px-4 py-3 text-left transition-colors hover:bg-secondary/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40">
                      <div className="text-xl font-bold tabular-nums">{nf(v)}</div>
                      <div className="flex items-center gap-0.5 text-xs text-muted-foreground">{label}<ChevronRight className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-70" /></div>
                    </button>
                  ) : (
                    <div key={label} className="bg-card px-4 py-3">
                      <div className="text-xl font-bold tabular-nums">{nf(v)}</div>
                      <div className="text-xs text-muted-foreground">{label}</div>
                    </div>
                  ),
                )}
              </div>
              <div className="grid gap-6 lg:grid-cols-[1.35fr_1fr]">
                <div className="min-w-0 space-y-2">
                  <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Top skills / plugins / subagents</div>
                  <div className="text-[11px] text-muted-foreground">Click a row to see who runs it.</div>
                  <Table>
                    <THead><TR className="border-b"><TH>Kind</TH><TH>Name</TH><TH className="text-right">Runs</TH><TH className="text-right">Users</TH><TH className="text-right">Last used</TH><TH className="w-6" /></TR></THead>
                    <TBody>
                      {(usage.byAsset || []).slice(0, 12).map((r: any, i: number) => (
                        <TR key={i} role="button" tabIndex={0}
                          onClick={() => setDrill({ title: `Who runs ${r.name}`, description: `Employees who ran this ${(KIND_LABEL[r.kind] || r.kind).toLowerCase()} ${winLabel}`, path: `/inventory/usage/detail?kind=${encodeURIComponent(r.kind)}&name=${encodeURIComponent(r.name)}&${usageQs}`, columns: USERS_OF_ASSET_COLS, emptyText: "No attributed users for this asset in this window." })}
                          onKeyDown={(e: any) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); (e.currentTarget as HTMLElement).click(); } }}
                          className="group cursor-pointer transition-colors hover:bg-secondary/50">
                          <TD><Badge variant="muted">{KIND_LABEL[r.kind] || r.kind}</Badge></TD>
                          <TD className="max-w-[170px] truncate font-medium" title={r.name}>{r.name}</TD>
                          <TD className="text-right tabular-nums">{nf(r.invocations)}</TD>
                          <TD className="text-right tabular-nums font-medium text-foreground">{nf(r.users)}</TD>
                          <TD className="whitespace-nowrap text-right text-muted-foreground">{dt(r.lastUsed)}</TD>
                          <TD className="pr-2 text-right"><ChevronRight className="h-3.5 w-3.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-70" /></TD>
                        </TR>
                      ))}
                    </TBody>
                  </Table>
                </div>
                <div className="min-w-0 space-y-2">
                  <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">By user</div>
                  <div className="text-[11px] text-muted-foreground">Click a user to see everything they run.</div>
                  <Table>
                    <THead><TR className="border-b"><TH>User</TH><TH className="text-right">Runs</TH><TH className="text-right">Distinct</TH><TH>Top used</TH><TH className="w-6" /></TR></THead>
                    <TBody>
                      {(usage.byUser || []).slice(0, 12).map((r: any, i: number) => {
                        const clickable = !!r.userId;
                        return (
                        <TR key={i} {...(clickable ? { role: "button" as const, tabIndex: 0,
                          onClick: () => setDrill({ title: `${r.user}'s usage`, description: `Every skill / plugin / subagent ${r.user} ran ${winLabel}`, path: `/inventory/usage/detail?userId=${encodeURIComponent(r.userId)}&days=${usageDays}`, columns: ASSETS_OF_USER_COLS, emptyText: "No usage recorded for this employee in this window." }),
                          onKeyDown: (e: any) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); (e.currentTarget as HTMLElement).click(); } } } : {})}
                          className={cn("group", clickable && "cursor-pointer transition-colors hover:bg-secondary/50")}>
                          <TD className="font-medium">{r.user}</TD>
                          <TD className="text-right tabular-nums">{nf(r.invocations)}</TD>
                          <TD className="text-right tabular-nums">{nf(r.distinctAssets)}</TD>
                          <TD className="max-w-[200px] truncate text-muted-foreground" title={(r.topAssets || []).join(", ")}>{(r.topAssets || []).join(", ") || "—"}</TD>
                          <TD className="pr-2 text-right">{clickable && <ChevronRight className="h-3.5 w-3.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-70" />}</TD>
                        </TR>
                        );
                      })}
                    </TBody>
                  </Table>
                </div>
              </div>
              {!usageUser && ((usage.gaps?.installedNotUsed?.length ?? 0) > 0 || (usage.gaps?.usedNotInstalled?.length ?? 0) > 0) && (
                <div className="grid gap-3 text-xs md:grid-cols-2">
                  {usage.gaps.installedNotUsed?.length > 0 && (
                    <div className="rounded-lg border bg-secondary/40 px-3 py-2.5">
                      <span className="font-semibold text-foreground">{usage.gaps.installedNotUsed.length} installed, never used</span>
                      <span className="text-muted-foreground"> (reclaim candidates): {usage.gaps.installedNotUsed.slice(0, 8).map((g: any) => `${g.name}`).join(", ")}{usage.gaps.installedNotUsed.length > 8 ? " +more" : ""}.</span>
                    </div>
                  )}
                  {usage.gaps.usedNotInstalled?.length > 0 && (
                    <div className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2.5">
                      <span className="font-semibold text-amber-700">{usage.gaps.usedNotInstalled.length} used but not inventoried</span>
                      <span className="text-muted-foreground"> (running off-inventory): {usage.gaps.usedNotInstalled.slice(0, 8).map((g: any) => g.name).join(", ")}{usage.gaps.usedNotInstalled.length > 8 ? " +more" : ""}.</span>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {devices.length > 0 && (
        <Card id="devices" className="scroll-mt-24">
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2"><Laptop className="h-4 w-4 text-muted-foreground" /> Devices</CardTitle>
            <CardDescription>Machines reporting inventory to CAGIS{owner ? " for the selected employee" : ""}.</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            <Table>
              <THead><TR className="border-y bg-muted/30"><TH>Device</TH><TH>OS</TH><TH>User</TH><TH className="text-right">Last seen</TH></TR></THead>
              <TBody>
                {shownDevices.map((d) => (
                  <TR key={d.id} className="transition-colors hover:bg-muted/40">
                    <TD className="font-medium">{d.hostname}</TD>
                    <TD className="text-muted-foreground">{[d.os, d.osVersion].filter(Boolean).join(" ") || "—"}</TD>
                    <TD className="text-muted-foreground" title={d.userEmail || ""}>{d.userName || d.userEmail || "—"}</TD>
                    <TD className="whitespace-nowrap text-right text-muted-foreground">{d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : "—"}</TD>
                  </TR>
                ))}
                {shownDevices.length === 0 && (
                  <TR><TD colSpan={4} className="py-10 text-center text-sm text-muted-foreground">No devices for this employee.</TD></TR>
                )}
              </TBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Shared drill-down behind every clickable usage cell / row (KPI strip, Top-assets, By-user). */}
      <DrillDown open={!!drill} onClose={() => setDrill(null)} title={drill?.title || ""} description={drill?.description}
        path={drill?.path} rows={drill?.rows} columns={drill?.columns || []} emptyText={drill?.emptyText} />
    </div>
  );
}
