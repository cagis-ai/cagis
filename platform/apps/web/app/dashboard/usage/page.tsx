"use client";
import { useEffect, useState, useCallback } from "react";
import { apiJson } from "@/lib/api";
import { UsageDashboard, UsageData, EMPTY_USAGE } from "@/components/usage-dashboard";

export default function UsagePage() {
  const [data, setData] = useState<UsageData>(EMPTY_USAGE);
  const [days, setDays] = useState(30);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  const load = useCallback(() => {
    setLoading(true);
    setErr("");
    Promise.allSettled([
      apiJson<UsageData["summary"]>(`/usage/summary?days=${days}`),
      apiJson<UsageData["timeseries"]>(`/usage/timeseries?days=${days}`),
      apiJson<UsageData["leaderboard"]>(`/usage/leaderboard?days=${days}`),
      apiJson<UsageData["budget"]>(`/usage/budget-status`),
      apiJson<UsageData["seats"]>(`/usage/seats?activeDays=${days}`),
      apiJson<UsageData["value"]>(`/usage/value?days=${days}`),
    ])
      .then(([s, t, l, b, se, v]) => {
        if (s.status === "rejected") setErr(s.reason?.message || "Failed to load usage");
        setData({
          summary: s.status === "fulfilled" && s.value ? { ...EMPTY_USAGE.summary, ...s.value } : EMPTY_USAGE.summary,
          timeseries: t.status === "fulfilled" && Array.isArray(t.value) ? t.value : [],
          leaderboard: l.status === "fulfilled" && Array.isArray(l.value) ? l.value : [],
          budget: b.status === "fulfilled" ? b.value : null,
          seats: se.status === "fulfilled" ? se.value : null,
          value: v.status === "fulfilled" ? v.value : null,
        });
      })
      .finally(() => setLoading(false));
  }, [days]);

  useEffect(() => { load(); }, [load]);

  return <UsageDashboard data={data} days={days} onDays={setDays} onRefresh={load} loading={loading} err={err} />;
}
