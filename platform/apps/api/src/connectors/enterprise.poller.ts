// Claude Enterprise Analytics poller — org-wide daily engagement/adoption via the Enterprise
// Analytics API (GET /v1/organizations/analytics/summaries). Analytics API key (read:analytics),
// created in claude.ai; passed as x-api-key. Spec verified against the live API reference
// (2026-06-19). Data starts 2026-01-01, finalized with a 3-day lag (ending_date ≤ today-2).
// Aggregate counts only (no per-user data) → no per-employee gating.

const DEFAULT_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const EARLIEST = "2026-01-01";

const num = (v: any): number => (typeof v === "number" && isFinite(v) ? v : Number(v) || 0);
const dec = (v: any): number => Number(num(v).toFixed(2));

async function fetchJson(url: string, headers: Record<string, string>, label: string): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) throw new Error(`${label}: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 160)}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

// starting_date: ≥ 2026-01-01 and ≥ 3 days past. From lastSyncAt-3d (re-pull for finalization) or
// 30 days back on first sync. The endpoint returns one entry per day to ending_date (default today-2).
export function engagementStart(lastSyncAt: Date | null): string {
  const now = Date.now();
  const base = lastSyncAt ? lastSyncAt.getTime() - 3 * 86400000 : now - 30 * 86400000;
  const floor = new Date(EARLIEST + "T00:00:00Z").getTime();
  const cap = now - 3 * 86400000; // must be ≥3 days past
  return ymd(new Date(Math.max(floor, Math.min(base, cap))));
}

export type EngagementRow = {
  date: Date; assignedSeats: number; dau: number; wau: number; mau: number;
  dailyAdoptionRate: number; weeklyAdoptionRate: number; monthlyAdoptionRate: number;
  coworkDau: number; coworkWau: number; coworkMau: number; pendingInvites: number;
};

export function mapSummary(s: any): EngagementRow {
  return {
    date: s?.starting_at ? new Date(s.starting_at) : new Date(),
    assignedSeats: num(s?.assigned_seat_count),
    dau: num(s?.daily_active_user_count), wau: num(s?.weekly_active_user_count), mau: num(s?.monthly_active_user_count),
    dailyAdoptionRate: dec(s?.daily_adoption_rate), weeklyAdoptionRate: dec(s?.weekly_adoption_rate), monthlyAdoptionRate: dec(s?.monthly_adoption_rate),
    coworkDau: num(s?.cowork_daily_active_user_count), coworkWau: num(s?.cowork_weekly_active_user_count), coworkMau: num(s?.cowork_monthly_active_user_count),
    pendingInvites: num(s?.pending_invite_count),
  };
}

export async function syncEngagement(apiKey: string, baseUrl: string | undefined, startingDate: string): Promise<EngagementRow[]> {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
  const qs = new URLSearchParams({ starting_date: startingDate });
  const body = await fetchJson(`${base}/v1/organizations/analytics/summaries?${qs}`, headers, "Enterprise Analytics summaries");
  return (Array.isArray(body?.summaries) ? body.summaries : []).map(mapSummary);
}
