// Claude Code Analytics poller — daily per-user productivity metrics via the Admin API
// (GET /v1/organizations/usage_report/claude_code). Admin API key (sk-ant-admin01-…), x-api-key.
// The endpoint is SINGLE-DAY (starting_at=YYYY-MM-DD) with cursor pagination (next_page), so we
// iterate days across the window. Spec verified against the live docs (2026-06-19).

const DEFAULT_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const MAX_PAGES = 50;
const MAX_DAYS = 370;

const num = (v: any): number => (typeof v === "number" && isFinite(v) ? v : Number(v) || 0);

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

// First sync pulls 30 days; incremental re-pulls the last 2 (≤1h freshness lag → catch revisions).
export function ccWindow(lastSyncAt: Date | null): { start: Date; end: Date } {
  const end = new Date();
  const start = lastSyncAt ? new Date(lastSyncAt.getTime() - 2 * 86400000) : new Date(end.getTime() - 30 * 86400000);
  return { start, end };
}

export type CcDayRow = {
  date: Date; actorEmail: string | null; customerType: string | null; terminalType: string | null;
  numSessions: number; linesAdded: number; linesRemoved: number; commits: number; pullRequests: number;
  toolAccepted: number; toolRejected: number;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; costUsd: number;
  toolActions: any; models: any;
};

// Pure: one provider record → a CcDayRow. estimated_cost.amount is in CENTS → store USD.
export function mapCcRecord(r: any): CcDayRow {
  const actor = r?.actor || {};
  const cm = r?.core_metrics || {};
  const ta = r?.tool_actions || {};
  let accepted = 0, rejected = 0;
  for (const t of ["edit_tool", "multi_edit_tool", "write_tool", "notebook_edit_tool"]) {
    accepted += num(ta?.[t]?.accepted);
    rejected += num(ta?.[t]?.rejected);
  }
  let inp = 0, out = 0, cr = 0, cc = 0, costCents = 0;
  for (const m of Array.isArray(r?.model_breakdown) ? r.model_breakdown : []) {
    inp += num(m?.tokens?.input); out += num(m?.tokens?.output);
    cr += num(m?.tokens?.cache_read); cc += num(m?.tokens?.cache_creation);
    costCents += num(m?.estimated_cost?.amount);
  }
  return {
    date: r?.date ? new Date(r.date) : new Date(),
    actorEmail: actor?.email_address ? String(actor.email_address) : actor?.api_key_name ? `apikey:${actor.api_key_name}` : null,
    customerType: r?.customer_type ? String(r.customer_type) : null,
    terminalType: r?.terminal_type ? String(r.terminal_type) : null,
    numSessions: num(cm?.num_sessions),
    linesAdded: num(cm?.lines_of_code?.added), linesRemoved: num(cm?.lines_of_code?.removed),
    commits: num(cm?.commits_by_claude_code), pullRequests: num(cm?.pull_requests_by_claude_code),
    toolAccepted: accepted, toolRejected: rejected,
    inputTokens: inp, outputTokens: out, cacheReadTokens: cr, cacheCreationTokens: cc,
    costUsd: Number((costCents / 100).toFixed(6)),
    toolActions: ta, models: Array.isArray(r?.model_breakdown) ? r.model_breakdown : [],
  };
}

async function fetchDay(base: string, headers: Record<string, string>, dayISO: string): Promise<any[]> {
  const out: any[] = [];
  let page: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const qs = new URLSearchParams({ starting_at: dayISO, limit: "1000" });
    if (page) qs.set("page", page);
    const body = await fetchJson(`${base}/v1/organizations/usage_report/claude_code?${qs}`, headers, "Claude Code analytics");
    for (const r of Array.isArray(body?.data) ? body.data : []) out.push(r);
    if (body?.has_more && body?.next_page) page = String(body.next_page);
    else break;
  }
  return out;
}

// Iterate UTC days across [start, end] (the endpoint is single-day) and map all records.
export async function syncClaudeCodeAnalytics(apiKey: string, baseUrl: string | undefined, start: Date, end: Date): Promise<CcDayRow[]> {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
  const rows: CcDayRow[] = [];
  const day = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  for (let guard = 0; day <= last && guard < MAX_DAYS; guard++) {
    const recs = await fetchDay(base, headers, day.toISOString().slice(0, 10));
    for (const r of recs) rows.push(mapCcRecord(r));
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return rows;
}
