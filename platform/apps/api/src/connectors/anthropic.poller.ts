// Anthropic Admin API poller — pulls org-wide usage + cost via the Usage & Cost Admin API
// (usage_report/messages + cost_report) and maps to UsageEvent rows (provider "anthropic",
// source "admin_api"). Ported/simplified from AIControlPanel. Tolerant of schema drift.

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_BASE = "https://api.anthropic.com";
const MAX_PAGES = 12;

const num = (v: any): number => (typeof v === "number" && isFinite(v) ? v : Number(v) || 0);
const dayKey = (d: Date): string => d.toISOString().slice(0, 10);

export type UsageRow = {
  ts: Date; provider: string; source: string; userEmail: string | null; model: string;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
  costUsd: number; channel: string; meta: any;
};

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

// Returns the sync window [start, end]. Re-pulls the last day to catch late-arriving data.
// start is day-aligned to UTC midnight (bucket_width=1d buckets snap to day boundaries).
export function syncWindow(lastSyncAt: Date | null): { start: Date; end: Date } {
  const end = new Date();
  const raw = lastSyncAt ? new Date(lastSyncAt.getTime() - 86400000) : new Date(end.getTime() - 30 * 86400000);
  const start = new Date(Date.UTC(raw.getUTCFullYear(), raw.getUTCMonth(), raw.getUTCDate()));
  return { start, end };
}

export async function syncAnthropic(apiKey: string, baseUrl: string | undefined, start: Date): Promise<UsageRow[]> {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };

  // 1) Usage report (tokens by day × model × api key).
  const rows: UsageRow[] = [];
  let page: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const qs = new URLSearchParams({ starting_at: start.toISOString(), bucket_width: "1d", limit: "31" });
    qs.append("group_by[]", "model");
    qs.append("group_by[]", "api_key_id");
    if (page) qs.set("page", page);
    const body = await fetchJson(`${base}/v1/organizations/usage_report/messages?${qs}`, headers, "Anthropic usage report");
    for (const bucket of Array.isArray(body?.data) ? body.data : []) {
      const ts = bucket?.starting_at ? new Date(bucket.starting_at) : start;
      for (const r of Array.isArray(bucket?.results) ? bucket.results : []) {
        const inputTokens = num(r?.uncached_input_tokens);
        const cacheReadTokens = num(r?.cache_read_input_tokens);
        const cacheWriteTokens = num(r?.cache_creation_input_tokens) + num(r?.cache_creation?.ephemeral_5m_input_tokens) + num(r?.cache_creation?.ephemeral_1h_input_tokens);
        const outputTokens = num(r?.output_tokens);
        if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0) continue;
        const apiKeyId = r?.api_key_id ? String(r.api_key_id) : null;
        rows.push({
          ts, provider: "anthropic", source: "admin_api",
          userEmail: r?.user_email ? String(r.user_email) : apiKeyId ? `apikey:${apiKeyId}` : null,
          model: String(r?.model || "unknown"),
          inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
          costUsd: 0, channel: "api", meta: apiKeyId ? { apiKeyId } : null,
        });
      }
    }
    page = body?.next_page || null;
    if (body?.has_more !== true || !page) break;
  }

  // 2) Cost report (USD by day) → distribute each day's total across that day's usage rows by token share.
  // Best-effort: cost is supplementary, so a cost_report error must NOT lose the usage rows above.
  // (No `limit` — the cost_report endpoint is stricter than usage_report; the docs example omits it.)
  const costByDay = new Map<string, number>();
  try {
    page = null;
    for (let i = 0; i < MAX_PAGES; i++) {
      const qs = new URLSearchParams({ starting_at: start.toISOString(), bucket_width: "1d" });
      if (page) qs.set("page", page);
      const body = await fetchJson(`${base}/v1/organizations/cost_report?${qs}`, headers, "Anthropic cost report");
      for (const bucket of Array.isArray(body?.data) ? body.data : []) {
        const day = dayKey(bucket?.starting_at ? new Date(bucket.starting_at) : start);
        let total = costByDay.get(day) || 0;
        for (const r of Array.isArray(bucket?.results) ? bucket.results : []) total += num(r?.amount);
        costByDay.set(day, total);
      }
      page = body?.next_page || null;
      if (body?.has_more !== true || !page) break;
    }
  } catch {
    /* cost is best-effort — usage rows are kept with costUsd 0 */
  }
  const tokensByDay = new Map<string, number>();
  const tok = (r: UsageRow) => r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
  for (const r of rows) tokensByDay.set(dayKey(r.ts), (tokensByDay.get(dayKey(r.ts)) || 0) + tok(r));
  for (const r of rows) {
    const day = dayKey(r.ts);
    const dayCost = costByDay.get(day) || 0;
    const dayTokens = tokensByDay.get(day) || 0;
    r.costUsd = dayTokens > 0 ? Number(((dayCost * tok(r)) / dayTokens).toFixed(6)) : 0;
  }
  return rows;
}
