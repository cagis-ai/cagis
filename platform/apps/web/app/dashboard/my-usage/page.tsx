"use client";
import { useEffect, useState, useCallback } from "react";
import { apiJson } from "@/lib/api";
import { MyUsageView, Me, EMPTY_ME } from "@/components/my-usage-view";

export default function MyUsagePage() {
  const [data, setData] = useState<Me>(EMPTY_ME);
  const [days, setDays] = useState(30);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const load = useCallback(() => {
    setLoading(true);
    setErr("");
    apiJson<Me>(`/usage/me?days=${days}`).then((d) => setData({ ...EMPTY_ME, ...d })).catch((e) => setErr(e.message)).finally(() => setLoading(false));
  }, [days]);
  useEffect(() => { load(); }, [load]);
  return <MyUsageView data={data} days={days} onDays={setDays} onRefresh={load} loading={loading} err={err} />;
}
