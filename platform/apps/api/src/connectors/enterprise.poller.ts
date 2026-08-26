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
    const res = await fetch(url, { headers, signal: ctrl.signal, redirect: "error" }); // redirect:"error" — a connector baseUrl that 302-redirects to an internal/metadata host is an SSRF; refuse to follow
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

// --- Per-user activity (GET /v1/organizations/analytics/users) — single-day + cursor paginated.
// Per-person data → the caller gates to enabled employees (this API has no actor filter). ---

export type UserActivityRow = {
  date: Date; actorEmail: string | null; actorUserId: string | null;
  chatMessages: number; chatConversations: number; chatProjects: number; skillsUsed: number; connectorsUsed: number;
  ccSessions: number; ccCommits: number; ccPullRequests: number; ccLinesAdded: number; ccLinesRemoved: number;
  coworkActions: number; webSearches: number; costUsd: number; meta: any;
};

export function mapUserActivity(r: any, dayISO: string): UserActivityRow {
  const u = r?.user || {};
  const cm = r?.chat_metrics || {};
  const cc = r?.claude_code_metrics?.core_metrics || {};
  const cw = r?.cowork_metrics || {};
  return {
    date: new Date(dayISO + "T00:00:00Z"),
    actorEmail: u?.email_address ? String(u.email_address) : null,
    actorUserId: u?.id ? String(u.id) : null,
    chatMessages: num(cm?.message_count), chatConversations: num(cm?.distinct_conversation_count),
    chatProjects: num(cm?.distinct_projects_used_count), skillsUsed: num(cm?.distinct_skills_used_count),
    connectorsUsed: num(cm?.connectors_used_count),
    ccSessions: num(cc?.distinct_session_count), ccCommits: num(cc?.commit_count), ccPullRequests: num(cc?.pull_request_count),
    ccLinesAdded: num(cc?.lines_of_code?.added_count), ccLinesRemoved: num(cc?.lines_of_code?.removed_count),
    coworkActions: num(cw?.action_count), webSearches: num(r?.web_search_count),
    costUsd: 0, // stamped from /user_cost_report by the caller
    meta: r,
  };
}

async function fetchUserActivityDay(base: string, headers: Record<string, string>, dayISO: string): Promise<any[]> {
  const out: any[] = [];
  let page: string | null = null;
  for (let i = 0; i < 50; i++) {
    const qs = new URLSearchParams({ date: dayISO, limit: "1000" });
    if (page) qs.set("page", page);
    const body = await fetchJson(`${base}/v1/organizations/analytics/users?${qs}`, headers, "Enterprise Analytics users");
    for (const r of Array.isArray(body?.data) ? body.data : []) out.push(r);
    if (body?.next_page) page = String(body.next_page);
    else break;
  }
  return out;
}

// Pull per-user activity for the last `days` finalized days (3-day lag → start 3 days back).
export async function syncUserActivity(apiKey: string, baseUrl: string | undefined, days: number): Promise<UserActivityRow[]> {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
  const rows: UserActivityRow[] = [];
  const now = Date.now();
  for (let i = 3; i < 3 + Math.max(1, days); i++) {
    const dayISO = ymd(new Date(now - i * 86400000));
    if (dayISO < EARLIEST) break;
    for (const r of await fetchUserActivityDay(base, headers, dayISO)) rows.push(mapUserActivity(r, dayISO));
  }
  return rows;
}

// Per-user cost by day → { "YYYY-MM-DD|email": usd }. /user_cost_report bucket_width=1d, summed
// across cost_type fan-out rows. amount is a decimal string in CENTS. Best-effort (additive).
export async function fetchUserCostMap(apiKey: string, baseUrl: string | undefined, days: number): Promise<Record<string, number>> {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
  const now = Date.now();
  const startISO = new Date(now - (3 + Math.max(1, days)) * 86400000).toISOString();
  const endISO = new Date(now - 2 * 86400000).toISOString();
  const cents: Record<string, number> = {};
  let page: string | null = null;
  for (let i = 0; i < 50; i++) {
    const qs = new URLSearchParams({ starting_at: startISO, ending_at: endISO, bucket_width: "1d", limit: "1000" });
    if (page) qs.set("page", page);
    const body = await fetchJson(`${base}/v1/organizations/analytics/user_cost_report?${qs}`, headers, "Enterprise Analytics user cost");
    for (const r of Array.isArray(body?.data) ? body.data : []) {
      const email = r?.actor?.email ? String(r.actor.email).toLowerCase() : "";
      const day = String(r?.starting_at || "").slice(0, 10);
      if (!email || !day) continue;
      cents[`${day}|${email}`] = (cents[`${day}|${email}`] || 0) + num(r?.amount);
    }
    if (body?.next_page) page = String(body.next_page);
    else break;
  }
  const usd: Record<string, number> = {};
  for (const k of Object.keys(cents)) usd[k] = Number((cents[k] / 100).toFixed(6));
  return usd;
}

// Org-level adoption breakdowns (live snapshot for one finalized day): top skills, connectors,
// chat projects. Aggregate counts only → no per-employee gating. One page each (top N).
export async function fetchAdoptionBreakdowns(apiKey: string, baseUrl: string | undefined) {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
  const day = ymd(new Date(Date.now() - 3 * 86400000));
  const errors: Record<string, string> = {};
  const get = async (path: string, label: string) => {
    try { const b = await fetchJson(`${base}${path}?date=${day}&limit=100`, headers, label); return Array.isArray(b?.data) ? b.data : []; }
    catch (e: any) { errors[label] = String(e?.message || e).slice(0, 120); return []; }
  };
  const skillsRaw = await get("/v1/organizations/analytics/skills", "skills");
  const connRaw = await get("/v1/organizations/analytics/connectors", "connectors");
  const projRaw = await get("/v1/organizations/analytics/apps/chat/projects", "projects");
  const u = (x: any) => num(x);
  return {
    day,
    skills: skillsRaw.map((r: any) => ({ name: r?.skill_name || r?.name || "(skill)", users: u(r?.distinct_user_count), chat: u(r?.chat_metrics?.distinct_conversation_skill_used_count), code: u(r?.claude_code_metrics?.distinct_session_skill_used_count), cowork: u(r?.cowork_metrics?.distinct_session_skill_used_count) })),
    connectors: connRaw.map((r: any) => ({ name: r?.connector_name || "(connector)", users: u(r?.distinct_user_count), chat: u(r?.chat_metrics?.distinct_conversation_connector_used_count), code: u(r?.claude_code_metrics?.distinct_session_connector_used_count) })),
    projects: projRaw.map((r: any) => ({ name: r?.project_name || "(project)", users: u(r?.distinct_user_count), conversations: u(r?.distinct_conversation_count), messages: u(r?.message_count) })),
    errors,
  };
}
