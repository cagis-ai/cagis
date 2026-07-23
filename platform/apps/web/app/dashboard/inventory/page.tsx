"use client";
import { useEffect, useMemo, useState } from "react";
import { apiJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { RefreshCw, HardDrive, Boxes, ShieldAlert } from "lucide-react";

const riskVariant = (r: string) => (r === "high" ? "destructive" : r === "medium" ? "warning" : "muted");
const TYPE_LABEL: Record<string, string> = { skill: "Skill", agent: "Agent", hook: "Hook", mcp_server: "MCP server", plugin: "Plugin", ai_app: "AI app" };

export default function InventoryPage() {
  const [devices, setDevices] = useState<any[]>([]);
  const [assets, setAssets] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [type, setType] = useState("all");
  const [owner, setOwner] = useState(""); // "" = all employees; otherwise an ownerEmail

  function load() {
    setLoading(true);
    setErr("");
    Promise.all([apiJson("/inventory/devices"), apiJson("/inventory/assets")])
      .then(([d, a]) => { setDevices(d); setAssets(a); })
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  }
  useEffect(() => { load(); }, []);

  const hostById = useMemo(() => Object.fromEntries(devices.map((d) => [d.id, d.hostname])), [devices]);
  // Distinct asset owners, labelled with the resolved name — populates the filter. Keyed on the
  // LOWER-CASED email (option value + `owner` state are lowercased): stored emails aren't normalized
  // to a single case, so the same person can appear with different casing across machines/over time.
  // Matching the backend's case-insensitive name resolution keeps one person as one dropdown entry.
  const owners = useMemo(() => {
    const m = new Map<string, string>(); // lowercased email → display label
    for (const a of assets) {
      if (!a.ownerEmail) continue;
      const key = a.ownerEmail.toLowerCase();
      if (!m.has(key)) m.set(key, a.ownerName ? `${a.ownerName} (${a.ownerEmail})` : a.ownerEmail);
    }
    return [...m.entries()].sort((x, y) => x[1].localeCompare(y[1]));
  }, [assets]);
  // Narrow to the selected employee first; the type tabs + table then work off that subset so their
  // counts stay consistent with the active employee filter. Compare case-insensitively (see above).
  const byOwner = useMemo(() => (owner ? assets.filter((a) => a.ownerEmail?.toLowerCase() === owner) : assets), [assets, owner]);
  // If the selected employee disappears after a refresh (e.g. their assets aged out of the fetched
  // window, or the last one was removed), reset the filter so the dropdown, counts, and table don't
  // silently desync. Self-terminating: once owner is cleared the guard is false.
  useEffect(() => {
    if (owner && !owners.some(([email]) => email === owner)) { setOwner(""); setType("all"); }
  }, [owners, owner]);
  const types = useMemo(() => {
    const c: Record<string, number> = {};
    for (const a of byOwner) c[a.type] = (c[a.type] || 0) + 1;
    return c;
  }, [byOwner]);
  const attention = assets.filter((a) => a.riskLevel === "medium" || a.riskLevel === "high").length;
  const shown = type === "all" ? byOwner : byOwner.filter((a) => a.type === type);
  const shownDevices = owner ? devices.filter((d) => d.userEmail?.toLowerCase() === owner) : devices;

  const STATS = [
    { label: "Devices", value: devices.length, icon: HardDrive },
    { label: "AI assets", value: assets.length, icon: Boxes },
    { label: "Need attention", value: attention, icon: ShieldAlert, accent: attention > 0 },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Inventory</h1>
          <p className="text-muted-foreground">Every AI agent, skill, hook, MCP server and plugin reported across your org's machines.</p>
        </div>
        <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> Refresh</Button>
      </div>

      {err && <div className="rounded-md bg-destructive/10 text-destructive text-sm px-3 py-2">{err}</div>}

      <div className="grid grid-cols-3 gap-4">
        {STATS.map((s) => {
          const Icon = s.icon;
          return (
            <Card key={s.label}>
              <CardContent className="flex items-center gap-4 py-5">
                <div className={cn("rounded-lg p-2.5", s.accent ? "bg-amber-100 text-amber-700" : "bg-secondary text-muted-foreground")}>
                  <Icon className="h-5 w-5" />
                </div>
                <div>
                  <div className="text-2xl font-bold tabular-nums">{s.value}</div>
                  <div className="text-sm text-muted-foreground">{s.label}</div>
                </div>
              </CardContent>
            </Card>
          );
        })}
      </div>

      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex w-fit flex-wrap gap-1 rounded-lg border p-1">
          {[["all", "All"], ...Object.keys(types).sort().map((t) => [t, TYPE_LABEL[t] || t])].map(([key, label]) => (
            <button
              key={key}
              onClick={() => setType(key)}
              className={cn(
                "rounded-md px-3 py-1 text-sm font-medium transition-colors",
                type === key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary",
              )}
            >
              {label} <span className="opacity-60">{key === "all" ? byOwner.length : types[key] || 0}</span>
            </button>
          ))}
        </div>
        {owners.length > 0 && (
          <div className="flex items-end gap-2">
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">Employee
              <Select value={owner} onChange={(e) => { setOwner(e.target.value); setType("all"); }} className="h-9 w-[220px]">
                <option value="">All employees</option>
                {owners.map(([email, label]) => <option key={email} value={email}>{label}</option>)}
              </Select>
            </label>
            {owner && <Button variant="ghost" size="sm" onClick={() => { setOwner(""); setType("all"); }}>Clear</Button>}
          </div>
        )}
      </div>

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 text-sm text-muted-foreground">Loading…</div>
          ) : (
            <Table>
              <THead><TR className="border-b"><TH>Type</TH><TH>Name</TH><TH>Owner</TH><TH>Risk</TH><TH>Source</TH><TH>Device</TH><TH>Last seen</TH></TR></THead>
              <TBody>
                {shown.map((a) => (
                  <TR key={a.id}>
                    <TD><Badge variant="muted">{TYPE_LABEL[a.type] || a.type}</Badge></TD>
                    <TD className="font-medium">{a.name}{a.meta?.plugin && <span className="ml-1 text-xs text-muted-foreground">via {a.meta.plugin}</span>}</TD>
                    <TD className="max-w-[180px] truncate text-muted-foreground" title={a.ownerEmail || a.ownerName || ""}>{a.ownerName || a.ownerEmail || "—"}</TD>
                    <TD><Badge variant={riskVariant(a.riskLevel)}>{a.riskLevel || "low"}</Badge></TD>
                    <TD className="text-muted-foreground">{a.source || "—"}</TD>
                    <TD className="text-muted-foreground">{hostById[a.deviceId] || "—"}</TD>
                    <TD className="text-muted-foreground whitespace-nowrap">{a.lastSeenAt ? new Date(a.lastSeenAt).toLocaleDateString() : "—"}</TD>
                  </TR>
                ))}
                {shown.length === 0 && (
                  <TR><TD colSpan={7} className="text-center text-muted-foreground py-8">
                    {assets.length === 0
                      ? "No assets yet. Install the Reins plugin on a machine — it reports inventory on each session start."
                      : "No assets match the current filter."}
                  </TD></TR>
                )}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {devices.length > 0 && (
        <Card>
          <CardContent className="p-0">
            <Table>
              <THead><TR className="border-b"><TH>Device</TH><TH>OS</TH><TH>User</TH><TH>Last seen</TH></TR></THead>
              <TBody>
                {shownDevices.map((d) => (
                  <TR key={d.id}>
                    <TD className="font-medium">{d.hostname}</TD>
                    <TD className="text-muted-foreground">{[d.os, d.osVersion].filter(Boolean).join(" ") || "—"}</TD>
                    <TD className="text-muted-foreground" title={d.userEmail || ""}>{d.userName || d.userEmail || "—"}</TD>
                    <TD className="text-muted-foreground whitespace-nowrap">{d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : "—"}</TD>
                  </TR>
                ))}
                {shownDevices.length === 0 && (
                  <TR><TD colSpan={4} className="text-center text-muted-foreground py-8">No devices for this employee.</TD></TR>
                )}
              </TBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
