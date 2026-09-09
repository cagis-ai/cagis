"use client";
import { useEffect, useState, useCallback } from "react";
import { apiJson } from "@/lib/api";
import { UsageDashboard, UsageData, EMPTY_USAGE } from "@/components/usage-dashboard";

export default function UsagePage() {
  const [data, setData] = useState<UsageData>(EMPTY_USAGE);
  const [days, setDays] = useState(30);
  const [adoptionDate, setAdoptionDate] = useState("");
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  const [teamId, setTeamId] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  // Team list for the drill-down selector (best-effort; absent on Team-plan orgs with no teams).
  useEffect(() => { apiJson<{ id: string; name: string }[]>("/teams").then((t) => setTeams(t || [])).catch(() => setTeams([])); }, []);

  const load = useCallback(() => {
    setLoading(true);
    setErr("");
    const team = teamId ? `&team=${teamId}` : "";
    const roiQ = `/usage/roi?days=${Math.max(days, 90)}${adoptionDate ? `&adoptionDate=${adoptionDate}` : ""}${team}`;
    Promise.allSettled([
      apiJson<UsageData["summary"]>(`/usage/summary?days=${days}${team}`),
      apiJson<UsageData["timeseries"]>(`/usage/timeseries?days=${days}${team}`),
      apiJson<UsageData["leaderboard"]>(`/usage/leaderboard?days=${days}${team}`),
      teamId ? Promise.resolve(null) : apiJson<UsageData["budget"]>(`/usage/budget-status`), // budget is org-level
      apiJson<UsageData["seats"]>(`/usage/seats?activeDays=${days}${team}`),
      apiJson<UsageData["value"]>(`/usage/value?days=${days}${team}`),
      apiJson<UsageData["roi"]>(roiQ),
      apiJson<UsageData["engagement"]>(`/usage/engagement?days=${days}${team}`),
    ])
      .then(([s, t, l, b, se, v, r, e]) => {
        if (s.status === "rejected") setErr(s.reason?.message || "Failed to load usage");
        setData({
          summary: s.status === "fulfilled" && s.value ? { ...EMPTY_USAGE.summary, ...s.value } : EMPTY_USAGE.summary,
          timeseries: t.status === "fulfilled" && Array.isArray(t.value) ? t.value : [],
          leaderboard: l.status === "fulfilled" && Array.isArray(l.value) ? l.value : [],
          budget: b.status === "fulfilled" ? b.value : null,
          seats: se.status === "fulfilled" ? se.value : null,
          value: v.status === "fulfilled" ? v.value : null,
          roi: r.status === "fulfilled" ? r.value : null,
          engagement: e.status === "fulfilled" ? e.value : null,
        });
      })
      .finally(() => setLoading(false));
  }, [days, adoptionDate, teamId]);

  useEffect(() => { load(); }, [load]);

  return (
    <UsageDashboard
      data={data} days={days} onDays={setDays} onRefresh={load} loading={loading} err={err}
      adoptionDate={adoptionDate} onAdoptionDate={setAdoptionDate}
      teams={teams} teamId={teamId} onTeam={setTeamId}
    />
  );
}
